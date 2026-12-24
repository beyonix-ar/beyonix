import assert from "node:assert/strict"
import test from "node:test"
import { build } from "esbuild"
import { chromium, type Browser, type Page } from "playwright-core"

// Hook REAL de domicilios (registro, Mi cuenta y vista previa) con sus campos
// reales; sólo se simula /api/andreani/destinos. El checkout usa el mismo
// usePostalCodeAssist con su propio estado.

const entry = `
import { createElement } from "react"
import { createRoot } from "react-dom/client"
import { useTerritorialSelector } from "@/hooks/use-territorial-selector"
import { AdminTerritorialFields } from "@/app/admin/components/territorial-fields"
function Harness() {
  const territorial = useTerritorialSelector(window.__initial)
  // Como los formularios reales: valida al enviar y, si se está buscando el código, espera.
  const submit = (event) => {
    event.preventDefault()
    const form = event.currentTarget
    if (territorial.resumeAfterPostalLookup(() => form.requestSubmit())) return
    window.__submits.push([territorial.province, territorial.locality, territorial.postalCode].join("|"))
  }
  return createElement("form", { onSubmit: submit },
    createElement(AdminTerritorialFields, { id: "t", territorial }),
    createElement("output", null, [territorial.province, territorial.locality, territorial.postalCode].join("|")),
    createElement("button", { type: "submit" }, "Enviar"))
}
createRoot(document.getElementById("root")).render(createElement(Harness))
`
const CABA = "CIUDAD AUTÓNOMA DE BUENOS AIRES"
const LOCALITIES: Record<string, string[]> = {
  "SANTA FE": ["FUNES", "ROSARIO", "SANTA FE"], MENDOZA: ["GODOY CRUZ", "MENDOZA"], CABA: [CABA], "ENTRE RÍOS": ["PARANÁ"], "CÓRDOBA": ["CÓRDOBA"],
}
const LOOKUPS: Record<string, Array<[string, string]>> = {
  2000: [["Santa Fe", "ROSARIO"]], 1193: [["CABA", CABA]], 5501: [["Mendoza", "GODOY CRUZ"], ["Mendoza", "MENDOZA"]], 5000: [["Córdoba", "CÓRDOBA"]],
  3100: [["Entre Ríos", "PARANÁ"], ["Santa Fe", "SANTA FE"]],
}

let browser: Browser
let bundle: string
test.before(async () => {
  const result = await build({
    stdin: { contents: entry, resolveDir: process.cwd(), loader: "tsx", sourcefile: "postal-code-entry.tsx" },
    bundle: true, format: "iife", write: false, jsx: "automatic", alias: { "@": process.cwd() }, define: { "process.env.NODE_ENV": '"production"' }, logLevel: "error",
  })
  bundle = result.outputFiles[0].text
  browser = await chromium.launch({ channel: process.platform === "win32" ? "msedge" : "chrome", headless: true })
})
test.after(async () => { await browser?.close() })

type Initial = { province: string; locality: string; postalCode: string }
async function open(initial?: Initial, delays: Record<string, number> = {}) {
  const page = await browser.newPage({ viewport: { width: 900, height: 700 } })
  const requests: string[] = [], aborted: string[] = []
  page.on("requestfailed", (request) => aborted.push(new URL(request.url()).search))
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url())
    if (url.pathname === "/") return route.fulfill({ contentType: "text/html; charset=utf-8", body: `<!doctype html><meta charset="utf-8"><div id="root"></div><script>window.process={env:{}};window.__submits=[];window.__initial=${JSON.stringify(initial)}</script><script>${bundle}</script>` })
    if (url.pathname !== "/api/andreani/destinos") return route.abort()
    const cp = url.searchParams.get("cp"), province = url.searchParams.get("provincia") ?? "", locality = url.searchParams.get("localidad")
    const name = cp ? `cp ${cp}` : locality ? `cps ${locality}` : `localidades ${province}`
    requests.push(name)
    if (delays[name]) await new Promise((resolve) => setTimeout(resolve, delays[name]))
    if (cp === "8888") return route.fulfill({ status: 502, json: { ok: false, message: "caído" } }).catch(() => undefined)
    const matches = cp ? (LOOKUPS[cp] ?? []).map(([p, l]) => ({ province: p, locality: l })) : []
    const body = cp ? { ok: true, postalCode: cp, provinces: [...new Set(matches.map((match) => match.province))], matches, complete: true }
      : locality ? { ok: true, locality, postalCodes: locality === "ROSARIO" ? ["2000", "2001"] : locality === "FUNES" ? ["2132"] : ["9000", "9001"] }
        : { ok: true, localities: (LOCALITIES[province] ?? []).map((item, index) => ({ id: String(index), name: item })) }
    return route.fulfill({ json: body }).catch(() => undefined)
  })
  await page.goto("http://localhost/")
  const value = (expected: string) => page.waitForFunction((text) => document.querySelector("output")?.textContent === text, expected, { timeout: 5000 })
    .catch(async () => { assert.equal(await page.locator("output").textContent(), expected) })
  return { page, requests, aborted, value, cp: page.locator("#t-cp"), assist: page.locator("[data-postal-assist]") }
}
const pick = async (page: Page, field: string, option: string) => { await page.locator(field).click(); await page.getByRole("option", { name: option, exact: true }).click() }

test("CP 2000 completa Santa Fe y Rosario; CP 1193, CABA; sin pedir el listado de códigos", async () => {
  const { page, value, cp, requests } = await open()
  await cp.fill("200")
  await value("||200")
  assert.equal(requests.length, 0, "un código incompleto no consulta")
  await cp.fill("2000")
  await value("SANTA FE|ROSARIO|2000")
  // Lo que completó un código lo puede reemplazar otro: nadie lo eligió a mano.
  await cp.fill("1193")
  await value(`CABA|${CABA}|1193`)
  await page.waitForTimeout(150)
  assert.equal(requests.some((item) => item.startsWith("cps")), false, "el destino ya está confirmado")
  await cp.fill("2000")
  await value("SANTA FE|ROSARIO|2000")
  assert.equal(requests.filter((item) => item === "cp 2000").length, 1, "la segunda vez sale de la memoria")
  await page.close()
})

test("CP con varias localidades completa la provincia y ofrece elegir", async () => {
  const { page, value, cp, assist } = await open()
  await cp.fill("5501")
  await value("MENDOZA||5501")
  assert.match(await assist.innerText(), /5501 es de Mendoza\. Elegí tu localidad:/)
  await assist.getByRole("button", { name: "GODOY CRUZ" }).click()
  await value("MENDOZA|GODOY CRUZ|5501")
  // Desde la lista también vale, y el código compatible se conserva.
  await pick(page, "#t-locality", "MENDOZA")
  await value("MENDOZA|MENDOZA|5501")
  await page.close()
})

test("CP en varias provincias no impone ninguna", async () => {
  const { page, value, cp, assist } = await open()
  await cp.fill("3100")
  await assist.getByText(/está en Entre Ríos y Santa Fe/).waitFor()
  await value("||3100")
  await pick(page, "#t-province", "ENTRE RÍOS")
  await value("ENTRE RÍOS|PARANÁ|3100")
  await page.close()
})

test("un CP incompatible no pisa lo elegido a mano: avisa y permite corregir", async () => {
  const { page, value, cp, assist } = await open()
  await pick(page, "#t-province", "SANTA FE")
  await pick(page, "#t-locality", "FUNES")
  await value("SANTA FE|FUNES|2132")
  await cp.fill("5000")
  await assist.getByText("El código postal 5000 no corresponde a SANTA FE.").waitFor()
  await value("SANTA FE|FUNES|5000")
  await cp.fill("2000")
  await assist.getByText("El código postal 2000 no corresponde a FUNES.").waitFor()
  await value("SANTA FE|FUNES|2000")
  await assist.getByRole("button", { name: "ROSARIO, Santa Fe" }).click()
  await value("SANTA FE|ROSARIO|2000")
  assert.equal(await assist.innerText(), "")
  await page.close()
})

test("CP desconocido o catálogo caído: se avisa y se puede seguir a mano", async () => {
  const { page, value, cp, assist } = await open()
  await cp.fill("9999")
  await assist.getByText("No encontramos el código postal 9999.").waitFor()
  await pick(page, "#t-province", "SANTA FE")
  await pick(page, "#t-locality", "ROSARIO")
  await value("SANTA FE|ROSARIO|9999")
  await cp.fill("8888")
  await assist.getByText("No pudimos buscar el código postal.").waitFor()
  await value("SANTA FE|ROSARIO|8888")
  await page.close()
})

test("respuestas obsoletas: se cancela la búsqueda anterior y nunca se aplica", async () => {
  const { page, value, cp, aborted } = await open(undefined, { "cp 2000": 700 })
  await cp.fill("2000")
  await page.waitForTimeout(100)
  await cp.fill("1193")
  await value(`CABA|${CABA}|1193`)
  await page.waitForTimeout(800)
  await value(`CABA|${CABA}|1193`)
  assert.deepEqual(aborted, ["?cp=2000"])
  await page.close()
})

test("cambio rápido de provincia: sólo quedan las localidades de la última", async () => {
  const { page } = await open(undefined, { "localidades SANTA FE": 600 })
  await pick(page, "#t-province", "SANTA FE")
  await pick(page, "#t-province", "MENDOZA")
  await page.waitForTimeout(800)
  await page.locator("#t-locality").click()
  assert.deepEqual(await page.getByRole("option").allInnerTexts(), ["GODOY CRUZ", "MENDOZA"])
  await page.close()
})

test("formulario precargado: no consulta códigos ni cambia nada hasta que la persona lo edita", async () => {
  const { page, value, cp, requests, assist } = await open({ province: "SANTA FE", locality: "ROSARIO", postalCode: "S2000ABC" })
  await page.waitForTimeout(300)
  await value("SANTA FE|ROSARIO|S2000ABC")
  assert.deepEqual(requests, ["localidades SANTA FE"])
  assert.equal(await assist.innerText(), "")
  await cp.fill("1193")
  await assist.getByText("no corresponde a SANTA FE").waitFor()
  await value("SANTA FE|ROSARIO|1193")
  await assist.getByRole("button", { name: `${CABA}, CABA` }).click()
  await value(`CABA|${CABA}|1193`)
  await page.close()
})

test("localidad con varios códigos: se listan y al vaciar el campo no se completa solo", async () => {
  const { page, value, cp } = await open()
  await pick(page, "#t-province", "SANTA FE")
  await pick(page, "#t-locality", "FUNES")
  await value("SANTA FE|FUNES|2132")
  await cp.fill("")
  await page.waitForTimeout(200)
  await value("SANTA FE|FUNES|")
  await pick(page, "#t-locality", "ROSARIO")
  await value("SANTA FE|ROSARIO|")
  await page.getByRole("button", { name: "Seleccionar código postal" }).click()
  await page.getByRole("option", { name: "2001" }).click()
  await value("SANTA FE|ROSARIO|2001")
  await page.close()
})

test("enviar mientras se busca el código postal: espera el resultado y sigue una sola vez", async () => {
  const { page, value, cp, assist } = await open(undefined, { "cp 2000": 500, "cp 5501": 500 })
  const submits = () => page.evaluate(() => (window as unknown as { __submits: string[] }).__submits)
  const send = page.getByRole("button", { name: "Enviar" })
  await cp.fill("2000")
  await send.click()
  await send.click()
  assert.deepEqual(await submits(), [], "con datos incompletos y la búsqueda en curso no se envía")
  await assist.getByText("Seguimos apenas lo encontremos").waitFor()
  await value("SANTA FE|ROSARIO|2000")
  await page.waitForTimeout(100)
  assert.deepEqual(await submits(), ["SANTA FE|ROSARIO|2000"])
  // Hay que elegir: se reintenta igual, para que el formulario marque lo que falta.
  await cp.fill("5501")
  await send.click()
  await value("MENDOZA||5501")
  await page.waitForTimeout(100)
  assert.deepEqual((await submits()).slice(1), ["MENDOZA||5501"])
  await page.close()
})

test("si se borra el código durante la espera, el envío pendiente se descarta", async () => {
  const { page, value, cp } = await open(undefined, { "cp 2000": 400 })
  await cp.fill("2000")
  await page.getByRole("button", { name: "Enviar" }).click()
  await cp.fill("")
  await page.waitForTimeout(600)
  await value("||")
  assert.deepEqual(await page.evaluate(() => (window as unknown as { __submits: string[] }).__submits), [])
  await page.close()
})
