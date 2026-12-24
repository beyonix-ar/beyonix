import assert from "node:assert/strict"
import test from "node:test"
import { build } from "esbuild"
import { chromium, type Browser, type Page } from "playwright-core"

// Correcciones de la auditoría de la etapa 2B sobre el hook REAL de domicilios.
// Las respuestas del catálogo se retienen y se liberan a mano: ninguna carrera
// depende de un temporizador.

const entry = `
import { createElement } from "react"
import { createRoot } from "react-dom/client"
import { useTerritorialSelector } from "@/hooks/use-territorial-selector"
import { AdminTerritorialFields } from "@/app/admin/components/territorial-fields"
function Harness() {
  const territorial = useTerritorialSelector(window.__initial)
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
/** provincia → localidad → códigos postales. Sin códigos: el transportista no la informa. */
const CATALOG: Record<string, Record<string, string[]>> = {
  "Santa Fe": { FUNES: ["2132"], ROSARIO: ["2000", "2001"], "PARAJE EL ALBA": [], "SANTA FE": ["3000", "3100"] },
  Mendoza: { "GODOY CRUZ": ["5501"], MENDOZA: ["5500", "5501"] },
  CABA: { [CABA]: ["1193"] },
  "Entre Ríos": { "PARANÁ": ["3100"] },
}
const provinceOf = (name: string) => Object.keys(CATALOG).find((key) => key.toLocaleUpperCase("es-AR") === name.toLocaleUpperCase("es-AR")) ?? ""

let browser: Browser
let bundle: string
test.before(async () => {
  const result = await build({
    stdin: { contents: entry, resolveDir: process.cwd(), loader: "tsx", sourcefile: "postal-code-corrections-entry.tsx" },
    bundle: true, format: "iife", write: false, jsx: "automatic", alias: { "@": process.cwd() }, define: { "process.env.NODE_ENV": '"production"' }, logLevel: "error",
  })
  bundle = result.outputFiles[0].text
  browser = await chromium.launch({ channel: process.platform === "win32" ? "msedge" : "chrome", headless: true })
})
test.after(async () => { await browser?.close() })

async function open(initial?: { province: string; locality: string; postalCode: string }, { clock = false, failing = [] as string[] } = {}) {
  const page = await browser.newPage({ viewport: { width: 900, height: 700 } })
  page.setDefaultTimeout(6_000)
  if (clock) await page.clock.install()
  const requests: string[] = []
  const gates = new Map<string, Promise<void>>()
  const down = new Set(failing)
  /** Retiene las respuestas de `name` hasta llamar a la función devuelta. */
  const hold = (name: string) => {
    let release = () => {}
    gates.set(name, new Promise<void>((resolve) => { release = resolve }))
    return () => { gates.delete(name); release() }
  }
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url())
    if (url.pathname === "/") return route.fulfill({ contentType: "text/html; charset=utf-8", body: `<!doctype html><meta charset="utf-8"><div id="root"></div><script>window.process={env:{}};window.__submits=[];window.__initial=${JSON.stringify(initial)}</script><script>${bundle}</script>` })
    if (url.pathname !== "/api/andreani/destinos") return route.abort()
    const cp = url.searchParams.get("cp"), province = provinceOf(url.searchParams.get("provincia") ?? ""), locality = url.searchParams.get("localidad")
    const name = cp ? `cp ${cp}` : locality ? `cps ${locality}` : `localidades ${province}`
    requests.push(name)
    await gates.get(name)
    if (down.has(name)) return route.fulfill({ status: 502, json: { ok: false, message: "caído" } }).catch(() => undefined)
    if (cp) {
      const matches = Object.entries(CATALOG).flatMap(([p, places]) => Object.entries(places).filter(([, codes]) => codes.includes(cp)).map(([l]) => ({ province: p, locality: l })))
      return route.fulfill({ json: { ok: true, postalCode: cp, provinces: [...new Set(matches.map((match) => match.province))], matches, complete: true } }).catch(() => undefined)
    }
    if (locality) {
      const codes = CATALOG[province]?.[locality]
      return route.fulfill(codes ? { json: { ok: true, locality, postalCodes: codes } } : { status: 400, json: { ok: false, message: "La localidad no corresponde a la provincia seleccionada." } }).catch(() => undefined)
    }
    return route.fulfill({ json: { ok: true, localities: Object.keys(CATALOG[province] ?? {}).map((item, index) => ({ id: String(index), name: item })) } }).catch(() => undefined)
  })
  await page.goto("http://localhost/")
  const output = page.locator("output"), assist = page.locator("[data-postal-assist]")
  const value = (expected: string) => page.waitForFunction((text) => document.querySelector("output")?.textContent === text, expected, { timeout: 5000 })
    .catch(async () => { assert.equal(await output.textContent(), expected) })
  /** La página ya procesó todo lo que respondió la red (dos cuadros después de la última respuesta). */
  const settled = async () => {
    await page.waitForLoadState("networkidle")
    await page.evaluate(() => new Promise<void>((resolve) => { const { port1, port2 } = new MessageChannel(); let turns = 20; port1.onmessage = () => { if (--turns) port2.postMessage(0); else resolve() }; port2.postMessage(0) }))
  }
  const submits = () => page.evaluate(() => (window as unknown as { __submits: string[] }).__submits)
  return { page, requests, hold, down, value, settled, submits, assist, cp: page.locator("#t-cp"), send: page.getByRole("button", { name: "Enviar" }) }
}
const pick = async (page: Page, field: string, option: string) => { await page.locator(field).click(); await page.getByRole("option", { name: option, exact: true }).click() }

test("P1-01: Funes con CP 2000 no se envía; al corregir se envía una vez", async () => {
  const { page, cp, value, assist, send, submits, settled } = await open()
  await pick(page, "#t-province", "SANTA FE")
  await pick(page, "#t-locality", "FUNES")
  await value("SANTA FE|FUNES|2132")
  await cp.fill("2000")
  await assist.getByText("El código postal 2000 no corresponde a FUNES.").waitFor()
  await send.click()
  await cp.press("Enter")
  await settled()
  assert.deepEqual(await submits(), [])
  await value("SANTA FE|FUNES|2000")
  await assist.getByRole("button", { name: "ROSARIO, Santa Fe" }).click()
  await value("SANTA FE|ROSARIO|2000")
  await send.click()
  await settled()
  assert.deepEqual(await submits(), ["SANTA FE|ROSARIO|2000"])
  await page.close()
})

test("P1-01 y P2-01: con el domicilio completo y la búsqueda retenida, el doble clic no envía ni antes ni después", async () => {
  const { page, cp, hold, value, assist, send, submits, settled } = await open({ province: "SANTA FE", locality: "ROSARIO", postalCode: "2000" })
  const release = hold("cp 2132")
  await cp.fill("2132")
  await send.dblclick()
  await cp.press("Enter")
  assert.deepEqual(await submits(), [], "todavía no se sabe si corresponde")
  release()
  await assist.getByText("El código postal 2132 no corresponde a ROSARIO.").waitFor()
  await settled()
  assert.deepEqual(await submits(), [], "se confirmó que no corresponde")
  await value("SANTA FE|ROSARIO|2132")
  await page.close()
})

test("P2-01: clic, doble clic y Enter durante la búsqueda producen un único envío", async () => {
  const { page, cp, hold, send, submits, settled } = await open()
  const release = hold("cp 2000")
  await cp.fill("2000")
  await send.dblclick()
  await cp.press("Enter")
  await send.click()
  release()
  await page.waitForFunction(() => (window as unknown as { __submits: string[] }).__submits.length > 0)
  await settled()
  assert.deepEqual(await submits(), ["SANTA FE|ROSARIO|2000"])
  await page.close()
})

test("P1-02: la localidad elegida entre las sugerencias es manual: otro CP avisa y sólo la cambia si se acepta", async () => {
  const { page, cp, value, assist } = await open()
  await cp.fill("5501")
  await assist.getByRole("button", { name: "GODOY CRUZ" }).click()
  await value("MENDOZA|GODOY CRUZ|5501")
  await cp.fill("2000")
  await assist.getByText("El código postal 2000 no corresponde a MENDOZA.").waitFor()
  await value("MENDOZA|GODOY CRUZ|2000")
  await assist.getByRole("button", { name: "ROSARIO, Santa Fe" }).click()
  await value("SANTA FE|ROSARIO|2000")
  // Lo aceptado también es una elección: el siguiente código tampoco lo pisa.
  await cp.fill("1193")
  await assist.getByText("El código postal 1193 no corresponde a SANTA FE.").waitFor()
  await value("SANTA FE|ROSARIO|1193")
  await page.close()
})

test("P1-02: provincia elegida a mano con localidad autocompletada: otro CP no cambia la provincia", async () => {
  const { page, cp, value, assist } = await open()
  await pick(page, "#t-province", "SANTA FE")
  await cp.fill("2000")
  await value("SANTA FE|ROSARIO|2000")
  await cp.fill("1193")
  await assist.getByText("El código postal 1193 no corresponde a SANTA FE.").waitFor()
  await value("SANTA FE|ROSARIO|1193")
  await page.close()
})

test("lo autocompletado por un código no queda pegado a otro que no lo confirma", async () => {
  const { page, cp, value, assist } = await open()
  await cp.fill("2000")
  await value("SANTA FE|ROSARIO|2000")
  await cp.fill("3100")
  await assist.getByText(/está en Santa Fe y Entre Ríos/).waitFor()
  await value("||3100")
  await cp.fill("2000")
  await value("SANTA FE|ROSARIO|2000")
  await cp.fill("9999")
  await assist.getByText("No encontramos el código postal 9999.").waitFor()
  await value("||9999")
  await page.close()
})

test("P2-02: elegir otra provincia descarta la búsqueda en curso y no vuelve a ofrecer el destino anterior", async () => {
  const { page, cp, hold, value, assist, settled } = await open()
  const release = hold("cp 1193")
  await cp.fill("1193")
  await pick(page, "#t-province", "MENDOZA")
  release()
  await settled()
  await value("MENDOZA||1193")
  assert.equal(await assist.innerText(), "")
  await page.close()
})

test("P2-02: cambiar el destino descarta el envío pendiente: nunca se envía una versión que nadie confirmó", async () => {
  const { page, cp, hold, value, send, submits, settled } = await open()
  const release = hold("cp 2000")
  await cp.fill("2000")
  await send.click()
  await cp.fill("1193")
  await value(`CABA|${CABA}|1193`)
  release()
  await settled()
  await value(`CABA|${CABA}|1193`)
  assert.deepEqual(await submits(), [])
  await send.click()
  await settled()
  assert.deepEqual(await submits(), [`CABA|${CABA}|1193`])
  await page.close()
})

test("P2-02: respuestas fuera de orden: gana el último código y el anterior no vuelve", async () => {
  const { page, cp, hold, value, assist, settled } = await open()
  const first = hold("cp 5501"), second = hold("cp 2000")
  await cp.fill("5501")
  await cp.fill("2000")
  second()
  await value("SANTA FE|ROSARIO|2000")
  first()
  await settled()
  await value("SANTA FE|ROSARIO|2000")
  assert.equal(await assist.innerText(), "")
  await page.close()
})

test("P2-03: la búsqueda vence, conserva lo escrito, no envía sola y se puede reintentar", async () => {
  const { page, cp, hold, value, assist, send, submits, settled } = await open({ province: "SANTA FE", locality: "ROSARIO", postalCode: "2000" }, { clock: true })
  const release = hold("cp 2001")
  await cp.fill("2001")
  await send.click()
  await assist.getByText("Seguimos apenas lo encontremos").waitFor()
  await page.clock.fastForward(11_000)
  await assist.getByText("No pudimos buscar el código postal.").waitFor()
  release()
  await settled()
  await value("SANTA FE|ROSARIO|2001")
  assert.deepEqual(await submits(), [], "una respuesta tardía no envía el formulario")
  await assist.getByRole("button", { name: "Reintentar" }).click()
  await settled()
  assert.equal(await assist.innerText(), "")
  await send.click()
  await settled()
  assert.deepEqual(await submits(), ["SANTA FE|ROSARIO|2001"])
  await page.close()
})

test("P2-03: con el catálogo caído se avisa una vez y después se puede continuar", async () => {
  const { page, cp, value, assist, send, submits, settled } = await open({ province: "SANTA FE", locality: "ROSARIO", postalCode: "2000" }, { failing: ["cp 2001"] })
  await cp.fill("2001")
  await assist.getByText("No pudimos buscar el código postal.").waitFor()
  await send.click()
  await settled()
  await value("SANTA FE|ROSARIO|2001")
  assert.deepEqual(await submits(), ["SANTA FE|ROSARIO|2001"])
  await page.close()
})

test("CP desconocido o localidad que el transportista no informa: se avisa sin bloquear", async () => {
  const { page, cp, value, assist, send, submits, settled } = await open({ province: "SANTA FE", locality: "ROSARIO", postalCode: "2000" })
  await cp.fill("9999")
  await assist.getByText("No encontramos el código postal 9999.").waitFor()
  await send.click()
  await settled()
  assert.deepEqual(await submits(), ["SANTA FE|ROSARIO|9999"])
  await cp.fill("2000")
  await settled()
  await pick(page, "#t-locality", "PARAJE EL ALBA")
  await cp.fill("2000")
  await assist.getByText("No pudimos confirmar").waitFor()
  await value("SANTA FE|PARAJE EL ALBA|2000")
  await send.click()
  await settled()
  assert.deepEqual((await submits()).slice(1), ["SANTA FE|PARAJE EL ALBA|2000"])
  await page.close()
})

test("localidad escrita a mano: se comprueba al enviar y sólo bloquea lo incompatible", async () => {
  const { page, cp, assist, send, submits, settled } = await open({ province: "SANTA FE", locality: "BARRIO SIN CATALOGAR", postalCode: "2000" })
  await page.locator("input#t-locality").fill("OTRO BARRIO")
  await send.click()
  await settled()
  assert.deepEqual(await submits(), ["SANTA FE|OTRO BARRIO|2000"])
  await cp.fill("5501")
  await assist.getByText("El código postal 5501 no corresponde a SANTA FE.").waitFor()
  await page.locator("input#t-locality").fill("UN TERCERO")
  await send.click()
  await assist.getByText("El código postal 5501 no corresponde a SANTA FE.").waitFor()
  await settled()
  assert.equal((await submits()).length, 1)
  await page.close()
})

test("domicilio precargado: aunque sea incompatible no se modifica ni se vuelve a validar si no se toca", async () => {
  const { page, value, send, requests, submits, settled } = await open({ province: "SANTA FE", locality: "FUNES", postalCode: "2000" })
  await settled()
  await send.click()
  await settled()
  await value("SANTA FE|FUNES|2000")
  assert.deepEqual(await submits(), ["SANTA FE|FUNES|2000"])
  assert.equal(requests.some((name) => name.startsWith("cp ")), false)
  await page.close()
})
