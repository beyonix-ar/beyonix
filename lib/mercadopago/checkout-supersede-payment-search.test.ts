import assert from "node:assert/strict"
import test from "node:test"

import {
  createMercadoPagoSupersedeDependencies,
  supersedeStaleMercadoPagoOrder,
  type SupersedableMercadoPagoOrder,
} from "./checkout-supersede.ts"
import { findMercadoPagoPaymentByExternalReference } from "./customer-credit-topups.ts"

// P0 (auditoría Codex): el reemplazo de checkout consultaba sólo los 10 pagos
// más recientes y tomaba un HTTP 200 sin `results` como "sin pagos". Un pago
// aprobado en una página posterior, o una respuesta inválida, permitían
// cancelar un pedido pagado. Estos tests usan la dependencia REAL
// (createMercadoPagoSupersedeDependencies().findPayments) contra una búsqueda
// de Mercado Pago simulada con paginación real (limit/offset/paging.total).

const REFERENCE = "6f3a0a39-7bd8-4c7b-9a43-1f8f2f1d2c10"
const NOW = new Date("2026-12-01T15:00:00.000Z")
const originalFetch = globalThis.fetch
const originalToken = process.env.MERCADOPAGO_ACCESS_TOKEN
const originalError = console.error
const originalWarn = console.warn

test.before(() => {
  process.env.MERCADOPAGO_ACCESS_TOKEN = "TEST-secret-token-never-logged"
  console.error = () => undefined
  console.warn = () => undefined
})
test.after(() => {
  globalThis.fetch = originalFetch
  if (originalToken === undefined) delete process.env.MERCADOPAGO_ACCESS_TOKEN
  else process.env.MERCADOPAGO_ACCESS_TOKEN = originalToken
  console.error = originalError
  console.warn = originalWarn
})

function order(overrides: Partial<SupersedableMercadoPagoOrder> = {}): SupersedableMercadoPagoOrder {
  return {
    id: 41,
    created_at: "2026-12-01T14:00:00.000Z",
    estado: "pendiente",
    financial_status: "pending_payment",
    payment_status: "preference_created",
    payment_method_id: "mercadopago",
    total: 25_000,
    external_amount_due: 25_000,
    mercadopago_reference: REFERENCE,
    mercadopago_reference_assigned_at: null,
    mercadopago_checkout_fingerprint: null,
    mercadopago_preference_id: "pref-41",
    mercadopago_init_point: "https://mercadopago.example/checkout/41",
    mercadopago_preference_expires_at: "2026-12-01T14:30:00.000Z",
    mercadopago_preference_claimed_at: null,
    pricing_snapshot: { economicFingerprint: "checkout-economics:v2:old" },
    ...overrides,
  }
}

interface Payment {
  id: number
  status: string
  external_reference: string
  transaction_amount: number
  currency_id: string
  date_created: string
}

/** Pagos del más nuevo al más viejo (como los devuelve sort=date_created desc). */
function payments(statuses: string[]): Payment[] {
  const start = Date.parse("2026-12-01T14:59:00.000Z")
  return statuses.map((status, index) => ({
    id: 185_000_000_000 + index,
    status,
    external_reference: `order:${REFERENCE}`,
    transaction_amount: 25_000,
    currency_id: "ARS",
    date_created: new Date(start - index * 1_000).toISOString(),
  }))
}

const rejected = (count: number) => Array.from({ length: count }, () => "rejected")

type PageOverride = (offset: number, limit: number) => Response | Error | undefined

/** Búsqueda de Mercado Pago con paginación real. `override` reemplaza páginas puntuales. */
function stubSearch(list: Payment[], override?: PageOverride) {
  const offsets: number[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    assert.equal(url.pathname, "/v1/payments/search", "sólo búsquedas (lectura) a Mercado Pago")
    assert.ok(!init?.method || init.method === "GET")
    const limit = Number(url.searchParams.get("limit"))
    const offset = Number(url.searchParams.get("offset") ?? 0)
    offsets.push(offset)
    const replaced = override?.(offset, limit)
    if (replaced instanceof Error) throw replaced
    if (replaced) return replaced
    return Response.json({ results: list.slice(offset, offset + limit), paging: { total: list.length, limit, offset } })
  }) as typeof fetch
  return offsets
}

function fakeAdmin(openIncidents: () => { data: unknown; error: unknown } = () => ({ data: [], error: null })) {
  const updates: Record<string, unknown>[] = []
  const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = []
  const chain: Record<string, unknown> = {}
  for (const method of ["eq", "in", "is", "or", "insert", "select", "neq", "lt", "lte"]) chain[method] = () => chain
  chain.update = (values: Record<string, unknown>) => {
    updates.push(values)
    return chain
  }
  chain.maybeSingle = () => Promise.resolve({ data: { id: 41 }, error: null })
  chain.then = (resolve: (value: unknown) => unknown) => resolve({ data: null, error: null })
  const client = {
    from: () => chain,
    rpc: async (name: string, args: Record<string, unknown>) => {
      rpcCalls.push({ name, args })
      if (name === "open_unconfirmed_payment_incidents") return openIncidents()
      if (name === "cancel_mercadopago_checkout_with_restitution") {
        // Baja + restitución transaccional (verificada con PostgreSQL real en
        // checkout-cancellation-restitution-db.test.mjs).
        updates.push({ estado: "cancelado", payment_status: args.p_payment_status })
        return { data: [{ cancelled: true, credit_restored: 0, credit_movement_id: null, credit_deferred: false, benefit_restored: false }], error: null }
      }
      return { data: "recorded", error: null }
    },
  }
  return { client: client as never, updates, rpcCalls }
}

async function supersede(
  list: Payment[],
  override?: PageOverride,
  target = order(),
  openIncidents?: () => { data: unknown; error: unknown },
) {
  const offsets = stubSearch(list, override)
  const admin = fakeAdmin(openIncidents)
  const result = await supersedeStaleMercadoPagoOrder(admin.client, target, {
    dependencies: { ...createMercadoPagoSupersedeDependencies(), expirePreference: async () => {} },
    currentEconomicFingerprint: "checkout-economics:v2:new",
    now: NOW,
  })
  const cancelled = admin.updates.some((values) => values.estado === "cancelado")
  return { result, cancelled, offsets, rpcCalls: admin.rpcCalls }
}

test("aprobado en la primera página: ya pagada, nunca se cancela", async () => {
  const run = await supersede(payments(["rejected", "approved", "rejected"]))
  assert.equal(run.result, "already_paid")
  assert.equal(run.cancelled, false)
})

test("diez rechazados seguidos de un aprobado (fuera del viejo límite de 10): ya pagada", async () => {
  const run = await supersede(payments([...rejected(10), "approved"]))
  assert.equal(run.result, "already_paid")
  assert.equal(run.cancelled, false)
})

test("aprobado en la segunda y en la tercera página: ya pagada", async () => {
  for (const index of [60, 120]) {
    const statuses = rejected(130)
    statuses[index] = "approved"
    const run = await supersede(payments(statuses))
    assert.equal(run.result, "already_paid", `aprobado en la posición ${index}`)
    assert.equal(run.cancelled, false)
    assert.ok(run.offsets.length >= 2, "se recorrió más de una página")
  }
})

test("más de diez intentos, todos rechazados y búsqueda completa: se puede reemplazar", async () => {
  const run = await supersede(payments(rejected(75)))
  assert.equal(run.result, "superseded")
  assert.equal(run.cancelled, true)
  assert.deepEqual(run.offsets, [0, 50])
})

test("búsqueda completa sin pagos: se puede reemplazar", async () => {
  const run = await supersede([])
  assert.equal(run.result, "superseded")
  assert.equal(run.cancelled, true)
})

test("pago pendiente o en proceso (aunque haya rechazados más nuevos): en proceso, nunca se cancela", async () => {
  for (const statuses of [["pending"], ["rejected", "in_process"], [...rejected(12), "authorized"], ["cancelled", "in_mediation"]]) {
    const run = await supersede(payments(statuses))
    assert.equal(run.result, "payment_in_process", statuses.join(","))
    assert.equal(run.cancelled, false)
  }
})

test("HTTP 200 sin results, results null, de tipo incorrecto o con pagos inválidos: nunca se interpreta como 'sin pagos'", async () => {
  const bodies: unknown[] = [
    {},
    { results: null, paging: { total: 0 } },
    { results: "[]", paging: { total: 0 } },
    { results: [{ status: "rejected" }], paging: { total: 1 } },
    { results: [], paging: { total: "0" } },
    { results: [] },
    [],
  ]
  for (const body of bodies) {
    const run = await supersede([], () => Response.json(body))
    assert.equal(run.result, "busy", JSON.stringify(body))
    assert.equal(run.cancelled, false)
  }
})

test("error HTTP, timeout o JSON roto en una página posterior: no se cancela", async () => {
  const failures: Array<Response | Error> = [
    new Response("{}", { status: 500 }),
    new Response("{}", { status: 429 }),
    new DOMException("The operation timed out.", "TimeoutError"),
    new TypeError("fetch failed"),
    new Response("no-json", { status: 200 }),
  ]
  for (const failure of failures) {
    const run = await supersede(payments(rejected(120)), (offset) => (offset === 50 ? failure : undefined))
    assert.equal(run.result, "busy", String(failure))
    assert.equal(run.cancelled, false)
  }
})

test("aprobado detectado antes de un fallo posterior: la evidencia se conserva (ya pagada)", async () => {
  const statuses = rejected(120)
  statuses[3] = "approved"
  const run = await supersede(payments(statuses), (offset) =>
    offset === 50 ? new DOMException("The operation timed out.", "TimeoutError") : undefined,
  )
  assert.equal(run.result, "already_paid")
  assert.equal(run.cancelled, false)
})

test("paginación inválida, página vacía inesperada y resultados duplicados: no se cancela", async () => {
  const list = payments(rejected(80))
  const scenarios: PageOverride[] = [
    // total cambia entre páginas
    (offset, limit) => (offset === 50 ? Response.json({ results: list.slice(50, 80), paging: { total: 81, limit, offset } }) : undefined),
    // página vacía aunque el total dice que faltan 30
    (offset, limit) => (offset === 50 ? Response.json({ results: [], paging: { total: 80, limit, offset } }) : undefined),
    // la segunda página repite pagos de la primera
    (offset, limit) => (offset === 50 ? Response.json({ results: list.slice(20, 50), paging: { total: 80, limit, offset } }) : undefined),
    // offset informado distinto del pedido
    (offset, limit) => (offset === 50 ? Response.json({ results: list.slice(50, 80), paging: { total: 80, limit, offset: 0 } }) : undefined),
    // total negativo
    () => Response.json({ results: [], paging: { total: -1 } }),
  ]
  for (const [index, scenario] of scenarios.entries()) {
    const run = await supersede(list, scenario)
    assert.equal(run.result, "busy", `escenario ${index}`)
    assert.equal(run.cancelled, false)
  }
})

test("límite defensivo de paginación alcanzado: incompleta, no se cancela", async () => {
  const run = await supersede(payments(rejected(260)))
  assert.equal(run.result, "busy")
  assert.equal(run.cancelled, false)
  assert.deepEqual(run.offsets, [0, 50, 100, 150], "nunca más de 4 páginas")
})

test("pago aprobado encontrado al reemplazar: deja una alerta durable e idempotente por pago", async () => {
  const run = await supersede(payments(["rejected", "approved"]))
  assert.equal(run.result, "already_paid")
  const alerts = run.rpcCalls.filter((call) => call.name === "record_mercadopago_unconfirmed_payment_incident")
  assert.equal(alerts.length, 1)
  assert.equal(alerts[0].args.p_incident_key, `mp_approved_unconfirmed:41:${185_000_000_001}`)
  assert.equal((alerts[0].args.p_metadata as { detectedBy?: string }).detectedBy, "mercadopago_checkout_supersede")
})

test("cargas de saldo: una búsqueda incompleta nunca equivale a 'sin pago' (abandono/conciliación)", async () => {
  const topupReference = "credit-topup:0b1f7c1e-6b0d-4d55-9f43-8f0d3c0f9a11"
  const topupPayments = (statuses: string[]) =>
    statuses.map((status, index) => ({
      id: 186_000_000_000 + index,
      status,
      external_reference: topupReference,
      transaction_amount: 5_000,
      currency_id: "ARS",
      date_created: new Date(Date.parse("2026-12-01T14:00:00.000Z") - index * 1_000).toISOString(),
    }))

  stubSearch([], () => Response.json({}))
  await assert.rejects(findMercadoPagoPaymentByExternalReference(topupReference))

  const late = topupPayments([...rejected(10), "approved"])
  stubSearch(late)
  assert.equal((await findMercadoPagoPaymentByExternalReference(topupReference))?.status, "approved")

  const partial = topupPayments([...rejected(2), "approved", ...rejected(100)])
  stubSearch(partial, (offset) => (offset === 50 ? new Response("{}", { status: 503 }) : undefined))
  assert.equal((await findMercadoPagoPaymentByExternalReference(topupReference))?.status, "approved", "evidencia parcial de aprobado se conserva")

  stubSearch(topupPayments(rejected(60)), (offset) => (offset === 50 ? new Response("{}", { status: 503 }) : undefined))
  await assert.rejects(findMercadoPagoPaymentByExternalReference(topupReference))

  stubSearch([])
  assert.equal(await findMercadoPagoPaymentByExternalReference(topupReference), null, "completa y vacía: sin pago")
})

// P1 (Codex): resultados sin external_reference verificable.
const MISSING_REFERENCE_VALUES: unknown[] = [undefined, null, "", "  ", ` order:${REFERENCE}`, 42, "order:no-es-uuid", "basura", `ORDER:${REFERENCE.toUpperCase()}`]

function withReference(item: Payment, external_reference: unknown) {
  const copy: Record<string, unknown> = { ...item, external_reference }
  if (external_reference === undefined) delete copy.external_reference
  return copy as unknown as Payment
}

test("P1 Codex: la búsqueda no queda 'completa y vacía' con un aprobado sin external_reference", async () => {
  stubSearch([], () => Response.json({ paging: { total: 1 }, results: [{ id: 123456, status: "approved" }] }))
  const search = await createMercadoPagoSupersedeDependencies().findPayments(order(), NOW)
  assert.deepEqual(search, { complete: false, reason: "invalid_response", payments: [] })
})

test("referencia ausente, nula, vacía o inválida (aprobado o rechazado): nunca se reemplaza", async () => {
  for (const value of MISSING_REFERENCE_VALUES) {
    for (const status of ["approved", "rejected"]) {
      const list = payments(["rejected", status])
      list[1] = withReference(list[1], value)
      const run = await supersede(list)
      assert.equal(run.result, "busy", `${String(value)} / ${status}`)
      assert.equal(run.cancelled, false)
    }
  }
})

test("resultado sin referencia en una página posterior: nunca se reemplaza", async () => {
  const list = payments(rejected(90))
  list[70] = withReference(list[70], undefined)
  const run = await supersede(list)
  assert.equal(run.result, "busy")
  assert.equal(run.cancelled, false)
  assert.deepEqual(run.offsets, [0, 50])
})

test("aprobado válido junto a un resultado inválido: la evidencia se conserva (ya pagada) y el inválido no se asocia", async () => {
  const list = payments(["approved", "approved"])
  list[1] = withReference(list[1], null)
  const search = await (async () => {
    stubSearch(list)
    return createMercadoPagoSupersedeDependencies().findPayments(order(), NOW)
  })()
  assert.equal(search.complete, false)
  assert.deepEqual(search.payments.map((item) => item.id), [list[0].id])
  const run = await supersede(list)
  assert.equal(run.result, "already_paid")
  assert.equal(run.cancelled, false)
  const alerts = run.rpcCalls.filter((call) => call.name === "record_mercadopago_unconfirmed_payment_incident")
  assert.deepEqual(alerts.map((call) => call.args.p_incident_key), [`mp_approved_unconfirmed:41:${list[0].id}`])
})

test("aprobado de otra referencia bien formada: no se asocia; búsqueda completa permite reemplazar", async () => {
  const list = payments(["rejected", "approved"])
  list[1] = withReference(list[1], "order:9595cf00-fa76-431c-bddb-650668c67f21")
  stubSearch(list)
  const search = await createMercadoPagoSupersedeDependencies().findPayments(order(), NOW)
  assert.deepEqual(search, { complete: true, payments: [list[0]] })
  const run = await supersede(list)
  assert.equal(run.result, "superseded")
})

test("cargas de saldo: un resultado sin referencia nunca equivale a 'sin pago'; otra referencia se ignora", async () => {
  const topupReference = "credit-topup:0b1f7c1e-6b0d-4d55-9f43-8f0d3c0f9a11"
  const base = { status: "rejected", transaction_amount: 5_000, currency_id: "ARS", date_created: "2026-12-01T14:00:00.000Z" }
  stubSearch([], () => Response.json({ paging: { total: 1 }, results: [{ id: 123456, status: "approved" }] }))
  await assert.rejects(findMercadoPagoPaymentByExternalReference(topupReference))

  stubSearch([
    { ...base, id: 1, status: "approved", external_reference: topupReference },
    { ...base, id: 2, external_reference: "" },
  ])
  assert.equal((await findMercadoPagoPaymentByExternalReference(topupReference))?.id, 1, "el aprobado válido se conserva")

  stubSearch([{ ...base, id: 3, status: "approved", external_reference: "credit-topup:otra" }])
  assert.equal(await findMercadoPagoPaymentByExternalReference(topupReference), null, "pago de otra carga: no se asocia")
})

// P1 n.º 2: horizonte de doce meses y evidencia local antes de dar de baja.
// NOW = 2026-12-01T15:00Z -> ventana segura desde 2025-12-08T15:00Z.

test("reemplazo: pedido fuera del horizonte de búsqueda con resultado vacío -> busy, nunca se cancela", async () => {
  for (const created_at of ["2025-06-01T10:00:00.000Z", "2025-12-08T14:59:59.999Z", null]) {
    const run = await supersede([], undefined, order({ created_at }))
    assert.equal(run.result, "busy", String(created_at))
    assert.equal(run.cancelled, false)
  }
  const edge = await supersede([], undefined, order({ created_at: "2025-12-08T15:00:00.000Z" }))
  assert.equal(edge.result, "superseded", "límite exacto: dentro de la ventana")
})

test("reemplazo: alerta local abierta de pago aprobado con búsqueda vacía -> ya pagada, nunca se cancela", async () => {
  const run = await supersede([], undefined, order(), () => ({ data: [{ audit_event_id: 1, order_id: 41, created_at: "2026-12-01T14:40:00Z" }], error: null }))
  assert.equal(run.result, "already_paid")
  assert.equal(run.cancelled, false)
  const query = run.rpcCalls.find((call) => call.name === "open_unconfirmed_payment_incidents")
  assert.deepEqual(query?.args, { p_order_id: 41 })
})

test("reemplazo: error al consultar la evidencia local -> busy, nunca se cancela", async () => {
  for (const failure of [() => ({ data: null, error: { message: "timeout" } }), () => ({ data: {}, error: null })]) {
    const run = await supersede(payments(["rejected"]), undefined, order(), failure)
    assert.equal(run.result, "busy")
    assert.equal(run.cancelled, false)
  }
})

test("reemplazo: sin alertas abiertas (o ya resueltas) y búsqueda completa reciente -> se reemplaza", async () => {
  const run = await supersede(payments(["rejected"]), undefined, order(), () => ({ data: [], error: null }))
  assert.equal(run.result, "superseded")
  assert.equal(run.cancelled, true)
})

// P1 n.º 1 (Codex, residual): una fila malformada no descarta la página
// entera. Búsqueda incompleta (nunca se reemplaza), pero los aprobados
// válidos y propios se conservan como evidencia y alertan.

test("P1 residual: fila sin id o sin status seguida de un aprobado válido -> evidencia conservada, ya pagada", async () => {
  const malformed: Array<Record<string, unknown>> = [
    { status: "approved", external_reference: `order:${REFERENCE}` },
    { id: null, status: "approved", external_reference: `order:${REFERENCE}` },
    { id: "12a", status: "approved", external_reference: `order:${REFERENCE}` },
    { id: 777, external_reference: `order:${REFERENCE}` },
    { id: 778, status: "", external_reference: `order:${REFERENCE}` },
  ]
  for (const row of malformed) {
    const [valid] = payments(["approved"])
    const list = [row as unknown as Payment, valid]
    stubSearch(list)
    const search = await createMercadoPagoSupersedeDependencies().findPayments(order(), NOW)
    assert.deepEqual(search, { complete: false, reason: "invalid_response", payments: [valid] }, JSON.stringify(row))
    const run = await supersede(list)
    assert.equal(run.result, "already_paid", JSON.stringify(row))
    assert.equal(run.cancelled, false)
    const alerts = run.rpcCalls.filter((call) => call.name === "record_mercadopago_unconfirmed_payment_incident")
    assert.deepEqual(alerts.map((call) => call.args.p_incident_key), [`mp_approved_unconfirmed:41:${valid.id}`])
    assert.equal(run.rpcCalls.some((call) => call.name === "cancel_mercadopago_checkout_with_restitution"), false)
  }
})

test("P1 residual: aprobado válido seguido de una fila inválida -> ya pagada", async () => {
  const [valid] = payments(["approved"])
  for (const invalid of [null, 5, "x", { id: 9 }]) {
    const list = [valid, invalid as unknown as Payment]
    stubSearch(list)
    const search = await createMercadoPagoSupersedeDependencies().findPayments(order(), NOW)
    assert.deepEqual(search, { complete: false, reason: "invalid_response", payments: [valid] }, JSON.stringify(invalid))
    const run = await supersede(list)
    assert.equal(run.result, "already_paid")
    assert.equal(run.cancelled, false)
  }
})

test("P1 residual: varias filas inválidas y válidas en varias páginas -> todos los aprobados propios", async () => {
  const list = payments([...rejected(60)])
  list[1] = { id: undefined, status: "approved" } as unknown as Payment
  list[2] = { ...list[2], status: "approved" }
  list[30] = { ...list[30], status: "approved", external_reference: "order:9595cf00-fa76-431c-bddb-650668c67f21" }
  list[51] = { id: 1, status: null } as unknown as Payment
  list[55] = { ...list[55], status: "approved" }
  const offsets = stubSearch(list)
  const search = await createMercadoPagoSupersedeDependencies().findPayments(order(), NOW)
  assert.equal(search.complete, false)
  assert.equal(search.complete ? null : search.reason, "invalid_response")
  assert.deepEqual(search.payments.filter((item) => item.status === "approved").map((item) => item.id).sort(), [list[2].id, list[55].id].sort())
  assert.equal(search.payments.some((item) => item.id === list[30].id), false, "el aprobado ajeno no se asocia")
  assert.deepEqual(offsets, [0, 50])
  const run = await supersede(list)
  assert.equal(run.result, "already_paid")
  assert.equal(run.cancelled, false)
})

test("P1 residual: fila inválida + aprobado de otra referencia -> no se asocia y nunca se reemplaza", async () => {
  const list = payments(["approved"])
  list[0] = withReference(list[0], "order:9595cf00-fa76-431c-bddb-650668c67f21")
  const rows = [{ status: "approved" } as unknown as Payment, ...list]
  stubSearch(rows)
  const search = await createMercadoPagoSupersedeDependencies().findPayments(order(), NOW)
  assert.deepEqual(search, { complete: false, reason: "invalid_response", payments: [] })
  const run = await supersede(rows)
  assert.equal(run.result, "busy")
  assert.equal(run.cancelled, false)
})

test("P1 residual (cargas): fila inválida + aprobado válido -> el aprobado se conserva; sin aprobado, nunca 'sin pago'", async () => {
  const topupReference = "credit-topup:0b1f7c1e-6b0d-4d55-9f43-8f0d3c0f9a11"
  const base = { transaction_amount: 5_000, currency_id: "ARS", date_created: "2026-12-01T14:00:00.000Z", external_reference: topupReference }
  stubSearch([{ status: "approved" } as unknown as Payment, { ...base, id: 21, status: "approved" }])
  assert.equal((await findMercadoPagoPaymentByExternalReference(topupReference))?.id, 21)
  stubSearch([{ ...base, id: 22, status: "approved" }, { id: 23 } as unknown as Payment])
  assert.equal((await findMercadoPagoPaymentByExternalReference(topupReference))?.id, 22)
  stubSearch([{ ...base, id: 24, status: "rejected" }, { id: 25, status: "" } as unknown as Payment])
  await assert.rejects(findMercadoPagoPaymentByExternalReference(topupReference), /incompleta \(invalid_response\)/)
  stubSearch([{ id: 26 } as unknown as Payment, { ...base, id: 27, status: "approved", external_reference: "credit-topup:otra" }])
  await assert.rejects(findMercadoPagoPaymentByExternalReference(topupReference), /incompleta/, "el aprobado ajeno no se asocia")
})
