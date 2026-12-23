import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import tailwindcss from "@tailwindcss/postcss"
import { build, type Plugin } from "esbuild"
import postcss from "postcss"
import { chromium, type Browser, type Page } from "playwright-core"

import { adminConfigStubs, adminPageHtml, CONTRAST_AUDIT } from "../../admin/admin-config-browser-harness"
import type { AlternativeLogistics, PackingResponse } from "../../packing/api-types"
import { defaultPackingConfig } from "../../packing/config"
import { LIMITS, REAL } from "../../packing/fixtures.test-support"
import { planPacking } from "../../packing/plan"
import { parsePackingRequest } from "../../packing/request"
import { toMiCorreoPackage, toPhysicalShipment } from "../../packing/shipment"
import { runSync } from "../../packing/solver"
import { buildBaselineTariff } from "./baseline"
import { applySuggestions, compareCase, coverageNotice, quoteEvidence, quotePackage, reproduceCases } from "./evidence"
import type { EvidenceCase, TariffVersionRow } from "./types"

// Recorrido completo del administrador en un navegador real. Las pantallas y las
// reglas son las verdaderas; sólo se simula la red (sin base ni servicios externos).

const ORIGIN = "http://admin.test"
const SHOTS = process.env.BEYONIX_PACKING_SHOTS
const ID = "20000000-0000-4000-8000-00000000000a"
const ITEM = REAL.termo
const CATALOG = [{ id: ITEM.productId, name: ITEM.name, sku: null, active: true, priceCents: 1_000_000, weightG: ITEM.weightG, lengthCm: ITEM.lengthCm, widthCm: ITEM.widthCm, heightCm: ITEM.heightCm, imageUrl: null, categoryId: ITEM.categoryId, variants: [] }]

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
import { AdminCorreoSimulator } from "@/app/admin/sections/logistica/correo-argentino/admin-correo-simulator"
createRoot(document.getElementById("root")).render(h("div", { className: "admin-config-page" }, h(AdminCorreoSimulator)))`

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

async function open(theme: "dark" | "light", viewport = { width: 1440, height: 1100 }) {
  const context = await browser.newContext({ viewport })
  const page = await context.newPage()
  const errors: string[] = []
  const writes: string[] = []
  let tariff: TariffVersionRow | null = null
  let settings = { mode: "disabled", activeTariffVersionId: null as string | null, rowVersion: 1, updatedAt: "2026-12-01T00:00:00Z" }
  const commit = (change: Partial<TariffVersionRow>) => { tariff = { ...tariff!, ...change, rowVersion: tariff!.rowVersion + 1 }; return tariff }
  page.on("pageerror", (error) => errors.push(error.message))
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url())
    const method = route.request().method()
    if (url.origin !== ORIGIN) return route.abort()
    if (!url.pathname.startsWith("/api/")) return route.fulfill({ contentType: "text/html; charset=utf-8", body: adminPageHtml(theme, css, bundle) })
    const path = url.pathname.replace("/api/admin/logistics/correo-argentino-simulator", "")
    const sent = method === "GET" ? null : route.request().postDataJSON()
    if (path === "") {
      return route.fulfill({ json: { settings, simulationsCount: 0, observations: { count: 0, meanDeviationBp: null, meanAbsolutePercentErrorBp: null }, warnings: [], today: "2026-12-22",
        tariffs: tariff ? [{ id: tariff.id, familyId: tariff.familyId, versionNumber: 1, name: tariff.name, status: tariff.status, validFrom: tariff.validFrom, validUntil: null, rowVersion: tariff.rowVersion, updatedAt: tariff.updatedAt, publishedAt: null, zones: 4, geoRules: tariff.document.geoRules.length, rates: 20, errors: 0, warnings: 0, automatic: true,
          postalCodes: tariff.document.geoRules.map((rule) => ({ postalCode: rule.postalCode, provinceCode: rule.provinceCode })) }] : [] } })
    }
    if (path === "/auto-tariff") {
      const base = buildBaselineTariff()
      if (method === "GET") {
        const rows = reproduceCases(base.document)
        return route.fulfill({ json: { ...base, issues: [], reproduction: { total: rows.length, exact: rows.filter((row) => row.differenceCents === 0).length }, existing: tariff && { id: ID, name: tariff.name, versionNumber: 1, status: tariff.status, unchanged: true, missingValidations: 0 }, validation: { total: 5, exact: 5 }, simulationEnabled: settings.mode === "simulation" } })
      }
      writes.push("generar")
      const created = tariff === null
      tariff ??= { id: ID, familyId: ID, versionNumber: 1, status: "draft", ...base.metadata, document: base.document, basedOnVersionId: null, restoredFromVersionId: null, rowVersion: 1, createdAt: "2026-12-22T12:00:00Z", updatedAt: "2026-12-22T12:00:00Z", publishedAt: null }
      return route.fulfill({ json: { tariff, issues: [], created, validationsAdded: 0 } })
    }
    if (path === `/tariffs/${ID}`) return route.fulfill({ json: { tariff, issues: [] } })
    if (path === "/settings") { writes.push("activar"); settings = { ...settings, mode: sent.mode, rowVersion: settings.rowVersion + 1 }; return route.fulfill({ json: { settings } }) }
    if (path === "/evidence") {
      const comparison = compareCase(tariff!.document, sent.observation)
      if (!sent.save) return route.fulfill({ json: { comparison, saved: null } })
      writes.push("registrar")
      const item: EvidenceCase = { ...sent.observation, role: "validation", estimatedCents: comparison.estimatedCents, recordedAt: "2026-12-22T12:00:00.000Z", recordedBy: "admin" }
      const { evidence } = tariff!.document
      commit({ document: { ...tariff!.document, evidence: { ...evidence!, cases: [...evidence!.cases, item] } } })
      return route.fulfill({ json: { comparison, saved: { tariffId: ID, name: tariff!.name, versionNumber: 1, otherVersion: false } } })
    }
    if (path === "/evidence/suggestions") { writes.push("aplicar"); return route.fulfill({ json: { tariff: commit({ document: applySuggestions(tariff!.document, sent.ids)! }), issues: [] } }) }
    if (path === "/observations") return route.fulfill({ json: { observations: [], nextCursor: null, suggestions: [], metrics: null, repetitions: { total: 0, originals: 0, confirmedRepeats: 0, possibleDuplicates: 0, scenarios: 0 }, weighted: { meanAbsoluteErrorCents: null, meanAbsolutePercentErrorBp: null, meanDeviationBp: null } } })
    if (path === "/catalog") return route.fulfill({ json: { products: CATALOG } })
    if (path === "/packing/config") return route.fulfill({ json: { config: defaultPackingConfig(), rowVersion: null, storage: "browser", owner: { adminId: "admin-1", context: "prueba" } } })
    if (path === "/packing") {
      const parsed = parsePackingRequest(sent)
      const plan = runSync(planPacking({ ...parsed, limits: LIMITS, items: parsed.items.map((line) => ({ ...ITEM, ...line })) }))
      const logistics = Object.fromEntries(plan.alternatives.map((item): [string, AlternativeLogistics] => {
        const shipment = toPhysicalShipment(item)
        const { dims, weightG } = item.packages[0].declared
        const { document } = tariff!
        const target = { service: sent.quote.service, deliveryMode: sent.quote.deliveryMode, ...sent.quote.destination, dims, weightG, contentValueCents: null }
        const result = quotePackage(document, target)
        const rate = document.rates.find((entry) => entry.id === result.rateRuleId)
        const quote = !sent.quote.destination.postalCode ? null : result.price && rate
          ? { status: "quoted" as const, carrierCostCents: result.price.carrierCostCents, zoneName: result.zone!.name, eta: null, message: null, detail: { rateId: rate.id, minWeightG: rate.minWeightG, maxWeightG: rate.maxWeightG }, evidence: quoteEvidence(document, target, result) }
          : { status: "unavailable" as const, carrierCostCents: null, zoneName: null, eta: null, message: coverageNotice(result) }
        const volumetricWeightG = Math.ceil((dims[0] * dims[1] * dims[2]) / 6)
        return [item.id, { experimental: true, shipment, miCorreo: toMiCorreoPackage(shipment), billing: [{ volumetricWeightG, billableWeightG: Math.max(volumetricWeightG, weightG) }], quote }]
      }))
      return route.fulfill({ json: { plan, logistics, quoteNotice: null } satisfies PackingResponse })
    }
    return route.fulfill({ status: 599, json: { error: `inesperado ${method} ${path}` } })
  })
  await page.goto(ORIGIN)
  return { page, errors, writes, current: () => tariff, close: () => context.close() }
}
const shot = async (page: Page, name: string) => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true }) }
const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
const pointer = (page: Page, name: string) => page.getByRole("button", { name, exact: true }).evaluate((node) => getComputedStyle(node).cursor)
/** Sin cálculos en curso y con el atenuado del recálculo terminado. */
const settled = (page: Page) => page.waitForFunction(`document.querySelector("[aria-busy=true]") === null && document.getAnimations().length === 0`)

for (const [theme, viewport] of [["dark", { width: 1440, height: 1100 }], ["light", { width: 390, height: 844 }]] as const) {
  test(`generar, probar, registrar y corregir sin completar tarifas a mano (${theme}, ${viewport.width}px)`, async () => {
    const { page, errors, writes, current, close } = await open(theme, viewport)
    const audit = async (name: string) => {
      await shot(page, `${name}-${theme}`)
      assert.ok(await overflow(page) <= 1, `${name}: sin desplazamiento horizontal`)
      const { audited, failures } = await page.evaluate(CONTRAST_AUDIT) as { audited: number; failures: string[] }
      // El encabezado compartido del admin es anterior a esta etapa (4,46:1).
      assert.deepEqual(failures.filter((failure) => !failure.startsWith("Logística · Correo Argentino")), [], `${name}: contraste`)
      assert.ok(audited > 20)
    }

    // Generar: abrir la página no crea nada y el teclado alcanza.
    const button = page.getByRole("button", { name: "Generar tarifario automático" })
    await button.waitFor()
    assert.deepEqual(writes, [])
    assert.equal(await pointer(page, "Generar tarifario automático"), "pointer")
    await audit("resumen")
    await button.focus()
    await page.keyboard.press("Enter")
    const preview = page.locator("[data-auto-tariff-preview]")
    await preview.waitFor()
    assert.match(await preview.innerText(), /43 de 43/)
    assert.equal(await preview.locator("[data-level=observed]").count(), 30)
    assert.equal(await preview.locator("[data-level=inferred]").count(), 0)
    assert.match(await page.getByRole("dialog").innerText(), /5 de 5 cotizaciones independientes/)
    assert.deepEqual(writes, [], "la vista previa no guarda")
    await audit("vista-previa")
    await page.getByRole("button", { name: "Generar borrador" }).click()
    await page.getByRole("button", { name: "Activar el simulador" }).click()
    await page.getByRole("button", { name: "Probar con productos" }).click()
    assert.deepEqual(writes, ["generar", "activar"])

    // Armar: la provincia sale del código postal y el importe se recalcula solo.
    await page.getByRole("list", { name: "Resultados del catálogo" }).getByRole("button", { name: ITEM.name }).click()
    const postal = page.getByLabel("Código postal", { exact: true })
    const metrics = page.locator("[data-packing-metrics]")
    await postal.fill("9410")
    await page.locator("[data-evidence]").waitFor()
    await settled(page)
    const far = await metrics.innerText()
    assert.match(far, /Zona 4/)
    assert.match(far, /Peso volumétrico/i)
    assert.match(far, /Escalón de/)
    await postal.fill("2000")
    await metrics.getByText(/Zona 1/).waitFor()
    await settled(page)
    await audit("armado")

    // Sin cobertura: mensaje simple, sin importe.
    await postal.fill("3000")
    await page.locator("[data-coverage-pending]").waitFor()
    await settled(page)
    assert.doesNotMatch(await metrics.innerText(), /\$/)
    await page.getByRole("button", { name: "Provincia de destino del paquete" }).or(page.getByTitle("Provincia de destino del paquete")).first().click()
    await page.getByRole("option", { name: "Santa Fe" }).click()
    await settled(page)
    await audit("sin-cobertura")

    // Registrar: sólo falta el importe.
    const register = async (amount: string, weight?: string) => {
      await page.getByRole("button", { name: "Registrar cotización de MiCorreo" }).filter({ visible: true }).click()
      const dialog = page.getByRole("dialog")
      if (weight) { await dialog.getByText("Destino, paquete y servicio").click(); await dialog.getByLabel("Peso (g)").fill(weight) }
      await dialog.getByLabel("Importe en MiCorreo ($)").fill(amount)
      await dialog.locator("[data-comparison]").waitFor()
      return dialog
    }
    const pack = current()!.document
    const zone2 = (weightG: number) => pack.rates.find((rate) => rate.zoneCode === "Z2" && rate.minWeightG < weightG && weightG <= rate.maxWeightG)!.baseCents / 100
    const billable = Number(await page.evaluate(`(() => { const text = [...document.querySelectorAll("[data-packing-metrics] > div")].find((node) => /Peso facturable/i.test(node.textContent)).textContent; const [, value, unit] = /([\\d.,]+) (kg|g)/.exec(text); return Number(value.replace(".", "").replace(",", ".")) * (unit === "kg" ? 1000 : 1) })()`))
    let dialog = await register(String(zone2(billable)))
    assert.match(await dialog.innerText(), /coincide con Zona 2/)
    await audit("registrar")
    await dialog.getByRole("button", { name: "Registrar", exact: true }).click()
    await dialog.getByText(/No cambió zonas ni importes/).waitFor()
    await dialog.getByRole("button", { name: "Cerrar", exact: true }).last().click()
    dialog = await register(String(zone2(9000)), "9000")
    await dialog.getByRole("button", { name: "Registrar", exact: true }).click()
    await dialog.getByText(/No cambió zonas ni importes/).waitFor()
    await dialog.getByRole("button", { name: "Cerrar", exact: true }).last().click()

    // Calibración: cobertura, sugerencia aceptada por el administrador y precio disponible.
    await page.getByRole("tab", { name: "Calibración e historial" }).click()
    const panel = page.locator("[data-evidence-panel]")
    await panel.getByText(/CP 3000.*Zona 2/).first().waitFor()
    assert.match(await panel.locator("[data-validation]").innerText(), /5 cotizaciones independientes: error absoluto medio \$\s0/)
    await audit("calibracion")
    assert.equal(current()!.document.geoRules.length, 6, "nada se aplica solo")
    await panel.getByRole("button", { name: "Aplicar todas (1)" }).click()
    await panel.getByRole("rowheader", { name: /CP 3000/ }).waitFor()
    assert.equal(current()!.document.geoRules.length, 7)
    await page.getByRole("tab", { name: "Armado automático" }).click()
    await page.getByRole("button", { name: "Recalcular automáticamente" }).click()
    await metrics.getByText(/Zona 2/).waitFor()

    // Generar de nuevo no duplica.
    await page.getByRole("tab", { name: "Resumen" }).click()
    await button.click()
    await page.getByRole("button", { name: "Usar el existente" }).waitFor()
    await page.keyboard.press("Escape")
    assert.equal(await page.getByRole("dialog").count(), 0)
    assert.deepEqual(errors, [])
    await close()
  })
}
