import assert from "node:assert/strict"
import test from "node:test"

import * as topups from "./customer-credit-topups.ts"
import { expireAbandonedMercadoPagoOrders } from "../orders/mercadopago-expiration.ts"
import { getOpenPaymentIncidents, isUnconfirmedPaymentIncidentSettled } from "../orders/payment-incidents.ts"

// Varios pagos aprobados para un mismo pedido: antes el cron elegía UN pago
// (el primer aprobado) y sólo alertaba ése; un segundo cobro quedaba sin
// detectar. Ahora examina todos los pagos que pertenecen al pedido, con la
// misma validación de pertenencia, referencia, importe y moneda, y deja una
// alerta independiente e idempotente por pago. Nunca confirma ni reintegra.

const originalToken = process.env.MERCADOPAGO_ACCESS_TOKEN
const originalFetch = globalThis.fetch
const originalWarn = console.warn
const originalError = console.error

test.before(() => {
  process.env.MERCADOPAGO_ACCESS_TOKEN = "TEST-secret-token-never-logged"
  console.error = () => undefined
})
test.after(() => {
  if (originalToken === undefined) delete process.env.MERCADOPAGO_ACCESS_TOKEN
  else process.env.MERCADOPAGO_ACCESS_TOKEN = originalToken
  globalThis.fetch = originalFetch
  console.warn = originalWarn
  console.error = originalError
})

const NOW = new Date("2026-11-27T12:00:00.000Z")
const REFERENCE = "e184e585-38cc-412c-8d36-55c8ebf3ebf6"
const OTHER_REFERENCE = "9595cf00-fa76-431c-bddb-650668c67f21"

interface Payment {
  id: number
  status: string
  external_reference: string
  transaction_amount: number
  currency_id: string
  payment_type_id?: string
  date_created: string
}

function payment(id: number, overrides: Partial<Payment> = {}): Payment {
  return {
    id,
    status: "approved",
    external_reference: `order:${REFERENCE}`,
    transaction_amount: 1000,
    currency_id: "ARS",
    payment_type_id: "account_money",
    date_created: `2026-11-25T10:00:${String(id % 60).padStart(2, "0")}.000Z`,
    ...overrides,
  }
}

/** Búsqueda de Mercado Pago con paginación real (limit/offset/paging.total). */
function stubSearch(payments: Payment[], options: { duplicateAcrossPages?: boolean } = {}) {
  const requests: URL[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    requests.push(url)
    assert.equal(url.pathname, "/v1/payments/search")
    assert.ok(!init?.method || init.method === "GET", "sólo lecturas a Mercado Pago")
    const limit = Number(url.searchParams.get("limit"))
    const offset = Number(url.searchParams.get("offset") ?? 0)
    // Mercado Pago devuelve todo lo que coincide con la búsqueda (incluso
    // otras referencias si el proveedor las mezclara): el código filtra.
    let page = payments.slice(offset, offset + limit)
    if (options.duplicateAcrossPages && offset > 0) page = [payments[offset - 1], ...page].slice(0, limit)
    return Response.json({ results: page, paging: { total: payments.length, limit, offset } })
  }) as typeof fetch
  return requests
}

const order = {
  id: 31,
  created_at: "2026-11-24T10:00:00.000Z",
  estado: "pendiente",
  total: 1000,
  external_amount_due: 1000,
  payment_status: "pending",
  financial_status: "pending_payment",
  credit_balance_used: 0,
  store_benefit_id: null,
  mercadopago_reference: REFERENCE,
  mercadopago_reference_assigned_at: null,
  mercadopago_checkout_fingerprint: null,
  mercadopago_preference_expires_at: "2026-11-25T09:00:00.000Z",
  andreani_creation_status: null,
  andreani_envio_id: null,
  payment_method_id: "mercadopago",
  payment_id: null as string | null,
  payment_confirmed_at: null as string | null,
}

test("búsqueda: uno, dos, tres o más pagos aprobados del pedido, sin repetidos y del más nuevo al más viejo", async () => {
  for (const count of [1, 2, 3, 7]) {
    stubSearch(Array.from({ length: count }, (_, index) => payment(184957976400 + index)))
    const search = await topups.findMercadoPagoPaymentsForOrder(order)
    assert.equal(search.complete, true)
    const found = search.payments
    assert.equal(found.length, count)
    assert.equal(new Set(found.map((item) => item.id)).size, count)
    assert.deepEqual(found.map((item) => item.id), [...found].sort((a, b) => Date.parse(b.date_created ?? "") - Date.parse(a.date_created ?? "")).map((item) => item.id))
  }
})

test("búsqueda: descarta pagos de otros pedidos (otra referencia o legado numérico ajeno)", async () => {
  stubSearch([
    payment(1),
    payment(2, { external_reference: `order:${OTHER_REFERENCE}` }),
    payment(3, { external_reference: "31" }),
    payment(4, { status: "rejected" }),
  ])
  const search = await topups.findMercadoPagoPaymentsForOrder(order)
  assert.equal(search.complete, true)
  assert.deepEqual(search.payments.map((item) => item.id).sort(), [1, 4])
})

test("búsqueda: recorre la paginación del proveedor y el aprobado de la tercera página no se pierde", async () => {
  const many = Array.from({ length: 120 }, (_, index) => payment(500000 + index, { status: index === 110 ? "approved" : "rejected" }))
  const requests = stubSearch(many)
  const search = await topups.findMercadoPagoPaymentsForOrder(order)
  assert.equal(search.complete, true)
  assert.equal(search.payments.length, 120, "las 3 páginas completas")
  assert.ok(search.payments.some((item) => item.id === 500110))
  assert.deepEqual(requests.map((url) => url.searchParams.get("offset")), [null, "50", "100"])
})

test("búsqueda: páginas repetidas no se toman como completas, pero lo leído se conserva sin duplicar", async () => {
  const many = Array.from({ length: 120 }, (_, index) => payment(500000 + index, { status: index === 10 ? "approved" : "rejected" }))
  stubSearch(many, { duplicateAcrossPages: true })
  const search = await topups.findMercadoPagoPaymentsForOrder(order)
  assert.equal(search.complete, false)
  assert.equal(search.complete === false && search.reason, "inconsistent_paging")
  assert.equal(new Set(search.payments.map((item) => item.id)).size, search.payments.length, "sin repetidos")
  assert.ok(search.payments.some((item) => item.id === 500010), "el aprobado ya leído sigue disponible para proteger")
})

test("búsqueda: el tope de páginas nunca cuenta como completa (truncada)", async () => {
  const huge = Array.from({ length: 450 }, (_, index) => payment(700000 + index, { status: "rejected" }))
  const hugeRequests = stubSearch(huge)
  const bounded = await topups.findMercadoPagoPaymentsForOrder(order)
  assert.equal(hugeRequests.length, 4, "nunca más de 4 páginas por referencia")
  assert.equal(bounded.payments.length, 200)
  assert.equal(bounded.complete, false)
  assert.equal(bounded.complete === false && bounded.reason, "truncated")
})

test("ya no existe la búsqueda de un único pago limitada a 10 (P0 del reemplazo de checkout)", async () => {
  assert.equal("findMercadoPagoPaymentForOrder" in topups, false)
  const requests = stubSearch([payment(10, { status: "rejected" }), payment(11), payment(12)])
  const evidence = topups.classifyMercadoPagoOrderPaymentsForCancellation(await topups.findMercadoPagoPaymentsForOrder(order))
  assert.equal(evidence.kind, "approved")
  assert.equal(evidence.kind === "approved" && evidence.approved.length, 2, "todos los aprobados, no sólo el primero")
  assert.equal(requests[0].searchParams.get("limit"), "50")
})

interface FakeState {
  order: typeof order
  incidents: Map<string, Record<string, unknown>>
  statuses: string[]
  writes: string[]
}

/** Admin falso: RPC con la misma regla que la base (confirmado con ESE pago = sin alerta). */
function createFakeAdmin(onRpc?: (state: FakeState, paymentId: string) => void) {
  const state: FakeState = { order: { ...order }, incidents: new Map(), statuses: [], writes: [] }
  let cursorRow: Record<string, unknown> | null = null
  const admin = {
    from(table: string) {
      if (table === "mercadopago_expiration_scan_cursor") {
        return {
          select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: cursorRow, error: null }) }) }),
          upsert: async (row: Record<string, unknown>) => { cursorRow = row; return { error: null } },
        }
      }
      if (table !== "ordenes") throw new Error(`tabla inesperada: ${table}`)
      return {
        select() {
          const chain = {
            eq: () => chain,
            lte: () => chain,
            or: () => chain,
            order: () => chain,
            limit: async () => ({ data: state.order.estado === "pendiente" ? [{ ...state.order }] : [], error: null }),
          }
          return chain
        },
        update(payload: Record<string, unknown>) {
          state.writes.push(`ordenes.update:${JSON.stringify(payload)}`)
          throw new Error("el cron nunca debe cancelar un pedido con pagos aprobados")
        },
      }
    },
    async rpc(name: string, args: Record<string, unknown>) {
      if (name === "open_unconfirmed_payment_incidents") return { data: [], error: null }
      if (name === "recover_mercadopago_checkout_restitutions") return { data: [], error: null }
      assert.equal(name, "record_mercadopago_unconfirmed_payment_incident")
      const metadata = args.p_metadata as Record<string, unknown>
      const paymentId = String(metadata.paymentId)
      onRpc?.(state, paymentId)
      let status = "recorded"
      if (state.order.payment_confirmed_at && state.order.payment_id === paymentId) status = "already_confirmed"
      else if (state.incidents.has(String(args.p_incident_key))) status = "duplicate"
      else state.incidents.set(String(args.p_incident_key), metadata)
      state.statuses.push(`${paymentId}:${status}`)
      return { data: status, error: null }
    },
  }
  return { admin: admin as never, state }
}

test("cron: una alerta independiente por cada pago aprobado (rechazados y ajenos no alertan)", async () => {
  stubSearch([
    payment(184957976401),
    payment(184957976402, { status: "rejected" }),
    payment(184957976403),
    payment(184957976404, { external_reference: `order:${OTHER_REFERENCE}` }),
    payment(184957976405),
  ])
  const { admin, state } = createFakeAdmin()
  assert.equal(await expireAbandonedMercadoPagoOrders(admin, NOW), 0)
  assert.deepEqual([...state.incidents.keys()].sort(), [
    "mp_approved_unconfirmed:31:184957976401",
    "mp_approved_unconfirmed:31:184957976403",
    "mp_approved_unconfirmed:31:184957976405",
  ])
  assert.deepEqual(state.writes, [], "ni confirmación ni cancelación")
  assert.equal(state.order.estado, "pendiente")
})

test("cron: importe o moneda incorrectos quedan alertados como no coincidentes, cada uno por separado", async () => {
  stubSearch([payment(1001), payment(1002, { transaction_amount: 10 }), payment(1003, { currency_id: "USD" })])
  const { admin, state } = createFakeAdmin()
  await expireAbandonedMercadoPagoOrders(admin, NOW)
  const byPayment = new Map([...state.incidents.values()].map((metadata) => [metadata.paymentId, metadata.paymentMatch]))
  assert.deepEqual(Object.fromEntries(byPayment), { 1001: "valid", 1002: "amount_mismatch", 1003: "currency_mismatch" })
})

test("cron: pagos repetidos en los resultados y corridas repetidas nunca duplican alertas", async () => {
  stubSearch([payment(2001), payment(2002), payment(2001), payment(2002)])
  const { admin, state } = createFakeAdmin()
  for (let run = 0; run < 3; run += 1) await expireAbandonedMercadoPagoOrders(admin, NOW)
  assert.equal(state.incidents.size, 2)
  assert.equal(state.statuses.filter((status) => status.endsWith(":recorded")).length, 2)
  assert.ok(state.statuses.slice(2).every((status) => status.endsWith(":duplicate")))
})

test("carrera: el webhook confirma con el pago A mientras el cron revisa; B igual queda alertado", async () => {
  stubSearch([payment(3001), payment(3002)])
  const { admin, state } = createFakeAdmin((current, paymentId) => {
    // El webhook confirma con A justo antes de que la base decida sobre A.
    if (paymentId === "3002" || paymentId === "3001") {
      if (!current.order.payment_confirmed_at) {
        Object.assign(current.order, { estado: "pagado", financial_status: "payment_confirmed", payment_id: paymentId, payment_confirmed_at: NOW.toISOString() })
      }
    }
  })
  await expireAbandonedMercadoPagoOrders(admin, NOW)
  const confirmedWith = state.order.payment_id
  const other = confirmedWith === "3001" ? "3002" : "3001"
  assert.deepEqual(state.statuses.sort(), [`${confirmedWith}:already_confirmed`, `${other}:recorded`].sort())
  assert.deepEqual([...state.incidents.keys()], [`mp_approved_unconfirmed:31:${other}`], "el otro pago aprobado no se pierde")
  assert.deepEqual(state.writes, [])
})

test("confirmación con un pago distinto al alertado: la alerta sigue abierta (posible doble cobro)", () => {
  const alertA = { id: 1, action: "mp_approved_payment_unconfirmed", metadata: { paymentId: "4001" }, audit_resolution: null }
  const alertB = { id: 2, action: "mp_approved_payment_unconfirmed", metadata: { paymentId: "4002" }, audit_resolution: null }
  const confirmedWithB = { payment_id: "4002", payment_confirmed_at: NOW.toISOString() }
  assert.equal(isUnconfirmedPaymentIncidentSettled(alertA, confirmedWithB), false)
  assert.equal(isUnconfirmedPaymentIncidentSettled(alertB, confirmedWithB), true)
  assert.deepEqual(getOpenPaymentIncidents([alertA, alertB], confirmedWithB).map((event) => event.id), [1])
})
