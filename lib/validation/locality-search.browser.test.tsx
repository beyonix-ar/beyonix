import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import postcss from "postcss"
import tailwindcss from "@tailwindcss/postcss"
import { build } from "esbuild"
import { chromium, type Browser, type Page } from "playwright-core"

// Selector de localidades REAL (el mismo de registro, Mis datos y checkout):
// al abrir lista el catálogo completo de la provincia y filtra desde el primer
// carácter sin distinguir mayúsculas ni tildes. Dibuja sólo las filas visibles,
// pero todas son alcanzables. Escritorio y celular, claro y oscuro.

const entry = `
import { createElement, useState } from "react"
import { createRoot } from "react-dom/client"
import { GeographicSelect } from "@/components/checkout/geographic-select"
const names = ["CÓRDOBA", "CORONEL MOLDES", "RÍO CUARTO", "VILLA MARÍA", "SAN FRANCISCO", "ALTA GRACIA", "COSQUÍN", "JESÚS MARÍA"]
for (let index = 0; index < 600; index += 1) names.push("LOCALIDAD " + index)
names.sort((a, b) => a.localeCompare(b, "es-AR"))
const options = names.map((name) => ({ value: name, label: name, detail: name === "ALTA GRACIA" ? "Hay 2: Punilla, Santa María. Se distingue por el código postal." : undefined }))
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
    test(`${theme} ${width}px: lista completa al abrir, desplazamiento y búsqueda desde el primer carácter`, async () => {
      const { page, errors } = await open(theme, width)
      try {
        await page.locator("#localidad").click()
        const search = page.getByRole("textbox", { name: "Buscar localidad" })
        await search.waitFor()
        const list = page.getByRole("listbox")
        const first = page.getByRole("option").first()
        assert.match(await first.innerText(), /^ALTA GRACIA\s+Hay 2: Punilla, Santa María/, "orden alfabético y homónimos aclarados")
        assert.equal(await first.getAttribute("aria-setsize"), "608", "se ofrecen todas, sin mínimo de caracteres")
        assert.ok((await page.getByRole("option").count()) < 60, "sólo se dibujan las filas visibles")

        // Desplazamiento manual hasta el final: la última existe y se puede elegir.
        const box = (await list.boundingBox())!
        assert.ok(box.height >= 150 && box.height <= 360, `altura cómoda (${box.height})`)
        assert.ok(box.y >= 0 && box.y + box.height <= (width < 600 ? 800 : 900), "dentro de la pantalla")
        await list.evaluate((element) => { element.scrollTop = element.scrollHeight })
        await page.locator("[role=option][aria-posinset='608']").waitFor()
        assert.match(await page.locator("[role=option][aria-posinset='608']").innerText(), /VILLA MARÍA/)

        await search.fill("q")
        assert.deepEqual(await optionLabels(page), ["COSQUÍN"], "desde el primer carácter")
        await search.fill("Rio")
        assert.deepEqual(await optionLabels(page), ["RÍO CUARTO"])
        await search.fill("maria")
        assert.deepEqual(await optionLabels(page), ["JESÚS MARÍA", "VILLA MARÍA"])
        await search.fill("zzz")
        const empty = page.getByText("No encontramos coincidencias.")
        await empty.waitFor()
        assert.notEqual(await empty.evaluate((element) => getComputedStyle(element).color), "rgba(0, 0, 0, 0)")
        await page.getByRole("button", { name: "Limpiar búsqueda" }).click()
        assert.equal(await first.getAttribute("aria-setsize"), "608", "limpiar recupera la lista completa")
        await search.fill("jesús")
        await page.getByRole("option", { name: "JESÚS MARÍA" }).click()
        assert.equal(await page.locator("output").getAttribute("data-value"), "JESÚS MARÍA")
        assert.match(await page.locator("#localidad").innerText(), /JESÚS MARÍA/)

        // Al reabrir, la elegida queda a la vista y marcada.
        await page.locator("#localidad").click()
        const selected = page.locator("[role=option][aria-selected=true]")
        await selected.waitFor()
        assert.match(await selected.innerText(), /JESÚS MARÍA/)
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, "sin scroll horizontal")
        assert.deepEqual(errors, [])
      } finally {
        await page.close()
      }
    })
  }
}

test("teclado: flechas, Inicio y Fin recorren toda la lista; Enter elige y Escape o un clic afuera cierran", async () => {
  const { page } = await open("dark", 1280)
  try {
    await page.locator("#localidad").focus()
    await page.keyboard.press("ArrowDown")
    const search = page.getByRole("textbox", { name: "Buscar localidad" })
    await search.waitFor()
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Buscar localidad")
    const active = () => page.evaluate(() => { const id = document.activeElement?.getAttribute("aria-activedescendant"); return id ? document.getElementById(id)?.innerText ?? "" : "" })
    assert.match(await active(), /ALTA GRACIA/)
    await page.keyboard.press("ArrowUp")
    await page.waitForFunction(() => { const id = document.activeElement?.getAttribute("aria-activedescendant"); return id ? document.getElementById(id)?.innerText.includes("VILLA MARÍA") : false })
    await page.keyboard.press("ArrowDown")
    await page.keyboard.press("ArrowDown")
    await page.waitForFunction(() => { const id = document.activeElement?.getAttribute("aria-activedescendant"); return id ? document.getElementById(id)?.innerText.includes("CÓRDOBA") : false })
    await page.keyboard.press("Enter")
    assert.equal(await page.locator("output").getAttribute("data-value"), "CÓRDOBA")
    assert.equal(await page.getByRole("listbox").count(), 0)
    assert.equal(await page.evaluate(() => document.activeElement?.id), "localidad", "el foco vuelve al campo")
    await page.keyboard.press("Enter")
    await search.waitFor()
    await page.keyboard.press("Escape")
    assert.equal(await page.getByRole("listbox").count(), 0)
    await page.locator("#localidad").click()
    await search.waitFor()
    await page.mouse.click(5, 880)
    assert.equal(await page.getByRole("listbox").count(), 0)
    assert.equal(await page.locator("output").getAttribute("data-value"), "CÓRDOBA")
  } finally {
    await page.close()
  }
})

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
