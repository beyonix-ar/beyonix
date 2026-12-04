import assert from "node:assert/strict"
import test, { mock } from "node:test"
import { AuthClient } from "@supabase/supabase-js"

// GET /api/admin/pedidos con la alerta "Pago aprobado pendiente de
// confirmación": la ruta REAL con autenticación simulada (getClaims + rol
// releído de profiles) y PostgREST simulado. Se inspecciona el cuerpo
// completo: el operador nunca recibe la alerta ni el id del pago, Admin y
// Super Admin sí, y la campana incluye alertas abiertas antiguas aunque el
// pedido esté fuera del circuito operativo o fuera de los 500 recientes.

const PAYMENT_ID = "184957976477"
const ORDER_ID = 31
const OLD_ALERT_ORDER_ID = 77

const ALERT = {
  id: 501, order_id: ORDER_ID, actor_type: "system" as const, action: "mp_approved_payment_unconfirmed",
  previous_status: "pending_payment", new_status: "pending_payment", created_at: "2026-11-27T15:00:00.000Z",
  metadata: { paymentId: PAYMENT_ID, amount: 1000, paymentMatch: "valid", incidentKey: `mp_approved_unconfirmed:${ORDER_ID}:${PAYMENT_ID}` },
}
const ALERT_RESOLUTION = {
  id: 502, order_id: ORDER_ID, actor_type: "admin" as const, action: "audit_incident_resolved", created_at: "2026-11-27T16:00:00.000Z",
  metadata: { auditEventId: 501, incidentAction: "mp_approved_payment_unconfirmed", resolution: "resolved", note: `Revisado pago ${PAYMENT_ID}` },
}
const CHARGEBACK = {
  id: 503, order_id: ORDER_ID, actor_type: "system" as const, action: "mp_chargeback_detected", created_at: "2026-11-27T17:00:00.000Z",
  metadata: { incidentKey: `mp_chargeback:${ORDER_ID}` },
}
const STATUS_CHANGE = {
  id: 504, order_id: ORDER_ID, actor_type: "admin" as const, action: "status_changed", created_at: "2026-11-27T14:00:00.000Z",
  metadata: { from: "pendiente", to: "pendiente" },
}
const OLD_ALERT = {
  ...ALERT, id: 400, order_id: OLD_ALERT_ORDER_ID, created_at: "2026-01-01T00:00:00.000Z",
  metadata: { ...ALERT.metadata, incidentKey: `mp_approved_unconfirmed:${OLD_ALERT_ORDER_ID}:${PAYMENT_ID}` },
}
const ALL_EVENTS = [ALERT, ALERT_RESOLUTION, CHARGEBACK, STATUS_CHANGE, OLD_ALERT]

function orderRow(id: number, adminVisibleAt: string | null) {
  return {
    id, created_at: "2026-11-25T10:00:00.000Z", admin_visible_at: adminVisibleAt, estado: "pendiente",
    financial_status: "pending_payment", payment_method_id: "mercadopago", payment_id: null, payment_status: "pending",
    payment_confirmed_at: null, total: 1000, usuario_id: null,
    // El pedido de la alerta antigua además está archivado.
    archived_at: id === OLD_ALERT_ORDER_ID ? "2026-02-01T00:00:00.000Z" : null,
  }
}

type Call = { path: string; search: URLSearchParams; body: unknown }
type RpcMode = "ok" | "error" | "invalid" | "invalid_row" | "empty"
interface Options {
  rpcFails?: boolean
  /** Respuesta de open_unconfirmed_payment_incidents en cada llamada sucesiva. */
  rpcModes?: RpcMode[]
  alertOrdersFail?: boolean
}

async function withRoute(role: string | null, run: (calls: Call[]) => Promise<void>, options: Options = {}) {
  const previousEnv = { ...process.env }
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://unconfirmed-access.invalid"
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "test-anon"
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service"
  const calls: Call[] = []
  const claims = mock.method(AuthClient.prototype, "getClaims", async () => (
    role === null ? { data: null, error: new Error("invalid") } : { data: { claims: { sub: "actor-id" } }, error: null }))
  const fetchMock = mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input))
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as unknown : null
    calls.push({ path: url.pathname, search: url.searchParams, body })
    const search = url.searchParams
    if (url.pathname === "/rest/v1/profiles") {
      return search.get("id")?.startsWith("eq.")
        ? Response.json({ id: "actor-id", email: null, rol: role })
        : Response.json([])
    }
    if (url.pathname === "/rest/v1/ordenes") {
      const idFilter = search.get("id")
      if (idFilter?.startsWith("eq.")) return Response.json([orderRow(Number(idFilter.slice(3)), "2026-11-25T10:00:00.000Z")])
      if (idFilter?.startsWith("in.")) {
        if (options.alertOrdersFail) return Response.json({ code: "57014", message: "canceling statement due to statement timeout" }, { status: 500 })
        const ids = idFilter.slice(4, -1).split(",").map(Number)
        return Response.json(ids.map((id) => orderRow(id, null)))
      }
      return Response.json([orderRow(ORDER_ID, "2026-11-25T10:00:00.000Z")])
    }
    if (url.pathname === "/rest/v1/order_audit_events") {
      const orderIds = (search.get("order_id") ?? "").replace(/^in\.\(|\)$/g, "").split(",").map(Number)
      const actions = search.get("action")?.replace(/^in\.\(|\)$/g, "").split(",").map((value) => value.replace(/^"|"$/g, ""))
      return Response.json(ALL_EVENTS.filter((event) => orderIds.includes(event.order_id) && (!actions || actions.includes(event.action))))
    }
    if (url.pathname === "/rest/v1/rpc/open_unconfirmed_payment_incidents") {
      const mode = options.rpcModes?.shift() ?? (options.rpcFails ? "error" : "ok")
      if (mode === "error") return Response.json({ code: "42883", message: "function does not exist" }, { status: 404 })
      if (mode === "invalid") return Response.json({ unexpected: true })
      if (mode === "invalid_row") return Response.json([{ audit_event_id: 1, order_id: null }, { audit_event_id: ALERT.id, order_id: ORDER_ID }])
      if (mode === "empty") return Response.json([])
      return Response.json([
        { audit_event_id: OLD_ALERT.id, order_id: OLD_ALERT_ORDER_ID, created_at: OLD_ALERT.created_at },
        { audit_event_id: ALERT.id, order_id: ORDER_ID, created_at: ALERT.created_at },
      ])
    }
    return Response.json([])
  })
  const errors = mock.method(console, "error", () => {})
  try {
    await run(calls)
  } finally {
    claims.mock.restore(); fetchMock.mock.restore(); errors.mock.restore()
    for (const key of ["NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_ANON_KEY", "SUPABASE_SERVICE_ROLE_KEY"]) {
      if (previousEnv[key] === undefined) delete process.env[key]; else process.env[key] = previousEnv[key]
    }
  }
}

const request = (query: string, token: string | null = "user-token") => new Request(`http://localhost/api/admin/pedidos?${query}`, {
  headers: token ? { Authorization: `Bearer ${token}` } : {},
})

async function bodyOf(response: Response) {
  const text = await response.text()
  return {
    text,
    json: JSON.parse(text) as {
      pedidos: Array<{ id: number; archived_at?: string | null; admin_visible_at?: string | null; order_audit_events: Array<{ action: string }> }>
      paymentIncidentsStatus?: string
    },
  }
}

test("sin autenticación 401 y cliente 403: nunca se consultan pedidos ni auditoría", async () => {
  const route = await import("../../app/api/admin/pedidos/route")
  await withRoute(null, async (calls) => {
    assert.equal((await route.GET(request(`id=${ORDER_ID}`, null))).status, 401)
    assert.equal((await route.GET(request("view=notifications", "bad-token"))).status, 401)
    assert.equal(calls.filter((call) => call.path !== "/rest/v1/profiles").length, 0)
  })
  await withRoute("cliente", async (calls) => {
    for (const query of [`id=${ORDER_ID}`, "view=notifications", ""]) {
      const response = await route.GET(request(query))
      assert.equal(response.status, 403, query)
      assert.doesNotMatch(await response.text(), /mp_approved_payment_unconfirmed|184957976477/)
    }
    assert.ok(calls.every((call) => call.path === "/rest/v1/profiles"), "un rechazo nunca toca datos")
  })
})

test("operador, detalle del pedido: sin la alerta, sin su resolución y sin el id del pago; conserva el resto del historial", async () => {
  const route = await import("../../app/api/admin/pedidos/route")
  await withRoute("operador", async () => {
    const response = await route.GET(request(`id=${ORDER_ID}`))
    assert.equal(response.status, 200)
    const { text, json } = await bodyOf(response)
    assert.doesNotMatch(text, /mp_approved_payment_unconfirmed/)
    assert.doesNotMatch(text, /184957976477|6477/)
    assert.deepEqual(json.pedidos[0].order_audit_events.map((event) => event.action).sort(), ["mp_chargeback_detected", "status_changed"],
      "el operador conserva los eventos que ya veía (incluido el contracargo)")
  })
})

test("operador, campana: no consulta alertas de pago sin confirmar ni las recibe", async () => {
  const route = await import("../../app/api/admin/pedidos/route")
  await withRoute("operador", async (calls) => {
    const response = await route.GET(request("view=notifications"))
    assert.equal(response.status, 200)
    const { text, json } = await bodyOf(response)
    assert.doesNotMatch(text, /mp_approved_payment_unconfirmed|184957976477/)
    assert.deepEqual(json.pedidos.map((pedido) => pedido.id), [ORDER_ID], "sin pedidos extra por alertas financieras")
    assert.equal(calls.filter((call) => call.path === "/rest/v1/rpc/open_unconfirmed_payment_incidents").length, 0)
    const incidentQuery = calls.find((call) => call.path === "/rest/v1/order_audit_events")
    assert.ok(incidentQuery)
    assert.doesNotMatch(incidentQuery.search.get("action") ?? "", /mp_approved_payment_unconfirmed/)
    assert.deepEqual(json.pedidos[0].order_audit_events.map((event) => event.action), ["mp_chargeback_detected"])
    assert.equal("paymentIncidentsStatus" in json, false, "el operador tampoco recibe el estado de la consulta financiera")
  })
})

for (const role of ["admin", "super_admin"]) {
  test(`${role}: recibe la alerta con su resolución en el detalle`, async () => {
    const route = await import("../../app/api/admin/pedidos/route")
    await withRoute(role, async () => {
      const response = await route.GET(request(`id=${ORDER_ID}`))
      assert.equal(response.status, 200)
      const { json } = await bodyOf(response)
      assert.deepEqual(json.pedidos[0].order_audit_events.map((event) => event.action).sort(),
        ["audit_incident_resolved", "mp_approved_payment_unconfirmed", "mp_chargeback_detected", "status_changed"])
    })
  })

  test(`${role}: la campana suma la alerta ABIERTA antigua aunque el pedido esté fuera del circuito`, async () => {
    const route = await import("../../app/api/admin/pedidos/route")
    await withRoute(role, async (calls) => {
      const response = await route.GET(request("view=notifications"))
      assert.equal(response.status, 200)
      const { json } = await bodyOf(response)
      assert.equal(json.paymentIncidentsStatus, "ok")
      assert.deepEqual(json.pedidos.map((pedido) => pedido.id).sort((a, b) => a - b), [ORDER_ID, OLD_ALERT_ORDER_ID])
      const old = json.pedidos.find((pedido) => pedido.id === OLD_ALERT_ORDER_ID)
      assert.deepEqual(old?.order_audit_events.map((event) => event.action), ["mp_approved_payment_unconfirmed"])
      assert.equal(old?.admin_visible_at, null, "fuera del circuito operativo")
      assert.ok(old?.archived_at, "y archivado: igual llega a la campana")
      // Sólo se piden los pedidos que faltan, nunca el historial de auditoría completo.
      const extra = calls.filter((call) => call.path === "/rest/v1/ordenes" && call.search.get("id")?.startsWith("in."))
      assert.deepEqual(extra.map((call) => call.search.get("id")), [`in.(${OLD_ALERT_ORDER_ID})`])
      const rpc = calls.filter((call) => call.path === "/rest/v1/rpc/open_unconfirmed_payment_incidents")
      assert.equal(rpc.length, 1)
      assert.ok(calls.every((call) => call.path !== "/rest/v1/order_audit_events" || call.search.get("order_id")?.startsWith("in.")),
        "la auditoría siempre se acota a los pedidos cargados")
    })
  })
}

test("si la consulta de alertas abiertas falla, la campana sigue con el resto e informa estado DESCONOCIDO (nunca cero)", async () => {
  const route = await import("../../app/api/admin/pedidos/route")
  for (const role of ["admin", "super_admin"]) {
    await withRoute(role, async () => {
      const response = await route.GET(request("view=notifications"))
      assert.equal(response.status, 200)
      const { text, json } = await bodyOf(response)
      assert.deepEqual(json.pedidos.map((pedido) => pedido.id), [ORDER_ID], "las demás notificaciones siguen disponibles")
      assert.equal(json.paymentIncidentsStatus, "unavailable")
      assert.doesNotMatch(text, /42883|function does not exist/, "sin detalles técnicos")
    }, { rpcFails: true })
  }
})

test("respuesta inválida de la RPC (no es una lista o trae filas ilegibles): estado desconocido, no cero", async () => {
  const route = await import("../../app/api/admin/pedidos/route")
  for (const mode of ["invalid", "invalid_row"] as const) {
    await withRoute("admin", async () => {
      const { json } = await bodyOf(await route.GET(request("view=notifications")))
      assert.equal(json.paymentIncidentsStatus, "unavailable", mode)
      assert.deepEqual(json.pedidos.map((pedido) => pedido.id), [ORDER_ID])
    }, { rpcModes: [mode] })
  }
})

test("consulta exitosa sin alertas abiertas: estado ok con cero confirmado", async () => {
  const route = await import("../../app/api/admin/pedidos/route")
  await withRoute("admin", async (calls) => {
    const { json } = await bodyOf(await route.GET(request("view=notifications")))
    assert.equal(json.paymentIncidentsStatus, "ok")
    assert.deepEqual(json.pedidos.map((pedido) => pedido.id), [ORDER_ID])
    assert.equal(calls.filter((call) => call.search.get("id")?.startsWith("in.")).length, 0)
  }, { rpcModes: ["empty"] })
})

test("si fallan los pedidos de las alertas: estado desconocido y el resto de la campana sigue", async () => {
  const route = await import("../../app/api/admin/pedidos/route")
  await withRoute("admin", async () => {
    const response = await route.GET(request("view=notifications"))
    assert.equal(response.status, 200)
    const { json } = await bodyOf(response)
    assert.equal(json.paymentIncidentsStatus, "unavailable")
    assert.deepEqual(json.pedidos.map((pedido) => pedido.id), [ORDER_ID])
  }, { alertOrdersFail: true })
})

test("recuperación: tras un fallo, la consulta siguiente devuelve el estado real con la alerta antigua", async () => {
  const route = await import("../../app/api/admin/pedidos/route")
  await withRoute("admin", async () => {
    const failed = await bodyOf(await route.GET(request("view=notifications")))
    assert.equal(failed.json.paymentIncidentsStatus, "unavailable")
    const recovered = await bodyOf(await route.GET(request("view=notifications")))
    assert.equal(recovered.json.paymentIncidentsStatus, "ok")
    assert.deepEqual(recovered.json.pedidos.map((pedido) => pedido.id).sort((a, b) => a - b), [ORDER_ID, OLD_ALERT_ORDER_ID])
  }, { rpcModes: ["error", "ok"] })
})

test("el estado de la consulta sólo viaja en la campana, nunca en el listado ni el detalle", async () => {
  const route = await import("../../app/api/admin/pedidos/route")
  await withRoute("admin", async (calls) => {
    for (const query of [`id=${ORDER_ID}`, ""]) {
      const { json } = await bodyOf(await route.GET(request(query)))
      assert.equal("paymentIncidentsStatus" in json, false, query)
    }
    assert.equal(calls.filter((call) => call.path === "/rest/v1/rpc/open_unconfirmed_payment_incidents").length, 0)
  }, { rpcFails: true })
})

test("cliente: las rutas de su cuenta descartan la alerta y su resolución (lista blanca de acciones)", async () => {
  const { toCustomerSafeOrderAuditEvents } = await import("../orders/customer-order-audit-view")
  const safe = toCustomerSafeOrderAuditEvents(ALL_EVENTS)
  assert.doesNotMatch(JSON.stringify(safe), /mp_approved_payment_unconfirmed|184957976477|audit_incident_resolved/)
})
