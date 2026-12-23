import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import tailwindcss from "@tailwindcss/postcss"
import { build, type Plugin } from "esbuild"
import postcss from "postcss"
import { chromium, type Browser, type Page } from "playwright-core"

import { DEFAULT_ANNOUNCEMENT_BAR, resolveAnnouncements, type PublicAnnouncementBar } from "./announcement-bar"
import { buildShippingOptionGroups, type ShippingOptionInput } from "../shipping/multicarrier/option-cards"

// Barra del Home con el SiteHeader real, y selector de envíos del checkout, en
// un navegador real. Sólo se simulan sesión, carrito y red.

const SHOTS = process.env.BEYONIX_CARRIERS_SHOTS
const stubs: Plugin = {
  name: "storefront-stubs",
  setup(pluginBuild) {
    const channel = "const channel = { on() { return channel }, subscribe() { return channel } };"
    const modules: Record<string, string> = {
      "@/context/auth-context": "export function useAuth() { return { user: null, isLoading: false, isInternal: false, logout() {} } }",
      "@/context/cart-context": "export function useCart() { return { cart: [], total: 0, openCart() {} } }",
      "@/context/customer-credit-context": "export function useCustomerCredit() { return { balance: 0 } }",
      "@/context/account-theme-context": "export function useAccountTheme() { return { theme: document.documentElement.getAttribute('data-account-theme'), toggleTheme() {} } }",
      "@/hooks/use-order-notifications": "export function useOrderNotifications() { return { notificationCount: 0, notificationTone: 'neutral', notificationGroups: { payment: 0, shipping: 0, claim: 0, cancellation: 0, mercadolibre_return: 0 }, notifications: [], loading: false, error: null, reloadNotificationCount() {} } }",
      "@/lib/supabase/queries/store": "export async function getStoreCategorias() { return [] }",
      "@/lib/supabase/client": `${channel} export const supabase = { auth: { getSession: async () => ({ data: { session: null } }) }, channel: () => channel, removeChannel: async () => "ok" }; export async function getSafeSupabaseSession() { return null } export function clearSupabaseBrowserSession() {} export function isInvalidRefreshTokenError() { return false } export function isMissingAuthSessionError() { return false }`,
      "@/lib/supabase/queries/customer-notifications": "export async function getCustomerNotifications() { return [] } export function isCustomerNotificationWithinRetention() { return true } export async function markCustomerNotificationRead() {} export async function markAllCustomerNotificationsRead() {} export async function dismissExpiredReadCustomerNotifications() {}",
      "next/navigation": "export function useRouter() { return { push() {}, replace() {}, prefetch() {} } } export function usePathname() { return '/' }",
      "next/link": "import { createElement, forwardRef } from 'react'; export default forwardRef(function Link({ href, prefetch, ...props }, ref) { return createElement('a', { ...props, href: String(href), ref }) })",
    }
    for (const name of Object.keys(modules)) pluginBuild.onResolve({ filter: new RegExp(`^${name.replace(/[/.]/g, "\\$&")}$`) }, () => ({ path: name, namespace: "stub" }))
    pluginBuild.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({ contents: modules[args.path], loader: "js", resolveDir: process.cwd() }))
  },
}
const ENTRY = `
import { useState } from "react"
import { createRoot } from "react-dom/client"
import { SiteHeader } from "@/components/site-header"
import { HomeAnnouncementBar } from "@/components/announcement-bar"
import { ShippingSelector } from "@/components/checkout/shipping-selector"
function Home() { return <><SiteHeader /><main className="min-h-screen beyonix-home-bg"><HomeAnnouncementBar initial={window.__BAR} /><div className="pt-18 lg:pt-20"><div data-content style={{ height: 2400 }}>Contenido</div></div></main></> }
function Selector() {
  const [key, setKey] = useState(null)
  return <main className="checkout-page min-h-screen bg-[#05070A] p-4 font-heading text-white"><div style={{ maxWidth: 760, margin: "0 auto" }}><ShippingSelector groups={window.__GROUPS} selectedKey={key} onSelect={setKey} loading={window.__LOADING} /></div></main>
}
createRoot(document.getElementById("root")).render(window.__VIEW === "home" ? <Home /> : <Selector />)
`
const BAR: PublicAnnouncementBar = {
  items: resolveAnnouncements(DEFAULT_ANNOUNCEMENT_BAR, { local: { freeThreshold: 50_000, businessDaysText: "1 a 3 días hábiles", deliveryText: "Plazo habitual: 1 a 3 días hábiles desde que se acredita el pago.", sameDay: { cutoff: "14:00", expiresAt: "2027-02-01T17:00:00.000Z" } }, national: { bonusFrom: 80_000, bonusCap: 12_000 } }, { date: "2027-02-01", time: "10:00" }).visible,
  speed: "normal", separator: DEFAULT_ANNOUNCEMENT_BAR.separator, coverage: { postalCodes: ["2000", "2002"], price: 2500, freeThreshold: 50_000, deliveryText: "Plazo habitual: 1 a 3 días hábiles desde que se acredita el pago." }, serverNow: "2027-02-01T13:00:00.000Z", refreshInMs: 300_000,
}
const OPTIONS: ShippingOptionInput[] = [
  { key: "beyonix:domicilio", provider: "beyonix", modality: "domicilio", finalPrice: 0, previousPrice: 2500, eta: { minDays: 1, maxDays: 3, businessDays: true }, note: "Con pago acreditado antes de las 14 h, podrías recibir tu pedido hoy." },
  { key: "correo_argentino:clasico:domicilio", provider: "correo_argentino", modality: "domicilio", service: "Envío clásico", finalPrice: 8100, eta: { minDays: 3, maxDays: 6, businessDays: true } },
  { key: "andreani:domicilio", provider: "andreani", modality: "domicilio", finalPrice: 1850, previousPrice: 13_850, eta: null },
  { key: "andreani:sucursal", provider: "andreani", modality: "sucursal", finalPrice: 7200, eta: null },
]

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

async function open(view: "home" | "selector", theme: "light" | "dark", width: number, { bar = BAR, reduced = false, loading = false }: { bar?: PublicAnnouncementBar | null; reduced?: boolean; loading?: boolean } = {}) {
  const context = await browser.newContext({ viewport: { width, height: 800 }, reducedMotion: reduced ? "reduce" : "no-preference" })
  const page = await context.newPage()
  const errors: string[] = []
  let served: PublicAnnouncementBar | null = bar
  page.on("pageerror", (error) => errors.push(error.message))
  const globals = `window.process={env:{NODE_ENV:"production"}};window.__VIEW=${JSON.stringify(view)};window.__BAR=${JSON.stringify(bar)};window.__LOADING=${loading};window.__GROUPS=${JSON.stringify(buildShippingOptionGroups(OPTIONS))}`
  await page.route("**/*", (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === "/") return route.fulfill({ contentType: "text/html", body: `<!doctype html><html lang="es" data-account-theme="${theme}" data-account-scope><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body class="bg-beyonix-page" style="margin:0"><div class="relative z-10"><div id="root"></div></div><script>${globals}</script><script>${bundle}</script></body></html>` })
    if (path === "/api/store/announcements") return route.fulfill({ json: { bar: served } })
    return route.abort()
  })
  await page.goto("http://store.test/")
  await page.waitForSelector(view === "home" ? "[data-content]" : "[data-shipping-selector]", { timeout: 10_000 })
  return { page, errors, serve: (next: PublicAnnouncementBar | null) => { served = next }, close: () => context.close() }
}
const overflow = (page: Page) => page.evaluate("document.documentElement.scrollWidth - window.innerWidth") as Promise<number>
const box = (page: Page, selector: string) => page.evaluate(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { top: r.top, bottom: r.bottom, height: r.height, width: r.width } })()`) as Promise<{ top: number; bottom: number; height: number; width: number }>
const shift = (page: Page) => page.evaluate(`new DOMMatrix(getComputedStyle(document.querySelector(".announcement-bar-track")).transform).m41`) as Promise<number>

for (const [theme, width] of [["dark", 1440], ["light", 1440], ["dark", 820], ["light", 390], ["dark", 360]] as const) {
  test(`barra en ${theme} a ${width}px: pegada al header, negra, continua y sin desborde`, async () => {
    const { page, errors, close } = await open("home", theme, width)
    try {
      const style = await page.evaluate(`(() => { const s = getComputedStyle(document.querySelector(".announcement-bar")); return [s.backgroundColor, s.color, s.backgroundImage, s.backdropFilter, s.fontFamily] })()`) as string[]
      assert.deepEqual(style.slice(0, 4), ["rgb(0, 0, 0)", "rgb(255, 255, 255)", "none", "none"])
      const header = await box(page, "header")
      const bar = await box(page, ".announcement-bar")
      assert.ok(bar.top <= header.bottom, `sin hueco bajo el header: ${bar.top} / ${header.bottom}`)
      assert.ok(bar.bottom - header.bottom <= 42, `compacta: ${bar.bottom - header.bottom}`)
      assert.ok((await box(page, ".announcement-bar-list li")).top >= header.bottom, "el header no tapa el texto")
      assert.ok((await box(page, "[data-content]")).top >= bar.bottom - 1, "no tapa el contenido")
      assert.ok(await overflow(page) <= 0)
      const first = await shift(page)
      await page.waitForTimeout(400)
      assert.ok(await shift(page) < first, "avanza de derecha a izquierda")
      const [list, screen] = [(await box(page, ".announcement-bar-list")).width, width]
      assert.ok(list * 2 >= screen + list, `dos copias cubren la pantalla sin huecos: ${list} / ${screen}`)
      assert.equal(await page.locator(".announcement-bar-list[aria-hidden=true][inert]").count(), 1)
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/home-${theme}-${width}.png` })
      await page.mouse.wheel(0, 600)
      await page.waitForTimeout(150)
      const [stuckHeader, stuckBar] = [await box(page, "header"), await box(page, ".announcement-bar")]
      assert.ok(stuckBar.top <= stuckHeader.bottom && stuckBar.bottom > stuckHeader.bottom + 30, "acompaña al header fijo")
      assert.deepEqual(errors, [])
    } finally { await close() }
  })
}

test("pausa accesible, movimiento reducido y detalle de zonas", async () => {
  const { page, close } = await open("home", "dark", 1440)
  try {
    await page.getByRole("button", { name: "Pausar anuncios" }).focus()
    await page.keyboard.press("Enter")
    await page.getByRole("button", { name: "Reanudar anuncios" }).waitFor()
    // La pausa se aplica en el cuadro siguiente: la referencia se toma después.
    await page.evaluate("new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(null))))")
    const paused = await shift(page)
    await page.waitForTimeout(250)
    assert.equal(await shift(page), paused)
    assert.doesNotMatch((await page.locator(".announcement-bar-viewport").innerText()), /\b200\d\b/, "la barra no lista códigos postales")
    await page.evaluate(`document.querySelector(".announcement-bar-action").focus()`)
    await page.keyboard.press("Enter")
    const dialog = page.getByRole("dialog")
    await dialog.getByText("2002").waitFor()
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/home-zonas.png` })
    await page.keyboard.press("Escape")
    assert.equal(await dialog.count(), 0)
  } finally { await close() }
  const reduced = await open("home", "dark", 1440, { reduced: true })
  try {
    const still = await shift(reduced.page)
    await reduced.page.waitForTimeout(250)
    assert.equal(await shift(reduced.page), still)
  } finally { await reduced.close() }
})

test("sin anuncios válidos la barra no deja espacio, también si se desactiva con la página abierta", async () => {
  const empty = await open("home", "dark", 390, { bar: null })
  try {
    assert.equal(await empty.page.locator(".announcement-bar, .announcement-bar-slot").count(), 0)
  } finally { await empty.close() }
  const { page, serve, close } = await open("home", "dark", 390, { bar: { ...BAR, refreshInMs: 300 } })
  try {
    await page.locator(".announcement-bar").waitFor()
    serve(null)
    await page.locator(".announcement-bar-slot").waitFor({ state: "detached", timeout: 5_000 })
  } finally { await close() }
})

for (const [theme, width] of [["dark", 1440], ["light", 1440], ["light", 820], ["dark", 390], ["light", 360]] as const) {
  test(`selector de envíos en ${theme} a ${width}px`, async () => {
    const { page, errors, close } = await open("selector", theme, width)
    try {
      assert.deepEqual(await page.locator("[data-shipping-group]").evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-shipping-group"))), ["domicilio", "sucursal"])
      assert.ok(await overflow(page) <= 0)
      const card = page.locator('[data-shipping-option="andreani:domicilio"]')
      assert.equal(await card.evaluate((node) => getComputedStyle(node).cursor), "pointer")
      const size = (await card.boundingBox())!
      await card.click({ position: { x: size.width - 6, y: size.height - 6 } })
      assert.equal(await card.locator("input").isChecked(), true, "toda la tarjeta selecciona")
      await page.keyboard.press("ArrowDown")
      assert.equal(await card.locator("input").isChecked(), false, "flechas del teclado")
      await card.click()
      const clipped = await page.locator(".shipping-selector-card").evaluateAll((nodes) => nodes.filter((node) => node.scrollWidth > node.clientWidth + 1).length)
      assert.equal(clipped, 0)
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/selector-${theme}-${width}.png`, fullPage: true })
      assert.deepEqual(errors, [])
    } finally { await close() }
  })
}
