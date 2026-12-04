import assert from "node:assert/strict"
import test from "node:test"

import {
  createMercadoPagoExpirationCursorMemory,
  runMercadoPagoExpirationScan,
} from "./mercadopago-expiration.ts"

// Fail-closed del cron de vencimiento de Mercado Pago: sólo se cancela un
// pedido cuando la consulta de pagos es COMPLETA y válida. Una respuesta
// truncada, inválida, inconsistente, con error o timeout nunca cancela, nunca
// devuelve saldo ni beneficios, nunca escribe auditoría de cancelación y el
// pedido se vuelve a revisar después. La función REAL del cron contra una
// base simulada que registra cada escritura y un Mercado Pago simulado.

const originalToken = process.env.MERCADOPAGO_ACCESS_TOKEN
const originalFetch = globalThis.fetch
const originalWarn = console.warn
const originalError = console.error
const warnings: string[] = []

test.before(() => {
  process.env.MERCADOPAGO_ACCESS_TOKEN = "TEST-secret-token-never-logged"
  console.warn = (...args: unknown[]) => { warnings.push(JSON.stringify(args)) }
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
const EXTERNAL_REFERENCE = `order:${REFERENCE}`

function makeOrder(createdAt = "2026-11-24T10:00:00.000Z") {
  return {
    id: 31,
    created_at: createdAt,
    estado: "pendiente",
    total: 1000,
    external_amount_due: 500,
    payment_status: "pending",
    financial_status: "pending_payment",
    // Saldo y beneficio usados: una cancelación los devolvería (efecto financiero).
    credit_balance_used: 500,
    store_benefit_id: "benefit-1",
    mercadopago_reference: REFERENCE,
    mercadopago_reference_assigned_at: null,
    mercadopago_checkout_fingerprint: null,
    mercadopago_preference_expires_at: "2026-11-25T09:00:00.000Z",
    andreani_creation_status: null,
    andreani_envio_id: null,
    payment_method_id: "mercadopago",
    payment_id: null,
    payment_confirmed_at: null,
  }
}

function payment(id: number, status = "rejected", overrides: Record<string, unknown> = {}) {
  return {
    id,
    status,
    external_reference: EXTERNAL_REFERENCE,
    transaction_amount: 500,
    currency_id: "ARS",
    payment_type_id: "account_money",
    date_created: "2026-11-25T08:00:00.000Z",
    ...overrides,
  }
}

const rejectedPayments = (count: number, firstId = 600000) =>
  Array.from({ length: count }, (_, index) => payment(firstId + index))

type LocalIncidents = () => { data: unknown; error: unknown }

function createFakeAdmin(options: { createdAt?: string; openIncidents?: LocalIncidents; recover?: LocalIncidents; cancel?: LocalIncidents } = {}) {
  const order = makeOrder(options.createdAt)
  const incidentQueries: unknown[] = []
  const cancellations: Array<Record<string, unknown>> = []
  const writes: string[] = []
  const incidents: string[] = []
  let cursorRow: Record<string, unknown> | null = null
  const admin = {
    from(table: string) {
      if (table === "mercadopago_expiration_scan_cursor") {
        return {
          select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: cursorRow, error: null }) }) }),
          upsert: async (row: Record<string, unknown>) => { cursorRow = { ...row }; return { error: null } },
        }
      }
      if (table === "ordenes") {
        return {
          select() {
            const chain = {
              eq: () => chain,
              lte: () => chain,
              or: () => chain,
              order: () => chain,
              limit: async () => ({ data: order.estado === "pendiente" ? [{ ...order }] : [], error: null }),
            }
            return chain
          },
          update(payload: Record<string, unknown>) {
            writes.push(`ordenes.update:${JSON.stringify(payload)}`)
            const builder = {
              eq: () => builder,
              lte: () => builder,
              or: () => builder,
              select: () => ({
                async maybeSingle() {
                  Object.assign(order, payload)
                  return { data: { id: order.id }, error: null }
                },
              }),
            }
            return builder
          },
        }
      }
      if (table === "customer_store_benefits") {
        return {
          update(payload: Record<string, unknown>) {
            writes.push(`customer_store_benefits.update:${JSON.stringify(payload)}`)
            const builder = { eq: () => builder, then: (resolve: (value: unknown) => void) => resolve({ error: null }) }
            return builder
          },
        }
      }
      if (table === "order_audit_events") {
        return { insert: async (row: Record<string, unknown>) => { writes.push(`order_audit_events.insert:${String(row.action)}`); return { error: null } } }
      }
      throw new Error(`tabla inesperada: ${table}`)
    },
    async rpc(name: string, args: Record<string, unknown>) {
      if (name === "open_unconfirmed_payment_incidents") {
        incidentQueries.push(args.p_order_id)
        return options.openIncidents?.() ?? { data: [], error: null }
      }
      if (name === "record_mercadopago_unconfirmed_payment_incident") {
        incidents.push(String(args.p_incident_key))
        return { data: "recorded", error: null }
      }
      if (name === "recover_mercadopago_checkout_restitutions") return options.recover?.() ?? { data: [], error: null }
      if (name === "cancel_mercadopago_checkout_with_restitution") {
        // La base real (verificada en checkout-cancellation-restitution-db.test.mjs)
        // cancela y restituye en una transacción; acá sólo se registra el pedido.
        writes.push(`rpc:${name}`)
        cancellations.push(args)
        if (options.cancel) return options.cancel()
        const eligible = order.estado === "pendiente" && order.financial_status === "pending_payment"
        if (eligible) Object.assign(order, { estado: "cancelado", financial_status: "cancelled", payment_status: args.p_payment_status })
        const restored = eligible ? order.credit_balance_used : 0
        return { data: [{ cancelled: eligible, credit_restored: restored, credit_movement_id: null, credit_deferred: false, benefit_restored: eligible }], error: null }
      }
      writes.push(`rpc:${name}`)
      return { data: null, error: null }
    },
  }
  return { admin: admin as never, order, writes, incidents, incidentQueries, cancellations }
}

type Page = (offset: number, limit: number) => Response | Promise<Response>

/** Mercado Pago simulado: `respond` decide la respuesta de cada página. */
function stubMercadoPago(respond: Page) {
  const offsets: number[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    assert.equal(url.pathname, "/v1/payments/search")
    assert.ok(!init?.method || init.method === "GET", "sólo lecturas a Mercado Pago")
    assert.equal(url.searchParams.get("external_reference"), EXTERNAL_REFERENCE)
    const offset = Number(url.searchParams.get("offset") ?? 0)
    offsets.push(offset)
    return respond(offset, Number(url.searchParams.get("limit")))
  }) as typeof fetch
  return offsets
}

/** Paginación real sobre una lista fija. */
function paginated(payments: Array<Record<string, unknown>>, total = payments.length): Page {
  return (offset, limit) => Response.json({ results: payments.slice(offset, offset + limit), paging: { total, limit, offset } })
}

async function run(admin: never) {
  return runMercadoPagoExpirationScan(admin, NOW, { cursorMemory: createMercadoPagoExpirationCursorMemory() })
}

function assertNotCancelled(fake: ReturnType<typeof createFakeAdmin>, report: Awaited<ReturnType<typeof run>>) {
  assert.equal(report.expired, 0)
  assert.equal(fake.order.estado, "pendiente")
  assert.equal(fake.order.financial_status, "pending_payment")
  assert.equal(fake.order.payment_status, "pending")
  assert.deepEqual(fake.writes, [], "ni cancelación, ni saldo, ni beneficio, ni auditoría")
}

function assertIncomplete(fake: ReturnType<typeof createFakeAdmin>, report: Awaited<ReturnType<typeof run>>, reason: string) {
  assertNotCancelled(fake, report)
  assert.equal(report.incompletePaymentSearches, 1)
  assert.equal(fake.incidents.length, 0, "sin pagos aprobados leídos no hay alerta")
  const logged = warnings.filter((line) => line.includes("MERCADOPAGO_ABANDONED_ORDER_PAYMENT_SEARCH_INCOMPLETE"))
  assert.ok(logged.at(-1)?.includes(`"reason":"${reason}"`), `motivo registrado: ${logged.at(-1)}`)
  assert.doesNotMatch(logged.join("\n"), /TEST-secret-token/)
}

test("Codex A: paging.total=201 y cuatro páginas de 50 rechazados (queda una sin consultar) -> no cancela", async () => {
  const fake = createFakeAdmin()
  const offsets = stubMercadoPago(paginated(rejectedPayments(201)))
  const report = await run(fake.admin)
  assert.deepEqual(offsets, [0, 50, 100, 150], "el tope de páginas se respeta")
  assertIncomplete(fake, report, "truncated")
})

test("Codex B: HTTP 200, paging.total=1 y sin results -> no cancela", async () => {
  const fake = createFakeAdmin()
  stubMercadoPago(() => Response.json({ paging: { total: 1, limit: 50, offset: 0 } }))
  assertIncomplete(fake, await run(fake.admin), "invalid_response")
})

test("HTTP 200 con results que no es una lista, pagos sin id o sin estado, cuerpo no JSON o sin paging -> no cancela", async () => {
  const bodies: Array<() => Response> = [
    () => Response.json({ results: "nada", paging: { total: 0 } }),
    () => Response.json({ results: null, paging: { total: 0 } }),
    () => Response.json({ results: [{ id: null, status: "approved" }], paging: { total: 1 } }),
    () => Response.json({ results: [{ id: 123 }], paging: { total: 1 } }),
    () => Response.json({ results: ["x"], paging: { total: 1 } }),
    () => Response.json({ results: [] }),
    () => Response.json({ results: [], paging: { total: "0" } }),
    () => Response.json({ results: [], paging: { total: -1 } }),
    () => new Response("<html>mantenimiento</html>", { status: 200 }),
    () => Response.json(null),
  ]
  for (const body of bodies) {
    const fake = createFakeAdmin()
    stubMercadoPago(() => body())
    assertIncomplete(fake, await run(fake.admin), "invalid_response")
  }
})

test("paginación incompleta: página corta, vacía inesperada, excedida, total que cambia u offset ajeno -> no cancela", async () => {
  const sixty = rejectedPayments(60)
  const cases: Page[] = [
    // Segunda página con 5 de los 10 que faltan.
    (offset, limit) => Response.json({ results: offset === 0 ? sixty.slice(0, 50) : sixty.slice(50, 55), paging: { total: 60, limit, offset } }),
    // total 30 pero sin resultados.
    (offset, limit) => Response.json({ results: [], paging: { total: 30, limit, offset } }),
    // Más resultados que los informados.
    (offset, limit) => Response.json({ results: sixty.slice(0, 3), paging: { total: 2, limit, offset } }),
    // El total cambia entre páginas (entró un pago nuevo en el medio).
    (offset, limit) => Response.json({ results: offset === 0 ? sixty.slice(0, 50) : sixty.slice(50, 60), paging: { total: offset === 0 ? 60 : 61, limit, offset } }),
    // Mercado Pago informa otra página distinta de la pedida.
    (offset, limit) => Response.json({ results: sixty.slice(0, 50), paging: { total: 60, limit, offset: offset + 50 } }),
  ]
  for (const respond of cases) {
    const fake = createFakeAdmin()
    stubMercadoPago(respond)
    assertIncomplete(fake, await run(fake.admin), "inconsistent_paging")
  }
})

test("páginas repetidas: la segunda página repite la primera -> no cancela", async () => {
  const fake = createFakeAdmin()
  const payments = rejectedPayments(100)
  stubMercadoPago((_offset, limit) => Response.json({ results: payments.slice(0, 50), paging: { total: 100, limit, offset: _offset } }))
  assertIncomplete(fake, await run(fake.admin), "inconsistent_paging")
})

test("error HTTP en una página intermedia o en la primera -> no cancela", async () => {
  for (const failingOffset of [0, 50]) {
    const fake = createFakeAdmin()
    const payments = rejectedPayments(120)
    stubMercadoPago((offset, limit) => offset === failingOffset
      ? new Response("{}", { status: 502 })
      : Response.json({ results: payments.slice(offset, offset + limit), paging: { total: 120, limit, offset } }))
    assertIncomplete(fake, await run(fake.admin), "provider_error")
  }
  const fake = createFakeAdmin()
  stubMercadoPago(() => { throw new TypeError("fetch failed") })
  assertIncomplete(fake, await run(fake.admin), "provider_error")
})

test("timeout de Mercado Pago (primera página o intermedia) -> no cancela", async () => {
  for (const failingOffset of [0, 50]) {
    const fake = createFakeAdmin()
    const payments = rejectedPayments(80)
    stubMercadoPago((offset, limit) => {
      if (offset === failingOffset) throw new DOMException("The operation was aborted due to timeout", "TimeoutError")
      return Response.json({ results: payments.slice(offset, offset + limit), paging: { total: 80, limit, offset } })
    })
    assertIncomplete(fake, await run(fake.admin), "timeout")
  }
})

test("pago aprobado leído antes de la interrupción: el pedido queda protegido y alertado", async () => {
  const fake = createFakeAdmin()
  const payments = [payment(184957976477, "approved"), ...rejectedPayments(99)]
  stubMercadoPago((offset, limit) => offset === 50
    ? new Response("{}", { status: 503 })
    : Response.json({ results: payments.slice(offset, offset + limit), paging: { total: 100, limit, offset } }))
  const report = await run(fake.admin)
  assertNotCancelled(fake, report)
  assert.deepEqual(fake.incidents, ["mp_approved_unconfirmed:31:184957976477"])
})

test("consulta completa sin pagos: la cancelación legítima sigue funcionando con todos sus efectos", async () => {
  const fake = createFakeAdmin()
  stubMercadoPago(paginated([]))
  const report = await run(fake.admin)
  assert.equal(report.expired, 1)
  assert.equal(report.incompletePaymentSearches, 0)
  assert.equal(fake.order.estado, "cancelado")
  assert.equal(fake.order.financial_status, "cancelled")
  assert.equal(fake.order.payment_status, "checkout_expired")
  // Cancelación, saldo, beneficio y auditoría: UNA sola llamada transaccional.
  assert.deepEqual(fake.writes, ["rpc:cancel_mercadopago_checkout_with_restitution"])
  const [call] = fake.cancellations
  assert.equal(call.p_order_id, 31)
  assert.equal(call.p_payment_status, "checkout_expired")
  assert.equal(call.p_audit_action, "mercadopago_checkout_auto_expired")
  assert.equal(call.p_preference_expired_before, new Date(NOW.getTime() - 24 * 60 * 60 * 1000).toISOString())
  assert.deepEqual(call.p_audit_metadata, { reason: "checkout_abandoned", expiredAt: NOW.toISOString(), preferenceExpiredAt: "2026-11-25T09:00:00.000Z" })
})

test("consulta completa con pagos rechazados (varias páginas): cancela", async () => {
  const fake = createFakeAdmin()
  const offsets = stubMercadoPago(paginated(rejectedPayments(120)))
  const report = await run(fake.admin)
  assert.deepEqual(offsets, [0, 50, 100])
  assert.equal(report.expired, 1)
  assert.equal(fake.order.estado, "cancelado")
})

test("consulta completa con exactamente 200 pagos rechazados (cuatro páginas justas): cancela", async () => {
  const fake = createFakeAdmin()
  stubMercadoPago(paginated(rejectedPayments(200)))
  assert.equal((await run(fake.admin)).expired, 1)
})

test("consulta completa con un pago aprobado: protegido y una alerta", async () => {
  const fake = createFakeAdmin()
  stubMercadoPago(paginated([payment(1, "rejected"), payment(2, "approved")]))
  const report = await run(fake.admin)
  assertNotCancelled(fake, report)
  assert.equal(report.incompletePaymentSearches, 0)
  assert.deepEqual(fake.incidents, ["mp_approved_unconfirmed:31:2"])
})

test("consulta completa con varios pagos aprobados: protegido y una alerta por pago", async () => {
  const fake = createFakeAdmin()
  stubMercadoPago(paginated([payment(1, "approved"), payment(2, "rejected"), payment(3, "approved")]))
  const report = await run(fake.admin)
  assertNotCancelled(fake, report)
  assert.deepEqual(fake.incidents.sort(), ["mp_approved_unconfirmed:31:1", "mp_approved_unconfirmed:31:3"])
})

test("reintento: una consulta inconclusa no cambia nada y la corrida siguiente decide con datos completos", async () => {
  const fake = createFakeAdmin()
  const memory = createMercadoPagoExpirationCursorMemory()
  stubMercadoPago(paginated(rejectedPayments(201)))
  const first = await runMercadoPagoExpirationScan(fake.admin, NOW, { cursorMemory: memory })
  assertNotCancelled(fake, first)
  stubMercadoPago(() => Response.json({ paging: { total: 1 } }))
  assertNotCancelled(fake, await runMercadoPagoExpirationScan(fake.admin, NOW, { cursorMemory: memory }))
  // Mercado Pago vuelve a responder bien: ahora sí hay evidencia completa.
  stubMercadoPago(paginated(rejectedPayments(3)))
  const third = await runMercadoPagoExpirationScan(fake.admin, NOW, { cursorMemory: memory })
  assert.equal(third.expired, 1)
  assert.equal(fake.order.estado, "cancelado")
})

test("reintento: si al volver a consultar aparece un aprobado, queda protegido (nunca se canceló antes)", async () => {
  const fake = createFakeAdmin()
  const memory = createMercadoPagoExpirationCursorMemory()
  stubMercadoPago((offset) => offset === 0 ? new Response("{}", { status: 500 }) : paginated([])(offset, 50))
  assertNotCancelled(fake, await runMercadoPagoExpirationScan(fake.admin, NOW, { cursorMemory: memory }))
  stubMercadoPago(paginated([payment(7, "approved")]))
  assertNotCancelled(fake, await runMercadoPagoExpirationScan(fake.admin, NOW, { cursorMemory: memory }))
  assert.deepEqual(fake.incidents, ["mp_approved_unconfirmed:31:7"])
})

// P1 (Codex): un pago aprobado SIN external_reference se descartaba en
// silencio y la búsqueda quedaba "completa y vacía": el cron cancelaba un
// pedido pagado. Un resultado sin referencia verificable vuelve incompleta la
// búsqueda; una referencia bien formada de OTRO pedido se descarta sin más.

test("P1 Codex: HTTP 200 con un aprobado sin external_reference -> no cancela", async () => {
  const fake = createFakeAdmin()
  stubMercadoPago(() => Response.json({ paging: { total: 1 }, results: [{ id: 123456, status: "approved" }] }))
  assertIncomplete(fake, await run(fake.admin), "invalid_response")
})

test("external_reference nula, vacía, con espacios, no textual, de formato desconocido o casi idéntica -> no cancela", async () => {
  const unverifiable: unknown[] = [null, "", "   ", ` ${EXTERNAL_REFERENCE}`, `${EXTERNAL_REFERENCE} `, 123, { ref: EXTERNAL_REFERENCE }, "order:no-es-uuid", "basura", EXTERNAL_REFERENCE.toUpperCase()]
  for (const external_reference of unverifiable) {
    for (const status of ["approved", "rejected"]) {
      const fake = createFakeAdmin()
      stubMercadoPago(paginated([payment(1, "rejected"), payment(2, status, { external_reference })]))
      assertIncomplete(fake, await run(fake.admin), "invalid_response")
    }
  }
})

test("resultado sin referencia en una página posterior -> no cancela", async () => {
  const fake = createFakeAdmin()
  const payments = rejectedPayments(80)
  payments[65] = payment(999, "approved", { external_reference: undefined })
  const offsets = stubMercadoPago(paginated(payments))
  assertIncomplete(fake, await run(fake.admin), "invalid_response")
  assert.deepEqual(offsets, [0, 50])
})

test("aprobado válido junto a un resultado sin referencia: protegido y alertado, el inválido no se asocia", async () => {
  const fake = createFakeAdmin()
  stubMercadoPago(paginated([payment(10, "approved"), payment(11, "approved", { external_reference: null })]))
  const report = await run(fake.admin)
  assertNotCancelled(fake, report)
  assert.deepEqual(fake.incidents, ["mp_approved_unconfirmed:31:10"])
})

test("aprobado de OTRA referencia bien formada: no se asocia ni protege; búsqueda completa cancela", async () => {
  const fake = createFakeAdmin()
  stubMercadoPago(paginated([payment(1, "rejected"), payment(2, "approved", { external_reference: "order:9595cf00-fa76-431c-bddb-650668c67f21" })]))
  const report = await run(fake.admin)
  assert.equal(report.incompletePaymentSearches, 0)
  assert.equal(report.expired, 1)
  assert.deepEqual(fake.incidents, [])
  assert.equal(fake.order.estado, "cancelado")
})

// P1 n.º 1 (Codex, residual): una fila malformada (sin id o sin status) no
// descarta la página entera. La búsqueda queda incompleta (nunca cancela),
// pero los aprobados válidos y propios se conservan y alertan.

function assertProtectedWithEvidence(
  fake: ReturnType<typeof createFakeAdmin>,
  report: Awaited<ReturnType<typeof run>>,
  approvedIds: number[],
) {
  assertNotCancelled(fake, report)
  assert.deepEqual([...fake.incidents].sort(), approvedIds.map((id) => `mp_approved_unconfirmed:31:${id}`).sort())
  assert.deepEqual(fake.cancellations, [], "nunca se intenta la baja")
}

test("P1 residual: fila sin id seguida de un aprobado válido -> protegido y alertado", async () => {
  for (const id of [undefined, null, "", "abc", -1, 1.5]) {
    const fake = createFakeAdmin()
    stubMercadoPago(paginated([payment(0, "approved", { id }), payment(184957976500, "approved")]))
    assertProtectedWithEvidence(fake, await run(fake.admin), [184957976500])
  }
})

test("P1 residual: fila sin status seguida de un aprobado válido -> protegido y alertado", async () => {
  for (const status of [undefined, null, "", 7]) {
    const fake = createFakeAdmin()
    stubMercadoPago(paginated([payment(700, "rejected", { status }), payment(184957976501, "approved")]))
    assertProtectedWithEvidence(fake, await run(fake.admin), [184957976501])
  }
})

test("P1 residual: aprobado válido seguido de una fila inválida -> protegido y alertado", async () => {
  for (const invalid of [null, "x", 42, { status: "approved" }, { id: 703 }]) {
    const fake = createFakeAdmin()
    stubMercadoPago(() => Response.json({ results: [payment(184957976502, "approved"), invalid], paging: { total: 2, offset: 0 } }))
    assertProtectedWithEvidence(fake, await run(fake.admin), [184957976502])
  }
})

test("P1 residual: varias filas inválidas y válidas en varias páginas -> conserva cada aprobado propio", async () => {
  const fake = createFakeAdmin()
  const list: Array<Record<string, unknown>> = rejectedPayments(70)
  list[0] = payment(0, "approved", { id: null })
  list[3] = payment(184957976510, "approved")
  list[10] = payment(711, "approved", { status: undefined })
  list[20] = payment(184957976520, "approved", { external_reference: "order:9595cf00-fa76-431c-bddb-650668c67f21" })
  list[55] = payment(0, "approved", { id: "no-numérico" })
  list[60] = payment(184957976560, "approved")
  const offsets = stubMercadoPago(paginated(list))
  const report = await run(fake.admin)
  assertProtectedWithEvidence(fake, report, [184957976510, 184957976560])
  assert.deepEqual(offsets, [0, 50], "una fila inválida no corta la lectura de las páginas siguientes")
})

test("P1 residual: fila inválida junto a un aprobado de OTRA referencia -> no se asocia ni cancela", async () => {
  const fake = createFakeAdmin()
  stubMercadoPago(paginated([
    payment(0, "rejected", { id: undefined }),
    payment(184957976530, "approved", { external_reference: "order:9595cf00-fa76-431c-bddb-650668c67f21" }),
  ]))
  assertIncomplete(fake, await run(fake.admin), "invalid_response")
  assert.deepEqual(fake.cancellations, [])
})

test("P1 residual: filas inválidas junto a rechazados válidos -> incompleta, nunca cancela", async () => {
  const fake = createFakeAdmin()
  stubMercadoPago(paginated([payment(720, "rejected"), payment(721, "rejected", { status: "" }), payment(722, "rejected")]))
  assertIncomplete(fake, await run(fake.admin), "invalid_response")
  assert.deepEqual(fake.cancellations, [])
})

// P1 n.º 2 (Codex): /v1/payments/search sólo devuelve pagos de los últimos
// doce meses. Un pedido más antiguo con una búsqueda vacía NO prueba que no
// haya pagos, y la evidencia local (alerta abierta de pago aprobado o pago
// confirmado registrado) también tiene que impedir la cancelación.

// NOW = 2026-11-27T12:00Z -> 12 meses = 2025-11-27T12:00Z + 7 días de margen.
const HORIZON_START = "2025-12-04T12:00:00.000Z"

function localEvidenceWarnings() {
  return warnings.filter((line) => line.includes("MERCADOPAGO_ABANDONED_ORDER_LOCAL_PAYMENT_EVIDENCE"))
}

test("horizonte: inicio de la ventana segura = 12 meses calendario menos 7 días", async () => {
  const { getMercadoPagoPaymentSearchHorizonStart, isMercadoPagoOrderWithinPaymentSearchHorizon } = await import("../mercadopago/customer-credit-topups.ts")
  assert.equal(getMercadoPagoPaymentSearchHorizonStart(NOW).toISOString(), HORIZON_START)
  assert.equal(isMercadoPagoOrderWithinPaymentSearchHorizon({ created_at: HORIZON_START }, NOW), true)
  assert.equal(isMercadoPagoOrderWithinPaymentSearchHorizon({ created_at: "2025-12-04T11:59:59.999Z" }, NOW), false)
  for (const created_at of [null, undefined, "", "no-es-fecha"]) {
    assert.equal(isMercadoPagoOrderWithinPaymentSearchHorizon({ created_at }, NOW), false, String(created_at))
  }
})

test("pedido reciente sin pagos: se cancela como siempre (consulta local sin alertas)", async () => {
  const fake = createFakeAdmin()
  stubMercadoPago(paginated([]))
  const report = await run(fake.admin)
  assert.equal(report.expired, 1)
  assert.equal(fake.order.estado, "cancelado")
  assert.deepEqual(fake.incidentQueries, [31], "evidencia local consultada sólo para ese pedido")
})

test("pedido antiguo (fuera del horizonte) sin resultados: no se cancela y queda registrado", async () => {
  for (const createdAt of ["2025-06-01T10:00:00.000Z", "2025-12-04T11:59:59.999Z"]) {
    const fake = createFakeAdmin({ createdAt })
    stubMercadoPago(paginated([]))
    const report = await run(fake.admin)
    assertIncomplete(fake, report, "outside_search_horizon")
    assert.equal(report.status, "degraded", "visible para revisión")
  }
})

test("límite exacto del horizonte: creado justo en el inicio de la ventana se puede cancelar", async () => {
  const fake = createFakeAdmin({ createdAt: HORIZON_START })
  stubMercadoPago(paginated([]))
  assert.equal((await run(fake.admin)).expired, 1)
})

test("pedido sin fecha de creación válida: nunca se cancela", async () => {
  const fake = createFakeAdmin({ createdAt: "" })
  stubMercadoPago(paginated([]))
  assertIncomplete(fake, await run(fake.admin), "outside_search_horizon")
})

test("pedido antiguo con un aprobado leído: protegido y alertado (la evidencia no se descarta)", async () => {
  const fake = createFakeAdmin({ createdAt: "2025-06-01T10:00:00.000Z" })
  stubMercadoPago(paginated([payment(55, "approved", { date_created: "2025-06-01T10:05:00.000Z" })]))
  const report = await run(fake.admin)
  assertNotCancelled(fake, report)
  assert.deepEqual(fake.incidents, ["mp_approved_unconfirmed:31:55"])
})

test("alerta local ABIERTA de pago aprobado + búsqueda vacía (contradicción): protegido, sin escrituras", async () => {
  const fake = createFakeAdmin({ openIncidents: () => ({ data: [{ audit_event_id: 9, order_id: 31, created_at: "2026-11-26T10:00:00Z" }], error: null }) })
  stubMercadoPago(paginated([]))
  const report = await run(fake.admin)
  assertNotCancelled(fake, report)
  assert.equal(report.protectedOrders, 1)
  assert.ok(localEvidenceWarnings().at(-1)?.includes('"evidence":"open_incident"'))
})

test("pago confirmado o aprobado registrado en el pedido pendiente: protegido aun con búsqueda vacía", async () => {
  for (const overrides of [{ payment_confirmed_at: "2026-11-25T08:10:00.000Z" }, { payment_status: "approved" }]) {
    const fake = createFakeAdmin()
    Object.assign(fake.order, overrides)
    stubMercadoPago(paginated([payment(1, "rejected")]))
    const report = await run(fake.admin)
    assert.equal(report.expired, 0)
    assert.equal(fake.order.estado, "pendiente")
    assert.deepEqual(fake.writes, [])
    assert.ok(localEvidenceWarnings().at(-1)?.includes('"evidence":"confirmed_payment"'))
  }
})

test("error o respuesta inválida al consultar la evidencia local: no cancela y la corrida es degradada", async () => {
  const failures: Array<() => { data: unknown; error: unknown }> = [
    () => ({ data: null, error: { code: "08006", message: "connection failure" } }),
    () => { throw new Error("red caída") },
    () => ({ data: "recorded", error: null }),
    () => ({ data: [{ order_id: "x" }], error: null }),
  ]
  for (const openIncidents of failures) {
    const fake = createFakeAdmin({ openIncidents })
    stubMercadoPago(paginated([]))
    const report = await run(fake.admin)
    assertNotCancelled(fake, report)
    assert.equal(report.incompletePaymentSearches, 1)
    assert.equal(report.status, "degraded")
    assert.ok(localEvidenceWarnings().at(-1)?.includes('"evidence":"unavailable"'))
  }
})

test("incidencia resuelta (la RPC de alertas abiertas no la devuelve): la cancelación legítima procede", async () => {
  const fake = createFakeAdmin({ openIncidents: () => ({ data: [], error: null }) })
  stubMercadoPago(paginated([payment(1, "rejected")]))
  const report = await run(fake.admin)
  assert.equal(report.expired, 1)
  assert.equal(fake.order.estado, "cancelado")
})

// P1 n.º 3: la cancelación y la restitución de saldo/beneficio son UNA
// transacción de la base (verificada con PostgreSQL real en
// lib/mercadopago/checkout-cancellation-restitution-db.test.mjs). Acá: cómo
// reacciona el cron a cada resultado y la recuperación de pedidos ya cancelados.

test("restitución fallida dentro de la transacción: el pedido sigue pendiente y la corrida falla visible", async () => {
  for (const cancel of [
    () => ({ data: null, error: { code: "P0001", message: "CREDIT_RESTITUTION_NOT_VERIFIED" } }),
    () => ({ data: [{ cancelled: "sí" }], error: null }),
    () => ({ data: null, error: null }),
  ]) {
    const fake = createFakeAdmin({ cancel })
    stubMercadoPago(paginated([]))
    const report = await run(fake.admin)
    assert.equal(report.expired, 0)
    assert.equal(report.status, "failed")
    assert.equal(report.stopReason, "order_persistence_error")
    assert.equal(fake.order.estado, "pendiente", "nunca se asume cancelado")
  }
})

test("otro proceso cambió el pedido antes de la baja: no se cancela ni se cuenta como vencido", async () => {
  const fake = createFakeAdmin({ cancel: () => ({ data: [{ cancelled: false, credit_restored: 0, credit_movement_id: null, credit_deferred: false, benefit_restored: false }], error: null }) })
  stubMercadoPago(paginated([]))
  const report = await run(fake.admin)
  assert.equal(report.expired, 0)
  assert.equal(report.status, "complete")
})

test("recuperación: restituciones pendientes de pedidos ya cancelados se informan en la corrida", async () => {
  const ok = createFakeAdmin({ recover: () => ({ data: [{ order_id: 7, recovered: true, credit_restored: 500, benefit_restored: true, error_code: null }], error: null }) })
  stubMercadoPago(paginated([]))
  const recovered = await run(ok.admin)
  assert.equal(recovered.restitutionsRecovered, 1)
  assert.equal(recovered.restitutionsPending, 0)
  assert.equal(recovered.status, "complete")

  const failing = createFakeAdmin({ recover: () => ({ data: [
    { order_id: 7, recovered: true, credit_restored: 500, benefit_restored: false, error_code: null },
    { order_id: 8, recovered: false, credit_restored: 0, benefit_restored: false, error_code: "P0001" },
  ], error: null }) })
  stubMercadoPago(paginated([]))
  const pending = await run(failing.admin)
  assert.equal(pending.restitutionsRecovered, 1)
  assert.equal(pending.restitutionsPending, 1)
  assert.equal(pending.status, "degraded", "una obligación pendiente nunca se informa como corrida completa")
  assert.equal(pending.expired, 1, "la recuperación no frena el resto de la corrida")
})

test("recuperación no disponible (RPC caída o respuesta inválida): corrida degradada, nunca 'sin pendientes'", async () => {
  for (const recover of [
    () => ({ data: null, error: { code: "PGRST202", message: "function not found" } }),
    () => ({ data: { order_id: 1 }, error: null }),
    () => ({ data: [{ order_id: "x", recovered: true }], error: null }),
  ]) {
    const fake = createFakeAdmin({ recover })
    stubMercadoPago(paginated([]))
    const report = await run(fake.admin)
    assert.equal(report.restitutionsPending, -1)
    assert.equal(report.status, "degraded")
  }
})
