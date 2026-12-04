import assert from "node:assert/strict"
import test from "node:test"

import { expireAbandonedMercadoPagoOrders } from "./mercadopago-expiration.ts"

// La función real del cron de vencimiento contra un admin falso y un fetch de
// Mercado Pago simulado (sin red ni credenciales). Demuestra que la alerta de
// "pago aprobado pendiente de confirmación" no cambia la protección existente
// y no produce ningún efecto financiero: ni confirmación, ni cancelación, ni
// stock, saldo, beneficio, factura, envío, reintegro o email.

const originalToken = process.env.MERCADOPAGO_ACCESS_TOKEN
const originalFetch = globalThis.fetch
const originalConsoleError = console.error
const originalConsoleWarn = console.warn

test.before(() => {
  process.env.MERCADOPAGO_ACCESS_TOKEN = "TEST-secret-token-never-logged"
})
test.after(() => {
  if (originalToken === undefined) delete process.env.MERCADOPAGO_ACCESS_TOKEN
  else process.env.MERCADOPAGO_ACCESS_TOKEN = originalToken
  globalThis.fetch = originalFetch
  console.error = originalConsoleError
  console.warn = originalConsoleWarn
})

const REFERENCE = "e184e585-38cc-412c-8d36-55c8ebf3ebf6"

interface Order {
  id: number
  created_at?: string | null
  estado: string
  total: number
  external_amount_due: number
  payment_status: string | null
  financial_status: string
  credit_balance_used: number
  store_benefit_id: string | null
  mercadopago_reference: string
  mercadopago_preference_expires_at: string
  andreani_creation_status: string | null
  andreani_envio_id: string | null
  payment_id?: string | null
  payment_confirmed_at?: string | null
}

function stubMercadoPago(payments: Array<Record<string, unknown>>) {
  const requests: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    requests.push(`${init?.method ?? "GET"} ${url}`)
    assert.ok(url.startsWith("https://api.mercadopago.com/v1/payments/search?"), `solo búsquedas GET: ${url}`)
    assert.ok(!init?.method || init.method === "GET")
    // Contrato real de /v1/payments/search: siempre informa paging.total.
    return new Response(JSON.stringify({ results: payments, paging: { total: payments.length, limit: 50, offset: 0 } }), { status: 200, headers: { "content-type": "application/json" } })
  }) as typeof fetch
  return requests
}

function approvedPayment(overrides: Record<string, unknown> = {}) {
  return {
    id: 184957976477,
    status: "approved",
    external_reference: `order:${REFERENCE}`,
    transaction_amount: 1000,
    currency_id: "ARS",
    payment_type_id: "account_money",
    date_created: "2026-11-25T10:00:00.000Z",
    ...overrides,
  }
}

/**
 * Tabla `ordenes` + RPC de la alerta. Cualquier otra escritura (update de
 * ordenes, insert de auditoría, saldo, beneficios, otras RPC) queda
 * registrada para comprobar que no ocurre.
 */
function createFakeAdmin(orders: Order[], options: { rpcFails?: boolean } = {}) {
  const writes: string[] = []
  const incidents = new Map<string, Record<string, unknown>>()
  const rpcCalls: string[] = []
  // Cursor del recorrido del cron (no es una escritura financiera).
  let cursorRow: Record<string, unknown> | null = null
  const admin = {
    from(table: string) {
      if (table === "mercadopago_expiration_scan_cursor") {
        return {
          select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: cursorRow, error: null }) }) }),
          upsert: async (row: Record<string, unknown>) => { cursorRow = row; return { error: null } },
        }
      }
      if (table !== "ordenes") {
        return new Proxy({}, { get: (_target, method) => () => { writes.push(`${table}.${String(method)}`); throw new Error(`escritura inesperada en ${table}`) } })
      }
      return {
        select() {
          const chain = {
            eq: () => chain,
            lte: () => chain,
            order: () => chain,
            limit: (n: number) => Promise.resolve({ data: orders.slice(0, n).map((row) => ({ ...row })), error: null }),
          }
          return chain
        },
        update(payload: Record<string, unknown>) {
          writes.push(`ordenes.update:${JSON.stringify(payload)}`)
          const builder = {
            eq: () => builder,
            lte: () => builder,
            or: () => builder,
            select: () => ({ maybeSingle: async () => ({ data: { id: orders[0].id }, error: null }) }),
          }
          return builder
        },
      }
    },
    async rpc(name: string, args: Record<string, unknown>) {
      if (name === "open_unconfirmed_payment_incidents") return { data: [], error: null }
      if (name === "recover_mercadopago_checkout_restitutions") return { data: [], error: null }
      if (name === "cancel_mercadopago_checkout_with_restitution") {
        // Baja + restitución transaccional en la base real (ver
        // lib/mercadopago/checkout-cancellation-restitution-db.test.mjs).
        writes.push(`rpc:${name}:${String(args.p_payment_status)}`)
        return { data: [{ cancelled: true, credit_restored: 0, credit_movement_id: null, credit_deferred: false, benefit_restored: false }], error: null }
      }
      rpcCalls.push(name)
      if (name !== "record_mercadopago_unconfirmed_payment_incident") {
        writes.push(`rpc:${name}`)
        throw new Error(`RPC inesperada ${name}`)
      }
      if (options.rpcFails) return { data: null, error: { code: "08006", message: "connection failure" } }
      const order = orders.find((row) => row.id === args.p_order_id)
      if (!order) return { data: "order_not_found", error: null }
      const metadata = args.p_metadata as Record<string, unknown>
      if (order.payment_confirmed_at && order.payment_id === metadata.paymentId) return { data: "already_confirmed", error: null }
      const key = String(args.p_incident_key)
      if (incidents.has(key)) return { data: "duplicate", error: null }
      incidents.set(key, args.p_metadata as Record<string, unknown>)
      return { data: "recorded", error: null }
    },
  }
  return { admin: admin as never, writes, incidents, rpcCalls }
}

function pendingOrder(overrides: Partial<Order> = {}): Order {
  return {
    id: 31,
    created_at: "2026-11-24T10:00:00.000Z",
    estado: "pendiente",
    total: 1000,
    external_amount_due: 1000,
    payment_status: "pending",
    financial_status: "pending_payment",
    credit_balance_used: 500,
    store_benefit_id: "benefit-1",
    mercadopago_reference: REFERENCE,
    mercadopago_preference_expires_at: new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString(),
    andreani_creation_status: null,
    andreani_envio_id: null,
    ...overrides,
  }
}

function silenceConsole() {
  const lines: string[] = []
  console.error = (...args: unknown[]) => { lines.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" ")) }
  return lines
}

test("pago aprobado sin confirmar: el pedido sigue protegido y se registra UNA alerta, sin ningún otro efecto", async () => {
  const lines = silenceConsole()
  const requests = stubMercadoPago([approvedPayment()])
  const orders = [pendingOrder()]
  const { admin, writes, incidents, rpcCalls } = createFakeAdmin(orders)

  const expired = await expireAbandonedMercadoPagoOrders(admin)

  assert.equal(expired, 0)
  assert.equal(orders[0].estado, "pendiente")
  assert.equal(orders[0].financial_status, "pending_payment")
  assert.deepEqual(writes, [], "ni confirmación, ni cancelación, ni saldo, ni beneficio, ni auditoría directa")
  assert.deepEqual(rpcCalls, ["record_mercadopago_unconfirmed_payment_incident"])
  assert.equal(incidents.size, 1)
  assert.equal([...incidents.values()][0].paymentMatch, "valid")
  assert.ok(requests.every((request) => request.startsWith("GET https://api.mercadopago.com/v1/payments/search?")), "sólo lecturas a Mercado Pago")
  assert.equal(lines.filter((line) => line.startsWith("MERCADOPAGO_APPROVED_PAYMENT_UNCONFIRMED")).length, 1)
  assert.doesNotMatch(lines.join("\n"), /TEST-secret-token|184957976477/)
})

test("cron repetido: la alerta no se duplica y el pedido nunca cambia", async () => {
  silenceConsole()
  stubMercadoPago([approvedPayment()])
  const orders = [pendingOrder()]
  const { admin, writes, incidents } = createFakeAdmin(orders)
  for (let run = 0; run < 4; run += 1) assert.equal(await expireAbandonedMercadoPagoOrders(admin), 0)
  assert.equal(incidents.size, 1)
  assert.deepEqual(writes, [])
  assert.equal(orders[0].estado, "pendiente")
})

test("pago pendiente en Mercado Pago: protegido como antes y sin alerta", async () => {
  silenceConsole()
  stubMercadoPago([approvedPayment({ status: "pending" })])
  const { admin, writes, rpcCalls } = createFakeAdmin([pendingOrder()])
  assert.equal(await expireAbandonedMercadoPagoOrders(admin), 0)
  assert.deepEqual(rpcCalls, [])
  assert.deepEqual(writes, [])
})

test("pago rechazado: el vencimiento existente sigue igual (cancela) y no hay alerta", async () => {
  silenceConsole()
  stubMercadoPago([approvedPayment({ status: "rejected" })])
  const { admin, writes, rpcCalls } = createFakeAdmin([pendingOrder({ credit_balance_used: 0, store_benefit_id: null })])
  // Alcanza con ver que intenta cancelar (baja + restitución transaccional),
  // igual que antes, y que no registra ninguna alerta.
  await expireAbandonedMercadoPagoOrders(admin).catch(() => undefined)
  assert.deepEqual(writes, ["rpc:cancel_mercadopago_checkout_with_restitution:checkout_expired"], "la regla de vencimiento no cambió")
  assert.deepEqual(rpcCalls, [])
})

test("importe distinto: protegido, alerta marcada como no coincidente y sin efectos", async () => {
  silenceConsole()
  stubMercadoPago([approvedPayment({ transaction_amount: 10 })])
  const orders = [pendingOrder()]
  const { admin, writes, incidents } = createFakeAdmin(orders)
  assert.equal(await expireAbandonedMercadoPagoOrders(admin), 0)
  assert.equal([...incidents.values()][0].paymentMatch, "amount_mismatch")
  assert.deepEqual(writes, [])
  assert.equal(orders[0].estado, "pendiente")
})

test("pago de otro pedido (referencia distinta): Mercado Pago lo devuelve pero nunca se alerta en este pedido", async () => {
  silenceConsole()
  console.warn = () => undefined
  stubMercadoPago([approvedPayment({ external_reference: "order:9595cf00-fa76-431c-bddb-650668c67f21" })])
  const { admin, rpcCalls } = createFakeAdmin([pendingOrder({ credit_balance_used: 0, store_benefit_id: null })])
  await expireAbandonedMercadoPagoOrders(admin).catch(() => undefined)
  assert.deepEqual(rpcCalls, [])
})

test("si la alerta no se puede registrar, el cron no se interrumpe y el pedido sigue protegido", async () => {
  const lines = silenceConsole()
  stubMercadoPago([approvedPayment()])
  const orders = [pendingOrder(), pendingOrder({ id: 32 })]
  const { admin, writes } = createFakeAdmin(orders, { rpcFails: true })
  assert.equal(await expireAbandonedMercadoPagoOrders(admin), 0)
  assert.deepEqual(writes, [])
  assert.equal(lines.filter((line) => line.startsWith("MERCADOPAGO_UNCONFIRMED_PAYMENT_ALERT_FAILED")).length, 2, "lo intenta con cada pedido")
  assert.doesNotMatch(lines.join("\n"), /connection failure/)
})
