import assert from "node:assert/strict"
import test, { mock } from "node:test"

// P1 n.º 6: los pedidos de Mercado Pago cancelados que la conciliación
// posterior no pudo verificar llegan a la campana de Admin/Super Admin; si la
// cola no puede leerse, se avisa en lugar de mostrar cero.

async function notificationsFor(role: string, queue: () => Response) {
  const env = { ...process.env }
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://cancelled-bell.invalid"
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "test-anon"
  const { supabase } = await import("../supabase/client")
  const { getAdminNotifications } = await import("./admin-notifications")
  const queries: URL[] = []
  const mocks = [
    mock.method(supabase.auth, "getSession", async () => ({ data: { session: { access_token: "token", user: { id: "admin-1" } } }, error: null })),
    mock.method(supabase.auth, "getUser", async () => ({ data: { user: { id: "admin-1" } }, error: null })),
    mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const raw = String(input instanceof Request ? input.url : input)
      if (raw.startsWith("/api/admin/pedidos?")) return Response.json({ pedidos: [], total: 0, paymentIncidentsStatus: "ok" })
      if (raw === "/api/admin/inventory/notification-diagnostics") return Response.json({ integrity: [], diagnostics: [] })
      if (raw === "/api/admin/arca/alerts") return Response.json({ alerts: { certificate: { state: "valid", threshold: null, expiresAt: null, label: "Vigente", message: "" }, configuration: { expected: false, valid: false }, failedEmails: 0, pendingObligationOrderIds: [] } })
      const url = new URL(raw)
      assert.equal(url.host, "cancelled-bell.invalid", `petición inesperada: ${raw}`)
      assert.ok(!init?.method || init.method === "GET" || init.method === "HEAD", "la campana sólo lee")
      const accept = new Headers(init?.headers).get("accept") ?? ""
      if (url.pathname === "/rest/v1/profiles") {
        return Response.json(accept.includes("vnd.pgrst.object") ? { rol: role } : [])
      }
      if (url.pathname === "/rest/v1/mercadopago_cancelled_order_reconciliation") {
        queries.push(url)
        return queue()
      }
      return Response.json(accept.includes("vnd.pgrst.object") ? null : [])
    }),
  ]
  const warns = mock.method(console, "warn", () => {})
  const errors = mock.method(console, "error", () => {})
  try {
    return { summary: await getAdminNotifications(), queries }
  } finally {
    for (const item of mocks) item.mock.restore()
    warns.mock.restore(); errors.mock.restore()
    process.env = env
  }
}

const UNVERIFIABLE = [
  { order_id: 41, unverifiable_at: "2026-12-01T10:00:00.000Z" },
  { order_id: 7, unverifiable_at: "2026-11-30T10:00:00.000Z" },
]

for (const role of ["admin", "super_admin"]) {
  test(`${role}: los pedidos cancelados sin conciliar son una alerta accionable`, async () => {
    const { summary, queries } = await notificationsFor(role, () => Response.json(UNVERIFIABLE))
    assert.equal(queries.length, 1)
    assert.equal(queries[0].searchParams.get("review_pending"), "eq.true", "un pedido revisado deja de alertar")
    const alert = summary.notifications.find((item) => item.id === "mp-cancelled-orders-reconciliation:unverifiable")
    assert.ok(alert)
    assert.equal(alert.kind, "action")
    assert.equal(alert.title, "2 pedidos cancelados sin conciliar con Mercado Pago")
    assert.match(alert.body, /#BX-1041, #BX-1007/)
  })
}

test("un solo pedido sin conciliar: lleva a la vista de pago de ese pedido", async () => {
  const { summary } = await notificationsFor("admin", () => Response.json([UNVERIFIABLE[0]]))
  const alert = summary.notifications.find((item) => item.id === "mp-cancelled-orders-reconciliation:unverifiable")
  assert.ok(alert)
  assert.equal(alert.actionLabel, "Revisar pedido")
  assert.equal(alert.actionUrl, "/admin/pedidos/41?tab=pago")
})

test("cola ilegible: aviso visible en lugar de un cero, sin detalles técnicos", async () => {
  const { summary } = await notificationsFor("admin", () => Response.json({ code: "42P01", message: "relation does not exist" }, { status: 404 }))
  const warning = summary.notifications.find((item) => item.id === "mp-cancelled-orders-reconciliation:unavailable")
  assert.ok(warning)
  assert.doesNotMatch(JSON.stringify(summary.notifications), /42P01|relation/)
})

test("sin pedidos no verificables: no hay alerta", async () => {
  const { summary } = await notificationsFor("admin", () => Response.json([]))
  assert.ok(!summary.notifications.some((item) => item.id.startsWith("mp-cancelled-orders-reconciliation:")))
})

test("operador: no consulta la conciliación financiera", async () => {
  const { queries } = await notificationsFor("operador", () => Response.json(UNVERIFIABLE))
  assert.equal(queries.length, 0)
})
