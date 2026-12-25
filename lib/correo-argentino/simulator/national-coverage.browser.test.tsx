import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import tailwindcss from "@tailwindcss/postcss"
import { build, type Plugin } from "esbuild"
import postcss from "postcss"
import { chromium, type Browser, type Page } from "playwright-core"

import { adminConfigStubs, adminPageHtml, CONTRAST_AUDIT } from "../../admin/admin-config-browser-harness"
import { mockDestinations } from "../../validation/destinations-mock.test-support"
import { defaultPackingConfig } from "../../packing/config"
import type { CoveragePreview, OverviewResponse } from "./api-types"
import { buildBaselineTariff } from "./baseline"
import { costStatistics } from "./cost-metrics"
import { compareCase, evidenceCases } from "./evidence"
import { EXCLUSION_CONFIRMATION, liftedExclusions } from "./exclusions"
import { coverageSummary, extendNationally, provinceCoverage } from "./national-coverage"
import type { RecordedCost, TariffVersionRow } from "./types"

// «Ampliar cobertura nacional» y «Cobertura y zonas» en un navegador real. Las
// pantallas y las reglas son las verdaderas; la red se simula. Las rutas y la
// base se prueban en coverage-routes.test.ts.

const ORIGIN = "http://admin.test"
const SHOTS = process.env.BEYONIX_PACKING_SHOTS
const BASE_ID = "20000000-0000-4000-8000-00000000000a"
const NATIONAL_ID = "20000000-0000-4000-8000-00000000000b"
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

const extended = () => { const result = extendNationally(buildBaselineTariff().document); assert.ok(result.ok); return result }

async function open(theme: "dark" | "light", viewport: { width: number; height: number }, options: { lost?: boolean } = {}) {
  const context = await browser.newContext({ viewport })
  const page = await context.newPage()
  page.setDefaultTimeout(6_000)
  const errors: string[] = []
  const writes: string[] = []
  const base = buildBaselineTariff()
  const row = (id: string, versionNumber: number, document: TariffVersionRow["document"]): TariffVersionRow => ({ id, familyId: BASE_ID, versionNumber, status: "draft", ...base.metadata, document, basedOnVersionId: versionNumber === 1 ? null : BASE_ID, restoredFromVersionId: null, rowVersion: 1, createdAt: "2026-12-22T12:00:00Z", updatedAt: "2026-12-22T12:00:00Z", publishedAt: null })
  const tariffs: TariffVersionRow[] = [{ ...row(BASE_ID, 1, base.document), status: "published" }]
  const settings = { mode: "simulation" as const, activeTariffVersionId: BASE_ID as string | null, rowVersion: 2, updatedAt: "2026-12-22T12:00:00Z" }
  const national = () => tariffs.find((tariff) => tariff.id === NATIONAL_ID) ?? null
  const create = () => { const existing = national(); if (!existing) tariffs.unshift(row(NATIONAL_ID, 2, extended().document)); return { tariff: national()!, issues: [], created: !existing } }
  page.on("pageerror", (error) => errors.push(error.message))
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url())
    const method = route.request().method()
    if (url.origin !== ORIGIN) return route.abort()
    if (!url.pathname.startsWith("/api/")) return route.fulfill({ contentType: "text/html; charset=utf-8", body: adminPageHtml(theme, css, bundle) })
    if (url.pathname === "/api/andreani/destinos") return route.fulfill({ json: mockDestinations(url) })
    const path = url.pathname.replace("/api/admin/logistics/correo-argentino-simulator", "")
    const sent = method === "GET" ? null : route.request().postDataJSON()
    if (path === "") return route.fulfill({ json: { settings, simulationsCount: 0, observations: { count: 0, meanDeviationBp: null, meanAbsolutePercentErrorBp: null }, warnings: [], today: "2026-12-24", costs: costStatistics(tariffs.flatMap((tariff) => evidenceCases(tariff.document))),
      tariffs: tariffs.map((tariff) => ({ id: tariff.id, familyId: tariff.familyId, versionNumber: tariff.versionNumber, name: tariff.name, status: tariff.status, validFrom: tariff.validFrom, validUntil: null, rowVersion: tariff.rowVersion, updatedAt: tariff.updatedAt, publishedAt: null, zones: 4, geoRules: tariff.document.geoRules.length, rates: 20, errors: 0, warnings: 0, automatic: true, coverage: coverageSummary(tariff.document),
        postalCodes: tariff.document.geoRules.flatMap((rule) => (rule.postalCode && rule.provinceCode ? [{ postalCode: rule.postalCode, provinceCode: rule.provinceCode }] : [])) })) } satisfies OverviewResponse })
    if (path === "/coverage" && method === "GET") {
      const { document, added, kept } = extended()
      const current = national()
      return route.fulfill({ json: { source: { id: BASE_ID, name: base.metadata.name, versionNumber: 1, status: "published", rowVersion: 1 }, blocked: null, document: current?.document ?? document, issues: [], added, kept,
        existing: current && { id: NATIONAL_ID, name: current.name, versionNumber: 2, status: current.status, rowVersion: current.rowVersion, edited: false }, simulationEnabled: true, active: { id: BASE_ID, name: base.metadata.name, versionNumber: 1 }, alreadyActive: settings.activeTariffVersionId === NATIONAL_ID, settingsRowVersion: settings.rowVersion } satisfies CoveragePreview })
    }
    if (path === "/coverage") { writes.push("borrador"); return route.fulfill({ json: create() }) }
    if (path === "/coverage/activate") {
      writes.push("activar")
      const result = create()
      Object.assign(result.tariff, { status: "published", rowVersion: 2 })
      Object.assign(settings, { activeTariffVersionId: NATIONAL_ID, rowVersion: settings.rowVersion + 1 })
      if (options.lost) return route.abort()
      return route.fulfill({ json: { ...result, detailsPending: false, settings, replaced: { id: BASE_ID, name: base.metadata.name, versionNumber: 1 } } })
    }
    if (path === "/coverage/history") return route.fulfill({ json: { entries: [{ id: "9", versionNumber: 2, at: "2026-12-24T15:00:00Z", by: "admin@beyonix.test", action: "edited", changes: ["Misiones: Zona 3 → Zona 2"], more: 0 }, { id: "8", versionNumber: 2, at: "2026-12-24T14:00:00Z", by: "admin@beyonix.test", action: "created", changes: [], more: 0 }] } })
    const tariff = tariffs.find((item) => path === `/tariffs/${item.id}`)
    if (tariff && method === "PATCH") {
      const exclusions = liftedExclusions(tariff.document, sent.document)
      if (exclusions.some(({ id }) => !sent.confirmedExclusions?.includes(id))) { writes.push("pregunta"); return route.fulfill({ status: 422, json: { code: EXCLUSION_CONFIRMATION, error: "Hay que confirmarlo.", exclusions } }) }
      writes.push("guardar"); Object.assign(tariff, { document: sent.document, rowVersion: tariff.rowVersion + 1 }) }
    if (tariff) return route.fulfill({ json: { tariff, issues: [] } })
    if (path === "/evidence") {
      const chosen = tariffs.find((item) => item.id === sent.tariffId)!
      const comparison = compareCase(chosen.document, sent.observation)
      const cost: RecordedCost = { zoneCode: "Z2", volumetricWeightG: 500, billableWeightG: 1000, markupBp: 100, commercialCents: 1_095_000, orderRef: null, chargedCents: null, bonusCents: null, ...sent.observation.cost }
      return route.fulfill({ json: { comparison, cost, saved: null } })
    }
    if (path === "/catalog") return route.fulfill({ json: { products: [] } })
    if (path === "/packing/config") return route.fulfill({ json: { config: defaultPackingConfig(), rowVersion: null, storage: "browser", owner: { adminId: "admin-1", context: "prueba" } } })
    return route.fulfill({ status: 599, json: { error: `inesperado ${method} ${path}` } })
  })
  await page.goto(ORIGIN)
  const audit = async (name: string) => {
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}-${theme}-${viewport.width}.png`), fullPage: true })
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth) <= 1, `${name}: sin desplazamiento horizontal`)
    const { failures } = await page.evaluate(CONTRAST_AUDIT) as { failures: string[] }
    assert.deepEqual(failures.filter((failure) => !failure.startsWith("Logística ->")), [], `${name}: contraste`)
  }
  return { page, errors, writes, national, audit, close: () => context.close() }
}
const zones = async (page: Page) => { await page.getByRole("tab", { name: "Configuración avanzada" }).click(); await page.locator("[data-coverage-panel]").waitFor() }
const choose = async (page: Page, title: string, option: string) => { await page.getByRole("button", { name: title }).or(page.getByRole("combobox", { name: title })).first().click(); await page.getByRole("option", { name: option, exact: true }).click() }

for (const [theme, viewport] of [["dark", { width: 1440, height: 1100 }], ["light", { width: 390, height: 844 }], ["light", { width: 1440, height: 1100 }]] as const) {
  test(`ampliar en borrador, cambiar zonas, excepciones, buscar, historial y restaurar (${theme}, ${viewport.width}px)`, async () => {
    const { page, errors, writes, national, audit, close } = await open(theme, viewport)
    await page.getByRole("button", { name: "Ampliar cobertura nacional" }).click()
    const panel = page.locator("[data-coverage-panel]")
    await panel.waitFor()
    assert.equal(await panel.getAttribute("data-coverage-panel"), "partial")
    await page.getByRole("button", { name: "Ampliar cobertura nacional" }).click()
    const preview = page.locator("[data-coverage-preview]")
    await preview.waitFor()
    assert.deepEqual(writes, [], "la vista previa no escribe")
    assert.match(await preview.innerText(), /24 de 24[\s\S]*20 importes[\s\S]*Zona 4[\s\S]*Tierra del Fuego[\s\S]*enero de 2024/)
    await audit("ampliar")
    await page.getByRole("button", { name: "Guardar como borrador" }).click()
    await page.getByRole("button", { name: "Ver zonas" }).click()
    await page.locator("[data-coverage-panel=national]").waitFor()
    assert.equal(await page.locator("[data-province]").count(), 24)
    assert.match(await page.locator("[data-province=B]").innerText(), /Matriz documentada/)
    await audit("zonas")

    await choose(page, "Zona de Misiones", "Zona 2")
    assert.match(await page.locator("[data-province=N]").innerText(), /Asignada en Admin[\s\S]*Documentada: Zona 3/)
    await choose(page, "Zona de Chaco", "Excluir")
    assert.match(await page.locator("[data-province=H]").innerText(), /Excluida/i)

    await page.getByText("Agregar una excepción").click()
    const form = page.locator("[data-coverage-exception-form]")
    await form.getByRole("button", { name: "Agregar", exact: true }).click()
    assert.match(await form.getByRole("alert").innerText(), /código postal/)
    await form.locator("#coverage-exception-cp").fill("2132")
    await page.waitForFunction(() => document.querySelector("#coverage-exception-province")?.textContent?.match(/santa fe/i))
    await choose(page, "Zona de la excepción", "Excluir el destino")
    await form.getByRole("button", { name: "Agregar", exact: true }).click()
    assert.match(await page.locator("[data-coverage-exceptions]").innerText(), /CP 2132, Santa Fe[\s\S]*Excluido/i)

    const search = page.getByRole("textbox", { name: "Buscar provincia, localidad o código postal" })
    await search.fill("2132")
    assert.deepEqual(await page.locator("[data-province]").evaluateAll((rows) => rows.map((item) => item.getAttribute("data-province"))), ["S"])
    await search.fill("cordoba")
    assert.equal(await page.locator("[data-province]").count(), 1)
    await search.fill("9999")
    assert.equal(await page.locator("[data-province]").count(), 0)
    await search.fill("")

    await page.getByRole("button", { name: "Reactivar CP 2132, Santa Fe" }).click()
    await page.getByRole("button", { name: "Restaurar reglas documentadas" }).click()
    await page.getByRole("dialog").getByRole("button", { name: "Restaurar", exact: true }).click()
    await page.waitForFunction(() => /Matriz documentada/.test(document.querySelector("[data-province=N]")?.textContent ?? ""))
    assert.match(await page.locator("[data-province=H]").innerText(), /Excluida/i, "restaurar no levanta la exclusión de Chaco")
    await choose(page, "Zona de Misiones", "Zona 2")
    await page.getByRole("button", { name: /Guardar borrador/ }).first().click()
    await page.waitForFunction(() => document.body.innerText.includes("· guardado"))
    assert.deepEqual(writes, ["borrador", "guardar"])
    const provinces = provinceCoverage(national()!.document)
    assert.deepEqual(provinces.filter((item) => item.source === "manual").map((item) => [item.provinceCode, item.zone?.code]), [["H", undefined], ["N", "Z2"]])

    // Volver a habilitar Chaco: el servidor pide confirmarlo por nombre. Cancelar no guarda ni pierde el cambio.
    const save = page.getByRole("button", { name: /Guardar borrador/ }).first()
    await choose(page, "Zona de Chaco", "Zona 2")
    await save.click()
    const lifted = page.locator("[data-lifted-exclusions]")
    await lifted.waitFor()
    assert.match(await lifted.innerText(), /Chaco/)
    await audit("levantar-exclusion")
    await page.getByRole("button", { name: "Mantener excluidos" }).click()
    await page.getByText("No se aplicó el cambio: los destinos siguen excluidos.").waitFor()
    assert.equal(provinceCoverage(national()!.document).find((item) => item.provinceCode === "H")?.status, "excluded")
    await save.click()
    await page.getByRole("button", { name: "Levantar y guardar" }).click()
    await page.waitForFunction(() => document.body.innerText.includes("· guardado"))
    assert.deepEqual([provinceCoverage(national()!.document).find((item) => item.provinceCode === "H")?.status, writes.slice(2)], ["assigned", ["pregunta", "pregunta", "guardar"]])

    await page.getByText("Historial de cambios").click()
    await page.getByText("Misiones: Zona 3 → Zona 2.").waitFor()
    await audit("zonas-editadas")
    assert.deepEqual(errors, [])
    await close()
  })
}

test("activar con la respuesta perdida: muestra el estado real y no repite; publicada, sólo se edita en otra versión", async () => {
  const { page, errors, writes, close, audit } = await open("dark", { width: 1440, height: 1100 }, { lost: true })
  await zones(page)
  await page.getByRole("button", { name: "Ampliar cobertura nacional" }).click()
  const activate = page.getByRole("button", { name: "Publicar y activar en simulador" })
  await activate.dblclick()
  await page.getByText("Esta cobertura ya es la vigente en el simulador.").waitFor()
  assert.deepEqual(writes, ["activar"])
  assert.equal(await activate.count(), 0)
  await page.getByRole("button", { name: /Abrir la versión 2/ }).click()
  await page.getByRole("button", { name: "Ver zonas" }).click()
  await page.getByRole("button", { name: "Editar en una versión nueva" }).waitFor()
  assert.equal(await page.locator("[data-coverage-exception-form]").count(), 0)
  await page.getByRole("tab", { name: "Resumen" }).click()
  const summary = page.locator("[data-cost-summary]")
  await summary.waitFor()
  assert.match(await page.locator("body").innerText(), /24 de 24 provincias/)
  assert.match(await summary.innerText(), /5 exactas \(100 %\)[\s\S]*es una proyección, no una comprobación/)
  await audit("resumen-nacional")
  assert.deepEqual(errors, [])
  await close()
})

test("registrar un costo real separa tarifa, cobro y bonificación", async () => {
  const { page, errors, close, audit } = await open("light", { width: 1440, height: 1100 })
  await zones(page)
  await page.getByRole("button", { name: "Evidencias" }).click()
  await page.getByRole("button", { name: "Registrar cotización de MiCorreo" }).click()
  const form = page.locator("[data-register-quote]")
  const fill = (label: string, value: string) => form.getByLabel(label, { exact: true }).fill(value)
  await fill("Importe en MiCorreo ($)", "9500")
  await fill("Código postal", "2000")
  await choose(page, "Provincia de la cotización", "Santa Fe")
  for (const [label, value] of [["Largo (cm)", "20"], ["Ancho (cm)", "15"], ["Alto (cm)", "10"], ["Peso (g)", "1000"]]) await fill(label, value)
  await form.getByText("Pedido, cobro y notas (opcional)").click()
  await fill("Cobrado al cliente ($)", "0")
  await fill("Bonificado por BEYONIX ($)", "9130")
  const commercial = form.locator("[data-quote-commercial]")
  await commercial.getByText("$ 9.130").waitFor()
  assert.match((await commercial.innerText()).replaceAll("\u00a0", " "), /−\$ 9\.500[\s\S]*Decisión comercial, no error de tarifa/)
  await audit("registrar-costo")
  assert.deepEqual(errors, [])
  await close()
})
