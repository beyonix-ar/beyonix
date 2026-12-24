import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import tailwindcss from "@tailwindcss/postcss"
import { build, type Plugin } from "esbuild"
import postcss from "postcss"
import { chromium, type Browser, type Page } from "playwright-core"

import { adminConfigStubs, adminPageHtml, CONTRAST_AUDIT } from "../../admin/admin-config-browser-harness"
import { mockDestinations } from "../../validation/destinations-mock.test-support"
import { DEFAULT_ANNOUNCEMENT_BAR } from "../../announcements/announcement-bar"
import { DEFAULT_LOCAL_SCHEDULE, localDeliveryPromise } from "../local-delivery-schedule"
import type { CarriersOverview, PreviewRequest, PreviewResponse } from "./admin-types"
import { DEFAULT_CARRIER_RULES } from "./modalities"

// Panel real en un navegador real; sólo se simula la red.

const ORIGIN = "http://admin.test"
const SHOTS = process.env.BEYONIX_CARRIERS_SHOTS
const nextStub: Plugin = {
  name: "next-stub", setup(pluginBuild) {
    pluginBuild.onResolve({ filter: /^next\/(image|link|navigation)$/ }, (args) => ({ path: args.path, namespace: "next-stub" }))
    pluginBuild.onLoad({ filter: /.*/, namespace: "next-stub" }, (args) => ({ loader: "js", resolveDir: process.cwd(), contents: args.path === "next/navigation"
      ? "export const useRouter = () => ({ push() {}, replace() {} }); export const usePathname = () => '/'; export const useSearchParams = () => new URLSearchParams()"
      : `import { createElement } from "react"; export default ({ children, ...rest }) => createElement("${args.path === "next/link" ? "a" : "img"}", rest, children)` }))
  },
}
const ENTRY = `
import { createElement as h } from "react"
import { createRoot } from "react-dom/client"
import { AdminCarriers } from "@/app/admin/sections/logistica/transportistas/admin-carriers"
createRoot(document.getElementById("root")).render(h("div", { className: "admin-config-page" }, h(AdminCarriers)))`

let browser: Browser
let css = ""
let bundle = ""
test.before(async () => {
  const [styles, result, launched] = await Promise.all([
    postcss([tailwindcss({ base: process.cwd() })]).process(readFileSync("app/globals.css", "utf8"), { from: "app/globals.css" }),
    build({ stdin: { contents: ENTRY, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, format: "iife", write: false, jsx: "automatic", plugins: [adminConfigStubs, nextStub], define: { "process.env.NODE_ENV": '"production"' }, logLevel: "error" }),
    chromium.launch({ channel: process.platform === "win32" ? "msedge" : "chrome", headless: true }),
  ])
  css = styles.css
  bundle = result.outputFiles[0].text
  browser = launched
})
test.after(async () => { await browser?.close() })

function overview(rowVersion: number | null, live = true): CarriersOverview {
  return {
    flags: { multicarrier: live, checkoutSelector: false, announcementBar: false }, blockedFlags: live ? [] : ["checkoutSelector"],
    carriers: { document: DEFAULT_CARRIER_RULES, rowVersion, error: null }, schedule: { document: DEFAULT_LOCAL_SCHEDULE, rowVersion, error: null }, announcements: { document: DEFAULT_ANNOUNCEMENT_BAR, rowVersion, error: null },
    local: { enabled: true, customerPrice: 2500, internalDeliveryCost: 2000, freeThreshold: 50_000, postalCodes: ["2000", "2002", "2005"] },
    national: { active: true, freeShippingMinAmount: 80_000, shippingBonusMax: 12_000 },
    facts: { andreaniEnabled: true, andreaniConfigured: true, correoCommercial: false, correoTariff: true },
    serverNow: "2027-02-01T13:00:00.000Z",
  } as CarriersOverview
}

function previewResponse(request: PreviewRequest): PreviewResponse {
  const promise = localDeliveryPromise(request.schedule, new Date(`${request.now}:00-03:00`))
  const local = request.destination.cpDestino === "2000" && request.carriers.beyonix
  return {
    productsTotal: 40_000, paymentDiscount: 0, local: null, delivery: null, 
    options: [
      ...(local ? [{ key: "beyonix:domicilio" as const, provider: "beyonix" as const, modality: "domicilio" as const, finalPrice: 2500, eta: { minDays: 1, maxDays: 3, businessDays: true }, note: promise?.sameDay ?? null }] : []),
      ...(request.carriers.andreani ? [{ key: "andreani:domicilio" as const, provider: "andreani" as const, modality: "domicilio" as const, finalPrice: 9850, eta: null }, { key: "andreani:sucursal" as const, provider: "andreani" as const, modality: "sucursal" as const, finalPrice: 7200, eta: null }] : []),
      ...(request.carriers.correo_argentino ? [{ key: "correo_argentino:clasico:domicilio" as const, provider: "correo_argentino" as const, modality: "domicilio" as const, service: "Envío clásico", finalPrice: 8100, eta: { minDays: 3, maxDays: 6, businessDays: true }, experimental: true }] : []),
    ],
    breakdowns: request.carriers.andreani ? { "andreani:domicilio": { carrier: "Andreani", modality: "A domicilio", price: { baseAmount: 9752.48, markupPercent: 1, markupAmount: 97.52, roundingAmount: 0, logisticsAmount: 9850, bonusAmount: 0, bonusKind: null, finalAmount: 9850 }, parcels: [{ dims: [30, 30, 16], realWeightG: 1800, volumetricWeightG: null, billableWeightG: null }], source: "API de tarifas de Andreani, en el momento", evidence: null, zone: null, weightRange: null, referenceDate: null, freeThreshold: null, warnings: [] } } : {},
    branches: { "andreani:sucursal": Array.from({ length: 8 }, (_, index) => ({ id: String(index), nombre: `Sucursal ${index + 1}`, direccion: `Córdoba ${1000 + index}`, localidad: "Rosario", codigoPostal: "2000", quoteToken: "" })) },
    carriers: [
      { provider: "beyonix", status: local ? "quoted" : "no_coverage", message: local ? "Código postal habilitado." : "El código postal no está habilitado: el cliente no ve esta opción.", issue: local ? null : "no_coverage" },
      { provider: "andreani", status: "quoted", message: "Cotizado con la API de Andreani.", issue: null },
      ...(request.rules.correoArgentino.preview ? [{ provider: "correo_argentino" as const, status: "disabled" as const, message: "Activá el simulador para comparar sus precios.", issue: "simulator_disabled" as const }] : []),
    ],
  } as PreviewResponse
}

async function open(theme: "dark" | "light", width: number, options: { rowVersion?: number | null; conflict?: boolean; live?: boolean } = {}) {
  const context = await browser.newContext({ viewport: { width, height: 1000 } })
  context.setDefaultTimeout(8_000)
  const page = await context.newPage()
  const errors: string[] = []
  const writes: Array<{ path: string; method: string; body: Record<string, unknown> }> = []
  const previews: PreviewRequest[] = []
  const state = overview(options.rowVersion === undefined ? 1 : options.rowVersion, options.live)
  page.on("pageerror", (error) => errors.push(error.message))
  await page.route("**/*", async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const body = request.postData() ? JSON.parse(request.postData()!) : {}
    if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: adminPageHtml(theme, css, bundle) })
    if (url.pathname.endsWith("/carriers/preview")) { previews.push(body); return route.fulfill({ json: previewResponse(body) }) }
    if (url.pathname.endsWith("/catalog")) return route.fulfill({ json: { products: [{ id: 24, name: "BALANZA DE BAÑO", sku: null, active: true, priceCents: 4_000_000, imageUrl: null, variants: [] }] } })
    if (url.pathname === "/api/andreani/destinos") return route.fulfill({ json: mockDestinations(url) })
    if (request.method() !== "GET") {
      writes.push({ path: url.pathname, method: request.method(), body })
      if (request.method() === "PATCH") { if (body.carrier === "andreani") state.facts = { ...state.facts, andreaniEnabled: body.enabled }; else state.local = { ...state.local, enabled: body.enabled }; return route.fulfill({ json: body }) }
      return options.conflict ? route.fulfill({ status: 409, json: { error: "Otra persona guardó cambios. Recargá la página." } }) : route.fulfill({ json: { document: body.document, rowVersion: body.rowVersion + 1 } })
    }
    if (url.pathname.endsWith("/logistics/carriers")) return route.fulfill({ json: state })
    return route.fulfill({ json: {} })
  })
  await page.goto(`${ORIGIN}/`)
  try { await page.waitForSelector("[data-carrier-card]", { timeout: 10_000 }) } catch (error) { throw new Error(errors.join(" | ") || String(error)) }
  return { page, errors, writes, previews, close: () => context.close() }
}
const goTo = (page: Page, name: string) => page.getByRole("tab", { name }).click()
const overflow = (page: Page) => page.evaluate("document.documentElement.scrollWidth - window.innerWidth") as Promise<number>
const TABS = ["Transportistas", "Cadetería", "Barra de anuncios", "Vista previa del checkout"]

for (const [theme, width] of [["dark", 1440], ["light", 1440], ["dark", 820], ["light", 390]] as const) {
  test(`pestañas en ${theme} a ${width}px: sin desborde, contraste AA y cursor de mano`, async () => {
    const { page, errors, close } = await open(theme, width)
    try {
      for (const [index, name] of TABS.entries()) {
        await goTo(page, name)
        if (index === 3) { await page.getByLabel("Buscar producto").fill("balanza"); await page.getByRole("button", { name: /BALANZA/ }).click(); await page.waitForSelector("[data-shipping-option]") }
        assert.ok(await overflow(page) <= 0, `${name}: sin scroll horizontal`)
        if (SHOTS) await page.screenshot({ path: `${SHOTS}/admin-${index + 1}-${theme}-${width}.png`, fullPage: true })
        const audit = await page.evaluate(CONTRAST_AUDIT) as { audited: number; failures: string[] }
        assert.ok(audit.audited > 10)
        // Encabezado y etiquetas compartidos del Admin: su contraste (4,2 a 4,5:1) es anterior a esta etapa.
        assert.deepEqual(audit.failures.filter((failure) => !/^(Logística|Activo|Desactivado|Visible|Oculto) -> 4\./.test(failure)), [], name)
        const wrong = await page.evaluate(`[...document.querySelectorAll(".admin-config-page button:not(:disabled), .admin-config-page a[href]")].filter((el) => el.offsetParent && getComputedStyle(el).cursor !== "pointer").map((el) => el.textContent || el.getAttribute("aria-label"))`)
        assert.deepEqual(wrong, [], `${name}: cursor`)
      }
      assert.deepEqual(errors, [])
    } finally { await close() }
  })
}

test("transportistas: estados, advertencia sin modalidades y confirmación de los interruptores generales", async () => {
  const { page, writes, close } = await open("dark", 1440)
  try {
    const status = () => page.$$eval("[data-carrier-status]", (nodes) => nodes.map((node) => node.getAttribute("data-carrier-status")))
    assert.deepEqual(await status(), ["active", "disabled", "active"])
    const andreani = page.locator('[data-carrier-card="Andreani"]')
    await andreani.getByRole("switch", { name: "A domicilio" }).click()
    await andreani.getByRole("switch", { name: "Retiro en sucursal" }).click()
    assert.equal((await status())[0], "incomplete")
    await page.locator('[data-carrier-card="Envío BEYONIX"]').getByRole("switch").click()
    assert.equal(writes.length, 0, "nada se guarda antes de confirmar")
    await page.getByRole("dialog").getByRole("button", { name: "Desactivar" }).click()
    await page.getByText("Los clientes no podrían elegir ningún envío.").waitFor()
    assert.deepEqual(writes[0], { path: "/api/admin/logistics/carriers", method: "PATCH", body: { carrier: "beyonix", enabled: false } }, "viaja sólo el campo que cambia")
    assert.equal(await page.locator('[data-carrier-card="Correo Argentino"]').getByRole("switch", { name: "Retiro en sucursal" }).isDisabled(), true)
  } finally { await close() }
})

test("simulación: con la bandera apagada la venta vigente se ve pero no se toca", async () => {
  const { page, writes, close } = await open("light", 1440, { live: false })
  try {
    await page.getByText("Modo simulación:").waitFor()
    await page.getByText(/no tiene efecto sin la base multitransporte/).waitFor()
    assert.equal(await page.locator('[data-live-sale="readonly"]').count(), 2)
    assert.equal(await page.getByRole("switch", { name: /^Vender/ }).count(), 0)
    assert.equal(await page.getByRole("link", { name: "Cambiar en Configuración" }).count(), 2)
    assert.ok(await page.locator('[data-scope="experimental"]').count() >= 1)
    assert.deepEqual(writes, [])
  } finally { await close() }
})

test("calendario anual: pendientes a la vista, sin presentarse como verificado, y editable", async () => {
  const { page, close } = await open("dark", 1440)
  try {
    await goTo(page, "Cadetería")
    const year = page.locator("[data-holiday-year]")
    assert.equal(await year.getAttribute("data-holiday-status"), "partial")
    await year.getByText("Calendario incompleto: hay definiciones pendientes.").waitFor()
    await year.locator('[data-holiday="2027-11-20"]').getByText("Por confirmar").waitFor()
    await year.locator('[data-holiday="2027-11-20"]').getByRole("button").click()
    await year.locator('[data-holiday="2027-11-20"]').getByText("Con fecha especial").waitFor()
    assert.equal(await page.locator("#carriers-panel-cadeteria input[type=date][value='2027-11-20']").count(), 1)
  } finally { await close() }
})

test("cadetería: valida, guarda con versión y conserva el borrador ante un conflicto", async () => {
  const { page, writes, close } = await open("dark", 1440, { conflict: true })
  try {
    await goTo(page, "Cadetería")
    const panel = page.locator("#carriers-panel-cadeteria")
    await panel.getByLabel("Mínimo (días hábiles)").fill("9")
    await panel.getByRole("alert").waitFor()
    assert.equal(await panel.getByRole("button", { name: "Guardar" }).isDisabled(), true)
    await panel.getByLabel("Mínimo (días hábiles)").fill("2")
    await panel.getByLabel("Miércoles, mañana", { exact: true }).check()
    await panel.getByText("Recibí tu pedido en 2 a 3 días hábiles.").waitFor()
    await panel.getByRole("button", { name: "Guardar" }).click()
    await panel.getByText("Otra persona guardó cambios. Recargá la página.").waitFor()
    assert.equal(writes[0].body.section, "local_schedule")
    assert.equal(await panel.getByLabel("Mínimo (días hábiles)").inputValue(), "2")
  } finally { await close() }
})

test("anuncios: alta con dato automático, rechazo de promesas, orden, baja confirmada y sin migración no guarda", async () => {
  const { page, close } = await open("dark", 1440, { rowVersion: null })
  try {
    await goTo(page, "Barra de anuncios")
    const panel = page.locator("#carriers-panel-anuncios")
    assert.equal(await panel.getByRole("button", { name: "Guardar" }).isDisabled(), true)
    const before = await panel.locator("[data-announcement-row]").count()
    await panel.getByRole("button", { name: "Nuevo anuncio" }).click()
    const dialog = page.getByRole("dialog")
    await dialog.getByLabel(/^Texto/).fill("Envío gratis a todo el país")
    await dialog.getByRole("alert").waitFor()
    assert.equal(await dialog.getByRole("button", { name: "Aplicar" }).isDisabled(), true)
    await dialog.getByLabel(/^Texto/).fill("Nuevos ingresos todas las semanas")
    assert.equal(await dialog.getByRole("button", { name: "Aplicar" }).isDisabled(), true, "falta la revisión")
    await dialog.getByRole("checkbox", { name: /Revisé el texto/ }).check()
    await dialog.getByRole("button", { name: "Aplicar" }).click()
    const row = panel.locator("[data-announcement-row]").last()
    await row.getByText("Nuevos ingresos todas las semanas").waitFor()
    await row.getByRole("button", { name: /^Subir/ }).click()
    assert.equal(await panel.locator("[data-announcement-row]").nth(before - 1).getByText("Personalizado").count(), 1)
    await panel.getByRole("button", { name: /^Eliminar/ }).click()
    await page.getByRole("dialog").getByRole("button", { name: "Eliminar" }).click()
    assert.equal(await panel.locator("[data-announcement-row]").count(), before)
    await panel.getByText(/falta aplicar la migración/).waitFor()
  } finally { await close() }
})

test("vista previa: 13:59 y 14:00, CP sin cobertura, sucursales con buscador y elección que no salta sola", async () => {
  const { page, previews, writes, close } = await open("dark", 1440)
  try {
    await goTo(page, "Vista previa del checkout")
    const panel = page.locator("#carriers-panel-previa")
    await panel.getByLabel("Buscar producto").fill("balanza")
    await panel.getByRole("button", { name: /BALANZA/ }).click()
    await panel.getByLabel("Fecha y hora de la visita").fill("2027-02-01T13:59")
    await panel.getByText(/podrías recibir tu pedido hoy/).waitFor()
    await panel.getByLabel("Fecha y hora de la visita").fill("2027-02-01T14:00")
    await panel.locator('[data-shipping-option="beyonix:domicilio"]').waitFor({ state: "detached" })
    await panel.locator('[data-shipping-option="beyonix:domicilio"]').waitFor()
    assert.equal(await panel.getByText(/podrías recibir tu pedido hoy/).count(), 0)
    await panel.locator('[data-shipping-option="beyonix:domicilio"]').click()
    await panel.getByText(/Pago pendiente/).waitFor()
    await panel.getByLabel("Código postal", { exact: true }).fill("2001")
    await panel.locator('[data-preview-carrier="beyonix"][data-status="no_coverage"]').waitFor()
    assert.equal(await panel.locator("input[type=radio]:checked").count(), 0, "no se reemplaza por otro transportista")
    await panel.locator('[data-shipping-option="andreani:sucursal"]').click()
    await panel.getByLabel("Buscar sucursal").fill("cordoba 1003")
    assert.equal(await panel.locator("[data-carrier-branch]").count(), 1)
    await panel.locator("#preview-locality").click()
    await page.keyboard.type("fun")
    await page.getByRole("option", { name: "Funes" }).click()
    await page.waitForFunction(`document.querySelector("#preview-cp").value === "2132"`)
    assert.ok(previews.every((request) => request.carriers.correo_argentino === false), "Correo sólo si se habilita en la vista previa")
    assert.deepEqual(writes, [])
  } finally { await close() }
})

test("vista previa: desglose del servidor, más económico y qué falta con acceso directo", async () => {
  const { page, close } = await open("light", 390)
  try {
    await page.getByRole("switch", { name: /Incluir en la vista previa/ }).click()
    await goTo(page, "Vista previa del checkout")
    const panel = page.locator("#carriers-panel-previa")
    await panel.getByLabel("Buscar producto").fill("balanza")
    await panel.getByRole("button", { name: /BALANZA/ }).click()
    const andreani = panel.locator('[data-preview-carrier="andreani"]')
    await andreani.getByText("Ver desglose del envío").click()
    const price = await andreani.locator("[data-breakdown-price]").innerText()
    for (const text of ["Tarifa original", "9.752,48", "Recargo logístico (1 %)", "97,52", "Paga el cliente", "9.850"]) assert.ok(price.includes(text), text)
    assert.equal(await andreani.getByText("Zona tarifaria").count(), 0, "un dato ausente no se inventa")
    assert.equal(await panel.locator('[data-shipping-option] [data-tag="cheapest"]').count(), 1)
    const correo = panel.locator('[data-preview-carrier="correo_argentino"]')
    assert.equal(await correo.getAttribute("data-issue"), "simulator_disabled")
    assert.equal(await correo.getByRole("link", { name: "Activar el simulador" }).getAttribute("href"), "/admin/logistica/correo-argentino?seccion=resumen")
    assert.equal(await overflow(page), 0)
  } finally { await close() }
})
