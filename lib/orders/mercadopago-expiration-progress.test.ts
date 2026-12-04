import assert from "node:assert/strict"
import test from "node:test"

import {
  createMercadoPagoExpirationCursorMemory,
  expireAbandonedMercadoPagoOrders,
  runMercadoPagoExpirationScan,
} from "./mercadopago-expiration.ts"

const MERCADOPAGO_EXPIRATION_CURSOR_TABLE = "mercadopago_expiration_scan_cursor"

// Progreso garantizado del cron de vencimiento de Mercado Pago. Antes tomaba
// siempre los 50 vencidos más antiguos: si esos 50 seguían pendientes (pago
// aprobado sin confirmar, errores del proveedor), el 51 nunca se revisaba.
// La función REAL contra un PostgREST simulado que respeta filtros, orden,
// límite y el cursor por (vencimiento, id), y un Mercado Pago simulado.

const originalToken = process.env.MERCADOPAGO_ACCESS_TOKEN
const originalFetch = globalThis.fetch
const originalWarn = console.warn
const originalError = console.error

test.before(() => {
  process.env.MERCADOPAGO_ACCESS_TOKEN = "TEST-secret-token-never-logged"
  console.warn = () => undefined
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
const BASE_EXPIRES = Date.parse("2026-11-20T12:00:00.000Z")

interface Row {
  id: number
  created_at: string
  estado: string
  financial_status: string
  payment_status: string
  payment_method_id: string
  total: number
  external_amount_due: number
  credit_balance_used: number
  store_benefit_id: string | null
  mercadopago_reference: string
  mercadopago_reference_assigned_at: string | null
  mercadopago_checkout_fingerprint: string | null
  mercadopago_preference_expires_at: string
  andreani_creation_status: string | null
  andreani_envio_id: string | null
  payment_id: string | null
  payment_confirmed_at: string | null
}

function referenceFor(id: number) {
  return `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`
}

function makeOrders(count: number, options: { sameExpiry?: boolean; firstId?: number } = {}): Row[] {
  const firstId = options.firstId ?? 1001
  return Array.from({ length: count }, (_, index) => {
    const id = firstId + index
    return {
      id,
      created_at: "2026-11-19T12:00:00.000Z",
      estado: "pendiente",
      financial_status: "pending_payment",
      payment_status: "pending",
      payment_method_id: "mercadopago",
      total: 1000,
      external_amount_due: 1000,
      credit_balance_used: 0,
      store_benefit_id: null,
      mercadopago_reference: referenceFor(id),
      mercadopago_reference_assigned_at: null,
      mercadopago_checkout_fingerprint: null,
      // Con sameExpiry todos vencen en el mismo instante (desempate por id).
      mercadopago_preference_expires_at: new Date(BASE_EXPIRES + (options.sameExpiry ? 0 : index * 60_000)).toISOString(),
      andreani_creation_status: null,
      andreani_envio_id: null,
      payment_id: null,
      payment_confirmed_at: null,
    }
  })
}

type ProviderBehavior = "none" | "approved" | "error"

/** Mercado Pago: búsqueda por referencia, con paginación real. */
function stubMercadoPago(behaviorFor: (orderId: number) => ProviderBehavior, onSearch?: (orderId: number) => void) {
  const searchedOrders: number[] = []
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input))
    assert.equal(url.pathname, "/v1/payments/search")
    const reference = url.searchParams.get("external_reference") ?? ""
    const orderId = Number(reference.slice(-12))
    searchedOrders.push(orderId)
    onSearch?.(orderId)
    const behavior = behaviorFor(orderId)
    if (behavior === "error") return new Response("{}", { status: 503 })
    const results = behavior === "approved"
      ? [{ id: 900000000 + orderId, status: "approved", external_reference: reference, transaction_amount: 1000, currency_id: "ARS", date_created: "2026-11-20T12:30:00.000Z" }]
      : []
    return Response.json({ results, paging: { total: results.length } })
  }) as typeof fetch
  return searchedOrders
}

function timestampMicros(value: string) {
  return Date.parse(value) * 1000
}

function byExpiryThenId(left: Row, right: Row) {
  return timestampMicros(left.mercadopago_preference_expires_at) - timestampMicros(right.mercadopago_preference_expires_at) || left.id - right.id
}

/** PostgREST mínimo y estricto para lo que usa el cron. */
function createFakeAdmin(
  rows: Row[],
  options: { failUpdateFor?: Set<number>; failRpc?: () => boolean; failPageQuery?: () => boolean } = {},
) {
  const state = { cursor: null as Record<string, unknown> | null, cursorWrites: 0, pageQueries: 0, orderings: [] as string[][] }
  const audits: Array<Record<string, unknown>> = []
  const incidents = new Map<string, Record<string, unknown>>()

  function selectOrders() {
    const eqs: Array<[string, unknown]> = []
    const ltes: Array<[string, string]> = []
    let keyset: { expiresAt: string; id: number } | null = null
    const orders: string[] = []
    const chain = {
      eq(column: string, value: unknown) { eqs.push([column, value]); return chain },
      lte(column: string, value: string) { ltes.push([column, value]); return chain },
      or(raw: string) {
        const match = /^mercadopago_preference_expires_at\.gt\.("[^"]+"),and\(mercadopago_preference_expires_at\.eq\.("[^"]+"),id\.gt\.(\d+)\)$/.exec(raw)
        assert.ok(match, `filtro de cursor inesperado: ${raw}`)
        assert.equal(match[1], match[2])
        keyset = { expiresAt: JSON.parse(match[1]) as string, id: Number(match[3]) }
        return chain
      },
      order(column: string) { orders.push(column); return chain },
      async limit(count: number) {
        state.pageQueries += 1
        if (options.failPageQuery?.()) return { data: null, error: { code: "08006", message: "connection failure" } }
        state.orderings.push([...orders])
        const data = rows
          .filter((row) => eqs.every(([column, value]) => (row as unknown as Record<string, unknown>)[column] === value))
          .filter((row) => ltes.every(([column, value]) => Date.parse(String((row as unknown as Record<string, unknown>)[column])) <= Date.parse(value)))
          .filter((row) => {
            if (!keyset) return true
            const left = timestampMicros(row.mercadopago_preference_expires_at)
            const right = timestampMicros(keyset.expiresAt)
            return left > right || (left === right && row.id > keyset.id)
          })
          .sort(byExpiryThenId)
          .slice(0, count)
          .map((row) => ({ ...row }))
        return { data, error: null }
      },
    }
    return chain
  }

  function updateOrders(payload: Record<string, unknown>) {
    const eqs: Array<[string, unknown]> = []
    const builder = {
      eq(column: string, value: unknown) { eqs.push([column, value]); return builder },
      lte: () => builder,
      or: () => builder,
      select: () => ({
        async maybeSingle() {
          const id = eqs.find(([column]) => column === "id")?.[1] as number
          if (options.failUpdateFor?.has(id)) return { data: null, error: { code: "08006", message: "connection failure" } }
          const row = rows.find((candidate) => eqs.every(([column, value]) => (candidate as unknown as Record<string, unknown>)[column] === value))
          if (!row) return { data: null, error: null }
          Object.assign(row, payload)
          return { data: { id: row.id }, error: null }
        },
      }),
    }
    return builder
  }

  const admin = {
    from(table: string) {
      if (table === "ordenes") return { select: () => selectOrders(), update: (payload: Record<string, unknown>) => updateOrders(payload) }
      if (table === "order_audit_events") return { insert: async (payload: Record<string, unknown>) => { audits.push(payload); return { error: null } } }
      if (table === MERCADOPAGO_EXPIRATION_CURSOR_TABLE) {
        return {
          select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: state.cursor, error: null }) }) }),
          upsert: async (row: Record<string, unknown>) => { state.cursor = { ...row }; state.cursorWrites += 1; return { error: null } },
        }
      }
      throw new Error(`tabla inesperada: ${table}`)
    },
    async rpc(name: string, args: Record<string, unknown>) {
      if (name === "open_unconfirmed_payment_incidents") return { data: [], error: null }
      if (name === "recover_mercadopago_checkout_restitutions") return { data: [], error: null }
      if (name === "cancel_mercadopago_checkout_with_restitution") {
        // Baja + restitución + auditoría: una transacción en la base real
        // (lib/mercadopago/checkout-cancellation-restitution-db.test.mjs).
        const id = Number(args.p_order_id)
        if (options.failUpdateFor?.has(id)) return { data: null, error: { code: "08006", message: "connection failure" } }
        const row = rows.find((candidate) => candidate.id === id && candidate.estado === "pendiente" && candidate.financial_status === "pending_payment")
        if (row) {
          Object.assign(row, { estado: "cancelado", financial_status: "cancelled", payment_status: args.p_payment_status })
          audits.push({ order_id: id, action: args.p_audit_action, metadata: args.p_audit_metadata })
        }
        return { data: [{ cancelled: Boolean(row), credit_restored: 0, credit_movement_id: null, credit_deferred: false, benefit_restored: false }], error: null }
      }
      assert.equal(name, "record_mercadopago_unconfirmed_payment_incident")
      if (options.failRpc?.()) return { data: null, error: { code: "PGRST202", message: "function not found" } }
      const key = String(args.p_incident_key)
      if (incidents.has(key)) return { data: "duplicate", error: null }
      incidents.set(key, args.p_metadata as Record<string, unknown>)
      return { data: "recorded", error: null }
    },
  }
  return { admin: admin as never, state, audits, incidents }
}

const cancelledIds = (rows: Row[]) => rows.filter((row) => row.estado === "cancelado").map((row) => row.id)
const pendingIds = (rows: Row[]) => rows.filter((row) => row.estado === "pendiente").map((row) => row.id)

for (const count of [10, 50, 51, 130]) {
  test(`${count} pedidos abandonados: una corrida los vence a todos, sin repetir ni omitir`, async () => {
    const rows = makeOrders(count)
    const searched = stubMercadoPago(() => "none")
    const { admin } = createFakeAdmin(rows)
    assert.equal(await expireAbandonedMercadoPagoOrders(admin, NOW), count)
    assert.deepEqual(cancelledIds(rows), rows.map((row) => row.id))
    assert.equal(new Set(searched).size, searched.length, "cada pedido se consulta una sola vez")
  })
}

test("más de 200 pedidos: la corrida se acota y la siguiente continúa donde quedó", async () => {
  const rows = makeOrders(230)
  stubMercadoPago(() => "none")
  const { admin, state } = createFakeAdmin(rows)
  assert.equal(await expireAbandonedMercadoPagoOrders(admin, NOW), 200)
  assert.ok(state.pageQueries <= 6, `consultas acotadas: ${state.pageQueries}`)
  assert.equal(state.cursor?.last_order_id, 1200)
  assert.equal(await expireAbandonedMercadoPagoOrders(admin, NOW), 30)
  assert.equal(pendingIds(rows).length, 0)
})

test("los primeros 50 protegidos por pagos aprobados no impiden procesar el pedido 51", async () => {
  const rows = makeOrders(60)
  stubMercadoPago((orderId) => (orderId <= 1050 ? "approved" : "none"))
  const { admin, incidents } = createFakeAdmin(rows)
  assert.equal(await expireAbandonedMercadoPagoOrders(admin, NOW), 10)
  assert.equal(rows[50].id, 1051)
  assert.equal(rows[50].estado, "cancelado", "el pedido 51 se procesó")
  assert.deepEqual(pendingIds(rows), rows.slice(0, 50).map((row) => row.id), "los 50 protegidos siguen pendientes")
  assert.equal(incidents.size, 50, "y cada uno dejó su alerta")
})

test("con presupuesto chico: los 50 protegidos siguen pendientes y el 51 igual llega, entre corridas", async () => {
  const rows = makeOrders(60)
  stubMercadoPago((orderId) => (orderId <= 1050 ? "approved" : "none"))
  const { admin, incidents } = createFakeAdmin(rows)
  const runs: number[] = []
  for (let run = 0; run < 3; run += 1) runs.push(await expireAbandonedMercadoPagoOrders(admin, NOW, { maxOrdersPerRun: 20 }))
  assert.deepEqual(runs, [0, 0, 10], "1-20, 21-40 y 41-60: el 51 se procesa en la tercera corrida")
  assert.equal(rows[50].estado, "cancelado")
  // Cuarta corrida: vuelve a empezar desde el principio (los protegidos se revisan otra vez).
  assert.equal(await expireAbandonedMercadoPagoOrders(admin, NOW, { maxOrdersPerRun: 20 }), 0)
  assert.equal(incidents.size, 50, "sin alertas duplicadas")
})

test("los primeros 50 con error persistente del proveedor no frenan al 51", async () => {
  const rows = makeOrders(55)
  stubMercadoPago((orderId) => (orderId <= 1050 ? "error" : "none"))
  const { admin } = createFakeAdmin(rows)
  assert.equal(await expireAbandonedMercadoPagoOrders(admin, NOW), 5)
  assert.deepEqual(cancelledIds(rows), [1051, 1052, 1053, 1054, 1055])
})

test("vencimientos idénticos: el desempate por id recorre todos exactamente una vez por vuelta", async () => {
  const rows = makeOrders(120, { sameExpiry: true })
  const searched = stubMercadoPago(() => "approved")
  const { admin } = createFakeAdmin(rows)
  for (let run = 0; run < 4; run += 1) await expireAbandonedMercadoPagoOrders(admin, NOW, { maxOrdersPerRun: 30 })
  assert.deepEqual([...searched].sort((a, b) => a - b), rows.map((row) => row.id), "4 corridas x 30 = una vuelta completa, sin repetidos ni omitidos")
  await expireAbandonedMercadoPagoOrders(admin, NOW, { maxOrdersPerRun: 30 })
  assert.deepEqual(searched.slice(120), rows.slice(0, 30).map((row) => row.id), "la vuelta siguiente vuelve a empezar por el primero")
})

test("pedidos que cambian de estado durante el recorrido: no se saltea ningún otro", async () => {
  const rows = makeOrders(80)
  const byId = new Map(rows.map((row) => [row.id, row]))
  stubMercadoPago(
    (orderId) => (orderId % 10 === 0 ? "approved" : "none"),
    (orderId) => {
      // Mientras se revisa un pedido, otro proceso confirma o cancela pedidos posteriores.
      if (orderId === 1010) Object.assign(byId.get(1049)!, { estado: "pagado", financial_status: "payment_confirmed" })
      if (orderId === 1020) Object.assign(byId.get(1051)!, { estado: "cancelado", financial_status: "cancelled" })
    },
  )
  const { admin } = createFakeAdmin(rows)
  await expireAbandonedMercadoPagoOrders(admin, NOW)
  const expectedPending = rows.filter((row) => row.id % 10 === 0).map((row) => row.id)
  assert.deepEqual(pendingIds(rows), expectedPending, "sólo quedan pendientes los protegidos")
  assert.equal(byId.get(1049)!.estado, "pagado", "un pedido confirmado en el medio nunca se cancela")
})

test("interrupción: un error de base corta la corrida, pero la siguiente continúa después del pedido fallido", async () => {
  const rows = makeOrders(12)
  stubMercadoPago(() => "none")
  const failing = new Set([1005])
  const { admin, state } = createFakeAdmin(rows, { failUpdateFor: failing })
  await assert.rejects(expireAbandonedMercadoPagoOrders(admin, NOW))
  assert.deepEqual(cancelledIds(rows), [1001, 1002, 1003, 1004])
  assert.equal(state.cursor?.last_order_id, 1005, "el cursor quedó después del pedido que falló")
  assert.equal(await expireAbandonedMercadoPagoOrders(admin, NOW), 7, "1006-1012")
  assert.deepEqual(pendingIds(rows), [1005])
  failing.clear()
  assert.equal(await expireAbandonedMercadoPagoOrders(admin, NOW), 1, "la vuelta siguiente reintenta el fallido")
  assert.deepEqual(pendingIds(rows), [])
})

test("un error persistente en el mismo pedido nunca lo vuelve a bloquear todo", async () => {
  const rows = makeOrders(6)
  stubMercadoPago(() => "none")
  const { admin } = createFakeAdmin(rows, { failUpdateFor: new Set([1001]) })
  await assert.rejects(expireAbandonedMercadoPagoOrders(admin, NOW))
  assert.equal(await expireAbandonedMercadoPagoOrders(admin, NOW), 5)
  assert.deepEqual(pendingIds(rows), [1001])
})

test("presupuesto de tiempo: no empieza pedidos nuevos y la próxima corrida continúa", async () => {
  const rows = makeOrders(10)
  stubMercadoPago(() => "none")
  const { admin } = createFakeAdmin(rows)
  let fakeNow = 0
  const clock = () => { fakeNow += 25_000; return fakeNow }
  // Arranque + un tick de 25 s por pedido: con el presupuesto por defecto
  // (60 s) entran 2 pedidos por corrida; con 90 s, 3.
  assert.equal(await expireAbandonedMercadoPagoOrders(admin, NOW, { clock }), 2)
  fakeNow = 0
  assert.equal(await expireAbandonedMercadoPagoOrders(admin, NOW, { clock, timeBudgetMs: 90_000 }), 3)
  assert.deepEqual(cancelledIds(rows), [1001, 1002, 1003, 1004, 1005])
})

test("sin bucles infinitos: 500 pedidos protegidos siempre terminan con consultas acotadas", async () => {
  const rows = makeOrders(500)
  stubMercadoPago(() => "approved")
  const { admin, state } = createFakeAdmin(rows)
  for (let run = 0; run < 4; run += 1) {
    const before = state.pageQueries
    assert.equal(await expireAbandonedMercadoPagoOrders(admin, NOW), 0)
    assert.ok(state.pageQueries - before <= 6, `corrida ${run}: ${state.pageQueries - before} consultas`)
  }
})

test("sin pedidos vencidos: una consulta y ninguna escritura del cursor", async () => {
  const { admin, state } = createFakeAdmin([])
  stubMercadoPago(() => "none")
  assert.equal(await expireAbandonedMercadoPagoOrders(admin, NOW), 0)
  assert.equal(state.pageQueries, 1)
  assert.equal(state.cursorWrites, 0)
})

test("si el cursor no está disponible (migración pendiente) recorre desde el principio como antes", async () => {
  const rows = makeOrders(3)
  stubMercadoPago(() => "none")
  const { admin } = createFakeAdmin(rows)
  const withoutCursor = {
    from(table: string) {
      if (table === MERCADOPAGO_EXPIRATION_CURSOR_TABLE) throw new Error("relation does not exist")
      return (admin as unknown as { from: (name: string) => unknown }).from(table)
    },
    rpc: (admin as unknown as { rpc: unknown }).rpc,
  }
  assert.equal(await expireAbandonedMercadoPagoOrders(withoutCursor as never, NOW, { cursorMemory: createMercadoPagoExpirationCursorMemory() }), 3)
})

test("orden determinista: cada página se pide por vencimiento y, a igual vencimiento, por id", async () => {
  const rows = makeOrders(120, { sameExpiry: true })
  stubMercadoPago(() => "approved")
  const { admin, state } = createFakeAdmin(rows)
  await expireAbandonedMercadoPagoOrders(admin, NOW)
  assert.ok(state.orderings.length > 1)
  for (const ordering of state.orderings) assert.deepEqual(ordering, ["mercadopago_preference_expires_at", "id"])
})

test("orden del recorrido: compara microsegundos y desempata por id", async () => {
  const { compareExpirationScanKeys } = await import("./mercadopago-expiration.ts")
  const key = (expiresAt: string, orderId: number) => ({ expiresAt, orderId })
  assert.equal(compareExpirationScanKeys(key("2026-11-20T12:00:00.000001+00:00", 1), key("2026-11-20T12:00:00+00:00", 9)), 1)
  assert.equal(compareExpirationScanKeys(key("2026-11-20T12:00:00.5+00:00", 1), key("2026-11-20T12:00:00.500000+00:00", 2)), -1)
  assert.equal(compareExpirationScanKeys(key("2026-11-20T12:00:00Z", 5), key("2026-11-20T12:00:00.000Z", 5)), 0)
})

// ─────────────────────────────────────────────────────────────
// P1 (Codex): estado explícito de la corrida. Una conciliación con
// verificaciones incompletas nunca se informa como completa.
// ─────────────────────────────────────────────────────────────

const scan = (admin: never, options: Parameters<typeof runMercadoPagoExpirationScan>[2] = {}) =>
  runMercadoPagoExpirationScan(admin, NOW, { cursorMemory: createMercadoPagoExpirationCursorMemory(), ...options })

test("estado: corrida completa sin errores", async () => {
  const rows = makeOrders(5)
  stubMercadoPago((orderId) => (orderId === 1003 ? "approved" : "none"))
  const { admin, incidents } = createFakeAdmin(rows)
  const report = await scan(admin)
  assert.equal(report.status, "complete")
  assert.equal(report.stopReason, "end_of_scan")
  assert.equal(report.pendingProcessing, false)
  assert.deepEqual(
    { expired: report.expired, examined: report.examined, protectedOrders: report.protectedOrders, incidentsRecorded: report.incidentsRecorded },
    { expired: 4, examined: 5, protectedOrders: 1, incidentsRecorded: 1 },
  )
  assert.equal(incidents.size, 1)
  assert.equal(report.progressPersisted, true)
})

test("estado: cero pedidos pendientes es una corrida completa", async () => {
  stubMercadoPago(() => "none")
  const report = await scan(createFakeAdmin([]).admin)
  assert.equal(report.status, "complete")
  assert.equal(report.examined, 0)
  assert.equal(report.pendingProcessing, false)
})

test("estado: una o varias búsquedas incompletas -> degradada, sin cancelar esos pedidos", async () => {
  for (const failing of [[1002], [1001, 1003, 1004]]) {
    const rows = makeOrders(5)
    stubMercadoPago((orderId) => (failing.includes(orderId) ? "error" : "none"))
    const report = await scan(createFakeAdmin(rows).admin)
    assert.equal(report.status, "degraded", failing.join(","))
    assert.equal(report.incompletePaymentSearches, failing.length)
    assert.equal(report.expired, 5 - failing.length, "procesamiento mixto: los verificables se procesan")
    assert.deepEqual(pendingIds(rows), failing)
  }
})

test("estado: falla al registrar la alerta de un pago aprobado -> degradada (y el pedido sigue protegido)", async () => {
  const rows = makeOrders(3)
  stubMercadoPago((orderId) => (orderId === 1002 ? "approved" : "none"))
  const report = await scan(createFakeAdmin(rows, { failRpc: () => true }).admin)
  assert.equal(report.status, "degraded")
  assert.equal(report.incidentFailures, 1)
  assert.equal(report.incidentsRecorded, 0)
  assert.deepEqual(pendingIds(rows), [1002])
})

test("estado: error de persistencia al cancelar -> fallida e interrumpida", async () => {
  const rows = makeOrders(4)
  stubMercadoPago(() => "none")
  const report = await scan(createFakeAdmin(rows, { failUpdateFor: new Set([1002]) }).admin)
  assert.equal(report.status, "failed")
  assert.equal(report.stopReason, "order_persistence_error")
  assert.equal(report.orderErrors, 1)
  assert.equal(report.pendingProcessing, true)
  assert.deepEqual(cancelledIds(rows), [1001])
})

test("estado: error de base al listar pedidos (ejecución interrumpida) -> fallida, sin lanzar", async () => {
  const rows = makeOrders(4)
  stubMercadoPago(() => "none")
  let queries = 0
  const report = await scan(createFakeAdmin(rows, { failPageQuery: () => ++queries > 0 }).admin)
  assert.equal(report.status, "failed")
  assert.equal(report.stopReason, "order_query_error")
  assert.equal(report.examined, 0)
})

test("estado: error del cursor -> fallida aunque todo lo examinado se haya verificado", async () => {
  const rows = makeOrders(2)
  stubMercadoPago(() => "none")
  const { admin } = createFakeAdmin(rows)
  const broken = {
    from(table: string) {
      if (table === MERCADOPAGO_EXPIRATION_CURSOR_TABLE) {
        return {
          select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: { code: "42P01", message: "missing" } }) }) }),
          upsert: async () => ({ error: { code: "42P01", message: "missing" } }),
        }
      }
      return (admin as unknown as { from: (name: string) => unknown }).from(table)
    },
    rpc: (admin as unknown as { rpc: unknown }).rpc,
  }
  const report = await scan(broken as never)
  assert.equal(report.status, "failed")
  assert.equal(report.progressPersisted, false)
  assert.equal(report.expired, 2)
})

test("estado: límite de procesamiento alcanzado -> parcial con trabajo pendiente, y la siguiente continúa", async () => {
  const rows = makeOrders(7)
  stubMercadoPago(() => "none")
  const { admin } = createFakeAdmin(rows)
  const memory = createMercadoPagoExpirationCursorMemory()
  const first = await runMercadoPagoExpirationScan(admin, NOW, { maxOrdersPerRun: 3, cursorMemory: memory })
  assert.equal(first.status, "partial")
  assert.equal(first.stopReason, "max_orders")
  assert.equal(first.pendingProcessing, true)
  const second = await runMercadoPagoExpirationScan(admin, NOW, { maxOrdersPerRun: 3, cursorMemory: memory })
  const third = await runMercadoPagoExpirationScan(admin, NOW, { maxOrdersPerRun: 3, cursorMemory: memory })
  assert.equal(first.expired + second.expired + third.expired, 7)
  assert.equal(third.status, "complete")
})

test("reintento y recuperación del proveedor: el pedido sin verificar vuelve a examinarse y se procesa", async () => {
  const rows = makeOrders(3)
  let providerDown = true
  stubMercadoPago((orderId) => (orderId === 1002 && providerDown ? "error" : "none"))
  const { admin } = createFakeAdmin(rows)
  const memory = createMercadoPagoExpirationCursorMemory()
  const degraded = await runMercadoPagoExpirationScan(admin, NOW, { cursorMemory: memory })
  assert.equal(degraded.status, "degraded")
  assert.deepEqual(pendingIds(rows), [1002])
  providerDown = false
  const recovered = await runMercadoPagoExpirationScan(admin, NOW, { cursorMemory: memory })
  assert.equal(recovered.status, "complete")
  assert.equal(recovered.expired, 1)
  assert.deepEqual(pendingIds(rows), [], "el pedido que falló no quedó excluido del recorrido")
})
