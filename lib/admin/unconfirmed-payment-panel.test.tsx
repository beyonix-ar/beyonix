import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test, { mock } from "node:test"
import { JSDOM } from "jsdom"
import { act, createElement } from "react"

// Panel "Incidentes de pago" del detalle del pedido con la alerta "Pago
// aprobado pendiente de confirmación": mensaje claro, datos mínimos,
// resolución manual y cierre automático al confirmarse el pago.

const ALERT_EVENT = {
  id: 77, order_id: 31, actor_type: "system", action: "mp_approved_payment_unconfirmed",
  created_at: "2026-11-27T15:00:00.000Z",
  metadata: { paymentId: "184957976477", amount: 1000, expectedAmount: 1000, paymentMatch: "valid", paymentTypeId: "account_money", incidentKey: "mp_approved_unconfirmed:31:184957976477" },
}

const PENDING_ORDER = {
  id: 31, total: 1000, estado: "pendiente", financial_status: "pending_payment", payment_method_id: "mercadopago",
  payment_status: "pending", payment_id: null, payment_confirmed_at: null,
  order_audit_events: [ALERT_EVENT],
}

test("Admin: alerta de pago aprobado sin confirmar visible, accionable y que se cierra al confirmarse", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost" })
  const originals = new Map<string, PropertyDescriptor | undefined>()
  for (const [key, value] of Object.entries({
    window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node, navigator: dom.window.navigator, BroadcastChannel: undefined, IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }
  const env = { ...process.env }
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://unconfirmed-payment.invalid"
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "test-anon"
  const { supabase } = await import("../supabase/client")
  const session = mock.method(supabase.auth, "getSession", async () => ({ data: { session: { access_token: "token" } }, error: null }))
  const { PaymentIncidentsPanel } = await import("../../app/admin/sections/pedidos/payment-incidents-panel")
  const { createRoot } = await import("react-dom/client")

  const calls: Array<{ path: string; body: unknown }> = []
  const fetchMock = mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const path = String(input)
    calls.push({ path, body: init?.body ? JSON.parse(String(init.body)) : null })
    if (path === "/api/admin/orders/31/audit-incidents/77/resolve") {
      return Response.json({ resolution: { resolution: "resolved", note: "Confirmado manualmente en Mercado Pago", resolved_at: "2026-11-27T16:00:00.000Z" } })
    }
    throw new Error(`Petición inesperada: ${path}`)
  })

  let current: Record<string, unknown> = PENDING_ORDER
  const root = createRoot(document.getElementById("root")!)
  const render = async () => act(async () => {
    root.render(createElement(PaymentIncidentsPanel, { pedido: current as never, onUpdated: (next) => { current = next as never; void render() } }))
  })
  const text = () => document.body.textContent ?? ""
  const button = (label: string) => [...document.querySelectorAll("button")].find((node) => node.textContent?.trim() === label)
  const click = async (node: Element | undefined) => { assert.ok(node); await act(async () => (node as HTMLElement).click()) }

  try {
    await render()
    assert.match(text(), /Pago aprobado pendiente de confirmación/)
    assert.match(text(), /Mercado Pago informa que el pago de este pedido fue aprobado, pero BEYONIX todavía no registró su confirmación\. Revisá el estado del pago antes de realizar otras operaciones\./)
    assert.match(text(), /Importe informado: \$\s?1\.000/)
    assert.match(text(), /Medio: Dinero en cuenta/)
    assert.doesNotMatch(text(), /184957976477/, "nunca el id completo del pago")
    assert.ok(button("Marcar como resuelto") && button("Marcar como falso positivo"), "accionable")

    // Resolución manual por el canal existente (sólo Admin/Super Admin en la base).
    await click(button("Marcar como resuelto"))
    const textarea = document.querySelector("textarea") as HTMLTextAreaElement
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!
      setter.call(textarea, "Confirmado manualmente en Mercado Pago")
      textarea.dispatchEvent(new dom.window.Event("input", { bubbles: true }))
    })
    await click(button("Confirmar"))
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)))
    assert.deepEqual(calls.map((call) => call.path), ["/api/admin/orders/31/audit-incidents/77/resolve"])
    assert.deepEqual(calls[0].body, { resolution: "resolved", note: "Confirmado manualmente en Mercado Pago" })
    assert.match(text(), /Resuelto/)
    assert.equal(button("Marcar como resuelto"), undefined)

    // Pago confirmado por el webhook con ese mismo pago: sin acción, queda en el historial.
    current = { ...PENDING_ORDER, estado: "pagado", financial_status: "payment_confirmed", payment_status: "approved", payment_id: "184957976477", payment_confirmed_at: "2026-11-27T16:30:00.000Z" }
    await render()
    assert.match(text(), /Pago aprobado pendiente de confirmación/)
    assert.match(text(), /Pago confirmado el/)
    assert.equal(button("Marcar como resuelto"), undefined)
    assert.equal(button("Marcar como falso positivo"), undefined)

    // Importe que no coincide: nunca se presenta como pago válido del pedido.
    current = { ...PENDING_ORDER, order_audit_events: [{ ...ALERT_EVENT, id: 78, metadata: { ...ALERT_EVENT.metadata, amount: 10, paymentMatch: "amount_mismatch" } }] }
    await render()
    assert.match(text(), /Pago aprobado que no coincide con el pedido/)
    assert.match(text(), /No es un pago válido del pedido/)
    assert.match(text(), /Importe del pedido: \$\s?1\.000/)
  } finally {
    await act(async () => root.unmount())
    fetchMock.mock.restore()
    session.mock.restore()
    process.env = env
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete (globalThis as Record<string, unknown>)[key]
    }
  }
})

test("acceso: la alerta sólo llega a Admin y Super Admin y nunca cambia el pedido para hacerlo visible", () => {
  const route = readFileSync(new URL("../../app/api/admin/pedidos/route.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n")
  // Permisos efectivos: ver unconfirmed-payment-access-route.test.ts (ruta real por rol).
  const block = route.slice(route.indexOf("const unconfirmedPaymentIncidentsPromise"), route.indexOf("let ordersQuery"))
  assert.match(block, /notificationView && canViewUnconfirmedPaymentIncidents\(auth\.profile\.rol\)/)
  assert.match(block, /loadOpenUnconfirmedPaymentOrderIds\(auth\.admin\)/)
  assert.doesNotMatch(block, /\.update\(|\.insert\(/, "sólo lectura")
  const loader = readFileSync(new URL("../orders/unconfirmed-payment-incidents-server.ts", import.meta.url), "utf8")
  assert.doesNotMatch(loader, /\.update\(|\.insert\(|\.upsert\(|\.delete\(/, "sólo lectura")

  const notifications = readFileSync(new URL("./admin-notifications.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n")
  assert.match(notifications, /isAdminOrderVisible\(order\) \|\|\s*\(financialAlerts && hasOpenUnconfirmedPaymentIncident\(order\)\)/)
  assert.match(notifications, /financialAlerts \|\| notification\.eventKey !== `payment:payment_unconfirmed:\$\{orderId\}`/)

  const detail = readFileSync(new URL("../../app/admin/sections/pedidos/admin-pedidos.tsx", import.meta.url), "utf8")
  assert.match(detail, /activeView === "pago" && capabilities\.canManageFinancials && \(\s*<PaymentIncidentsPanel/)
})
