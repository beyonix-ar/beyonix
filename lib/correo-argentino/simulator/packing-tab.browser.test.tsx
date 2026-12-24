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
import type { AlternativeLogistics, PackingResponse } from "../../packing/api-types"
import { defaultPackingConfig, EMPTY_RULE } from "../../packing/config"
import type { PackingConfig, WeightMeasurement } from "../../packing/types"
import { LIMITS, REAL, FIXTURE } from "../../packing/fixtures.test-support"
import { planPacking } from "../../packing/plan"
import { parseMeasurementRequest, parsePackingRequest } from "../../packing/request"
import { toMiCorreoPackage, toPhysicalShipment } from "../../packing/shipment"
import { runSync } from "../../packing/solver"

// Armado automático en un navegador real: el motor verdadero responde detrás de
// una API simulada en la red; no hay base ni servicios externos.

const ORIGIN = "http://admin.test"
const SHOTS = process.env.BEYONIX_PACKING_SHOTS
const PRODUCTS = [REAL.balanza, REAL.termo, REAL.compresor, REAL.cargador, REAL.botella, FIXTURE.sinPeso, FIXTURE.pesado]
const CATALOG = PRODUCTS.map((item) => ({
  id: item.productId, name: item.name, sku: null, active: true, priceCents: 1_000_000, weightG: item.weightG, lengthCm: item.lengthCm, widthCm: item.widthCm, heightCm: item.heightCm, imageUrl: null, categoryId: item.categoryId,
  variants: item === REAL.termo ? [1, 2].map((id) => ({ id, name: id === 1 ? "VIOLETA" : "NEGRO", sku: null, active: true, weightG: item.weightG, lengthCm: item.lengthCm, widthCm: item.widthCm, heightCm: item.heightCm, imageUrl: null })) : [],
}))
const OVERVIEW = { settings: { mode: "disabled", activeTariffVersionId: null, rowVersion: 1, updatedAt: "2026-12-01T00:00:00Z" }, tariffs: [], simulationsCount: 0, observations: { count: 0, meanDeviationBp: null, meanAbsolutePercentErrorBp: null }, warnings: [], today: "2026-12-22" }

const imageStub: Plugin = {
  name: "next-image", setup(pluginBuild) {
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
    build({ stdin: { contents: ENTRY, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, format: "iife", write: false, jsx: "automatic", plugins: [adminConfigStubs, imageStub], define: { "process.env.NODE_ENV": '"production"' }, logLevel: "error" }),
    chromium.launch({ channel: process.platform === "win32" ? "msedge" : "chrome", headless: true }),
  ])
  css = styles.css
  bundle = result.outputFiles[0].text
  browser = launched
})
test.after(async () => { await browser?.close() })

const OWNER = { adminId: "admin-1", context: "prueba" }
const LEGACY_KEY = "beyonix-packing-config-v1"
const OWN_KEY = `beyonix-packing-config-v2:${OWNER.context}:${OWNER.adminId}`
/** Base simulada: una sola fila con control de versión, como la función SQL. */
interface Database { config: PackingConfig; rowVersion: number; putStatus?: number }
interface Setup { database?: Database; local?: Record<string, string>; init?: string }

async function open(theme: "dark" | "light" = "dark", viewport = { width: 1440, height: 1100 }, { database, local, init }: Setup = {}) {
  const context = await browser.newContext({ viewport })
  const page = await context.newPage()
  if (local) await page.addInitScript(`if (location.origin === ${JSON.stringify(ORIGIN)} && !sessionStorage.getItem("seeded")) { sessionStorage.setItem("seeded", "1"); for (const [key, value] of Object.entries(${JSON.stringify(local)})) localStorage.setItem(key, value) }`)
  if (init) await page.addInitScript(init)
  const errors: string[] = []
  const requests: PackingResponse[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url())
    if (url.origin !== ORIGIN) return route.abort()
    if (!url.pathname.startsWith("/api/")) return route.fulfill({ contentType: "text/html; charset=utf-8", body: adminPageHtml(theme, css, bundle) })
    if (url.pathname === "/api/andreani/destinos") return route.fulfill({ json: mockDestinations(url) })
    const path = url.pathname.replace("/api/admin/logistics/correo-argentino-simulator", "")
    if (path === "") return route.fulfill({ json: OVERVIEW })
    if (path === "/catalog") return route.fulfill({ json: { products: CATALOG.filter((item) => item.name.toLowerCase().includes((url.searchParams.get("q") ?? "").toLowerCase())) } })
    if (path === "/packing/config") {
      if (!database) return route.fulfill({ json: { config: defaultPackingConfig(), rowVersion: null, storage: "browser", owner: OWNER } })
      if (route.request().method() === "PUT") {
        const sent = route.request().postDataJSON() as { config: PackingConfig; rowVersion: number }
        if (database.putStatus) return route.fulfill({ status: database.putStatus, json: { error: "No se pudo conectar con la base.", reason: "connection" } })
        if (sent.rowVersion !== database.rowVersion) return route.fulfill({ status: 409, json: { error: "Otra persona modificó la configuración.", reason: "conflict" } })
        const { measurements } = database.config
        database.config = { ...sent.config, measurements: [...measurements.map((item) => ({ ...item, active: sent.config.measurements.find((other) => other.id === item.id)?.active ?? item.active })), ...sent.config.measurements.filter((item) => !measurements.some((other) => other.id === item.id)).map((item): WeightMeasurement => ({ ...item, origin: "imported" }))] }
        database.rowVersion += 1
      }
      return route.fulfill({ json: { config: database.config, rowVersion: database.rowVersion, storage: "database", owner: OWNER } })
    }
    const solve = (parsed: ReturnType<typeof parsePackingRequest>) => runSync(planPacking({ ...parsed, config: database ? { ...parsed.config, measurements: database.config.measurements } : parsed.config, limits: LIMITS, items: parsed.items.map((line) => ({ ...PRODUCTS.find((item) => item.productId === line.productId)!, ...line })) }))
    if (path === "/packing/measurements") {
      const sent = parseMeasurementRequest(route.request().postDataJSON())
      const pack = solve(sent.request).alternatives.find((item) => item.id === sent.alternativeId)!.packages[sent.packageIndex - 1]
      const measurement: WeightMeasurement = { id: "medida-1", signature: pack.signature, composition: pack.composition, label: "prueba", weightG: sent.weightG, outer: sent.outer, boxLabel: pack.containerLabel, materials: sent.materials, method: "declared", origin: database ? "server" : "local", active: true, recordedAt: "2026-12-22T12:00:00.000Z", recordedBy: "admin@prueba", estimate: null }
      if (!database) return route.fulfill({ json: { saved: null, measurement } })
      database.config = { ...database.config, measurements: [...database.config.measurements, measurement] }
      database.rowVersion += 1
      return route.fulfill({ json: { measurement, saved: { config: database.config, rowVersion: database.rowVersion, storage: "database", owner: OWNER } } })
    }
    if (path === "/packing") {
      const plan = solve(parsePackingRequest(route.request().postDataJSON()))
      const logistics = Object.fromEntries(plan.alternatives.map((item): [string, AlternativeLogistics] => { const shipment = toPhysicalShipment(item); return [item.id, { experimental: true, shipment, miCorreo: toMiCorreoPackage(shipment), billing: null, quote: null }] }))
      const response: PackingResponse = { plan, logistics, quoteNotice: { code: "NO_TARIFF", message: "Sin tarifa elegida: se muestra sólo el cálculo físico." } }
      requests.push(response)
      return route.fulfill({ json: response })
    }
    return route.fulfill({ status: 599, json: { error: `inesperado ${path}` } })
  })
  await page.goto(ORIGIN)
  await page.getByRole("tab", { name: "Simulador" }).click()
  return { page, errors, requests, close: () => context.close() }
}
/** Las subsecciones de Configuración avanzada se abren desde su propia navegación. */
async function openAdvanced(page: Page, name: string) {
  await page.getByRole("tab", { name: "Configuración avanzada" }).click()
  await page.getByRole("navigation", { name: "Configuración avanzada" }).getByRole("button", { name, exact: true }).click()
}
async function add(page: Page, name: string) {
  await page.getByPlaceholder("Buscar por nombre o SKU…").fill(name.toLowerCase().slice(0, 8))
  await page.getByRole("list", { name: "Resultados del catálogo" }).getByRole("button", { name }).click()
}
/** Textos y líneas del dibujo que se salen del recuadro. */
const cropped = (page: Page) => page.locator("[data-package-viewer] svg[viewBox]").filter({ has: page.locator("[data-placement]") }).evaluate((svg) => {
  const frame = svg.getBoundingClientRect()
  return [...svg.querySelectorAll("text, line, polygon")].filter((node) => { const box = node.getBoundingClientRect(); return box.left < frame.left - 1 || box.right > frame.right + 1 || box.top < frame.top - 1 || box.bottom > frame.bottom + 1 }).map((node) => node.outerHTML.slice(0, 120))
})
const settled = (page: Page, units: number) => page.waitForFunction(`document.querySelector("[aria-busy=true]") === null && document.querySelectorAll("[data-placement]").length >= ${units}`)
const shot = async (page: Page, name: string) => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true }) }

test("flujo principal: productos → resultado y vista 3D automáticos, sin tarifas", async () => {
  const { page, errors, close } = await open()
  await add(page, REAL.balanza.name)
  await settled(page, 1)
  await page.getByText("Embalaje propio del producto").waitFor()
  await add(page, REAL.termo.name)
  await add(page, REAL.compresor.name)
  await page.getByRole("button", { name: `Sumar ${REAL.compresor.name}` }).click()
  await settled(page, 4)
  const metrics = await page.locator("[data-packing-metrics]").innerText()
  assert.match(metrics, /3,61 kg/)
  assert.match(metrics, /51,1 × 40,1 × 13,7 cm/)
  assert.match(metrics, /52 × 41 × 14 cm/, "medidas declarables a la vista")
  assert.equal(await page.locator("[data-weight-breakdown]").isVisible(), false, "el detalle técnico queda plegado")
  await page.getByText("Detalle de peso y volumen").click()
  assert.match((await page.locator("[data-weight-breakdown]").innerText()).replace(/\s+/g, " "), /Productos .* Caja .* Protección .* Relleno .* Cinta .* Peso estimado 3,61 kg/)
  assert.match((await page.locator("[data-volume-breakdown]").innerText()).replace(/\s+/g, " "), /Envoltura de cada producto .* Volumen declarado estimado 29\.848 cm³/)
  await page.locator("[data-excess]").getByText(/Puede sobrar protección/).waitFor()
  assert.equal(await page.locator("[data-assessment]").getAttribute("data-assessment"), "estimated")
  assert.equal(await page.locator("[data-origin=estimated]").count(), 2)
  assert.equal(new Set(await page.locator("[data-placement]").evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-placement")))).size, 4)
  await shot(page, "escritorio-oscuro")

  // Variante: se elige en la línea.
  await page.getByRole("button", { name: `Variante de ${REAL.termo.name}` }).click()
  await page.getByRole("option", { name: "NEGRO" }).click()
  await settled(page, 4)
  assert.deepEqual(errors, [])
  await close()
})

test("vista 3D: rotar, acercar, seleccionar, ocultar caja, orden de armado y restablecer", async () => {
  const { page, errors, close } = await open()
  await add(page, REAL.balanza.name)
  await add(page, REAL.botella.name)
  await settled(page, 2)
  const svg = page.getByRole("application")
  const picture = () => svg.evaluate((node) => `${node.getAttribute("viewBox")}${node.innerHTML}`)
  const initial = await picture()
  await svg.focus()
  await page.keyboard.press("ArrowRight")
  assert.notEqual(await picture(), initial)
  await page.keyboard.press("0")
  assert.equal(await picture(), initial)
  await svg.scrollIntoViewIfNeeded()
  const box = (await svg.boundingBox())!
  await page.mouse.move(box.x + 60, box.y + 60)
  await page.mouse.down()
  await page.mouse.move(box.x + 160, box.y + 100, { steps: 4 })
  await page.mouse.up()
  assert.notEqual(await picture(), initial)
  await page.getByRole("button", { name: "Restablecer cámara" }).click()
  await page.getByRole("button", { name: "Acercar" }).click()
  assert.notEqual(await svg.getAttribute("viewBox"), initial.split("<")[0])
  await page.getByRole("button", { name: "Restablecer cámara" }).click()

  await page.locator("[data-placement] polygon").last().click()
  assert.equal(await page.locator("[data-selected]").count() > 0, true)
  await page.getByText(/No lleva nada encima/).waitFor()

  const lines = await svg.locator("line").count()
  await page.getByRole("button", { name: "Caja exterior", exact: true }).click()
  assert.ok(await svg.locator("line").count() < lines)
  assert.equal(await svg.locator("text").count(), 3)
  await page.getByRole("button", { name: "Medidas", exact: true }).click()
  assert.equal(await svg.locator("text").count(), 0)
  // P2-05: cada capa se muestra y se oculta por separado.
  for (const [name, layer] of [["Protección", "protection"], ["Espacio libre", "free"]] as const) {
    const toggle = page.getByRole("button", { name, exact: true })
    assert.equal(await svg.locator(`[data-layer=${layer}]`).count(), 0)
    await toggle.click()
    assert.ok(await svg.locator(`[data-layer=${layer}]`).count() > 0, name)
    assert.equal(await toggle.getAttribute("aria-pressed"), "true")
    await toggle.click()
  }
  await page.getByRole("button", { name: "Productos", exact: true }).click()
  assert.equal(await page.locator("[data-placement]").count(), 0)
  await page.getByRole("button", { name: "Productos", exact: true }).click()
  await page.getByRole("button", { name: "Paso anterior" }).click()
  await page.getByText("Armado 1/2").waitFor()
  assert.equal(await page.locator("[data-placement='2']").count(), 0)
  assert.deepEqual(errors, [])
  await close()
})

test("edición manual, comparación, caja elegida y vuelta a lo automático", async () => {
  const { page, close } = await open()
  await add(page, REAL.balanza.name)
  await add(page, REAL.botella.name)
  await settled(page, 2)
  await page.getByRole("button", { name: "Editar manualmente" }).click()
  const editor = page.locator("[data-manual-editor]")
  await editor.getByLabel("Largo final (cm)").fill("20")
  await editor.getByLabel("Ancho final (cm)").fill("20")
  await editor.getByLabel("Alto final (cm)").fill("20")
  await page.getByText(/No encontramos forma de ubicar/).waitFor()
  await editor.getByLabel("Largo final (cm)").fill("60")
  await editor.getByLabel("Ancho final (cm)").fill("40,5")
  await page.locator("[data-origin=edited]").waitFor()
  // P1-03: 1.170 g es sólo el contenido; no se acepta como peso del bulto.
  await editor.getByLabel("Peso estimado (g)").fill("1170")
  await page.getByText(/no incluye la caja/).waitFor()
  await editor.getByLabel("Peso estimado (g)").fill("2600")
  await page.waitForFunction("document.querySelectorAll('[data-origin=edited]').length === 2")
  await page.getByRole("button", { name: "Restablecer valores automáticos" }).click()
  await page.waitForFunction("document.querySelectorAll('[data-origin=edited]').length === 0")

  await page.getByRole("button", { name: /Comparar alternativas/ }).click()
  await settled(page, 2)
  const options = page.getByRole("list", { name: "Alternativas de armado" })
  await options.getByRole("button", { name: "Usar esta" }).last().click()
  assert.equal(await options.getByRole("button", { name: "En uso" }).count(), 1)
  await page.getByRole("radio", { name: "Cajas disponibles" }).click()
  await page.getByText(/medida de ejemplo: confirmá/).waitFor()
  await close()
})

test("datos faltantes, reglas confirmadas y varios bultos", async () => {
  const { page, requests, close } = await open()
  await add(page, FIXTURE.sinPeso.name)
  await page.getByText(/le falta: peso/).waitFor()
  await page.getByRole("button", { name: "Completar datos" }).click()
  await page.getByLabel("Peso listo para despacho (g)").fill("700")
  await page.getByRole("button", { name: "Guardar corrección" }).click()
  await settled(page, 1)
  assert.match(await page.evaluate(`localStorage.getItem(${JSON.stringify(OWN_KEY)})`) as string, /"weightG":700/)
  assert.equal(await page.evaluate(`localStorage.getItem(${JSON.stringify(LEGACY_KEY)})`), null)

  await add(page, REAL.balanza.name)
  await settled(page, 2)
  await page.getByRole("button", { name: "Cuidados sin confirmar" }).last().click()
  await page.getByRole("dialog").getByRole("button", { name: "Confirmar cuidados" }).click()
  await page.getByRole("dialog").waitFor({ state: "detached" })
  await settled(page, 2)
  // La regla guardada dispara un cálculo nuevo, con una espera corta.
  for (let attempt = 0; attempt < 50 && requests.at(-1)!.plan.items[1]?.rule.sources.fragile !== "product"; attempt += 1) await page.waitForTimeout(100)
  assert.equal(requests.at(-1)!.plan.items[1].rule.sources.fragile, "product")

  await add(page, FIXTURE.pesado.name)
  await page.getByLabel(`Cantidad de ${FIXTURE.pesado.name}`).fill("6")
  await page.getByText(/necesita \d bultos/).waitFor()
  await page.getByRole("button", { name: "Paquete a visualizar" }).click()
  await page.getByRole("option", { name: "Paquete 2" }).click()
  await page.getByRole("heading", { name: /Paquete 2 de/ }).waitFor()
  await close()
})

test("impresión: genera la guía sin abandonar la pantalla", async () => {
  const { page, close } = await open()
  await add(page, REAL.balanza.name)
  await add(page, REAL.botella.name)
  await settled(page, 2)
  await page.getByRole("button", { name: "Imprimir guía" }).click()
  const frame = page.frameLocator("iframe[aria-hidden=true]")
  await frame.getByText("BEYONIX · Guía de armado").waitFor({ state: "attached" })
  assert.equal(await frame.locator("ol li").count(), 5, "base, dos productos, relleno y cierre")
  await frame.getByText(/A declarar:/).waitFor({ state: "attached" })
  await close()
})

test("claro y oscuro, celular y tablet: contraste AA, sin desborde y cursores correctos", async () => {
  const cases = [["dark", 1440], ["light", 1440], ["light", 820], ["dark", 390], ["light", 390]] as const
  await Promise.all(cases.map(async ([theme, width]) => {
    const { page, errors, close } = await open(theme, { width, height: 1000 })
    await add(page, REAL.balanza.name)
    await add(page, REAL.termo.name)
    await settled(page, 2)
    await page.getByRole("button", { name: /Comparar alternativas/ }).click()
    await page.getByRole("button", { name: "Editar manualmente" }).click()
    await page.locator("details").evaluateAll((nodes) => nodes.forEach((node) => node.setAttribute("open", "")))
    await page.waitForTimeout(400)
    await shot(page, `${theme}-${width}`)
    const audit = await page.evaluate(CONTRAST_AUDIT) as { audited: number; failures: string[] }
    // El encabezado compartido del admin es anterior a esta etapa (4,46:1).
    assert.deepEqual(audit.failures.filter((failure) => !failure.startsWith("Logística ->")), [], `${theme} ${width}`)
    assert.ok(audit.audited > 40)
    assert.equal(await page.evaluate("document.documentElement.scrollWidth <= window.innerWidth + 1"), true, `desborde en ${theme} ${width}`)
    const wrong = await page.evaluate(`[...document.querySelectorAll("button, summary, [role=option], input[type=checkbox], input[type=range]")]
      .filter((node) => node.getBoundingClientRect().width > 0 && getComputedStyle(node).cursor !== (node.disabled ? "not-allowed" : "pointer"))
      .map((node) => (node.getAttribute("aria-label") || node.textContent).trim() + ": " + getComputedStyle(node).cursor)`)
    assert.deepEqual(wrong, [], `${theme} ${width}`)
    assert.deepEqual(errors, [])
    await close()
  }))
})

test("cursor pointer en todas las pestañas existentes del módulo", async () => {
  const { page, close } = await open()
  for (const name of ["Resumen", "Tarifas", "Simulador", "Zonas geográficas", "Embalaje y parámetros", "Motor de armado", "Calibración e historial", "Evidencias", "Integración"]) {
    if (["Resumen", "Tarifas", "Simulador"].includes(name)) await page.getByRole("tab", { name, exact: true }).click()
    else await openAdvanced(page, name)
    await page.waitForTimeout(80)
    const wrong = await page.evaluate(`[...document.querySelectorAll("button:not(:disabled), summary, input[type=checkbox]:not(:disabled), input[type=date]:not(:disabled), a[href]")]
      .filter((node) => node.getBoundingClientRect().width > 0 && getComputedStyle(node).cursor !== "pointer").map((node) => (node.getAttribute("aria-label") || node.textContent).trim())`)
    assert.deepEqual(wrong, [], name)
  }
  await close()
})

const storedCopy = (config: PackingConfig) => JSON.stringify({ format: "beyonix-packing-config", version: 2, owner: OWNER, savedAt: "2026-12-20T10:00:00.000Z", config })
const ruleFor = (targetId: number, label: string, maxTopLoadG: number): PackingConfig["rules"][number] => ({ scope: "product", targetId, label, values: { ...EMPTY_RULE, maxTopLoadG } })
const local = (page: Page, key: string) => page.evaluate(`localStorage.getItem(${JSON.stringify(key)})`)

test("P1-01 base vacía después de la migración: la copia local se detecta, se compara y se importa verificada", async () => {
  const database: Database = { config: { ...defaultPackingConfig(), rules: [ruleFor(32, "BOTELLA", 100)] }, rowVersion: 1 }
  const mine = { ...defaultPackingConfig(), rules: [ruleFor(24, "BALANZA", 50), ruleFor(32, "BOTELLA", 900)] }
  const { page, errors, close } = await open("dark", undefined, { database, local: { [OWN_KEY]: storedCopy(mine), "beyonix-packing-config-v2:prueba:otra": storedCopy(mine) } })
  await page.getByText(/cambios guardados en este navegador que no están en la base/).waitFor()
  assert.equal(database.rowVersion, 1, "detectar no escribe")
  await page.getByRole("button", { name: "Revisar diferencias" }).click()
  const dialog = page.getByRole("dialog")
  const added = dialog.getByRole("checkbox", { name: /BALANZA/ })
  const changed = dialog.getByRole("checkbox", { name: /BOTELLA/ })
  assert.deepEqual([await added.isChecked(), await changed.isChecked()], [true, false], "lo que pisa un valor remoto se elige a mano")
  await shot(page, "recuperar-configuracion")
  await dialog.getByRole("button", { name: "Importar 1 cambio" }).click()
  await dialog.waitFor({ state: "detached" })
  assert.deepEqual(database.config.rules.map((rule) => [rule.targetId, rule.values.maxTopLoadG]).sort(), [[24, 50], [32, 100]])
  assert.notEqual(await local(page, OWN_KEY), null, "queda una diferencia sin importar: la copia se conserva")

  await page.getByRole("button", { name: "Revisar diferencias" }).click()
  await dialog.getByRole("checkbox", { name: /BOTELLA/ }).check()
  await dialog.getByRole("button", { name: "Importar 1 cambio" }).click()
  await page.locator("[data-local-copies]").waitFor({ state: "detached" })
  assert.equal(await local(page, OWN_KEY), null, "comprobado en la base, recién ahí se elimina")
  assert.notEqual(await local(page, "beyonix-packing-config-v2:prueba:otra"), null, "la copia de otro administrador no se toca")
  assert.deepEqual(errors, [])
  await close()
})

test("P1-01 si la base falla o hay conflicto, la copia local se conserva y las diferencias se recalculan", async () => {
  const database: Database = { config: defaultPackingConfig(), rowVersion: 1, putStatus: 503 }
  const { page, close } = await open("dark", undefined, { database, local: { [LEGACY_KEY]: JSON.stringify({ ...defaultPackingConfig(), rules: [ruleFor(24, "BALANZA", 50)] }) } })
  await page.getByText(/no se sabe quién la guardó/).waitFor()
  await page.getByRole("button", { name: "Revisar diferencias" }).click()
  const dialog = page.getByRole("dialog")
  await dialog.getByRole("button", { name: "Importar 1 cambio" }).click()
  await dialog.getByRole("alert").filter({ hasText: "No se pudo conectar" }).waitFor()
  assert.notEqual(await local(page, LEGACY_KEY), null)

  // Otro administrador guardó mientras tanto.
  Object.assign(database, { putStatus: undefined, rowVersion: 7, config: { ...defaultPackingConfig(), rules: [ruleFor(24, "BALANZA", 80)] } })
  await dialog.getByRole("button", { name: "Importar 1 cambio" }).click()
  await dialog.getByText(/Otra persona cambió la configuración/).waitFor()
  await dialog.getByText("Actual: soporta (g): 80").waitFor()
  assert.equal(database.rowVersion, 7)
  assert.notEqual(await local(page, LEGACY_KEY), null)
  await close()
})

test("P1-01 almacenamiento lleno: avisa y ofrece exportar sin perder el cambio en pantalla", async () => {
  const { page, close } = await open("dark", undefined, { init: `Storage.prototype.setItem = function () { throw new DOMException("lleno", "QuotaExceededError") }` })
  await add(page, FIXTURE.sinPeso.name)
  await page.getByRole("button", { name: "Completar datos" }).click()
  await page.getByLabel("Peso listo para despacho (g)").fill("700")
  await page.getByRole("button", { name: "Guardar corrección" }).click()
  await page.getByRole("dialog").getByText(/se quedó sin espacio/).waitFor()
  await page.getByRole("dialog").getByRole("button", { name: "Cancelar" }).click()
  await page.getByRole("button", { name: "Exportar configuración" }).waitFor()
  await settled(page, 1)
  await close()
})

test("P2-06 cada unidad se elige por teclado, con nombre propio y sincronizada con la vista", async () => {
  const { page, errors, close } = await open()
  await add(page, REAL.balanza.name)
  await add(page, REAL.compresor.name)
  await page.getByRole("button", { name: `Sumar ${REAL.compresor.name}` }).click()
  await settled(page, 3)
  const list = page.getByRole("listbox", { name: "Unidades del paquete 1" })
  const options = list.getByRole("option")
  assert.equal(await options.count(), 3)
  for (const unit of ["unidad 1 de 2", "unidad 2 de 2"]) assert.equal(await list.getByRole("option", { name: new RegExp(`COMPRESOR.*${unit}`) }).count(), 1)
  assert.equal(await list.locator("[tabindex='0']").count(), 1, "una sola parada de tabulación")
  await list.locator("[tabindex='0']").focus()
  const seen = new Set<string>()
  for (const key of ["Enter", "Space", "Enter"]) {
    await page.keyboard.press(key)
    const id = await list.locator("[aria-selected=true]").getAttribute("data-unit")
    assert.equal(await page.locator("[data-selected]").first().getAttribute("data-placement"), id, "la vista marca la misma unidad")
    assert.equal(await page.evaluate("document.activeElement.dataset.unit"), id)
    assert.notEqual(await page.evaluate("getComputedStyle(document.activeElement).boxShadow"), "none", "foco visible")
    seen.add(id!)
    await page.keyboard.press("ArrowDown")
  }
  assert.equal(seen.size, 3)
  await page.keyboard.press("Home")
  await page.keyboard.press("Enter")
  await page.keyboard.press("Enter")
  assert.equal(await list.locator("[aria-selected=true]").count(), 0, "repetir quita la selección")
  // Del 3D a la lista.
  await page.locator("[data-placement] polygon").last().click()
  const picked = await page.locator("[data-selected]").first().getAttribute("data-placement")
  assert.equal(await list.locator("[aria-selected=true]").getAttribute("data-unit"), picked)
  await page.getByRole("status").filter({ hasText: /encima/ }).waitFor()
  assert.deepEqual(errors, [])
  await close()
})

test("automatización: revisión masiva con vista previa, peso medido y destino recordado", async () => {
  const database: Database = { config: defaultPackingConfig(), rowVersion: 1 }
  const { page, errors, requests, close } = await open("light", undefined, { database })
  await page.getByLabel("Código postal").fill("1193")
  await add(page, REAL.balanza.name)
  await add(page, REAL.compresor.name)
  await settled(page, 2)
  await page.getByRole("button", { name: "Revisar cuidados de varios productos" }).click()
  const dialog = page.getByRole("dialog")
  await dialog.getByRole("checkbox", { name: "Elegir todos" }).check()
  await dialog.getByRole("button", { name: "Fragilidad" }).click()
  await page.getByRole("option", { name: "Aceptar lo sugerido" }).click()
  await dialog.getByRole("button", { name: "Embalaje individual" }).click()
  await page.getByRole("option", { name: "Caja rígida" }).click()
  await shot(page, "revision-masiva")
  await dialog.getByRole("button", { name: "Ver cambios" }).click()
  assert.equal(database.rowVersion, 1, "la vista previa no guarda")
  await dialog.getByText("Después: frágil, caja rígida").waitFor()
  await dialog.getByRole("button", { name: /^Confirmar \d/ }).click()
  await dialog.getByRole("button", { name: "Cerrar", exact: true }).last().click()
  assert.equal(database.rowVersion, 2, "todo en un solo guardado")
  assert.equal(database.config.rules.length, CATALOG.length)
  assert.equal(database.config.rules.find((rule) => rule.targetId === REAL.balanza.productId)!.values.fragile, true)

  await page.waitForFunction("document.querySelector('[aria-busy=true]') === null")
  await page.getByRole("button", { name: "Editar manualmente" }).click()
  const { plan } = requests.at(-1)!
  const [pack] = plan.alternatives.find((item) => item.id === plan.recommendedId)!.packages
  await page.getByText("¿Ya lo armaste? Registrar peso y medidas reales").click()
  const register = page.getByRole("button", { name: "Registrar medición" })
  await page.getByLabel("Peso en balanza (g)").fill(String(pack.productsWeightG))
  assert.equal(await register.isDisabled(), true, "sin confirmar que se armó como indica la guía no se registra")
  await page.getByRole("checkbox", { name: /Lo armé como indica la guía/ }).check()
  await register.click()
  await page.getByText(/No puede ser: los productos solos pesan/).waitFor()
  await page.getByLabel("Peso en balanza (g)").fill(String(pack.weightG + 50))
  for (const [index, label] of ["Largo real (cm)", "Ancho real (cm)", "Alto real (cm)"].entries()) await page.getByLabel(label).fill(String(pack.outer[index] + 0.5).replace(".", ","))
  await register.click()
  await page.waitForFunction("document.querySelectorAll('[data-origin=measured]').length === 2")
  assert.equal(database.config.measurements[0].weightG, pack.weightG + 50)
  // N2: cambia el envase de un producto y la medición deja de usarse, con aviso; se conserva como historial.
  database.config = { ...database.config, corrections: [{ productId: REAL.compresor.productId, variantId: null, weightG: 600, lengthCm: null, widthCm: null, heightCm: null }] }

  await page.reload()
  await page.getByRole("tab", { name: "Simulador" }).click()
  assert.equal(await page.getByLabel("Código postal").inputValue(), "1193")
  await add(page, REAL.balanza.name)
  await add(page, REAL.compresor.name)
  await page.locator("[data-obsolete-measurement]").getByText(/no se usa: cambió las medidas, el peso o el envase de los productos/).waitFor()
  assert.equal(await page.locator("[data-origin=measured]").count(), 0)
  assert.equal(database.config.measurements.length, 1)
  assert.deepEqual(errors, [])
  await close()
})

test("P2-N2-01 sin la tabla, la medición se usa pero se muestra como local, aun si el navegador dice que es del servidor", async () => {
  const measure = async (local?: Record<string, string>) => {
    const session = await open("light", undefined, { local })
    await add(session.page, REAL.balanza.name)
    await add(session.page, REAL.compresor.name)
    await settled(session.page, 2)
    return session
  }
  const { page, errors, requests, close } = await measure()
  const { plan } = requests.at(-1)!
  const [pack] = plan.alternatives.find((item) => item.id === plan.recommendedId)!.packages
  await page.getByText("¿Ya lo armaste? Registrar peso y medidas reales").click()
  await page.getByLabel("Peso en balanza (g)").fill(String(pack.weightG + 40))
  await page.getByRole("checkbox", { name: /Lo armé como indica la guía/ }).check()
  await page.getByRole("button", { name: "Registrar medición" }).click()
  await page.locator("[data-origin=local]").getByText("Medición local").waitFor()
  assert.equal(await page.locator("[data-origin=measured]").count(), 0)
  const saved = await page.evaluate("Object.fromEntries(Object.entries(localStorage))") as Record<string, string>
  assert.deepEqual(errors, [])
  await close()

  // Alguien edita el almacenamiento para hacerla pasar por registrada.
  const edited = Object.fromEntries(Object.entries(saved).map(([key, value]) => [key, value.replaceAll('"origin":"local"', '"origin":"server"')]))
  assert.notDeepEqual(edited, saved)
  const again = await measure(edited)
  await again.page.locator("[data-origin=local]").waitFor()
  assert.equal(await again.page.locator("[data-origin=measured]").count(), 0)
  await again.page.getByText("Medición local, sin registrar").click()
  await again.page.getByText(/guardada sólo en este navegador/).waitFor()
  assert.equal(await again.page.getByText("Medición registrada").count(), 0)
  await again.close()
})

test("N1 separadores en la vista: planchas con espesor entre las unidades, con capa propia, paso a paso y elección por teclado", async () => {
  const rule = { ...EMPTY_RULE, maxTopLoadG: 60_000, maxStackLevels: 3 }
  const database: Database = { config: { ...defaultPackingConfig(), rules: [{ scope: "product", targetId: FIXTURE.pesado.productId, label: "PESA", values: rule }] }, rowVersion: 1 }
  const { page, errors, requests, close } = await open("dark", undefined, { database })
  await add(page, FIXTURE.pesado.name)
  await page.getByRole("button", { name: `Sumar ${FIXTURE.pesado.name}` }).click()
  await page.getByRole("button", { name: "Editar manualmente" }).click()
  for (const [label, value] of [["Largo final (cm)", "32"], ["Ancho final (cm)", "28"], ["Alto final (cm)", "56"]]) await page.getByLabel(label).fill(value)
  await page.locator("[data-separator]").first().waitFor()
  await settled(page, 2)
  const { plan } = requests.at(-1)!
  const [pack] = plan.alternatives.find((item) => item.id === plan.recommendedId)!.packages
  assert.equal(pack.separators.length, 1)
  const drawn = () => page.locator("[data-separator]").evaluateAll((nodes) => new Set(nodes.map((node) => node.getAttribute("data-separator"))).size)
  assert.equal(await drawn(), pack.separators.length, "se dibuja lo que calculó el motor")
  // Un cuerpo con espesor muestra al menos dos caras; una lámina dibujaría una sola.
  assert.ok(await page.locator("[data-separator] polygon").count() >= 2)
  // Una caja alta entra completa en la vista, con sus medidas.
  assert.deepEqual(await cropped(page), [])
  await shot(page, "separadores")
  await page.getByText(/Antes, apoyá una plancha de cartón/).waitFor()
  await page.getByText("Detalle de peso y volumen").click()
  await page.getByText(/Separadores: 1 de /).waitFor()

  const toggle = page.getByRole("button", { name: "Separadores", exact: true })
  assert.equal(await toggle.getAttribute("aria-pressed"), "true")
  await toggle.focus()
  await page.keyboard.press("Space")
  assert.equal(await drawn(), 0)
  await page.keyboard.press("Enter")
  assert.equal(await drawn(), 1)
  await page.getByRole("button", { name: "Paso anterior" }).click()
  assert.equal(await drawn(), 0, "la plancha aparece junto con la unidad que sostiene")
  const list = page.getByRole("listbox")
  assert.equal(await list.getByRole("option").count(), 2, "un separador no es una unidad del pedido")
  await list.locator("[tabindex='0']").focus()
  await page.keyboard.press("End")
  await page.keyboard.press("Enter")
  assert.equal(await list.locator("[aria-selected=true]").getAttribute("data-unit"), "2")
  assert.equal(await drawn(), 1, "elegir la unidad de arriba vuelve a mostrar su plancha")
  assert.equal(await page.locator("[data-selected]").first().getAttribute("data-placement"), "2")
  assert.deepEqual(errors, [])
  await close()
})

test("N1 balanza + 8 cargadores: la vista no dibuja separadores que atraviesen productos", async () => {
  const { page, requests, close } = await open()
  await add(page, REAL.balanza.name)
  await add(page, REAL.cargador.name)
  await page.getByLabel(`Cantidad de ${REAL.cargador.name}`).fill("8")
  await settled(page, 9)
  const { plan } = requests.at(-1)!
  const [pack] = plan.alternatives.find((item) => item.id === plan.recommendedId)!.packages
  assert.equal(await page.locator("[data-separator]").evaluateAll((nodes) => new Set(nodes.map((node) => node.getAttribute("data-separator"))).size), pack.separators.length)
  await shot(page, "balanza-8-cargadores")
  await close()
})

test("N3 embalaje de fábrica: aceptar lo sugerido para varios productos achica el paquete", async () => {
  const database: Database = { config: defaultPackingConfig(), rowVersion: 1 }
  const { page, requests, close } = await open("light", { width: 390, height: 900 }, { database })
  await add(page, REAL.balanza.name)
  await add(page, REAL.compresor.name)
  await settled(page, 2)
  const volume = () => { const { plan } = requests.at(-1)!; return plan.alternatives.find((item) => item.id === plan.recommendedId)!.packages[0].declared.volumeCm3 }
  const before = volume()
  await page.getByRole("button", { name: "Confirmar embalaje" }).click()
  const dialog = page.getByRole("dialog")
  await dialog.getByText("Sugerido: caja de fábrica").first().waitFor()
  await dialog.getByRole("checkbox", { name: "Elegir todos" }).check()
  await dialog.getByRole("button", { name: "Embalaje individual" }).click()
  await page.getByRole("option", { name: "Aceptar lo sugerido" }).click()
  await dialog.getByRole("button", { name: "Ver cambios" }).click()
  await dialog.getByText("Después: caja de fábrica").first().waitFor()
  await dialog.getByRole("button", { name: /^Confirmar \d/ }).click()
  await dialog.getByRole("button", { name: "Cerrar", exact: true }).last().click()
  await page.locator("[data-excess]").waitFor({ state: "detached" })
  assert.ok(volume() < before, `${volume()} contra ${before}`)
  assert.equal(await page.evaluate("document.documentElement.scrollWidth <= window.innerWidth + 1"), true)
  assert.deepEqual(await cropped(page), [])
  await shot(page, "embalaje-confirmado-390")
  await close()
})
