import assert from "node:assert/strict"
import test, { mock } from "node:test"

// GET /api/cron/expire-mercadopago-orders, la ruta REAL con PostgREST y
// Mercado Pago simulados (sin red real ni credenciales). La respuesta no se
// presenta como satisfactoria cuando el avance del recorrido no quedó
// guardado, y una consulta incompleta a Mercado Pago nunca cancela.

const SECRET = "test-cron-secret"
const REFERENCE = "e184e585-38cc-412c-8d36-55c8ebf3ebf6"

interface Scenario {
  cursorDown?: boolean
  orders?: Array<Record<string, unknown>>
  mercadoPago?: () => Response
  /**
   * Respuesta de la baja transaccional (cancel_mercadopago_checkout_with_restitution:
   * cancelación + saldo + beneficio + auditoría). Por defecto no se espera ninguna.
   */
  cancelOrder?: () => Response
  /** Respuesta de recover_mercadopago_checkout_restitutions (por defecto, nada pendiente). */
  recoverRpc?: () => Response
  /** Respuesta de la RPC de alertas (por defecto, "recorded"). */
  alertRpc?: () => Response
  /** Respuestas de la cola de conciliación de cargas de saldo (por defecto, vacía). */
  topupClaim?: () => Response
  /** Respuestas de la cola de conciliación de pedidos cancelados (por defecto, vacía). */
  cancelledClaim?: () => Response
}

function expirableOrder() {
  return {
    id: 31, created_at: "2026-01-01T00:00:00.000Z", estado: "pendiente", total: 1000, external_amount_due: 1000,
    payment_status: "pending", financial_status: "pending_payment", credit_balance_used: 0, store_benefit_id: null,
    mercadopago_preference_expires_at: "2026-01-02T00:00:00.000Z", mercadopago_checkout_fingerprint: null,
    mercadopago_reference: REFERENCE, mercadopago_reference_assigned_at: null, andreani_creation_status: null, andreani_envio_id: null,
  }
}

async function withCron(scenario: Scenario, run: (calls: string[]) => Promise<void>) {
  const previousEnv = { ...process.env }
  process.env.CRON_SECRET = SECRET
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://cron-route.invalid"
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service"
  process.env.MERCADOPAGO_ACCESS_TOKEN = "TEST-secret-token-never-logged"
  const calls: string[] = []
  const fetchMock = mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input))
    const method = (init?.method ?? "GET").toUpperCase()
    calls.push(`${method} ${url.host}${url.pathname}`)
    if (url.host === "api.mercadopago.com") {
      assert.equal(method, "GET", "sólo lecturas a Mercado Pago")
      return scenario.mercadoPago?.() ?? Response.json({ results: [], paging: { total: 0, limit: 50, offset: 0 } })
    }
    if (url.pathname === "/rest/v1/mercadopago_expiration_scan_cursor") {
      if (scenario.cursorDown) return Response.json({ code: "57P01", message: "terminating connection" }, { status: 503 })
      return method === "GET" ? Response.json([]) : new Response(null, { status: 201 })
    }
    if (url.pathname === "/rest/v1/ordenes") {
      assert.equal(method, "GET", "la baja nunca es un PATCH suelto: va con la restitución en una RPC transaccional")
      return Response.json(scenario.orders ?? [])
    }
    if (url.pathname === "/rest/v1/rpc/open_unconfirmed_payment_incidents") return Response.json([])
    if (url.pathname === "/rest/v1/rpc/recover_mercadopago_checkout_restitutions") return scenario.recoverRpc?.() ?? Response.json([])
    if (url.pathname === "/rest/v1/rpc/cancel_mercadopago_checkout_with_restitution") {
      assert.ok(scenario.cancelOrder, "ningún pedido se cancela en este escenario")
      return scenario.cancelOrder()
    }
    if (url.pathname === "/rest/v1/rpc/record_mercadopago_unconfirmed_payment_incident") {
      return scenario.alertRpc?.() ?? Response.json("recorded")
    }
    // Nunca un PATCH en bloque sobre customer_credit_topups: cada carga se concilia con Mercado Pago.
    if (url.pathname === "/rest/v1/rpc/claim_customer_credit_topup_reconciliation") {
      return scenario.topupClaim?.() ?? Response.json([])
    }
    if (url.pathname === "/rest/v1/rpc/finish_customer_credit_topup_reconciliation") return Response.json(null)
    if (url.pathname === "/rest/v1/rpc/claim_mercadopago_cancelled_order_reconciliation") {
      return scenario.cancelledClaim?.() ?? Response.json([])
    }
    if (url.pathname === "/rest/v1/rpc/finish_mercadopago_cancelled_order_reconciliation") return Response.json(null)
    if (url.pathname === "/rest/v1/rpc/expire_customer_credit_topup_checkout") {
      throw new Error("ninguna carga se cancela en estos escenarios")
    }
    throw new Error(`petición inesperada: ${method} ${url.pathname}`)
  })
  const warn = mock.method(console, "warn", () => {})
  const error = mock.method(console, "error", () => {})
  try {
    await run(calls)
  } finally {
    fetchMock.mock.restore(); warn.mock.restore(); error.mock.restore()
    for (const key of ["CRON_SECRET", "NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "MERCADOPAGO_ACCESS_TOKEN"]) {
      if (previousEnv[key] === undefined) delete process.env[key]; else process.env[key] = previousEnv[key]
    }
  }
}

const cronRequest = (secret = SECRET) => new Request("http://127.0.0.1:3000/api/cron/expire-mercadopago-orders", {
  headers: { authorization: `Bearer ${secret}` },
})

test("autorización sin cambios: 401 con secreto inválido, sin tocar datos", async () => {
  const route = await import("../../app/api/cron/expire-mercadopago-orders/route")
  await withCron({}, async (calls) => {
    assert.equal((await route.GET(cronRequest("otro"))).status, 401)
    assert.deepEqual(calls, [])
  })
})

test("corrida normal: 200 ok, status complete y métricas explícitas", async () => {
  const route = await import("../../app/api/cron/expire-mercadopago-orders/route")
  await withCron({}, async () => {
    const response = await route.GET(cronRequest())
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), {
      ok: true,
      status: "complete",
      stopReason: "end_of_scan",
      pendingProcessing: false,
      expired: 0,
      examined: 0,
      protectedOrders: 0,
      incompletePaymentSearches: 0,
      incidentsRecorded: 0,
      incidentFailures: 0,
      orderErrors: 0,
      restitutionsRecovered: 0,
      restitutionsPending: 0,
      progressPersisted: true,
      topups: {
        status: "complete", examined: 0, credited: 0, expired: 0, reconciled: 0, protectedTopups: 0,
        incompletePaymentSearches: 0, unverifiableTopups: 0, incidentsRecorded: 0, errors: 0,
      },
      cancelledOrders: {
        status: "complete", examined: 0, approvedPaymentAlerts: 0, reconciled: 0, unverifiable: 0,
        protectedOrders: 0, incompletePaymentSearches: 0, errors: 0,
      },
    })
  })
})

test("tabla del cursor caída: NO se informa como satisfactoria (500) y las cargas vencidas igual se procesan", async () => {
  const route = await import("../../app/api/cron/expire-mercadopago-orders/route")
  await withCron({ cursorDown: true, orders: [expirableOrder()], mercadoPago: () => Response.json({ results: [{ id: 1, status: "approved", external_reference: `order:${REFERENCE}`, transaction_amount: 1000, currency_id: "ARS", date_created: "2026-01-01T12:00:00.000Z" }], paging: { total: 1 } }) }, async (calls) => {
    const response = await route.GET(cronRequest())
    assert.equal(response.status, 500)
    const body = await response.json()
    assert.equal(body.ok, false)
    assert.equal(body.progressPersisted, false)
    assert.equal(body.examined, 1, "lo procesado se informa igual")
    assert.equal(body.error, "El avance del recorrido de Mercado Pago no pudo guardarse.")
    assert.doesNotMatch(JSON.stringify(body), /57P01|terminating|TEST-secret/)
    assert.ok(calls.includes("POST cron-route.invalid/rest/v1/rpc/claim_customer_credit_topup_reconciliation"))
    const cursorWrites = calls.filter((call) => call === "POST cron-route.invalid/rest/v1/mercadopago_expiration_scan_cursor")
    assert.ok(cursorWrites.length >= 1 && cursorWrites.length <= 2, `escrituras acotadas: ${cursorWrites.length}`)
  })
})

test("Codex B por la ruta real: HTTP 200 sin results -> no cancela y la corrida es degradada (503, nunca ok)", async () => {
  const route = await import("../../app/api/cron/expire-mercadopago-orders/route")
  await withCron({ orders: [expirableOrder()], mercadoPago: () => Response.json({ paging: { total: 1 } }) }, async (calls) => {
    const response = await route.GET(cronRequest())
    assert.equal(response.status, 503, "curl --fail del timer la marca como fallida")
    const body = await response.json()
    assert.equal(body.ok, false)
    assert.equal(body.status, "degraded")
    assert.equal(body.expired, 0)
    assert.equal(body.incompletePaymentSearches, 1)
    assert.ok(!calls.some((call) => call.startsWith("PATCH cron-route.invalid/rest/v1/ordenes")), "ningún pedido se cancela")
    assert.deepEqual(
      calls.filter((call) => call.includes("/rpc/")),
      [
        "POST cron-route.invalid/rest/v1/rpc/recover_mercadopago_checkout_restitutions",
        "POST cron-route.invalid/rest/v1/rpc/claim_customer_credit_topup_reconciliation",
        "POST cron-route.invalid/rest/v1/rpc/claim_mercadopago_cancelled_order_reconciliation",
      ],
      "ni baja, ni saldo, ni alertas: sólo la recuperación de restituciones pendientes y las colas (vacías) de cargas y cancelados",
    )
  })
})

test("alerta de pago aprobado sin registrar (RPC caída): 503 degradada, el pedido no se cancela", async () => {
  const route = await import("../../app/api/cron/expire-mercadopago-orders/route")
  const approved = { id: 1, status: "approved", external_reference: `order:${REFERENCE}`, transaction_amount: 1000, currency_id: "ARS", date_created: "2026-01-01T12:00:00.000Z" }
  await withCron({
    orders: [expirableOrder()],
    mercadoPago: () => Response.json({ results: [approved], paging: { total: 1 } }),
    alertRpc: () => Response.json({ code: "PGRST202", message: "Could not find the function" }, { status: 404 }),
  }, async (calls) => {
    const response = await route.GET(cronRequest())
    assert.equal(response.status, 503)
    const body = await response.json()
    assert.equal(body.status, "degraded")
    assert.equal(body.incidentFailures, 1)
    assert.equal(body.protectedOrders, 1)
    assert.doesNotMatch(JSON.stringify(body), /PGRST202|Could not find/)
    assert.ok(!calls.some((call) => call.startsWith("PATCH cron-route.invalid/rest/v1/ordenes")))
  })
})

test("error de base al cancelar: 500 failed con métricas (nunca un 200 ni una excepción sin cuerpo)", async () => {
  const route = await import("../../app/api/cron/expire-mercadopago-orders/route")
  await withCron({
    orders: [expirableOrder()],
    cancelOrder: () => Response.json({ code: "08006", message: "connection failure" }, { status: 503 }),
  }, async (calls) => {
    const response = await route.GET(cronRequest())
    assert.equal(response.status, 500)
    const body = await response.json()
    assert.equal(body.ok, false)
    assert.equal(body.status, "failed")
    assert.equal(body.stopReason, "order_persistence_error")
    assert.equal(body.orderErrors, 1)
    assert.doesNotMatch(JSON.stringify(body), /08006|connection failure/)
    assert.ok(calls.includes("POST cron-route.invalid/rest/v1/rpc/claim_customer_credit_topup_reconciliation"), "las cargas de saldo igual se concilian")
  })
})

test("restitución pendiente de un pedido ya cancelado: se recupera y se informa; si falla, 503 degradada", async () => {
  const route = await import("../../app/api/cron/expire-mercadopago-orders/route")
  await withCron({
    recoverRpc: () => Response.json([
      { order_id: 7, recovered: true, credit_restored: 500, benefit_restored: true, error_code: null },
    ]),
  }, async () => {
    const response = await route.GET(cronRequest())
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.restitutionsRecovered, 1)
    assert.equal(body.restitutionsPending, 0)
  })
  await withCron({
    recoverRpc: () => Response.json([
      { order_id: 8, recovered: false, credit_restored: 0, benefit_restored: false, error_code: "P0001" },
    ]),
  }, async () => {
    const response = await route.GET(cronRequest())
    assert.equal(response.status, 503, "una obligación pendiente nunca es una corrida satisfactoria")
    const body = await response.json()
    assert.equal(body.status, "degraded")
    assert.equal(body.restitutionsPending, 1)
    assert.doesNotMatch(JSON.stringify(body), /P0001/)
  })
  await withCron({
    recoverRpc: () => Response.json({ code: "PGRST202", message: "Could not find the function" }, { status: 404 }),
  }, async () => {
    const response = await route.GET(cronRequest())
    assert.equal(response.status, 503, "migración sin aplicar: visible, nunca 'sin pendientes'")
    const body = await response.json()
    assert.equal(body.restitutionsPending, -1)
    assert.doesNotMatch(JSON.stringify(body), /PGRST202|Could not find/)
  })
})

test("P1 n.º 5: cola de cargas de saldo caída -> 500, nunca un vencimiento ciego", async () => {
  const route = await import("../../app/api/cron/expire-mercadopago-orders/route")
  await withCron({ topupClaim: () => Response.json({ code: "57P01", message: "terminating connection" }, { status: 503 }) }, async (calls) => {
    const response = await route.GET(cronRequest())
    assert.equal(response.status, 500)
    const body = await response.json()
    assert.equal(body.ok, false)
    assert.equal(body.topups.status, "failed")
    assert.doesNotMatch(JSON.stringify(body), /57P01|terminating|TEST-secret/)
    assert.ok(!calls.some((call) => call.includes("customer_credit_topups")), "sin escrituras directas sobre las cargas")
  })
})

test("P1 n.º 5: carga pendiente con búsqueda malformada en Mercado Pago -> no se cancela y la corrida es degradada (503)", async () => {
  const route = await import("../../app/api/cron/expire-mercadopago-orders/route")
  const topup = {
    id: "7d1f0c2a-3b4e-4f5a-8b6c-9d0e1f2a3b4c", user_id: "20000000-0000-4000-8000-000000000001", status: "pendiente_pago",
    external_reference: "credit-topup:7d1f0c2a-3b4e-4f5a-8b6c-9d0e1f2a3b4c", mercadopago_payment_id: null,
    created_at: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(), attempts: 1,
  }
  await withCron({ topupClaim: () => Response.json([topup]), mercadoPago: () => Response.json({ paging: { total: 1 } }) }, async (calls) => {
    const response = await route.GET(cronRequest())
    assert.equal(response.status, 503)
    const body = await response.json()
    assert.equal(body.ok, false)
    assert.deepEqual([body.topups.status, body.topups.examined, body.topups.expired, body.topups.incompletePaymentSearches], ["degraded", 1, 0, 1])
    assert.ok(calls.includes("GET api.mercadopago.com/v1/payments/search"), "se consulta Mercado Pago antes de decidir")
    assert.ok(calls.includes("POST cron-route.invalid/rest/v1/rpc/finish_customer_credit_topup_reconciliation"), "el reintento queda persistido")
  })
})

test("P1 n.º 6: cola de pedidos cancelados caída -> 500 sin ocultar el error ni exponer detalles", async () => {
  const route = await import("../../app/api/cron/expire-mercadopago-orders/route")
  await withCron({ cancelledClaim: () => Response.json({ code: "57P01", message: "terminating connection" }, { status: 503 }) }, async () => {
    const response = await route.GET(cronRequest())
    assert.equal(response.status, 500)
    const body = await response.json()
    assert.equal(body.ok, false)
    assert.equal(body.cancelledOrders.status, "failed")
    assert.doesNotMatch(JSON.stringify(body), /57P01|terminating|TEST-secret/)
  })
})

test("P1 n.º 6: pedido cancelado con búsqueda incompleta en Mercado Pago -> 503 degradada y reintento persistido", async () => {
  const route = await import("../../app/api/cron/expire-mercadopago-orders/route")
  const cancelled = {
    ...expirableOrder(), id: 41, estado: "cancelado", financial_status: "cancelled",
    created_at: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(), cancelled_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
  }
  await withCron({
    cancelledClaim: () => Response.json([{ order_row: cancelled, attempts: 1 }]),
    mercadoPago: () => Response.json({ paging: { total: 1 } }),
  }, async (calls) => {
    const response = await route.GET(cronRequest())
    assert.equal(response.status, 503)
    const body = await response.json()
    assert.deepEqual([body.cancelledOrders.status, body.cancelledOrders.examined, body.cancelledOrders.incompletePaymentSearches], ["degraded", 1, 1])
    assert.ok(calls.includes("POST cron-route.invalid/rest/v1/rpc/finish_mercadopago_cancelled_order_reconciliation"), "el reintento queda persistido")
    assert.ok(!calls.some((call) => call.startsWith("PATCH ")), "nunca reactiva ni modifica el pedido")
  })
})
