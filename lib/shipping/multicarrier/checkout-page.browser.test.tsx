import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import tailwindcss from "@tailwindcss/postcss"
import { build, type Plugin } from "esbuild"
import postcss from "postcss"
import { chromium, type Browser, type Route } from "playwright-core"

import { mockDestinations } from "../../validation/destinations-mock.test-support.ts"

// La página REAL del checkout en un navegador real: con el selector encendido y
// apagado. Se simulan sesión, carrito, reserva de stock y red; nada sale afuera.

const SHOTS = process.env.BEYONIX_CARRIERS_SHOTS
const stubs: Plugin = {
  name: "checkout-stubs",
  setup(pluginBuild) {
    const modules: Record<string, string> = {
      "@/context/auth-context": `
        const user = { id: "u1", username: "ana", name: "Ana Núñez", email: "ana@beyonix.test", phone: "3415551234", dni: "30111222", street: "Córdoba", streetNumber: "1500", city: "Rosario", province: "Santa Fe", postalCode: window.__CP, rol: "cliente" }
        export function useAuth() { return { user, isLoading: false, isInternal: false, logout() {}, updateUser() {} } }`,
      "@/context/cart-context": `
        import { useState } from "react"
        const product = { id: 24, nombre: "BALANZA DE BAÑO", precio: 40000, stock: 20, activo: true, imagen_principal: "/x.png", producto_variantes: [], producto_imagenes: [] }
        export function useCart() {
          const [quantity, setQuantity] = useState(1)
          window.__setQuantity = setQuantity
          const [cart, setCart] = useState(null)
          const items = cart && cart[0].quantity === quantity ? cart : [{ product, color: "", image: "/x.png", quantity, variantId: null, conditionedStockId: null, variantName: null, colorHex: null, unitPrice: 40000, originalUnitPrice: null, discountReason: null }]
          if (items !== cart) setCart(items)
          return { cart: items, cartSessionId: "s1", isReady: true, total: 40000 * quantity, trackPurchase() {}, startNewCheckoutSession() {}, increaseQuantity() {}, decreaseQuantity() {}, removeFromCart() {}, openCart() {} }
        }`,
      "@/context/customer-credit-context": "const credit = { balance: 0, isLoading: false, refresh() {} }; export function useCustomerCredit() { return credit }",
      "@/context/account-theme-context": "export function useAccountTheme() { return { theme: document.documentElement.getAttribute('data-account-theme'), toggleTheme() {} } }",
      "@/lib/cart/stock-reservations": "export async function getCartStockReservation() { return { status: 'missing' } } export async function reserveCartStock() { window.__reserved = true; return { success: false, code: 'INTERNAL_ERROR' } } export async function releaseCartStock() {} export async function releaseCartStockReservation() {}",
      "@/hooks/use-commercial-refresh": "export function useCommercialRefresh() { return {} }",
      "@/hooks/use-order-notifications": "export function useOrderNotifications() { return { notificationCount: 0, notificationTone: 'neutral', notificationGroups: {}, notifications: [], loading: false, error: null, reloadNotificationCount() {} } }",
      "@/lib/analytics/track-commerce": "export function currentAnalyticsSessionId() { return null } export function trackCheckoutStarted() {}",
      "@/components/footer": "export function Footer() { return null }",
      "@/lib/supabase/client": "const channel = { on() { return channel }, subscribe() { return channel } }; export const supabase = { auth: { getSession: async () => ({ data: { session: null } }) }, channel: () => channel, removeChannel: async () => 'ok' }; export async function getSafeSupabaseSession() { return null } export function clearSupabaseBrowserSession() {} export function isInvalidRefreshTokenError() { return false } export function isMissingAuthSessionError() { return false }",
      "next/navigation": "const router = { push() {}, replace() {}, prefetch() {}, back() {} }; export function useRouter() { return router } export function usePathname() { return '/checkout' } export function useSearchParams() { return new URLSearchParams() }",
      "next/link": "import { createElement, forwardRef } from 'react'; export default forwardRef(function Link({ href, prefetch, ...props }, ref) { return createElement('a', { ...props, href: String(href), ref }) })",
      "next/image": "import { createElement } from 'react'; export default function Image({ src, alt, className }) { return createElement('img', { alt, className }) }",
      "next/dynamic": "export default function dynamic() { return function Map() { return null } }",
    }
    pluginBuild.onResolve({ filter: /branch-map-picker$/ }, () => ({ path: "next/dynamic", namespace: "stub" }))
    for (const name of Object.keys(modules)) pluginBuild.onResolve({ filter: new RegExp(`^${name.replace(/[/.]/g, "\\$&")}$`) }, () => ({ path: name, namespace: "stub" }))
    pluginBuild.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({ contents: modules[args.path], loader: "js", resolveDir: process.cwd() }))
  },
}
const ENTRY = `
import { createRoot } from "react-dom/client"
import CheckoutPage from "@/app/checkout/page"
createRoot(document.getElementById("root")).render(<CheckoutPage />)`

let browser: Browser
let css = ""
let bundle = ""
test.before(async () => {
  const [styles, result, launched] = await Promise.all([
    postcss([tailwindcss({ base: process.cwd() })]).process(readFileSync("app/globals.css", "utf8"), { from: "app/globals.css" }),
    build({ stdin: { contents: ENTRY, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, format: "iife", write: false, jsx: "automatic", plugins: [stubs], define: { "process.env.NODE_ENV": '"production"' }, logLevel: "error" }),
    chromium.launch({ channel: process.platform === "win32" ? "msedge" : "chrome", headless: true }),
  ])
  css = styles.css
  bundle = result.outputFiles[0].text
  browser = launched
})
test.after(async () => { await browser?.close() })

const RAW = (price: number) => [{ type: "domicilio", price, costCharged: price, quoteToken: "t1" }, { type: "sucursal", price: price - 2000, costCharged: price - 2000, quoteToken: "t2", branches: [] }]
const NOW = "2027-02-01T13:00:00.000Z"
const PROMISE = { usual: "Recibí tu pedido en 1 a 3 días hábiles.", shifted: false, sameDay: "Con pago acreditado antes de las 14 h, podrías recibir tu pedido hoy.", sameDayExpiresAt: "2027-02-01T17:00:00.000Z", serverNow: NOW, minDays: 1, maxDays: 3 }
const LOCAL = { status: "quoted", price: 2500, listPrice: 2500, freeThreshold: 50_000, promise: PROMISE }
const NO_LOCAL = { status: "no_coverage", price: null, listPrice: null, freeThreshold: null, promise: null }
const QUOTE = (price: number, patch: object = {}) => ({ ok: true, serverNow: NOW, andreani: { status: "quoted", options: RAW(price) }, correoArgentino: { status: "disabled", options: [] }, beyonix: LOCAL, ...patch })
/** Como el servidor: sólo responde el operador pedido. */
function only(quote: ReturnType<typeof QUOTE>, carrier: string) {
  const skipped = { status: "not_requested", options: [] }
  return { ...quote, ...(carrier === "andreani" ? {} : { andreani: skipped }), ...(carrier === "correo_argentino" ? {} : { correoArgentino: skipped }), ...(carrier === "beyonix" ? {} : { beyonix: { ...NO_LOCAL, status: "not_requested" } }) }
}
type QuoteHandler = (body: { items: Array<{ quantity: number }> }, carrier: string, route: Route) => Promise<ReturnType<typeof QUOTE> | null> | ReturnType<typeof QUOTE> | null

async function open({ selector = true, width = 1366, theme = "dark", cp = "2000", quote = () => QUOTE(9850), legacy, destinations, address = false }: {
  selector?: boolean; width?: number; theme?: string; cp?: string; quote?: QuoteHandler
  /** Respuesta de la cotización con el selector apagado; null la deja sin responder. */
  legacy?: (body: { localidad: string }) => object[] | null
  /** Catálogo territorial completo; puede retener la respuesta. */
  destinations?: (url: URL) => Promise<unknown> | void
  /** Se queda en el paso del domicilio. */
  address?: boolean
} = {}) {
  const context = await browser.newContext({ viewport: { width, height: 900 } })
  context.setDefaultTimeout(8_000)
  const page = await context.newPage()
  const errors: string[] = []
  const calls: string[] = []
  /** Destinos realmente cotizados, en orden. */
  const quoted: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  const settings = {
    shipping: { defaultShippingCost: 0, freeShippingMinAmount: 80_000, shippingBonusMax: 12_000, freeShippingMode: "full", logisticsBaseSubsidy: 0 },
    localDelivery: { enabled: true, customerPrice: 2500, freeThreshold: 50_000, postalCodes: ["2000", "2002"] }, checkoutCarriers: { primaryCarrier: "andreani", correoArgentino: false },
    ...(selector ? { shippingExperience: { selector: true, localSuspended: false } } : {}),
  }
  await page.route("**/*", async (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === "/checkout") return route.fulfill({ contentType: "text/html", body: `<!doctype html><html lang="es" data-account-theme="${theme}" data-account-scope><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body style="margin:0"><div id="root"></div><script>window.process={env:{NODE_ENV:"production"}};window.__CP="${cp}"</script><script>${bundle}</script></body></html>` })
    calls.push(`${route.request().method()} ${path}`)
    if (path === "/api/store/settings") return route.fulfill({ json: { settings } })
    if (path === "/api/account/store-benefits") return route.fulfill({ json: { benefits: [] } })
    if (path === "/api/shipping/quote") {
      const body = route.request().postDataJSON()
      quoted.push(`${body.localidad}|${body.cpDestino}`.toUpperCase())
      const answer = await quote(body, body.carriers[0], route)
      return answer ? route.fulfill({ json: only(answer, body.carriers[0]) }).catch(() => undefined) : undefined
    }
    if (path === "/api/andreani/cotizar") {
      const body = route.request().postDataJSON()
      quoted.push(`${body.localidad}|${body.cpDestino}`.toUpperCase())
      const options = legacy ? legacy(body) : RAW(9850)
      return options ? route.fulfill({ json: { options } }).catch(() => undefined) : undefined
    }
    if (path === "/api/andreani/destinos" && destinations) {
      const url = new URL(route.request().url())
      await destinations(url)
      return route.fulfill({ json: mockDestinations(url) }).catch(() => undefined)
    }
    if (path === "/api/andreani/destinos") return route.fulfill({ json: { localities: [{ id: "1", name: "Rosario" }], locality: "Rosario", postalCodes: ["2000", "2001"] } })
    return route.fulfill({ status: 404, json: {} })
  })
  await page.goto("http://store.test/checkout")
  if (address) {
    await page.locator("#cpDestino").waitFor()
    return { page, errors, calls, quoted, close: () => context.close() }
  }
  try {
    await page.getByRole("button", { name: /^Continuar/ }).first().click({ timeout: 10_000 })
    await page.locator("[data-shipping-selector], .checkout-shipping-option, [data-shipping-option]").first().waitFor({ timeout: 10_000 })
  } catch (error) {
    throw new Error(`${errors.join(" | ")} ${(await page.locator("body").innerText()).slice(0, 900)} ${calls.join(",")} ${String(error).slice(0, 200)}`)
  }
  return { page, errors, calls, quoted, close: () => context.close() }
}

for (const [theme, width] of [["dark", 1366], ["light", 820], ["dark", 390]] as const) {
  test(`checkout con selector en ${theme} a ${width}px: grupos, precios y elección explícita`, async () => {
    const { page, errors, calls, close } = await open({ theme, width })
    try {
      const card = page.locator('[data-shipping-option="andreani:domicilio"]')
      await card.waitFor()
      await page.locator('[data-shipping-option="beyonix:domicilio"]').getByText(/podrías recibir tu pedido hoy/).waitFor()
      assert.deepEqual(await page.locator("[data-shipping-option]").evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-shipping-option"))), ["beyonix:domicilio", "andreani:domicilio", "andreani:sucursal"])
      await card.click()
      assert.equal(await card.locator("input").isChecked(), true)
      assert.ok(await page.evaluate("document.documentElement.scrollWidth - window.innerWidth") as number <= 0)
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/checkout-${theme}-${width}.png`, fullPage: true })
      assert.equal(calls.filter((call) => call === "POST /api/shipping/quote").length, 3, "una consulta por operador")
      // Hasta leer la bandera pública puede salir una cotización previa: el servidor la unifica con la central
      // (misma clave en curso o caché de 60 s) y su respuesta se descarta.
      assert.ok(calls.filter((call) => call === "POST /api/andreani/cotizar").length <= 1)
      await page.getByText("1 a 3 días hábiles").waitFor()
      assert.deepEqual(errors, [])
    } finally { await close() }
  })
}

test("cambios rápidos del carrito: gana la última cotización y se conserva lo elegido", async () => {
  const { page, close } = await open({ quote: async (body) => {
    const quantity = body.items[0].quantity
    if (quantity === 2) await new Promise((resolve) => setTimeout(resolve, 900))
    return QUOTE(9000 + quantity * 100)
  } })
  try {
    const card = page.locator('[data-shipping-option="andreani:sucursal"]')
    await card.click()
    await page.evaluate("window.__setQuantity(2)")
    await card.waitFor({ state: "detached" })
    await page.evaluate("window.__setQuantity(1)")
    await card.waitFor()
    await page.waitForTimeout(1200)
    assert.match((await card.innerText()).replace(/\u00a0/g, " "), /7\.100/, "la respuesta tardía no pisa a la vigente")
    assert.equal(await card.locator("input").isChecked(), true)
  } finally { await close() }
})

test("caída de Andreani: queda Envío BEYONIX, se avisa y se puede reintentar", async () => {
  let attempts = 0
  const { page, close } = await open({ quote: (_, carrier) => (carrier === "andreani" && ++attempts === 1 ? QUOTE(9850, { andreani: { status: "error", options: [] } }) : QUOTE(9850)) })
  try {
    await page.getByText(/Algunas opciones de envío no respondieron/).first().waitFor()
    assert.equal(await page.locator("[data-shipping-option]").count(), 1)
    await page.getByRole("button", { name: "Volver a consultar envíos" }).click()
    await page.locator('[data-shipping-option="andreani:domicilio"]').waitFor()
    assert.equal(attempts, 2)
  } finally { await close() }
})

test("código postal no habilitado: Envío BEYONIX no aparece ni deja avisos", async () => {
  const { page, close } = await open({ cp: "2001", quote: () => QUOTE(9850, { beyonix: NO_LOCAL }) })
  try {
    await page.locator('[data-shipping-option="andreani:domicilio"]').waitFor()
    assert.equal(await page.locator('[data-shipping-option="beyonix:domicilio"]').count(), 0)
    assert.equal(await page.getByText(/no encontramos|no respondieron|fuera de cobertura/i).count(), 0)
  } finally { await close() }
})

test("un operador lento no bloquea: se puede elegir y continuar con los que ya respondieron", async () => {
  let release = () => {}
  const { page, close } = await open({ quote: async (_, carrier) => {
    if (carrier === "andreani") await new Promise<void>((resolve) => { release = resolve })
    return QUOTE(9850)
  } })
  try {
    await page.locator('[data-shipping-option="beyonix:domicilio"]').click()
    assert.equal(await page.getByRole("button", { name: /^Continuar/ }).first().isEnabled(), true)
    release()
    await page.locator('[data-shipping-option="andreani:domicilio"]').waitFor()
    assert.equal(await page.locator('[data-shipping-option="beyonix:domicilio"] input').isChecked(), true, "la llegada tardía no cambia la elección")
  } finally { release(); await close() }
})

test("el envío elegido deja de ofrecerse: se avisa y elige el comprador; el precio sale del servidor", async () => {
  let suspended = false
  const { page, close } = await open({ quote: () => QUOTE(9850, suspended ? { beyonix: NO_LOCAL } : { beyonix: { ...LOCAL, price: 1234 } }) })
  try {
    const local = page.locator('[data-shipping-option="beyonix:domicilio"]')
    await local.click()
    assert.match(await local.innerText(), /1\.234/, "no usa el precio de la configuración guardada en el navegador")
    suspended = true
    await page.evaluate("window.__setQuantity(2)")
    await page.getByText(/Envío BEYONIX ya no está disponible para esta compra/).waitFor()
    await page.locator('[data-shipping-option="andreani:domicilio"]').waitFor()
    assert.equal(await page.locator("[data-shipping-option] input:checked").count(), 0, "no se reemplaza solo")
    await page.locator('[data-shipping-option="andreani:domicilio"]').click()
    assert.equal(await page.getByText(/ya no está disponible para esta compra/).count(), 0)
  } finally { await close() }
})

test("suspensión próxima: fechas estimadas en lugar del plazo habitual", async () => {
  const usual = "Si el pago se acredita hoy, la entrega estimada es entre el miércoles 6/1 y el viernes 8/1."
  const { page, close } = await open({ quote: () => QUOTE(9850, { beyonix: { ...LOCAL, promise: { ...PROMISE, usual, shifted: true, sameDay: null, sameDayExpiresAt: null } } }) })
  try {
    const local = page.locator('[data-shipping-option="beyonix:domicilio"]')
    await local.getByText(usual).waitFor()
    assert.doesNotMatch(await local.innerText(), /1 a 3 días hábiles|Más rápido/)
  } finally { await close() }
})

test("'hoy' vence con la página abierta, y una respuesta demorada no reinicia la ventana", async () => {
  const soon = (ms: number) => ({ ...PROMISE, sameDayExpiresAt: new Date(Date.parse(NOW) + ms).toISOString() })
  const live = await open({ quote: () => QUOTE(9850, { beyonix: { ...LOCAL, promise: soon(2500) } }) })
  try {
    const note = live.page.getByText(/podrías recibir tu pedido hoy/)
    await note.waitFor()
    await note.waitFor({ state: "detached", timeout: 5_000 })
  } finally { await live.close() }
  const late = await open({ quote: async (_, carrier) => {
    if (carrier === "beyonix") await new Promise((resolve) => setTimeout(resolve, 1500))
    return QUOTE(9850, { beyonix: { ...LOCAL, promise: soon(1000) } })
  } })
  try {
    await late.page.locator('[data-shipping-option="beyonix:domicilio"]').waitFor()
    assert.equal(await late.page.getByText(/podrías recibir tu pedido hoy/).count(), 0)
  } finally { await late.close() }
})

test("selector apagado: el checkout actual no usa la cotización central ni los estilos nuevos", async () => {
  const { page, errors, calls, close } = await open({ selector: false })
  try {
    await page.waitForFunction(`/9\\.850/.test(document.body.innerText)`)
    assert.equal(await page.locator("[data-shipping-selector]").count(), 0)
    assert.equal(calls.includes("POST /api/shipping/quote"), false)
    assert.equal(calls.includes("POST /api/andreani/cotizar"), true)
    assert.equal(await page.getByText(/podrías recibir/).count(), 0)
    assert.deepEqual(errors, [])
  } finally { await close() }
})

for (const selector of [false, true]) {
  const name = selector ? "selector encendido" : "selector apagado"
  test(`domicilio en transición (${name}): no se cotiza hasta resolver el código postal ni se avanza si no corresponde`, async () => {
    let release = () => {}
    let gate: Promise<void> | null = null
    const { page, quoted, close } = await open({ selector, address: true, destinations: (url) => { if (url.searchParams.has("cp") && gate) return gate } })
    try {
      const next = page.getByRole("button", { name: /^Continuar/ }).first()
      await page.waitForLoadState("networkidle")
      assert.deepEqual([...new Set(quoted)], ["ROSARIO|2000"])
      quoted.length = 0
      gate = new Promise((resolve) => { release = resolve })
      await page.locator("#cpDestino").fill("2132")
      await next.dblclick()
      await page.getByText("Seguimos apenas lo encontremos").waitFor()
      assert.deepEqual(quoted, [], "localidad anterior con el código nuevo")
      release()
      await page.getByText("El código postal 2132 no corresponde a ROSARIO.").waitFor()
      await next.click()
      await page.waitForLoadState("networkidle")
      assert.deepEqual(quoted, [])
      assert.equal(await page.getByRole("heading", { name: "Método de envío" }).count(), 0, "no avanza")
      await page.getByRole("button", { name: "Funes, Santa Fe" }).click()
      await next.click()
      await page.locator('[data-shipping-option="andreani:domicilio"]').waitFor()
      assert.deepEqual([...new Set(quoted)], ["FUNES|2132"])
    } finally { release(); await close() }
  })
}

test("selector apagado: al cambiar el domicilio se cancela la cotización anterior y no se ve su precio", async () => {
  const { page, close } = await open({ selector: false, address: true, destinations: () => {}, legacy: ({ localidad }) => (localidad.toUpperCase() === "ROSARIO" ? null : RAW(7770)) })
  try {
    const cancelled = page.waitForEvent("requestfailed", (request) => request.url().endsWith("/api/andreani/cotizar"))
    await page.locator("#cpDestino").fill("2132")
    await cancelled
    await page.getByRole("button", { name: "Funes, Santa Fe" }).click()
    await page.getByRole("button", { name: /^Continuar/ }).first().click()
    await page.waitForFunction(`/7\\.770/.test(document.body.innerText)`)
    assert.doesNotMatch(await page.locator("body").innerText(), /9\.850/)
  } finally { await close() }
})

test("selector apagado: la modalidad elegida se conserva al cambiar el domicilio; si deja de ofrecerse, se avisa", async () => {
  let branches = true
  const { page, close } = await open({ selector: false, destinations: () => {}, legacy: ({ localidad }) => (localidad.toUpperCase() !== "ROSARIO" && !branches ? RAW(9850).slice(0, 1) : RAW(9850)) })
  const move = async (cp: string, place: string) => {
    await page.getByRole("button", { name: "Anterior" }).click()
    await page.locator("#cpDestino").fill(cp)
    await page.getByRole("button", { name: place }).click()
    await page.getByRole("button", { name: /^Continuar/ }).first().click()
    await page.locator('[data-shipping-option="andreani:domicilio"]').waitFor()
  }
  try {
    await page.locator('[data-shipping-option="andreani:sucursal"]').click()
    await page.getByText(/No encontramos sucursales disponibles/).waitFor()
    await move("2132", "Funes, Santa Fe")
    await page.getByText(/No encontramos sucursales disponibles/).waitFor()
    branches = false
    await move("3000", "Santa Fe, Santa Fe")
    await page.getByText(/La opción de envío que habías elegido ya no está disponible/).waitFor()
    assert.equal(await page.locator('[data-shipping-option="andreani:sucursal"]').count(), 0)
  } finally { await close() }
})

test("doble clic en Continuar avanza un solo paso", async () => {
  const { page, calls, close } = await open({ address: true, destinations: () => {} })
  try {
    await page.waitForLoadState("networkidle")
    await page.getByRole("button", { name: /^Continuar/ }).first().dblclick()
    await page.getByRole("heading", { name: "Método de envío" }).waitFor()
    assert.equal(await page.evaluate("window.__reserved === true"), false, "no reserva ni pasa al pago")
    assert.ok(calls.length > 0)
  } finally { await close() }
})
