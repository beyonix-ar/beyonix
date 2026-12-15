import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import postcss from "postcss"
import tailwindcss from "@tailwindcss/postcss"
import { build } from "esbuild"
import { chromium, type Browser, type Page } from "playwright-core"

// Selector de localidades REAL (el mismo de registro, Mis datos y checkout):
// no lista el catálogo completo al elegir provincia; busca desde 3 caracteres
// sin distinguir mayúsculas ni tildes. Escritorio y celular, claro y oscuro.

const entry = `
import { createElement, useState } from "react"
import { createRoot } from "react-dom/client"
import { GeographicSelect } from "@/components/checkout/geographic-select"
const names = ["CÓRDOBA", "CORONEL MOLDES", "RÍO CUARTO", "VILLA MARÍA", "SAN FRANCISCO", "ALTA GRACIA", "COSQUÍN", "JESÚS MARÍA"]
for (let index = 0; index < 600; index += 1) names.push("LOCALIDAD " + index)
const options = names.map((name) => ({ value: name, label: name }))
function Harness() {
  const [value, setValue] = useState(new URLSearchParams(location.search).get("value") ?? "")
  const [changes, setChanges] = useState(0)
  return createElement("div", { style: { padding: 16 } },
    createElement(GeographicSelect, { id: "localidad", value, options, onChange: (next) => { setChanges((count) => count + 1); setValue(next) }, placeholder: "Seleccioná una localidad", ariaLabel: "Seleccionar localidad", searchable: true }),
    createElement("output", { "data-value": value, "data-changes": changes }, value))
}
createRoot(document.getElementById("root")).render(createElement(Harness))
`

let browser: Browser
let css: string
let bundle: string

test.before(async () => {
  css = (await postcss([tailwindcss({ base: process.cwd() })]).process(readFileSync("app/globals.css", "utf8"), { from: "app/globals.css" })).css
  const result = await build({
    stdin: { contents: entry, resolveDir: process.cwd(), loader: "tsx", sourcefile: "locality-search-entry.tsx" },
    bundle: true, format: "iife", write: false, jsx: "automatic", alias: { "@": process.cwd() },
    define: { "process.env.NODE_ENV": '"production"' }, logLevel: "error",
  })
  bundle = result.outputFiles[0].text
  browser = await chromium.launch({ channel: process.platform === "win32" ? "msedge" : "chrome", headless: true })
})

test.after(async () => { await browser?.close() })

async function open(theme: "light" | "dark", width: number, value = ""): Promise<{ page: Page; errors: string[] }> {
  const page = await browser.newPage({ viewport: { width, height: width < 600 ? 800 : 900 }, isMobile: width < 600, hasTouch: width < 600 })
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  const html = `<!doctype html><html lang="es" class="${theme === "dark" ? "dark" : ""}" data-account-theme="${theme}" data-account-scope><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body class="bg-beyonix-page"><div id="root"></div><script>${bundle}</script></body></html>`
  await page.route("**/*", (route) => route.request().url().startsWith("http://localhost/registro")
    ? route.fulfill({ contentType: "text/html; charset=utf-8", body: html }) : route.abort())
  await page.goto(`http://localhost/registro?value=${encodeURIComponent(value)}`)
  await page.locator("#localidad").waitFor({ timeout: 15000 })
  return { page, errors }
}

const optionLabels = (page: Page) => page.locator("[role='listbox'] [role='option']").allInnerTexts()

for (const theme of ["light", "dark"] as const) {
  for (const width of [1280, 360]) {
    test(`${theme} ${width}px: sin listar todo, búsqueda desde 3 caracteres sin tildes ni mayúsculas`, async () => {
      const { page, errors } = await open(theme, width)
      try {
        await page.locator("#localidad").click()
        const search = page.getByRole("textbox", { name: "Buscar localidad" })
        await search.waitFor()
        const hint = page.getByText("Escribí al menos 3 caracteres para buscar tu localidad")
        await hint.waitFor()
        assert.deepEqual(await optionLabels(page), [], "al abrir no se listan las 608 localidades")
        await search.fill("co")
        await hint.waitFor()
        assert.deepEqual(await optionLabels(page), [])
        await search.fill("cor")
        assert.deepEqual(await optionLabels(page), ["CÓRDOBA", "CORONEL MOLDES"])
        await search.fill("Rio")
        assert.deepEqual(await optionLabels(page), ["RÍO CUARTO"])
        await search.fill("maria")
        assert.deepEqual(await optionLabels(page), ["VILLA MARÍA", "JESÚS MARÍA"])
        await search.fill("zzz")
        await page.getByText("No encontramos coincidencias.").waitFor()
        await search.fill("jesús")
        await page.getByRole("option", { name: "JESÚS MARÍA" }).click()
        assert.equal(await page.locator("output").getAttribute("data-value"), "JESÚS MARÍA")
        assert.match(await page.locator("#localidad").innerText(), /JESÚS MARÍA/)

        // Lista dentro de la pantalla y pista legible (no transparente).
        await page.locator("#localidad").click()
        await hint.waitFor()
        const box = await hint.boundingBox()
        assert.ok(box && box.x >= 0 && box.x + box.width <= width, "pista dentro del ancho")
        const color = await hint.evaluate((element) => getComputedStyle(element).color)
        assert.notEqual(color, "rgba(0, 0, 0, 0)")
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, "sin scroll horizontal")
        assert.deepEqual(errors, [])
      } finally {
        await page.close()
      }
    })
  }
}

test("una localidad ya guardada se conserva y se muestra sin buscar", async () => {
  const { page } = await open("dark", 1280, "RÍO CUARTO")
  try {
    assert.match(await page.locator("#localidad").innerText(), /RÍO CUARTO/)
    assert.equal(await page.locator("output").getAttribute("data-value"), "RÍO CUARTO")
    // Volver a elegir la misma localidad no es un cambio (el checkout limpiaba el CP).
    await page.locator("#localidad").click()
    await page.getByRole("textbox", { name: "Buscar localidad" }).fill("rio cu")
    await page.getByRole("option", { name: "RÍO CUARTO", exact: true }).click()
    assert.equal(await page.locator("output").getAttribute("data-changes"), "0")
    await page.locator("#localidad").click()
    await page.getByRole("textbox", { name: "Buscar localidad" }).fill("cosq")
    await page.getByRole("option", { name: "COSQUÍN", exact: true }).click()
    assert.equal(await page.locator("output").getAttribute("data-value"), "COSQUÍN")
    assert.equal(await page.locator("output").getAttribute("data-changes"), "1")
  } finally {
    await page.close()
  }
})
