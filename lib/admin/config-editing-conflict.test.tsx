import assert from "node:assert/strict"
import test, { mock } from "node:test"
import { JSDOM } from "jsdom"
import { act } from "react"

// Bloques reales de envíos y stock (los que usan Transportistas y Configuración) y un servidor en memoria que
// aplica la misma regla de versión que PATCH /api/admin/settings: el guardado
// de Envío BEYONIX se rechaza (409) si la fila ya no es la que se leyó.

const LOCAL = { enabled: true, customerPrice: 2500, internalDeliveryCost: 2000, freeThreshold: 50_000, postalCodes: ["2000"], returnReservationDays: 3 }
const SHIPPING = { defaultShippingCost: 9000, freeShippingMinAmount: 75_000, shippingBonusMax: 12_000, freeShippingMode: "full", logisticsBaseSubsidy: 3000 }
type Local = typeof LOCAL

function createServer() {
  const state = {
    local: LOCAL as Local, version: 1, shipping: SHIPPING, stock: { criticalStockThreshold: 3, lowStockThreshold: 6, availableStockThreshold: 7 },
    patches: [] as Array<Record<string, unknown>>, reads: 0, failReads: false,
  }
  const stamp = (version: number) => `2026-12-23T12:00:00.${String(version).padStart(6, "0")}+00:00`
  const overview = () => ({
    settings: {
      shipping: state.shipping, stock: state.stock, andreaniCommercial: { enabled: true },
      pricing: { transferDiscountPercent: 10, nationalTaxesIncidencePercent: 21 }, customerCreditPayments: { mercadoPagoSurchargePercent: 0, mercadoPagoMinimumAmount: 10_000 },
    },
    shippingQuote: { logisticsMarkupPercent: 3 }, localDelivery: state.local, localDeliveryVersion: stamp(state.version),
  })
  return {
    state, stamp,
    /** Otro administrador guarda desde su propia sesión. */
    otherAdmin(change: Partial<Local>) { state.local = { ...state.local, ...change }; state.version += 1 },
    handle(init?: RequestInit) {
      if (init?.method !== "PATCH") {
        state.reads += 1
        return state.failReads ? Response.json({ error: "caída" }, { status: 500 }) : Response.json(overview())
      }
      const patch = JSON.parse(String(init.body)) as Record<string, unknown>
      state.patches.push(patch)
      if (patch.localDelivery) {
        if (patch.localDeliveryVersion !== stamp(state.version)) return Response.json({ code: "LOCAL_DELIVERY_CHANGED", error: "Otra persona cambió Envío BEYONIX mientras editabas." }, { status: 409 })
        state.local = patch.localDelivery as Local
        state.version += 1
      }
      if (patch.shipping) state.shipping = patch.shipping as typeof SHIPPING
      if (patch.stock) state.stock = patch.stock as typeof state.stock
      return Response.json(overview())
    },
  }
}

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: "http://localhost" })
for (const [key, value] of Object.entries({ window: dom.window, self: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, HTMLAnchorElement: dom.window.HTMLAnchorElement, Node: dom.window.Node, navigator: dom.window.navigator, BroadcastChannel: undefined, IS_REACT_ACT_ENVIRONMENT: true })) {
  Object.defineProperty(globalThis, key, { value, writable: true, configurable: true })
}
process.env.NEXT_PUBLIC_SUPABASE_URL = "https://local-test.invalid"
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "local-test-key"

async function open(server: ReturnType<typeof createServer>) {
  const { createRoot } = await import("react-dom/client")
  const { supabase } = await import("../supabase/client")
  mock.method(supabase.auth, "getSession", async () => ({ data: { session: { access_token: "test-token" } }, error: null }))
  mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const path = String(input)
    if (path === "/api/admin/settings") return server.handle(init)
    return Response.json(path.includes("banner") || path.includes("local-test.invalid") ? [] : {})
  })
  const { ShippingBlocks } = await import("./shipping-blocks.test-support")
  const { AppRouterContext } = await import("next/dist/shared/lib/app-router-context.shared-runtime")
  const router = { bfcacheId: "test-router", back() {}, forward() {}, refresh() {}, hmrRefresh() {}, push() {}, replace() {}, async prefetch() {} }
  const root = createRoot(document.getElementById("root")!)
  await act(async () => root.render(<AppRouterContext.Provider value={router}><ShippingBlocks /></AppRouterContext.Provider>))
  const block = (name: string) => document.querySelector<HTMLElement>(`[data-config-block="${name}"]`)!
  const click = (name: string, selector: string) => act(async () => block(name).querySelector<HTMLButtonElement>(selector)!.click())
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!
  return {
    block,
    text: (name: string) => (block(name).textContent ?? "").replace(/\u00a0/g, " "),
    edit: (name: string) => click(name, "[data-config-edit]"),
    save: (name: string) => click(name, "[data-config-save]"),
    canSave: (name: string) => block(name).querySelector<HTMLButtonElement>("[data-config-save]")?.disabled === false,
    click,
    type: (label: string, value: string) => act(async () => {
      const input = document.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!
      setter.call(input, value)
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }))
    }),
    value: (label: string) => document.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!.value.replace(/[^\d,]/g, ""),
    conflict: (name: string) => block(name).querySelector<HTMLElement>("[data-config-conflict]"),
    close: async () => { await act(async () => root.unmount()); mock.restoreAll() },
  }
}

const PRICE = "Precio de Envío BEYONIX al cliente"
const THRESHOLD = "Subtotal de productos desde el que Envío BEYONIX es gratis"
const FREE_MIN = "Monto mínimo para acceder a envío bonificado"
const locals = (server: ReturnType<typeof createServer>) => server.state.patches.filter((patch) => patch.localDelivery) as Array<{ localDelivery: Local; localDeliveryVersion: string }>
/** Guarda otra sección: su respuesta trae la cadetería vigente. */
async function saveOtherSection(page: Awaited<ReturnType<typeof open>>, amount: string) {
  await page.edit("shipping")
  await page.type(FREE_MIN, amount)
  await page.save("shipping")
}

test("secuencia de la auditoría: habilitada v1 → llega deshabilitada v2 → editar y guardar no la reactiva", async () => {
  const server = createServer()
  const page = await open(server)
  try {
    server.otherAdmin({ enabled: false })
    await saveOtherSection(page, "80000")
    await page.edit("local-delivery")
    await page.type(PRICE, "3100")
    await page.save("local-delivery")
    const [sent] = locals(server)
    assert.equal(sent.localDelivery.enabled, false, "el borrador parte de lo que se muestra")
    assert.equal(sent.localDeliveryVersion, server.stamp(2))
    assert.deepEqual([server.state.local.enabled, server.state.local.customerPrice], [false, 3100])
  } finally { await page.close() }
})

test("edición abierta sin cambios: datos y versión se actualizan juntos", async () => {
  const server = createServer()
  const page = await open(server)
  try {
    await page.edit("local-delivery")
    server.otherAdmin({ enabled: false, customerPrice: 2700, postalCodes: ["2000", "2002"] })
    await saveOtherSection(page, "80000")
    assert.equal(page.conflict("local-delivery"), null)
    assert.equal(page.value(PRICE), "2700")
    assert.equal(page.canSave("local-delivery"), false, "sin cambios propios no hay nada que guardar")
    await page.type(THRESHOLD, "60000")
    await page.save("local-delivery")
    assert.deepEqual(server.state.local, { ...LOCAL, enabled: false, customerPrice: 2700, postalCodes: ["2000", "2002"], freeThreshold: 60_000 })
  } finally { await page.close() }
})

test("cambios propios + actualización externa: conflicto visible, sin guardar; mantener los míos sólo conserva lo editado", async () => {
  const server = createServer()
  const page = await open(server)
  try {
    await page.edit("local-delivery")
    await page.type(PRICE, "3100")
    server.otherAdmin({ enabled: false, postalCodes: ["2000", "2002"] })
    await saveOtherSection(page, "80000")
    const conflict = page.conflict("local-delivery")
    assert.ok(conflict, "el conflicto se avisa")
    assert.equal(page.value(PRICE), "3100", "el borrador se conserva")
    assert.equal(page.canSave("local-delivery"), false, "no se guarda hasta resolver")
    const rows = [...conflict.querySelectorAll("[data-conflict-field]")].map((row) => [row.getAttribute("data-conflict-field"), row.getAttribute("data-conflict-keeps")])
    assert.deepEqual(rows, [["customerPrice", "draft"], ["postalCodes", "current"]])
    assert.match((conflict.textContent ?? "").replace(/\u00a0/g, " "), /\$ 3\.100.*\$ 2\.500/)
    assert.equal(locals(server).length, 0, "nada se reenvía solo")
    await page.click("local-delivery", "[data-conflict-keep]")
    assert.equal(page.conflict("local-delivery"), null)
    assert.equal(locals(server).length, 0, "falta que el administrador guarde")
    await page.save("local-delivery")
    assert.deepEqual(server.state.local, { ...LOCAL, enabled: false, postalCodes: ["2000", "2002"], customerPrice: 3100 })
  } finally { await page.close() }
})

test("usar los valores actuales descarta el borrador, y se puede recuperar", async () => {
  const server = createServer()
  const page = await open(server)
  try {
    await page.edit("local-delivery")
    await page.type(PRICE, "3100")
    server.otherAdmin({ customerPrice: 2800 })
    await saveOtherSection(page, "80000")
    await page.click("local-delivery", "[data-conflict-discard]")
    assert.equal(page.conflict("local-delivery"), null)
    assert.equal(page.value(PRICE), "2800")
    await page.click("local-delivery", "[data-conflict-recover]")
    assert.equal(page.value(PRICE), "3100")
    assert.ok(page.conflict("local-delivery"), "recuperar vuelve a mostrar las diferencias, no guarda")
    assert.equal(locals(server).length, 0)
  } finally { await page.close() }
})

test("409 del servidor: conserva el borrador, trae los valores actuales y muestra las diferencias", async () => {
  const server = createServer()
  const page = await open(server)
  try {
    await page.edit("local-delivery")
    await page.type(PRICE, "3100")
    server.otherAdmin({ enabled: false, postalCodes: ["2000", "2002"] })
    await page.save("local-delivery")
    assert.deepEqual(locals(server).map((patch) => patch.localDeliveryVersion), [server.stamp(1)], "se guarda contra la versión que se editó, una sola vez")
    assert.equal(server.state.local.enabled, false)
    assert.ok(page.conflict("local-delivery"))
    assert.equal(page.value(PRICE), "3100")
    await page.click("local-delivery", "[data-conflict-keep]")
    await page.save("local-delivery")
    assert.deepEqual([server.state.local.enabled, server.state.local.customerPrice], [false, 3100])
    assert.match(page.text("local-delivery"), /Guardado/)
  } finally { await page.close() }
})

test("409 sin poder releer: el borrador sigue y el reintento vuelve a rechazarse, nunca pisa", async () => {
  const server = createServer()
  const page = await open(server)
  try {
    await page.edit("local-delivery")
    await page.type(PRICE, "3100")
    server.otherAdmin({ enabled: false, postalCodes: ["2000", "2002"] })
    server.state.failReads = true
    await page.save("local-delivery")
    assert.equal(page.value(PRICE), "3100")
    assert.equal(page.canSave("local-delivery"), true)
    server.state.failReads = false
    await page.save("local-delivery")
    assert.equal(server.state.local.enabled, false)
    assert.ok(page.conflict("local-delivery"))
  } finally { await page.close() }
})

test("mismo patrón en los demás bloques: Stock no muestra ni guarda valores anteriores", async () => {
  const server = createServer()
  const page = await open(server)
  try {
    server.state.stock = { criticalStockThreshold: 5, lowStockThreshold: 10, availableStockThreshold: 11 }
    await saveOtherSection(page, "80000")
    assert.match(page.text("stock"), /1 a 5/, "la lectura muestra lo guardado")
    await page.edit("stock")
    await page.type("Bajo", "12")
    server.state.stock = { criticalStockThreshold: 4, lowStockThreshold: 10, availableStockThreshold: 11 }
    await saveOtherSection(page, "90000")
    assert.ok(page.conflict("stock"))
    assert.equal(page.canSave("stock"), false)
    await page.click("stock", "[data-conflict-keep]")
    await page.save("stock")
    assert.deepEqual(server.state.stock, { criticalStockThreshold: 4, lowStockThreshold: 12, availableStockThreshold: 13 })
  } finally { await page.close() }
})

test("Cancelar durante un conflicto vuelve a los valores actuales", async () => {
  const server = createServer()
  const page = await open(server)
  try {
    await page.edit("local-delivery")
    await page.type(PRICE, "3100")
    server.otherAdmin({ customerPrice: 2800 })
    await saveOtherSection(page, "80000")
    await page.click("local-delivery", "[data-config-cancel]")
    assert.match(page.text("local-delivery"), /\$ 2\.800/)
    await page.edit("local-delivery")
    assert.equal(page.value(PRICE), "2800")
    assert.equal(page.conflict("local-delivery"), null)
  } finally { await page.close() }
})
