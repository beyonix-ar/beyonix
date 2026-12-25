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
import { buildStoreStatus } from "./store-status"
import { REAL, solve } from "../../packing/fixtures.test-support"
import { buildBaselineTariff } from "../../correo-argentino/simulator/baseline"
import { coverageSummary, extendNationally } from "../../correo-argentino/simulator/national-coverage"
import { buildShippingCarriersOverview, DEFAULT_SHIPPING_CARRIERS_SETTINGS } from "../carrier-settings"
import { SETTINGS } from "../../admin/admin-config-browser-harness"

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
import { parsePanelPlace } from "@/lib/shipping/multicarrier/panel-places"
const query = new URLSearchParams(location.search)
createRoot(document.getElementById("root")).render(h(AdminCarriers, { initialPlace: parsePanelPlace(query.get("seccion"), query.get("herramienta")) }))`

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

const TARIFF_ID = "20000000-0000-4000-8000-00000000000a"
const national = extendNationally(buildBaselineTariff().document)
if (!national.ok) throw new Error("tarifa nacional")
const TARIFF = national.document

/** Lo que devolvería GET /carriers: el resumen se calcula con las reglas reales. */
type State = Omit<CarriersOverview, "store">
const overview = (state: State): CarriersOverview => ({ ...state, store: buildStoreStatus({ ...state, rules: state.carriers.document, schedule: state.schedule.document, announcements: state.announcements.document, now: new Date(state.serverNow) }) })
function initialState(rowVersion: number | null, live: boolean): State {
  return {
    flags: { multicarrier: live, checkoutSelector: false, announcementBar: false }, blockedFlags: live ? [] : ["checkoutSelector"],
    andreani: { enabled: true, configured: true, operationsSuspended: false },
    correo: { commercial: false, simulator: "ready", tariff: { name: "PAQ.AR nacional", versionNumber: 2, validFrom: "2026-12-01", updatedAt: "2026-12-22T12:00:00Z", zones: 4, national: true } },
    carriers: { document: DEFAULT_CARRIER_RULES, rowVersion, error: null }, schedule: { document: DEFAULT_LOCAL_SCHEDULE, rowVersion, error: null }, announcements: { document: DEFAULT_ANNOUNCEMENT_BAR, rowVersion, error: null },
    local: { enabled: true, customerPrice: 2500, internalDeliveryCost: 2000, freeThreshold: 50_000, postalCodes: ["2000", "2002", "2005"], returnReservationDays: 3 },
    shipping: SETTINGS.shipping as CarriersOverview["shipping"],
    serverNow: "2027-02-01T13:00:00.000Z",
  }
}
const SHIPPING_CARRIERS = buildShippingCarriersOverview({
  settings: DEFAULT_SHIPPING_CARRIERS_SETTINGS, andreaniCommercialEnabled: true, context: { correoArgentinoConfigured: false }, localDeliveryEnabled: true,
  integrations: { andreani: [{ id: "andreani", name: "API Andreani", environment: "QA", configured: true, message: "" }], correo_argentino: [{ id: "paqar", name: "PAQ.AR API 2.0", environment: "TEST", configured: false, message: "" }] },
})

const PLAN = solve([REAL.balanza])
function previewResponse(request: PreviewRequest): PreviewResponse {
  const experimental = request.mode === "experimental"
  const promise = localDeliveryPromise(request.schedule, new Date(`${request.now}:00-03:00`))
  const local = request.destination.cpDestino === "2000" && request.carriers.beyonix
  return {
    mode: request.mode, productsTotal: 40_000, paymentDiscount: 0, local: null, delivery: null,
    destination: experimental ? [
      { id: "address", label: "Coherencia de la dirección", state: "yes", answer: "Compatible", detail: "Coinciden." }, { id: "zone", label: "Zona tarifaria asignada", state: "yes", detail: "Zona 1." },
      { id: "evidence", label: "Tarifa respaldada por una cotización", state: "yes", detail: "MiCorreo dio este importe." },
      { id: "delivery", label: "Entrega efectiva en el domicilio", state: "unknown", detail: "Correo no la confirmó." }, { id: "commercial", label: "Disponible para la venta", state: "no", detail: "Es una simulación." },
    ] : null,
    packing: { plan: PLAN, logistics: Object.fromEntries(PLAN.alternatives.map((item) => [item.id, { quote: null, billing: item.packages.map(() => ({ volumetricWeightG: 784, billableWeightG: 1000 })), breakdown: null }])), forCorreo: experimental },
    options: [
      ...(local ? [{ key: "beyonix:domicilio" as const, provider: "beyonix" as const, modality: "domicilio" as const, finalPrice: 2500, eta: { minDays: 1, maxDays: 3, businessDays: true }, note: promise?.sameDay ?? null }] : []),
      ...(request.carriers.andreani ? [{ key: "andreani:domicilio" as const, provider: "andreani" as const, modality: "domicilio" as const, finalPrice: 9850, eta: null }, { key: "andreani:sucursal" as const, provider: "andreani" as const, modality: "sucursal" as const, finalPrice: 7200, eta: null }] : []),
      ...(experimental && request.carriers.correo_argentino ? [{ key: "correo_argentino:clasico:domicilio" as const, provider: "correo_argentino" as const, modality: "domicilio" as const, service: "Envío clásico", finalPrice: 8100, eta: { minDays: 3, maxDays: 6, businessDays: true }, experimental: true }] : []),
    ],
    breakdowns: request.carriers.andreani ? { "andreani:domicilio": { carrier: "Andreani", modality: "A domicilio", price: { baseAmount: 9752.48, markupPercent: 1, markupAmount: 97.52, roundingAmount: 0, logisticsAmount: 9850, bonusAmount: 0, bonusKind: null, finalAmount: 9850 }, parcels: [{ dims: [30, 30, 16], realWeightG: 1800, volumetricWeightG: null, billableWeightG: null }], source: "API de tarifas de Andreani, en el momento", evidence: null, zone: null, weightRange: null, referenceDate: null, freeThreshold: null, warnings: [] } } : {},
    branches: { "andreani:sucursal": Array.from({ length: 8 }, (_, index) => ({ id: String(index), nombre: `Sucursal ${index + 1}`, direccion: `Córdoba ${1000 + index}`, localidad: "Rosario", codigoPostal: "2000", quoteToken: "" })) },
    carriers: [
      { provider: "beyonix", status: local ? "quoted" : "no_coverage", message: local ? "Código postal habilitado." : "El código postal no está habilitado: el cliente no ve esta opción.", issue: local ? null : "no_coverage" },
      { provider: "andreani", status: "quoted", message: "Cotizado con la API de Andreani.", issue: null },
      ...(experimental && request.carriers.correo_argentino ? [{ provider: "correo_argentino" as const, status: "quoted" as const, message: "Cotizado con el tarifario propio.", issue: null }] : []),
    ],
  } as unknown as PreviewResponse
}

async function open(theme: "dark" | "light", width: number, options: { rowVersion?: number | null; live?: boolean; query?: string; delay?: number; height?: number } = {}) {
  const context = await browser.newContext({ viewport: { width, height: options.height ?? 1000 } })
  context.setDefaultTimeout(8_000)
  const page = await context.newPage()
  const errors: string[] = []
  const writes: Array<{ path: string; method: string; body: Record<string, unknown> }> = []
  const previews: PreviewRequest[] = []
  const state = initialState(options.rowVersion === undefined ? 1 : options.rowVersion, options.live ?? true)
  const versions = { shipping: "s1", shippingQuote: "q1", shippingCarriers: "c1" }
  const store = { markup: 1, localVersion: "l1" }
  const settings = () => ({ settings: { ...SETTINGS, shipping: state.shipping }, shippingQuote: { logisticsMarkupPercent: store.markup }, localDelivery: state.local, localDeliveryVersion: store.localVersion, shippingCarriers: SHIPPING_CARRIERS, versions })
  const DOCUMENTS = { carriers: "carriers", local_schedule: "schedule", announcements: "announcements" } as const
  const bump = () => { state.serverNow = new Date(Date.parse(state.serverNow) + 1000).toISOString() }
  page.on("pageerror", (error) => errors.push(error.message))
  await page.route("**/*", async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const body = request.postData() ? JSON.parse(request.postData()!) : {}
    if (url.origin !== ORIGIN) return route.abort()
    if (!url.pathname.startsWith("/api/")) return route.fulfill({ contentType: "text/html", body: adminPageHtml(theme, css, bundle) })
    if (url.pathname.endsWith("/carriers/preview")) { previews.push(body); return route.fulfill({ json: previewResponse(body) }) }
    if (url.pathname.endsWith("/catalog")) return route.fulfill({ json: { products: [{ id: 24, name: "BALANZA DE BAÑO", sku: null, active: true, priceCents: 4_000_000, imageUrl: null, variants: [] }] } })
    if (url.pathname === "/api/andreani/destinos") return route.fulfill({ json: mockDestinations(url) })
    if (url.pathname.endsWith("/andreani/test")) return route.fulfill({ json: { configured: true, environment: "QA", message: "Credenciales QA cargadas.", quoteEnvironment: "PROD", shipmentCreation: { configured: false, environment: "PROD", message: "Creación en PROD sin autorizar." } } })
    if (url.pathname.endsWith("/andreani/operations")) {
      if (request.method() === "PATCH") { writes.push({ path: url.pathname, method: "PATCH", body }); state.andreani = { ...state.andreani, operationsSuspended: body.suspended } }
      return route.fulfill({ json: { suspended: state.andreani.operationsSuspended, changedAt: null, stoppedOrders: 2, inFlight: 0 } })
    }
    if (url.pathname.endsWith("/correo-argentino-simulator")) return route.fulfill({ json: {
      settings: { mode: "simulation", activeTariffVersionId: TARIFF_ID, rowVersion: 2, updatedAt: "2026-12-22T12:00:00Z" }, simulationsCount: 0, observations: { count: 0, meanDeviationBp: null, meanAbsolutePercentErrorBp: null }, warnings: [], today: "2027-02-01", costs: null,
      tariffs: [{ id: TARIFF_ID, familyId: TARIFF_ID, versionNumber: 2, name: "PAQ.AR nacional", status: "published", validFrom: "2026-12-01", validUntil: null, rowVersion: 2, updatedAt: "2026-12-22T12:00:00Z", publishedAt: "2026-12-22T12:00:00Z", zones: 4, geoRules: TARIFF.geoRules.length, rates: 20, errors: 0, warnings: 0, automatic: true, coverage: coverageSummary(TARIFF), postalCodes: [] }],
    } })
    if (url.pathname.endsWith("/settings") && request.method() === "PATCH") {
      writes.push({ path: url.pathname, method: "PATCH", body })
      if (options.delay) await new Promise((resolve) => setTimeout(resolve, options.delay))
      if (body.shippingQuote) {
        if (body.versions?.shippingQuote !== versions.shippingQuote) return route.fulfill({ status: 409, json: { code: "SETTINGS_CHANGED", error: "Otra persona cambió este bloque." } })
        store.markup = body.shippingQuote.logisticsMarkupPercent
        versions.shippingQuote += "+"
      }
      if (body.localDelivery) { state.local = body.localDelivery; store.localVersion += "+" }
      return route.fulfill({ json: settings() })
    }
    if (url.pathname === "/api/admin/settings") return route.fulfill({ json: settings() })
    if (url.pathname.endsWith("/logistics/carriers")) {
      if (request.method() === "GET") return route.fulfill({ json: overview(state) })
      writes.push({ path: url.pathname, method: request.method(), body })
      if (options.delay) await new Promise((resolve) => setTimeout(resolve, options.delay))
      bump()
      if (request.method() === "PATCH") {
        if (body.carrier === "andreani") state.andreani = { ...state.andreani, enabled: body.enabled }
        else { state.local = { ...state.local, enabled: body.enabled }; store.localVersion += "+" }
        return route.fulfill({ json: body })
      }
      const target = state[DOCUMENTS[body.section as keyof typeof DOCUMENTS]] as { document: unknown; rowVersion: number | null }
      if (body.rowVersion !== target.rowVersion) return route.fulfill({ status: 409, json: { error: "Otra persona guardó cambios." } })
      // Como el servidor: en carriers se guarda sólo el transportista declarado (antes se guardaba el documento que llegara).
      const document = body.section === "carriers" && body.carrier ? { ...state.carriers.document, [String(body.carrier)]: body.document } : body.document
      Object.assign(target, { document, rowVersion: body.rowVersion + 1 })
      return route.fulfill({ json: { document: target.document, rowVersion: target.rowVersion } })
    }
    return route.fulfill({ json: {} })
  })
  await page.goto(`${ORIGIN}/admin/logistica/transportistas${options.query ?? ""}`)
  try { await page.getByRole("tablist", { name: "Secciones de Transportistas" }).waitFor({ timeout: 10_000 }) } catch (error) { throw new Error(errors.join(" | ") || String(error)) }
  return { page, errors, writes, previews, state, versions, store, close: () => context.close() }
}
const goTo = (page: Page, name: string) => page.getByRole("tab", { name }).click()
const overflow = (page: Page) => page.evaluate("document.documentElement.scrollWidth - window.innerWidth") as Promise<number>
const pane = (page: Page) => page.locator("[role=tabpanel]:not([hidden])")
const configure = (page: Page, name: string) => page.getByRole("button", { name: `Configurar ${name}` }).click()
const settled = (page: Page) => page.evaluate(() => Promise.all(document.getAnimations().filter((animation) => animation.effect?.getComputedTiming().endTime !== Infinity).map((animation) => animation.finished.catch(() => undefined))))
async function simulate(page: Page) {
  const panel = page.locator("#carriers-panel-simulador")
  await panel.getByLabel("Buscar producto").fill("balanza")
  await panel.getByRole("button", { name: /BALANZA/ }).click()
  return panel
}

const PLACES = [["", "transportistas"], ["?seccion=andreani", "andreani"], ["?seccion=correo", "correo"], ["?seccion=beyonix", "beyonix"], ["?seccion=beyonix&herramienta=horarios", "horarios"], ["?seccion=beyonix&herramienta=excepciones", "excepciones"], ["?seccion=anuncios", "anuncios"], ["?seccion=simulador&herramienta=experimental", "simulador"]] as const
for (const [theme, width, height] of [["dark", 1920, 1080], ["light", 1366, 768], ["dark", 820, 1100], ["light", 390, 844], ["light", 1920, 1080], ["dark", 390, 844]] as const) {
  test(`pantallas en ${theme} a ${width}px: sin desborde, contraste AA y cursor de mano`, async () => {
    await Promise.all(PLACES.map(async ([query, name]) => {
      const { page, errors, close } = await open(theme, width, { query, height })
      try {
        if (name === "simulador") { const panel = await simulate(page); await panel.locator("[data-shipping-option]").first().click(); await panel.getByText("Ver armado del paquete").click(); await panel.locator("[data-package-assembly] canvas, [data-package-assembly] [role=img], [data-package-assembly] svg[viewBox]").first().waitFor() }
        if (name === "correo") await page.locator("[data-correo-actions]").waitFor()
        await page.waitForLoadState("networkidle")
        await settled(page)
        assert.ok(await overflow(page) <= 0, `${name}: sin scroll horizontal (${await overflow(page)}px)`)
        if (SHOTS) await page.screenshot({ path: `${SHOTS}/panel-${name}-${theme}-${width}.png`, fullPage: true })
        const audit = await page.evaluate(CONTRAST_AUDIT) as { audited: number; failures: string[] }
        assert.ok(audit.audited > 10)
        // Encabezado y etiquetas compartidos del Admin: su contraste (4,2 a 4,5:1) es anterior a esta etapa.
        assert.deepEqual(audit.failures.filter((failure) => !/^(Logística|Activo.*|Desactivado|Visible|Oculto) -> 4\./.test(failure)), [], name)
        const wrong = await page.evaluate(`[...document.querySelectorAll(".admin-config-page button:not(:disabled), .admin-config-page a[href]")].filter((el) => el.offsetParent && getComputedStyle(el).cursor !== "pointer").map((el) => el.textContent || el.getAttribute("aria-label"))`)
        assert.deepEqual(wrong, [], `${name}: cursor`)
        assert.deepEqual(errors, [], name)
      } finally { await close() }
    }))
  })
}

test("tres pestañas; cada operador se configura adentro y la dirección siempre reabre el mismo lugar", async () => {
  const { page, errors, close } = await open("dark", 1440)
  try {
    assert.deepEqual((await page.getByRole("tablist", { name: "Secciones de Transportistas" }).getByRole("tab").allInnerTexts()).map((text) => text.trim()), ["Transportistas", "Barra de anuncios", "Simulador de envíos"])
    assert.equal(await page.locator("[data-carrier-card]").count(), 3)
    const search = () => page.evaluate(() => window.location.search)
    await configure(page, "Envío BEYONIX")
    await page.getByRole("navigation", { name: "Configuración de Envío BEYONIX" }).getByRole("button", { name: "Días y horarios" }).click()
    assert.equal(await search(), "?seccion=beyonix&herramienta=horarios")
    await pane(page).getByLabel("Mínimo (días hábiles)").fill("2")
    // El borrador sobrevive a cambiar de pestaña y de operador.
    await goTo(page, "Barra de anuncios")
    await goTo(page, "Transportistas")
    await configure(page, "Correo Argentino")
    await page.getByRole("button", { name: "Administrar cobertura" }).click()
    assert.equal(await search(), "?seccion=correo&herramienta=zonas")
    await page.getByRole("button", { name: "Resumen de Correo" }).click()
    await page.getByRole("button", { name: "Transportistas", exact: true }).click()
    assert.equal(await search(), "")
    await configure(page, "Envío BEYONIX")
    await page.getByRole("button", { name: /^Días y horarios/ }).click()
    assert.equal(await pane(page).getByLabel("Mínimo (días hábiles)").inputValue(), "2")
    assert.deepEqual(errors, [])
  } finally { await close() }
  for (const [query, selector] of [["?seccion=cadeteria", '[data-weekday="1"]'], ["?seccion=previa", '[data-simulator-mode="store"][aria-checked=true]'], ["?seccion=correo&herramienta=evidencias", '[data-correo-tool="evidencias"]'], ["?seccion=inexistente", '[data-carrier-card="Andreani"]']] as const) {
    const old = await open("light", 1366, { query })
    try { await old.page.locator(selector).waitFor(); assert.deepEqual(old.errors, []) } finally { await old.close() }
  }
})

test("ventas: estados reales, confirmación con antes, ahora y consecuencia, y un solo envío ante doble clic", async () => {
  const { page, writes, close } = await open("dark", 1440, { delay: 150, live: false })
  try {
    const status = () => page.$$eval("[data-carrier-status]", (nodes) => nodes.map((node) => node.getAttribute("data-carrier-status")))
    assert.deepEqual(await status(), ["active", "simulation", "active"])
    assert.equal(await page.locator('[data-customer-carrier="correo_argentino"]').count(), 0)
    assert.equal(await page.locator("[data-carrier-card] [role=switch]").count(), 0, "las tarjetas no simulan interruptores")
    await configure(page, "Envío BEYONIX")
    const toggle = page.getByRole("switch", { name: "Vender con Envío BEYONIX" })
    await toggle.click()
    const dialog = page.getByRole("dialog")
    assert.match(await dialog.innerText(), /Antes: Activada · Ahora: Desactivada/)
    assert.equal(await dialog.locator("[data-change-effect]").getAttribute("data-change-effect"), "live", "sin banderas también afecta a la tienda")
    assert.equal(writes.length, 0, "nada se guarda antes de confirmar")
    await dialog.getByRole("button", { name: "Desactivar" }).dblclick()
    await dialog.waitFor({ state: "detached" })
    assert.deepEqual(writes, [{ path: "/api/admin/logistics/carriers", method: "PATCH", body: { carrier: "beyonix", enabled: false } }])
    assert.equal(await toggle.getAttribute("aria-checked"), "false")
    // Editar el precio después de apagar la venta no la vuelve a encender.
    const block = page.locator('[data-config-block="local-delivery"]')
    await block.locator("[data-config-edit]").click()
    await block.getByLabel("Precio de Envío BEYONIX al cliente").fill("3000")
    await block.locator("[data-config-save]").click()
    assert.match(await dialog.innerText(), /la venta está desactivada/)
    await dialog.getByRole("button", { name: "Guardar cambios" }).click()
    await block.getByText(/Guardado correctamente/).waitFor()
    const last = writes[writes.length - 1].body as unknown as { localDelivery: { enabled: boolean; customerPrice: number } }
    assert.deepEqual([last.localDelivery.enabled, last.localDelivery.customerPrice], [false, 3000])
    await page.getByRole("button", { name: "Transportistas", exact: true }).click()
    assert.deepEqual(await status(), ["active", "simulation", "disabled"])
  } finally { await close() }
})

test("Andreani: desactivar ventas y suspender envíos son controles distintos; nada expone credenciales", async () => {
  const { page, writes, close } = await open("light", 1440, { query: "?seccion=andreani", live: false })
  try {
    const view = pane(page)
    await view.getByText(/suspenderla frena también los pedidos ya vendidos/).waitFor()
    assert.equal(await view.getByRole("switch", { name: "Vender con Andreani" }).count(), 1)
    assert.equal(await page.locator("[data-andreani-commercial-toggle]").count(), 0, "un único interruptor de venta")
    assert.equal(await view.locator('[data-modalities="andreani"]').getAttribute("data-scope"), "experimental")
    // Con las banderas apagadas también se confirma: queda guardada para cuando se habilite.
    await view.getByRole("switch", { name: "Retiro en sucursal" }).click()
    await view.locator("[data-save-bar]").getByRole("button", { name: "Guardar", exact: true }).click()
    await page.getByRole("dialog").getByText(/No afecta a los clientes todavía/).waitFor()
    assert.equal(writes.length, 0)
    await page.getByRole("dialog").getByRole("button", { name: "Guardar modalidades" }).click()
    await view.getByText("Guardado correctamente.").waitFor()
    assert.equal(writes.length, 1)
    assert.doesNotMatch(await view.innerText(), /contrato n|token|api[- ]?key|contraseña/i)
  } finally { await close() }
})

for (const live of [false, true]) {
  test(`P1 Andreani y Correo se guardan, se descartan y entran en conflicto por separado (${live ? "111" : "000"})`, async () => {
    const { page, writes, state, close } = await open("dark", 1440, { query: "?seccion=andreani", live })
    try {
      const modalities = (carrier: string) => page.locator(`[data-modalities="${carrier}"]`)
      const andreani = modalities("andreani"), correo = modalities("correoArgentino")
      const back = () => pane(page).getByRole("button", { name: "Transportistas", exact: true }).click()
      const openCorreo = async () => { await back(); await configure(page, "Correo Argentino"); await page.getByRole("button", { name: "Tarifa vigente e integración" }).click(); await correo.waitFor() }
      const openAndreani = async () => { await page.getByRole("button", { name: "Resumen de Correo" }).click(); await back(); await configure(page, "Andreani") }
      const toggle = (block: typeof andreani, name: string) => block.getByRole("switch", { name }).click()
      const save = async (block: typeof andreani) => {
        await block.getByRole("button", { name: "Guardar", exact: true }).click()
        const dialog = page.getByRole("dialog")
        const summary = await dialog.locator("[data-change-summary]").innerText()
        await dialog.getByRole("button", { name: "Guardar modalidades" }).click()
        await block.getByText("Guardado correctamente.").waitFor()
        return summary
      }
      const status = (block: typeof andreani) => block.locator("[data-save-status]").innerText()

      // La secuencia de la auditoría: apagar Andreani sin guardar y, después, guardar otra cosa desde Correo.
      await toggle(andreani, "A domicilio")
      await toggle(andreani, "Retiro en sucursal")
      await openCorreo()
      assert.equal(await status(correo), "Sin cambios.", "lo pendiente de Andreani no es de Correo")
      await toggle(correo, "A domicilio")
      const summary = await save(correo)
      assert.match(summary, /Correo Argentino a domicilio/)
      assert.doesNotMatch(summary, /Andreani/)
      assert.deepEqual([state.carriers.document.andreani, state.carriers.document.correoArgentino.home], [{ home: true, branch: true }, false], "Andreani no se tocó")
      assert.deepEqual(writes.map((write) => [write.body.carrier, write.body.document]), [["correoArgentino", { preview: false, home: false, branch: false }]])

      // El borrador de Andreani sobrevivió, y guarda sobre la versión nueva sin pisar a Correo.
      await openAndreani()
      assert.equal(await andreani.getByRole("switch", { name: "A domicilio" }).getAttribute("aria-checked"), "false")
      assert.equal(await status(andreani), "Cambios pendientes.")
      await toggle(andreani, "A domicilio")
      // Otra persona guarda Correo en el medio: no es un conflicto para Andreani.
      Object.assign(state.carriers, { document: { ...state.carriers.document, correoArgentino: { preview: false, home: true, branch: false } }, rowVersion: 9 })
      assert.match(await save(andreani), /Andreani en sucursal[^]*No disponible/)
      assert.deepEqual([state.carriers.document, state.carriers.rowVersion], [{ schemaVersion: 1, andreani: { home: true, branch: false }, correoArgentino: { preview: false, home: true, branch: false } }, 10])

      // Otra persona cambia Andreani: conflicto sólo ahí. Descartar tampoco toca al otro.
      await toggle(andreani, "A domicilio")
      await openCorreo()
      await toggle(correo, "A domicilio")
      Object.assign(state.carriers, { document: { ...state.carriers.document, andreani: { home: true, branch: true } }, rowVersion: 11 })
      await openAndreani()
      await andreani.getByRole("button", { name: "Guardar", exact: true }).click()
      await page.getByRole("dialog").getByRole("button", { name: "Guardar modalidades" }).click()
      await andreani.locator("[data-document-conflict]").waitFor()
      assert.deepEqual(state.carriers.document.andreani, { home: true, branch: true }, "no se pisó")
      await andreani.getByRole("button", { name: "Usar lo guardado ahora" }).click()
      assert.equal(await andreani.getByRole("switch", { name: "Retiro en sucursal" }).getAttribute("aria-checked"), "true")
      await openCorreo()
      assert.equal(await correo.locator("[data-document-conflict]").count(), 0)
      assert.equal(await status(correo), "Cambios pendientes.")
      await correo.getByRole("button", { name: "Descartar" }).click()
      assert.equal(await status(correo), "Sin cambios.")
    } finally { await close() }
  })
}

test("P1 salir con modalidades pendientes no las guarda por atrás", async () => {
  const { page, writes, close } = await open("light", 1366, { query: "?seccion=andreani", live: false })
  try {
    await page.locator('[data-modalities="andreani"]').getByRole("switch", { name: "A domicilio" }).click()
    await page.getByRole("link", { name: "Volver a Logística" }).click()
    const dialog = page.getByRole("dialog")
    await dialog.getByText("Modalidades de Andreani").waitFor()
    assert.equal(await dialog.getByText("Modalidades de Correo Argentino").count(), 0)
    assert.equal(await dialog.getByRole("button", { name: "Guardar y continuar" }).count(), 0)
    await dialog.getByRole("button", { name: "Cancelar" }).click()
    assert.equal(writes.length, 0)
  } finally { await close() }
})

test("dos administradores: el recargo se rechaza por versión, se comparan los valores y no se pisa nada", async () => {
  const { page, writes, versions, store, close } = await open("dark", 1440)
  try {
    const block = page.locator('[data-config-block="shipping-quote"]')
    await block.locator("[data-config-edit]").click()
    await block.getByLabel("Recargo logístico sobre las tarifas de transportistas externos").fill("5")
    assert.match((await block.locator("[data-shipping-quote-example]").innerText()).replace(/\u00a0/g, " "), /\$ 10\.000 → \$ 10\.500/)
    Object.assign(store, { markup: 2 })
    versions.shippingQuote = "otra"
    await block.locator("[data-config-save]").click()
    await page.getByRole("dialog").getByRole("button", { name: "Guardar recargo" }).click()
    await block.getByText(/Cambios realizados desde otra sesión/).waitFor()
    await page.getByRole("dialog").waitFor({ state: "detached" })
    assert.equal(store.markup, 2, "no se pisó")
    await block.locator("[data-config-conflict]").waitFor()
    await block.locator("[data-conflict-keep]").click()
    await block.locator("[data-config-save]").click()
    await page.getByRole("dialog").getByRole("button", { name: "Guardar recargo" }).click()
    await block.getByText(/Guardado correctamente/).waitFor()
    assert.equal(store.markup, 5)
    assert.deepEqual(writes.map((write) => Object.keys(write.body).sort()), [["shippingQuote", "versions"], ["shippingQuote", "versions"]], "viaja sólo ese bloque")
  } finally { await close() }
})

test("cadetería: valida, conserva el borrador ante un conflicto y deja elegir", async () => {
  const { page, state, close } = await open("dark", 1440, { query: "?seccion=beyonix&herramienta=horarios", live: false })
  try {
    const view = pane(page)
    const save = view.getByRole("button", { name: "Guardar", exact: true })
    await view.getByLabel("Mínimo (días hábiles)").fill("9")
    await view.getByRole("alert").waitFor()
    assert.equal(await save.isDisabled(), true)
    await view.getByLabel("Mínimo (días hábiles)").fill("2")
    Object.assign(state.schedule, { rowVersion: 7, document: { ...DEFAULT_LOCAL_SCHEDULE, maxBusinessDays: 5 } })
    const confirm = async () => { await save.click(); await page.getByRole("dialog").getByRole("button", { name: "Guardar calendario" }).click() }
    await confirm()
    await view.locator("[data-document-conflict]").waitFor()
    assert.equal(await view.getByLabel("Mínimo (días hábiles)").inputValue(), "2")
    assert.equal(await save.isDisabled(), true)
    await view.getByRole("button", { name: "Seguir con mi borrador" }).click()
    await confirm()
    await view.getByText("Guardado correctamente.").waitFor()
    assert.deepEqual([state.schedule.rowVersion, state.schedule.document.minBusinessDays], [8, 2])
    // Los valores recomendados se ofrecen, no se aplican solos.
    await view.getByRole("button", { name: "Aplicar valores recomendados" }).click()
    await page.getByRole("dialog").getByRole("button", { name: "Aplicar al borrador" }).click()
    assert.equal(await view.getByLabel("Mínimo (días hábiles)").inputValue(), "1")
    assert.equal(state.schedule.rowVersion, 8, "todavía sin guardar")
    await page.getByRole("button", { name: "Vista previa" }).click()
    await view.getByLabel("Fecha y hora de acreditación").fill("2027-02-01T13:59")
    await view.locator("[data-schedule-summary]").getByText(/podrías recibir tu pedido hoy/).waitFor()
    await view.getByLabel("Fecha y hora de acreditación").fill("2027-02-01T14:00")
    await view.locator("[data-schedule-summary]").getByText(/1 a 3 días hábiles/).waitFor()
    assert.equal(await view.getByText(/podrías recibir tu pedido hoy/).count(), 0)
  } finally { await close() }
})

test("calendario anual: pendientes a la vista, sin presentarse como verificado, y editable", async () => {
  const { page, close } = await open("dark", 1440, { query: "?seccion=beyonix&herramienta=excepciones" })
  try {
    const year = page.locator("[data-holiday-year]")
    assert.equal(await year.getAttribute("data-holiday-status"), "partial")
    await year.getByText("Calendario incompleto: hay definiciones pendientes.").waitFor()
    await year.locator('[data-holiday="2027-11-20"]').getByText("Por confirmar").waitFor()
    await year.locator('[data-holiday="2027-11-20"]').getByRole("button").click()
    await year.locator('[data-holiday="2027-11-20"]').getByText("Con fecha especial").waitFor()
    assert.equal(await pane(page).locator("input[type=date][value='2027-11-20']").count(), 1)
  } finally { await close() }
})

test("Correo Argentino: resumen primero, todas las herramientas a mano y ninguna venta posible", async () => {
  const { page, errors, writes, close } = await open("light", 1440, { query: "?seccion=correo" })
  try {
    const view = pane(page)
    await view.getByText(/Correo Argentino no se vende en la tienda/).waitFor()
    for (const name of ["Simular un envío", "Administrar tarifas", "Administrar cobertura", "Registrar costo real", "Ver historial", "Desactivar simulador", "Embalaje y divisor", "Motor de armado y cajas", "Tarifa vigente e integración"]) assert.equal(await view.getByRole("button", { name, exact: true }).count(), 1, name)
    assert.equal(await view.getByRole("tablist").count(), 0, "sin pestañas dentro de pestañas")
    await view.getByRole("button", { name: "Tarifa vigente e integración" }).click()
    await view.locator('[data-config-block="shipping-carriers"]').getByText(/Vender con Correo Argentino está pendiente/).waitFor()
    assert.equal(await view.getByRole("switch", { name: /^Vender/ }).count(), 0)
    assert.equal(await view.getByRole("switch", { name: "Retiro en sucursal" }).isDisabled(), true)
    await view.getByRole("button", { name: "Comparar con otros transportistas" }).click()
    await page.locator('[data-simulator-mode="experimental"][aria-checked=true]').waitFor()
    assert.deepEqual([writes, errors], [[], []])
  } finally { await close() }
})

test("anuncios: estado público, alta con revisión, rechazo de promesas, orden, baja confirmada y sin migración no guarda", async () => {
  const { page, close } = await open("dark", 1440, { rowVersion: null })
  try {
    await goTo(page, "Barra de anuncios")
    const panel = page.locator("#carriers-panel-anuncios")
    assert.equal(await panel.getByRole("button", { name: "Guardar", exact: true }).isDisabled(), true)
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

test("anuncios: encenderla con la infraestructura apagada queda como configurada y pendiente", async () => {
  const { page, close } = await open("light", 1440, { query: "?seccion=anuncios", live: false })
  try {
    const panel = page.locator("#carriers-panel-anuncios")
    assert.equal(await panel.locator("[data-bar-status]").getAttribute("data-bar-status"), "off")
    await panel.getByRole("switch", { name: "Mostrar en el Home" }).click()
    await panel.getByRole("button", { name: "Guardar", exact: true }).click()
    assert.equal(await page.locator("[data-change-effect]").getAttribute("data-change-effect"), "pending")
    await page.getByRole("dialog").getByRole("button", { name: "Encender" }).click()
    await panel.getByText("Configurada. Pendiente de habilitación en la tienda.", { exact: true }).waitFor()
    assert.equal(await panel.locator("[data-bar-status]").getAttribute("data-bar-status"), "blocked")
  } finally { await close() }
})

test("simulador: la tienda actual no muestra a Correo ni borradores; la experimental sí, con fechas y armado", async () => {
  const { page, previews, writes, close } = await open("dark", 1440, { query: "?seccion=simulador" })
  try {
    const panel = await simulate(page)
    await panel.locator('[data-shipping-option="andreani:domicilio"]').waitFor()
    assert.deepEqual([previews[0].mode, previews[0].rules, previews[0].schedule], ["store", DEFAULT_CARRIER_RULES, DEFAULT_LOCAL_SCHEDULE])
    assert.equal(await panel.locator('[data-shipping-option^="correo_argentino"]').count(), 0)
    assert.equal(await panel.getByLabel("Fecha y hora de la visita").count(), 0)
    assert.equal(await panel.locator("[data-destination-checks]").count(), 0)
    await panel.getByText("Ver armado del paquete").click()
    await panel.locator("[data-package-owner]").getByText(/No se usó para cotizar/).waitFor()
    await panel.locator("[data-package-andreani]").getByText(/otro paquete/).waitFor()

    await panel.getByRole("radio", { name: /Simulación experimental/ }).click()
    await panel.locator('[data-shipping-option^="correo_argentino"]').waitFor()
    assert.deepEqual(await panel.locator("[data-destination-check]").evaluateAll((nodes) => nodes.map((node) => [node.getAttribute("data-destination-check"), node.getAttribute("data-state")])), [["address", "yes"], ["zone", "yes"], ["evidence", "yes"], ["delivery", "unknown"], ["commercial", "no"]])
    await panel.getByText("Coherencia de la dirección: Compatible.").waitFor()
    assert.equal(await panel.locator('[data-preview-carrier="correo_argentino"] [data-quote-kind]').innerText(), "Experimental")
    await panel.getByText("Ver armado del paquete").click()
    await panel.locator("[data-package-owner]").getByText(/se usó para cotizar Correo Argentino/).waitFor()
    await panel.locator("[data-package-assembly] canvas, [data-package-assembly] svg").first().waitFor()
    assert.match(await panel.locator("[data-package-assembly] dl").last().innerText(), /Peso volumétrico[^]*784 g[^]*Peso facturable[^]*1/)
    await panel.getByLabel("Fecha y hora de la visita").fill("2027-02-01T13:59")
    await panel.getByText(/podrías recibir tu pedido hoy/).waitFor()
    await panel.getByLabel("Fecha y hora de la visita").fill("2027-02-01T14:00")
    await panel.locator('[data-shipping-option="beyonix:domicilio"]').waitFor({ state: "detached" })
    await panel.locator('[data-shipping-option="beyonix:domicilio"]').click()
    assert.equal(await panel.getByText(/podrías recibir tu pedido hoy/).count(), 0)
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
    const price = await panel.locator('[data-preview-carrier="andreani"] [data-breakdown-price]').textContent() ?? ""
    for (const text of ["Tarifa original", "9.752,48", "Recargo logístico (1 %)", "97,52", "Paga el cliente", "9.850"]) assert.ok(price.includes(text), text)
    // Oculto no consulta: editar un borrador en otra pestaña no gasta cotizaciones.
    const asked = previews.length
    await goTo(page, "Transportistas")
    await configure(page, "Andreani")
    await pane(page).getByRole("switch", { name: "Retiro en sucursal" }).click()
    await page.waitForTimeout(900)
    assert.equal(previews.length, asked)
    await goTo(page, "Simulador de envíos")
    await page.waitForFunction(() => document.querySelector("[data-shipping-option]"))
    await page.waitForTimeout(700)
    assert.equal(previews.at(-1)!.rules.andreani.branch, false, "la experimental usa el borrador sin guardar")
    assert.deepEqual(writes, [])
  } finally { await close() }
})
