import assert from "node:assert/strict"
import test from "node:test"
import { build } from "esbuild"
import { chromium, type Browser, type Page } from "playwright-core"

// ArgentinaPhoneInput REAL (el mismo de checkout y Mi Cuenta) con la regla de
// validación de cada pantalla: checkout marca el campo con
// isValidArgentineNationalPhone(normalizeArgentineNationalPhone(valor)) y el
// perfil muestra validatePhone(valor) (repetido server-side en el PATCH).
// "Guardar" registra el valor que viajaría. Datos ficticios.

const ENTRY = `
import { createElement as h, useState } from "react"
import { createRoot } from "react-dom/client"
import { ArgentinaPhoneInput } from "@/components/phone/argentina-phone-input"
import { isValidArgentineNationalPhone, normalizeArgentineNationalPhone } from "@/lib/validation/phone-ar"
import { validatePhone } from "@/lib/validation/account-fields"

function Checkout() {
  const [telefono, setTelefono] = useState(window.__initial.checkout)
  const [invalid, setInvalid] = useState(false)
  return h("form", { id: "checkout", onSubmit: (event) => {
    event.preventDefault()
    const value = normalizeArgentineNationalPhone(telefono)
    if (!isValidArgentineNationalPhone(value)) { setInvalid(true); return }
    window.__sent.push(["checkout", value])
  } },
    h(ArgentinaPhoneInput, { id: "telefono", label: null, value: telefono, onChange: (next) => { setInvalid(false); setTelefono(next) }, error: invalid ? "Revisá el teléfono." : undefined }),
    h("button", { id: "checkout-submit", type: "submit" }, "Pagar"))
}

function Profile() {
  const [phone, setPhone] = useState(window.__initial.profile)
  const [error, setError] = useState("")
  return h("form", { id: "profile", onSubmit: (event) => {
    event.preventDefault()
    const message = validatePhone(phone)
    setError(message)
    if (!message) window.__sent.push(["profile", normalizeArgentineNationalPhone(phone)])
  } },
    h(ArgentinaPhoneInput, { id: "profile-phone", label: "Teléfono móvil", value: phone, onChange: (next) => { setError(""); setPhone(next) }, error: error || undefined }),
    h("button", { id: "profile-submit", type: "submit" }, "Guardar"))
}

createRoot(document.getElementById("root")).render(h("div", null, h(Checkout), h(Profile)))
`

let browser: Browser
let bundle: string

test.before(async () => {
  const result = await build({
    stdin: { contents: ENTRY, resolveDir: process.cwd(), loader: "tsx", sourcefile: "argentina-phone-input-fixture.tsx" },
    bundle: true,
    format: "iife",
    write: false,
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
    logLevel: "error",
  })
  bundle = result.outputFiles[0].text
  browser = await chromium.launch({ channel: process.platform === "win32" ? "msedge" : "chrome", headless: true })
})

test.after(async () => { await browser?.close() })

async function open(initial: { checkout?: string; profile?: string } = {}): Promise<Page> {
  const context = await browser.newContext()
  const page = await context.newPage()
  await page.route("**/*", (route) => route.abort())
  const init = `window.process={env:{NODE_ENV:"production"}};window.__sent=[];window.__initial=${JSON.stringify({ checkout: "", profile: "", ...initial })};`
  await page.setContent(`<!doctype html><html lang="es"><head><meta charset="utf-8"></head><body><div id="root"></div><script>${init}</script><script>${bundle}</script></body></html>`)
  await page.waitForSelector("#telefono")
  return page
}

async function sent(page: Page) {
  return (await page.evaluate(() => (window as unknown as { __sent: unknown[] }).__sent)) as Array<[string, string]>
}

async function errorOf(page: Page, id: string) {
  return page.evaluate((inputId) => document.getElementById(`${inputId}-error`)?.textContent ?? "", id)
}

test("checkout: 00 351 15 4123456 pegado o tipeado no se convierte en argentino ni se envía; 0054 9 341 4123456 tipeado se envía 3414123456", async () => {
  const page = await open()
  try {
    await page.fill("#telefono", "00 351 15 4123456")
    assert.equal(await page.inputValue("#telefono"), "00351154123456")
    await page.click("#checkout-submit")
    assert.match(await errorOf(page, "telefono"), /Revisá el teléfono/)
    assert.equal(await page.getAttribute("#telefono", "aria-invalid"), "true")
    assert.deepEqual(await sent(page), [])

    await page.fill("#telefono", "")
    await page.locator("#telefono").pressSequentially("+1 305 555 1234")
    assert.equal(await page.inputValue("#telefono"), "+13055551234")
    await page.click("#checkout-submit")
    assert.deepEqual(await sent(page), [])

    await page.fill("#telefono", "")
    await page.locator("#telefono").pressSequentially("0054 9 341 4123456")
    assert.equal(await page.inputValue("#telefono"), "3414123456")
    await page.click("#checkout-submit")
    assert.deepEqual(await sent(page), [["checkout", "3414123456"]])
  } finally {
    await page.context().close()
  }
})

test("perfil: error junto al campo, lo escrito se conserva, y al corregir se guarda el número nacional", async () => {
  const page = await open()
  try {
    await page.fill("#profile-phone", "00 351 15 4123456")
    await page.click("#profile-submit")
    assert.match(await errorOf(page, "profile-phone"), /teléfono de Argentina/)
    assert.equal(await page.inputValue("#profile-phone"), "00351154123456")

    await page.fill("#profile-phone", "+54 9 999 412 3456")
    await page.click("#profile-submit")
    assert.match(await errorOf(page, "profile-phone"), /Revisá el código de área/)
    assert.equal(await page.inputValue("#profile-phone"), "+5499994123456")
    assert.deepEqual(await sent(page), [])

    await page.fill("#profile-phone", "0341 15 4123456")
    assert.equal(await errorOf(page, "profile-phone"), "")
    await page.click("#profile-submit")
    assert.deepEqual(await sent(page), [["profile", "3414123456"]])
  } finally {
    await page.context().close()
  }
})

test("checkout y perfil: 0 nacional + 54 pegado o tipeado se conserva, se marca y no se envía en ninguna longitud", async () => {
  const page = await open()
  try {
    for (const [raw, message] of [
      ["0543414123", /No pudimos interpretar/],
      ["05412345678", /No pudimos interpretar/],
      ["0 54 34141234", /No pudimos interpretar/],
      ["0 9 341 4123456", /Revisá el código de área/],
    ] as const) {
      const kept = raw.replace(/\s/g, "")
      await page.fill("#telefono", raw)
      assert.equal(await page.inputValue("#telefono"), kept, raw)
      await page.click("#checkout-submit")
      assert.equal(await page.getAttribute("#telefono", "aria-invalid"), "true", raw)

      await page.fill("#profile-phone", "")
      await page.locator("#profile-phone").pressSequentially(raw)
      assert.equal(await page.inputValue("#profile-phone"), kept, raw)
      await page.click("#profile-submit")
      assert.match(await errorOf(page, "profile-phone"), message, raw)
    }
    assert.deepEqual(await sent(page), [])

    await page.fill("#telefono", "0054 341 4123456")
    await page.click("#checkout-submit")
    await page.fill("#profile-phone", "+54 341 4123456")
    await page.click("#profile-submit")
    assert.deepEqual(await sent(page), [["checkout", "3414123456"], ["profile", "3414123456"]])
  } finally {
    await page.context().close()
  }
})

test("valores ya guardados: los formatos históricos precargados convergen al canónico sin intervención; uno extranjero no se reescribe", async () => {
  const page = await open({ checkout: "+54 9 341 412-3456", profile: "(0341) 412-3456" })
  try {
    assert.equal(await page.inputValue("#telefono"), "3414123456")
    assert.equal(await page.inputValue("#profile-phone"), "3414123456")
    await page.click("#checkout-submit")
    await page.click("#profile-submit")
    assert.deepEqual(await sent(page), [["checkout", "3414123456"], ["profile", "3414123456"]])
  } finally {
    await page.context().close()
  }

  const foreign = await open({ checkout: "00 351 15 4123456", profile: "3411234567" })
  try {
    assert.equal(await foreign.inputValue("#telefono"), "00351154123456")
    assert.equal(await foreign.inputValue("#profile-phone"), "3411234567", "un canónico guardado no cambia")
    await foreign.click("#checkout-submit")
    await foreign.click("#profile-submit")
    assert.deepEqual(await sent(foreign), [["profile", "3411234567"]])
  } finally {
    await foreign.context().close()
  }
})
