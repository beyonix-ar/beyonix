import assert from "node:assert/strict"
import test, { mock } from "node:test"

// P1 n.º 5: las incidencias abiertas de cargas de saldo de Mercado Pago (pago
// adicional, aprobado sin acreditar, sin conciliar) llegan a la campana de
// Admin/Super Admin; si no pueden leerse, se avisa en lugar de mostrar cero.

type IncidentsResponse = () => Response

async function notificationsFor(role: string, incidents: IncidentsResponse) {
  const env = { ...process.env }
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://topup-bell.invalid"
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "test-anon"
  const { supabase } = await import("../supabase/client")
  const { getAdminNotifications } = await import("./admin-notifications")
  const incidentQueries: URL[] = []
  const mocks = [
    mock.method(supabase.auth, "getSession", async () => ({ data: { session: { access_token: "token", user: { id: "admin-1" } } }, error: null })),
    mock.method(supabase.auth, "getUser", async () => ({ data: { user: { id: "admin-1" } }, error: null })),
    mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const raw = String(input instanceof Request ? input.url : input)
      if (raw.startsWith("/api/admin/pedidos?")) return Response.json({ pedidos: [], total: 0, paymentIncidentsStatus: "ok" })
      if (raw === "/api/admin/inventory/notification-diagnostics") return Response.json({ integrity: [], diagnostics: [] })
      if (raw === "/api/admin/arca/alerts") return Response.json({ alerts: { certificate: { state: "valid", threshold: null, expiresAt: null, label: "Vigente", message: "" }, configuration: { expected: false, valid: false }, failedEmails: 0, pendingObligationOrderIds: [] } })
      const url = new URL(raw)
      assert.equal(url.host, "topup-bell.invalid", `petición inesperada: ${raw}`)
      assert.ok(!init?.method || init.method === "GET" || init.method === "HEAD", "la campana sólo lee")
      const accept = new Headers(init?.headers).get("accept") ?? ""
      if (url.pathname === "/rest/v1/profiles") {
        return Response.json(accept.includes("vnd.pgrst.object") ? { rol: role } : [{ id: "client-1", nombre: "Begoña Núñez" }])
      }
      if (url.pathname === "/rest/v1/customer_credit_topup_payment_incidents") {
        incidentQueries.push(url)
        return incidents()
      }
      return Response.json(accept.includes("vnd.pgrst.object") ? null : [])
    }),
  ]
  const warns = mock.method(console, "warn", () => {})
  const errors = mock.method(console, "error", () => {})
  try {
    return { summary: await getAdminNotifications(), incidentQueries }
  } finally {
    for (const item of mocks) item.mock.restore()
    warns.mock.restore(); errors.mock.restore()
    process.env = env
  }
}

const OPEN_INCIDENTS = [
  { id: 1, topup_id: "7d1f0c2a-3b4e-4f5a-8b6c-9d0e1f2a3b4c", user_id: "client-1", reason: "additional_approved_payment", payment_id: "6002", detected_at: "2026-12-01T10:00:00.000Z" },
  { id: 2, topup_id: "8e2a1d3b-4c5f-4a6b-9c7d-0e1f2a3b4c5d", user_id: "client-1", reason: "verification_pending", payment_id: null, detected_at: "2026-12-01T09:00:00.000Z" },
]

for (const role of ["admin", "super_admin"]) {
  test(`${role}: las incidencias abiertas de cargas de saldo son alertas accionables`, async () => {
    const { summary, incidentQueries } = await notificationsFor(role, () => Response.json(OPEN_INCIDENTS))
    assert.equal(incidentQueries.length, 1)
    assert.equal(incidentQueries[0].searchParams.get("resolved_at"), "is.null", "sólo las abiertas")
    assert.equal(incidentQueries[0].searchParams.get("or"), "(reviewed_at.is.null,reason.neq.verification_pending)",
      "una verificación revisada sale de la campana; una obligación revisada sigue hasta resolverse con evidencia")
    const topupAlerts = summary.notifications.filter((item) => item.id.startsWith("balance-topup-incident:"))
    assert.deepEqual(topupAlerts.map((item) => item.title), [
      "Pago adicional aprobado en una carga de saldo",
      "Carga de saldo sin conciliar con Mercado Pago",
    ])
    assert.ok(topupAlerts.every((item) => item.kind === "action" && item.actionUrl?.startsWith("/admin/clientes#topup-incident-")))
    assert.deepEqual(topupAlerts.map((item) => item.actionUrl), ["/admin/clientes#topup-incident-1", "/admin/clientes#topup-incident-2"])
    assert.match(topupAlerts[0].body, /Pago 6002/)
    assert.ok(summary.count >= 2, "cuentan en el badge")
  })
}

test("obligación revisada: sigue en la campana y aclara que falta resolverla con evidencia", async () => {
  const reviewed = [{ ...OPEN_INCIDENTS[0], reviewed_at: "2026-12-02T10:00:00.000Z" }]
  const { summary } = await notificationsFor("admin", () => Response.json(reviewed))
  const alert = summary.notifications.find((item) => item.id === "balance-topup-incident:1")
  assert.ok(alert)
  assert.equal(alert.kind, "action")
  assert.match(alert.body, /Revisada: falta resolverla con evidencia/)
})

test("incidencia reabierta por anulación de su evidencia: vuelve como episodio nuevo (no leído)", async () => {
  const reopenedAt = "2026-12-03T15:00:00.000Z"
  const reopened = [{ ...OPEN_INCIDENTS[0], reviewed_at: "2026-12-02T10:00:00.000Z", reopened_at: reopenedAt }]
  const { summary, incidentQueries } = await notificationsFor("admin", () => Response.json(reopened))
  assert.match(String(incidentQueries[0].searchParams.get("select")), /reopened_at/)
  const alert = summary.notifications.find((item) => item.id === "balance-topup-incident:1")
  assert.ok(alert)
  assert.equal(alert.eventKey, `balance-topup-incident:1:reopened:${reopenedAt}`, "clave distinta de la ya leída antes de resolverse")
  assert.equal(alert.eventAt, reopenedAt)
  assert.equal(alert.isRead, false)
  assert.match(alert.body, /Reabierta: se anuló el crédito de saldo que la resolvía/)
  // Sin reapertura la clave no cambia (no re-notifica incidencias existentes).
  const plain = await notificationsFor("admin", () => Response.json([OPEN_INCIDENTS[0]]))
  assert.equal(plain.summary.notifications.find((item) => item.id === "balance-topup-incident:1")?.eventKey, "balance-topup-incident:1")
})

test("incidencias ilegibles: aviso visible en lugar de un cero", async () => {
  const { summary } = await notificationsFor("admin", () => Response.json({ code: "42P01", message: "relation does not exist" }, { status: 404 }))
  const warning = summary.notifications.find((item) => item.id === "balance-topup-incidents:unavailable")
  assert.ok(warning, "aviso de incidencias no verificadas")
  assert.equal(warning.kind, "action")
  assert.doesNotMatch(JSON.stringify(summary.notifications), /42P01|relation/)
})

test("operador: no consulta incidencias financieras", async () => {
  const { incidentQueries } = await notificationsFor("operador", () => Response.json(OPEN_INCIDENTS))
  assert.equal(incidentQueries.length, 0)
})
