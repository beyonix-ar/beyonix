import assert from "node:assert/strict"
import test, { mock } from "node:test"
import { JSDOM } from "jsdom"
import { act, type ReactNode } from "react"

// Campana administrativa cuando falla la consulta de incidencias de Mercado
// Pago: getAdminNotifications, useAdminNotifications y AdminNotificationBell
// REALES contra la API simulada. Con paymentIncidentsStatus "unavailable" el
// contador nunca queda en un cero confirmado, se muestra el aviso, las demás
// notificaciones siguen y "Actualizar" vuelve a consultar hasta recuperar el
// estado real. El operador nunca lo ve.

const MESSAGE = "No pudimos verificar las incidencias de Mercado Pago. Actualizá la información para volver a consultar."

const PROOF_ORDER = {
  id: 123, created_at: "2026-11-26T10:00:00.000Z", admin_visible_at: "2026-11-26T10:00:00.000Z", estado: "pendiente",
  financial_status: "pending_payment", payment_method_id: "transferencia", payment_status: "en_revision",
  payment_proof_url: "comprobantes/123.pdf", payment_proof_uploaded_at: "2026-11-26T11:00:00.000Z", total: 1000,
  order_claims: [], order_audit_events: [], order_credit_notes: [], mercadopago_order_refunds: [],
}

// Alerta antigua abierta en un pedido fuera del circuito operativo y archivado.
const ALERT_ORDER = {
  id: 77, created_at: "2026-01-01T00:00:00.000Z", admin_visible_at: null, archived_at: "2026-02-01T00:00:00.000Z",
  estado: "pendiente", financial_status: "pending_payment", payment_method_id: "mercadopago", payment_status: "pending",
  payment_id: null, payment_confirmed_at: null, total: 1000,
  order_claims: [], order_credit_notes: [], mercadopago_order_refunds: [],
  order_audit_events: [{
    id: 400, order_id: 77, actor_type: "system", action: "mp_approved_payment_unconfirmed", created_at: "2026-01-01T00:00:00.000Z",
    metadata: { paymentId: "184957976477", amount: 1000, paymentMatch: "valid", incidentKey: "mp_approved_unconfirmed:77:184957976477" },
    audit_resolution: null,
  }],
}

type ApiState = { status?: "ok" | "unavailable"; pedidos: unknown[] }

async function withBell(role: string, run: (tools: {
  api: ApiState
  text: () => string
  badge: () => string
  open: () => Promise<void>
  click: (label: string | RegExp) => Promise<void>
  reload: () => Promise<void>
  pushes: string[]
  apiCalls: () => number
}) => Promise<void>) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: "http://localhost" })
  const originals = new Map<string, PropertyDescriptor | undefined>()
  for (const [key, value] of Object.entries({ window: dom.window, self: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, navigator: dom.window.navigator, BroadcastChannel: undefined, IS_REACT_ACT_ENVIRONMENT: true })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { value, writable: true, configurable: true })
  }
  const env = { ...process.env }
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://degraded-bell.invalid"
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "test-anon"
  const { createRoot } = await import("react-dom/client")
  const { AppRouterContext } = await import("next/dist/shared/lib/app-router-context.shared-runtime")
  const { supabase } = await import("../supabase/client")
  const { useAdminNotifications } = await import("../../hooks/use-admin-notifications")
  const { AdminNotificationsBell } = await import("../../components/admin-notifications-bell")

  const api: ApiState = { status: "ok", pedidos: [] }
  let apiCalls = 0
  const pushes: string[] = []
  const router = { bfcacheId: "test-router", back() {}, forward() {}, refresh() {}, hmrRefresh() {}, push(url: string) { pushes.push(url) }, replace() {}, async prefetch() {} }
  const mocks = [
    mock.method(supabase.auth, "getSession", async () => ({ data: { session: { access_token: "token", user: { id: "admin-1" } } }, error: null })),
    mock.method(supabase.auth, "getUser", async () => ({ data: { user: { id: "admin-1" } }, error: null })),
    mock.method(supabase, "channel", () => ({ on() { return this }, subscribe() { return this } })),
    mock.method(supabase, "removeChannel", async () => "ok"),
    mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const raw = String(input instanceof Request ? input.url : input)
      if (raw.startsWith("/api/admin/pedidos?")) {
        assert.equal(new URL(raw, "http://localhost").searchParams.get("view"), "notifications")
        apiCalls += 1
        return Response.json({ pedidos: api.pedidos, total: api.pedidos.length, ...(api.status ? { paymentIncidentsStatus: api.status } : {}) })
      }
      if (raw === "/api/admin/inventory/notification-diagnostics") return Response.json({ integrity: [], diagnostics: [] })
      if (raw === "/api/admin/arca/alerts") return Response.json({ alerts: { certificate: { state: "valid", threshold: null, expiresAt: null, label: "Vigente", message: "" }, configuration: { expected: false, valid: false }, failedEmails: 0, pendingObligationOrderIds: [] } })
      const url = new URL(raw)
      assert.equal(url.host, "degraded-bell.invalid", `petición inesperada: ${raw}`)
      assert.ok(!init?.method || init.method === "GET" || init.method === "HEAD", "la campana sólo lee")
      const accept = new Headers(init?.headers).get("accept") ?? ""
      if (url.pathname === "/rest/v1/profiles") return Response.json(accept.includes("vnd.pgrst.object") ? { rol: role } : [{ rol: role }])
      return Response.json(accept.includes("vnd.pgrst.object") ? null : [])
    }),
  ]
  const errors = mock.method(console, "error", () => {})
  const warns = mock.method(console, "warn", () => {})

  function Harness() {
    const state = useAdminNotifications(true)
    return (
      <AdminNotificationsBell
        tone={state.notificationTone}
        groups={state.notificationGroups}
        notifications={state.notifications}
        loading={state.loading}
        error={state.error}
        onRetry={() => void state.reloadNotifications()}
      />
    )
  }

  const root = createRoot(document.getElementById("root")!)
  const render = (node: ReactNode) => act(async () => root.render(<AppRouterContext.Provider value={router}>{node}</AppRouterContext.Provider>))
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)) })
  const bellButton = () => document.querySelector("button[aria-expanded]") as HTMLButtonElement
  try {
    await render(<Harness />)
    await settle()
    await run({
      api,
      text: () => document.body.textContent ?? "",
      badge: () => bellButton().getAttribute("aria-label") ?? "",
      open: async () => {
        if (bellButton().getAttribute("aria-expanded") !== "true") await act(async () => bellButton().click())
      },
      async click(label) {
        if (bellButton().getAttribute("aria-expanded") !== "true") await act(async () => bellButton().click())
        const target = [...document.querySelectorAll("button")].find((node) =>
          typeof label === "string" ? node.textContent?.includes(label) : label.test(node.textContent ?? ""))
        assert.ok(target, `botón ${label}`)
        await act(async () => target.click())
        await settle()
      },
      async reload() {
        await act(async () => { window.dispatchEvent(new dom.window.Event("beyonix:admin-notifications-changed")) })
        await settle()
      },
      pushes,
      apiCalls: () => apiCalls,
    })
  } finally {
    await act(async () => root.unmount())
    for (const item of mocks) item.mock.restore()
    errors.mock.restore(); warns.mock.restore()
    process.env = env
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete (globalThis as Record<string, unknown>)[key]
    }
  }
}

test("consulta exitosa sin incidencias: cero confirmado y sin aviso", async () => {
  await withBell("admin", async ({ api, text, badge, reload, open }) => {
    api.status = "ok"
    api.pedidos = []
    await reload()
    assert.doesNotMatch(badge(), /\d/, "sin número: no hay alertas")
    await open()
    assert.match(text(), /No hay alertas pendientes/)
    assert.doesNotMatch(text(), /No pudimos verificar/)
  })
})

for (const role of ["admin", "super_admin"]) {
  test(`${role}: RPC fallida -> aviso visible, contador distinto de cero y las demás notificaciones siguen`, async () => {
    await withBell(role, async ({ api, text, badge, reload, open }) => {
      api.status = "unavailable"
      api.pedidos = [PROOF_ORDER]
      await reload()
      assert.match(badge(), /[1-9]/, `el contador no muestra cero: ${badge()}`)
      await open()
      assert.ok(text().includes(MESSAGE), "mensaje claro para el administrador")
      assert.match(text(), /Incidencias de Mercado Pago sin verificar/)
      assert.match(text(), /Revisar pago/, "las demás notificaciones se conservan")
      assert.doesNotMatch(text(), /No hay alertas pendientes|Todo está al día/)
      assert.doesNotMatch(text(), /42883|rpc|open_unconfirmed/i, "sin detalles técnicos")
    })
  })
}

test("recuperación: 'Actualizar' vuelve a consultar (sin navegar) y el estado real reemplaza al aviso", async () => {
  await withBell("admin", async ({ api, text, badge, click, reload, open, pushes, apiCalls }) => {
    api.status = "unavailable"
    api.pedidos = []
    await reload()
    assert.match(badge(), /1/)
    const before = apiCalls()
    // Mientras tanto la consulta vuelve a funcionar y aparece la alerta antigua (archivada).
    api.status = "ok"
    api.pedidos = [ALERT_ORDER]
    await click("Incidencias de Mercado Pago sin verificar")
    assert.ok(apiCalls() > before, "volvió a consultar la API")
    assert.deepEqual(pushes, [], "no navega: actualiza")
    await open()
    assert.doesNotMatch(text(), /No pudimos verificar/)
    assert.match(text(), /Pago aprobado pendiente de confirmación/, "la alerta antigua del pedido archivado aparece")
    assert.match(badge(), /1/, "contador coherente con la alerta real")
  })
})

test("consulta exitosa con incidencias: alerta del pedido archivado fuera del circuito, sin aviso de fallo", async () => {
  await withBell("super_admin", async ({ api, text, badge, reload, open }) => {
    api.status = "ok"
    api.pedidos = [ALERT_ORDER, PROOF_ORDER]
    await reload()
    await open()
    assert.match(text(), /Pago aprobado pendiente de confirmación/)
    assert.match(text(), /Revisar pago/)
    assert.doesNotMatch(text(), /No pudimos verificar/)
    assert.match(badge(), /2/)
  })
})

test("operador: nunca ve el aviso ni la alerta financiera, aunque la API dijera 'unavailable'", async () => {
  await withBell("operador", async ({ api, text, reload, open }) => {
    api.status = "unavailable"
    api.pedidos = [ALERT_ORDER]
    await reload()
    await open()
    assert.doesNotMatch(text(), /No pudimos verificar|Incidencias de Mercado Pago|Pago aprobado pendiente/)
  })
})
