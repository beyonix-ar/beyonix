import assert from "node:assert/strict"
import test from "node:test"
import { mkdirSync, readFileSync } from "node:fs"
import path from "node:path"
import postcss from "postcss"
import tailwindcss from "@tailwindcss/postcss"
import { build, type Plugin } from "esbuild"
import { chromium, type Browser, type Page } from "playwright-core"

// Registro con la página REAL de /login (bundle esbuild) y el CSS del
// proyecto. Stubs sólo de infraestructura: router (registra replace), auth
// (registra cada llamada a register y devuelve el resultado configurado),
// Supabase, tema y el selector territorial (modo manual con estado real).
// Datos ficticios: Chubut / Puerto Madryn / CP 9120.
//
// REGISTER_FIELD_ERRORS_SHOTS=<carpeta> guarda capturas de evidencia.

const SHOTS = process.env.REGISTER_FIELD_ERRORS_SHOTS

const stubs: Plugin = {
  name: "register-field-errors-stubs",
  setup(pluginBuild) {
    const modules: Record<string, string> = {
      "next/navigation": `
        const router = {
          push(href) { window.__routerCalls.push(["push", String(href)]) },
          replace(href) { window.__routerCalls.push(["replace", String(href)]) },
          refresh() {}, prefetch() {}, back() {},
        }
        export function useRouter() { return router }
        export function useSearchParams() { return new URLSearchParams(window.__search) }
        export function usePathname() { return "/login" }`,
      "next/link": `import { createElement, forwardRef } from "react"; export default forwardRef(function Link({ href, ...props }, ref) { return createElement("a", { ...props, href: String(href), ref }) })`,
      // El traductor de errores de signUp es el REAL: un resultado
      // { supabaseError } pasa por mapSignupError igual que en auth-context.
      "@/context/auth-context": `
        import { mapSignupError } from "./lib/auth/signup-errors.ts"
        export function useAuth() {
          return {
            user: null,
            isLoading: false,
            async login(identifier, password) {
              window.__loginCalls.push({ identifier, password })
              return { ok: false, error: "Usuario o contraseña incorrectos." }
            },
            async register(payload) {
              window.__registerCalls.push(payload)
              await new Promise((resolve) => setTimeout(resolve, window.__registerDelay || 0))
              const next = window.__registerResults.length ? window.__registerResults.shift() : { ok: true, requiresConfirmation: true, pendingUserId: "", confirmationHandoff: "" }
              if (next === "throw") throw new Error("network")
              if (next && next.supabaseError) return { ok: false, ...mapSignupError(next.supabaseError) }
              return next
            },
          }
        }`,
      "@/context/account-theme-context": `export function useAccountTheme() { return { theme: document.documentElement.getAttribute("data-account-theme"), toggleTheme() {} } }`,
      "@/lib/supabase/client": `export const supabase = { auth: { async verifyOtp() { return { error: null } } } }`,
      "@/hooks/use-territorial-selector": `
        import { useState } from "react"
        const noop = () => {}
        export function useTerritorialSelector() {
          const initial = window.__territorial
          const [province, setProvince] = useState(initial.province)
          const [locality, setLocality] = useState(initial.locality)
          const [postalCode, setPostalCode] = useState(initial.postalCode)
          return {
            province,
            provinceOptions: [{ value: "CHUBUT", label: "Chubut" }, { value: "CÓRDOBA", label: "Córdoba" }],
            handleProvinceChange: (value) => { setProvince(value); setLocality(""); setPostalCode("") },
            manualLocalityMode: true,
            locality,
            setLocality,
            disableManualLocality: noop,
            enableManualLocality: noop,
            localityOptions: [],
            handleLocalityChange: setLocality,
            localitiesLoading: false,
            localityLoadError: "",
            cpEntryIsManual: true,
            postalCode,
            handlePostalCodeChange: setPostalCode,
            postalCodeOptions: [],
            postalCodesLoading: false,
            postalCodeLoadError: "",
            showManualPostalCodeOption: false,
            retryPostalCodes: noop, handlePostalCodeSelect: noop, noPostalCodes: false, postalAssist: null, choosePostalDestination: noop, resumeAfterPostalLookup: () => false,
            enableManualPostalCode: noop,
          }
        }`,
    }
    for (const name of Object.keys(modules)) {
      pluginBuild.onResolve({ filter: new RegExp(`^${name.replace(/[/.]/g, "\\$&")}$`) }, () => ({ path: name, namespace: "stub" }))
    }
    pluginBuild.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({ contents: modules[args.path], loader: "js", resolveDir: process.cwd() }))
  },
}

const ENTRY = `
import { createElement as h } from "react"
import { createRoot } from "react-dom/client"
import LoginPage from "@/app/login/page"
createRoot(document.getElementById("root")).render(h(LoginPage))
`

let browser: Browser
let css: string
let bundle: string

test.before(async () => {
  css = (await postcss([tailwindcss({ base: process.cwd() })]).process(readFileSync("app/globals.css", "utf8"), { from: "app/globals.css" })).css
  const result = await build({
    stdin: { contents: ENTRY, resolveDir: process.cwd(), loader: "tsx", sourcefile: "register-field-errors-fixture.tsx" },
    bundle: true,
    format: "iife",
    write: false,
    jsx: "automatic",
    plugins: [stubs],
    define: { "process.env.NODE_ENV": '"production"' },
    logLevel: "error",
  })
  bundle = result.outputFiles[0].text
  browser = await chromium.launch({ channel: process.platform === "win32" ? "msedge" : "chrome", headless: true })
  if (SHOTS) mkdirSync(SHOTS, { recursive: true })
})

test.after(async () => { await browser?.close() })

type OpenOptions = {
  theme?: "light" | "dark"
  width?: number
  height?: number
  mobile?: boolean
  search?: string
  territorial?: { province: string; locality: string; postalCode: string }
}

async function open({
  theme = "dark",
  width = 390,
  height = 844,
  mobile = true,
  search = "mode=register&redirect=/checkout",
  territorial = { province: "CHUBUT", locality: "PUERTO MADRYN", postalCode: "9120" },
}: OpenOptions = {}): Promise<Page> {
  const context = await browser.newContext({ viewport: { width, height }, isMobile: mobile, hasTouch: mobile, deviceScaleFactor: mobile ? 2 : 1 })
  const page = await context.newPage()
  const errors: string[] = []
  page.on("pageerror", (error) => { errors.push(error.message); pageErrors.set(page, [...(pageErrors.get(page) ?? []), error.message]) })
  await page.route("**/*", (route) => route.abort())
  const init = `window.process={env:{NODE_ENV:"production"}};window.__routerCalls=[];window.__registerCalls=[];window.__loginCalls=[];window.__registerResults=[];window.__registerDelay=0;window.__search=${JSON.stringify(search)};window.__territorial=${JSON.stringify(territorial)};`
  await page.setContent(`<!doctype html><html lang="es" data-account-theme="${theme}" data-account-scope><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body class="bg-beyonix-page"><div id="root"></div><script>${init}</script><script>${bundle}</script></body></html>`)
  try { await page.waitForSelector(".beyonix-register-form", { timeout: 10_000 }) }
  catch (error) { await context.close(); throw new Error(`No renderizó: ${errors.join(" | ") || String(error)}`) }
  return page
}

const pageErrors = new WeakMap<Page, string[]>()

async function close(page: Page) {
  await page.context().close()
}

async function shot(page: Page, name: string, fullPage = false) {
  if (!SHOTS) return
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage })
}

const VALID = {
  "#register-username": "juan.pablo",
  "#password": "Ficticia2026",
  "#confirm-password": "Ficticia2026",
  "#first-name": "Juan Pablo",
  "#last-name": "Pérez",
  "#dni": "30.123.456",
  "#email": "juan.pablo@example.com",
  "#phone": "280 412-3456",
  "#street": "Av. Gales",
  "#street-number": "123",
  "#floor": "PB",
  "#apartment": "b",
  "#references": "Casa (portón negro).",
} as const

async function fillAll(page: Page, overrides: Partial<Record<keyof typeof VALID, string>> = {}) {
  for (const [selector, value] of Object.entries({ ...VALID, ...overrides })) {
    await page.fill(selector, value)
  }
}

async function submit(page: Page) {
  await page.locator('button[type="submit"]').scrollIntoViewIfNeeded()
  await page.click('button[type="submit"]')
}

async function registerCalls(page: Page) {
  return (await page.evaluate(() => (window as unknown as { __registerCalls: unknown[] }).__registerCalls)) as Array<Record<string, string>>
}

async function fieldState(page: Page, inputId: string) {
  return page.evaluate((id) => {
    const input = document.getElementById(id)
    const error = document.getElementById(`${id}-error`)
    const rect = input?.getBoundingClientRect()
    return {
      invalid: input?.getAttribute("aria-invalid") ?? null,
      describedBy: input?.getAttribute("aria-describedby") ?? "",
      error: error?.textContent ?? "",
      focused: document.activeElement?.id === id,
      inViewport: rect ? rect.top >= 0 && rect.bottom <= window.innerHeight : false,
    }
  }, inputId)
}

async function waitFocused(page: Page, inputId: string) {
  try {
    await page.waitForFunction((id) => document.activeElement?.id === id, inputId, { timeout: 5_000 })
    // El scroll suave termina después del foco.
    await page.waitForFunction((id) => {
      const rect = document.getElementById(id)?.getBoundingClientRect()
      return Boolean(rect && rect.top >= 0 && rect.bottom <= window.innerHeight)
    }, inputId, { timeout: 5_000 })
  } catch (error) {
    const detail = await page.evaluate((id) => {
      const rect = document.getElementById(id)?.getBoundingClientRect()
      return `foco=${document.activeElement?.id || document.activeElement?.tagName} top=${rect?.top} bottom=${rect?.bottom} alto=${window.innerHeight}`
    }, inputId)
    throw new Error(`No quedó enfocado y visible "${inputId}": ${detail} errores=${(pageErrors.get(page) ?? []).join(" | ")}`, { cause: error })
  }
}

test("incidente \"juan pablo\": error junto a Usuario, resaltado, aria, foco y scroll; se corrige y se envía con los datos intactos", async () => {
  const page = await open()
  try {
    await fillAll(page, { "#register-username": "juan pablo" })
    await submit(page)
    await waitFocused(page, "register-username")

    const state = await fieldState(page, "register-username")
    assert.equal(state.invalid, "true")
    assert.match(state.describedBy, /register-username-error/)
    assert.match(state.describedBy, /register-username-hint/, "las reglas siguen asociadas al campo")
    assert.match(state.error, /no puede contener espacios/)
    assert.equal(state.inViewport, true)
    assert.equal((await registerCalls(page)).length, 0, "no se envía nada a Supabase")
    assert.equal(await page.locator('[role="alert"]').count(), 1, "resumen accesible junto al botón")
    assert.match(await page.locator('[role="alert"]').innerText(), /Revisá el campo marcado:\s*Usuario/)
    await shot(page, "01-incidente-usuario-error-mobile-dark")

    // Los demás datos se conservan tal cual.
    for (const [selector, value] of Object.entries(VALID)) {
      if (selector === "#register-username") continue
      const expected = selector === "#apartment" ? value.toLocaleUpperCase("es-AR") : selector === "#phone" ? "2804123456" : value
      assert.equal(await page.inputValue(selector), expected, selector)
    }

    await page.fill("#register-username", "juan.pablo")
    const fixed = await fieldState(page, "register-username")
    assert.equal(fixed.invalid, null)
    assert.equal(fixed.error, "")
    assert.equal(await page.locator('[role="alert"]').count(), 0, "el resumen desaparece al corregir")
    await shot(page, "02-incidente-corregido-listo-para-enviar", false)

    await submit(page)
    await page.waitForFunction(() => (window as unknown as { __registerCalls: unknown[] }).__registerCalls.length === 1)
    const [payload] = await registerCalls(page)
    assert.equal(payload.username, "juan.pablo")
    assert.equal(payload.name, "Juan Pablo Pérez")
    assert.equal(payload.dni, "30123456", "DNI con puntos normalizado, sin perder dígitos")
    assert.equal(payload.phone, "2804123456")
    assert.equal(payload.province, "CHUBUT")
    assert.equal(payload.locality, "PUERTO MADRYN")
    assert.equal(payload.postalCode, "9120")
    assert.equal(payload.floor, "PB")
    assert.equal(payload.apartment, "B")
    assert.equal(payload.references, "Casa (portón negro).")
    assert.equal(payload.password, "Ficticia2026")
    await page.waitForSelector("text=Cuenta creada con éxito!")
  } finally {
    await close(page)
  }
})

test("usuario: un email o caracteres invisibles se avisan mientras se escribe, antes de enviar", async () => {
  const page = await open()
  try {
    await page.fill("#register-username", "juan@example.com")
    assert.match((await fieldState(page, "register-username")).error, /no puede ser un email ni contener @/)

    await page.fill("#register-username", `juan${String.fromCharCode(0x200b)}pablo`)
    assert.match((await fieldState(page, "register-username")).error, /caracteres invisibles/)

    await page.fill("#register-username", "jua")
    assert.equal((await fieldState(page, "register-username")).error, "", "el largo no se marca mientras se escribe")
    await page.locator("#register-username").blur()
    assert.match((await fieldState(page, "register-username")).error, /al menos 5/, "al salir del campo sí")

    const attributes = await page.evaluate(() => {
      const input = document.getElementById("register-username") as HTMLInputElement
      return {
        autocomplete: input.getAttribute("autocomplete"),
        autocapitalize: input.getAttribute("autocapitalize"),
        spellcheck: input.getAttribute("spellcheck"),
        maxLength: input.maxLength,
        hint: document.getElementById("register-username-hint")?.textContent ?? "",
      }
    })
    assert.equal(attributes.autocomplete, "off")
    assert.equal(attributes.autocapitalize, "none")
    assert.equal(attributes.spellcheck, "false")
    assert.equal(attributes.maxLength, -1, "sin maxLength: no recorta lo pegado")
    assert.match(attributes.hint, /Entre 5 y 18 caracteres, sin espacios/)
    assert.match(attributes.hint, /Ej\.: juan\.pablo/)
  } finally {
    await close(page)
  }
})

test("errores simultáneos: todos visibles junto a su campo, foco en el primero, se corrigen de a uno y luego se envía", async () => {
  const page = await open()
  try {
    await fillAll(page, {
      "#register-username": "juan pablo",
      "#confirm-password": "Otra2026x",
      "#dni": "301234567",
      "#phone": "0280 15 412 34567",
      "#street-number": "12B",
      "#references": `Casa ${String.fromCharCode(0x202e)}azul`,
    })
    assert.equal(await page.inputValue("#phone"), "2801541234567", "el teléfono NO se recorta")
    await submit(page)
    await waitFocused(page, "register-username")

    const expected: Record<string, RegExp> = {
      "register-username": /espacios/,
      "confirm-password": /no coinciden/,
      dni: /7 u 8 números \(tiene 9\)/,
      phone: /demasiados dígitos/,
      "street-number": /solo admite números/,
      references: /invisibles o de control/,
    }
    for (const [id, message] of Object.entries(expected)) {
      const state = await fieldState(page, id)
      assert.equal(state.invalid, "true", id)
      assert.match(state.error, message, id)
      assert.match(state.describedBy, new RegExp(`${id}-error`), id)
    }
    assert.match(await page.locator('[role="alert"]').innerText(), /Revisá los 6 campos marcados/)
    await shot(page, "03-errores-simultaneos-foco-primero")
    await shot(page, "03b-errores-simultaneos-pagina-completa", true)

    // Ir desde el resumen al campo.
    await page.locator('[role="alert"] button', { hasText: "Teléfono" }).click()
    await waitFocused(page, "phone")

    await page.fill("#phone", "280 412 3456")
    assert.equal((await fieldState(page, "phone")).error, "")
    assert.match(await page.locator('[role="alert"]').innerText(), /Revisá los 5 campos marcados/)

    await page.fill("#register-username", "juan.pablo")
    await page.fill("#confirm-password", "Ficticia2026")
    await page.fill("#dni", "30123456")
    await page.fill("#street-number", "123")
    await page.fill("#references", "Casa azul")
    assert.equal(await page.locator('[aria-invalid="true"]').count(), 0)
    assert.equal(await page.inputValue("#first-name"), "Juan Pablo")
    await submit(page)
    await page.waitForFunction(() => (window as unknown as { __registerCalls: unknown[] }).__registerCalls.length === 1)
  } finally {
    await close(page)
  }
})

const LONGEST_OFFICIAL_LOCALITY = "DIAGONAL NORTE - LUZ Y FUERZA - LOS POCITOS - VILLA NUEVA ITALIA"

test("escenario 1: localidad oficial extensa (64) del catálogo: no bloquea y se transmite completa", async () => {
  const page = await open({ territorial: { province: "TUCUMÁN", locality: LONGEST_OFFICIAL_LOCALITY, postalCode: "4000" } })
  try {
    await fillAll(page)
    assert.equal(await page.inputValue("#localidad"), LONGEST_OFFICIAL_LOCALITY)
    assert.equal((await fieldState(page, "localidad")).error, "")
    await submit(page)
    await page.waitForFunction(() => (window as unknown as { __registerCalls: unknown[] }).__registerCalls.length === 1)
    const [payload] = await registerCalls(page)
    assert.equal(payload.locality, LONGEST_OFFICIAL_LOCALITY, "sin truncar ni abreviar")
    assert.equal(payload.locality.length, 64)
    assert.equal(await page.locator('[aria-invalid="true"]').count(), 0)
  } finally {
    await close(page)
  }
})

test("escenario 2: teléfono móvil nacional con 0 y 15 se normaliza sin error y se transmite el número nacional", async () => {
  const page = await open()
  try {
    await fillAll(page, { "#phone": "0341 15 412 3456" })
    assert.equal(await page.inputValue("#phone"), "3414123456")
    await page.locator("#phone").blur()
    assert.equal((await fieldState(page, "phone")).error, "")
    await submit(page)
    await page.waitForFunction(() => (window as unknown as { __registerCalls: unknown[] }).__registerCalls.length === 1)
    assert.equal((await registerCalls(page))[0].phone, "3414123456")
  } finally {
    await close(page)
  }
})

async function expectOtherFieldsIntact(page: Page) {
  for (const [selector, value] of Object.entries(VALID)) {
    if (selector === "#phone") continue
    const expected = selector === "#apartment" ? value.toLocaleUpperCase("es-AR") : value
    assert.equal(await page.inputValue(selector), expected, selector)
  }
}

test("teléfono A+B: 00 351 15 4123456 (Portugal) se marca en Teléfono sin convertirse en argentino; al corregirlo se envía 3414123456", async () => {
  const page = await open()
  try {
    await fillAll(page, { "#phone": "00 351 15 4123456" })
    assert.equal(await page.inputValue("#phone"), "00351154123456", "se conserva lo escrito, no se transforma en 3514123456")
    await submit(page)
    await waitFocused(page, "phone")
    const state = await fieldState(page, "phone")
    assert.equal(state.invalid, "true")
    assert.match(state.error, /teléfono de Argentina/)
    assert.match(await page.locator('[role="alert"]').innerText(), /Teléfono/)
    assert.equal((await registerCalls(page)).length, 0, "no se envía el registro")
    assert.equal(await page.inputValue("#phone"), "00351154123456", "el campo no se borra")
    await expectOtherFieldsIntact(page)
    await shot(page, "phone-a-portugal-00")

    await page.fill("#phone", "0341 15 4123456")
    assert.equal(await page.inputValue("#phone"), "3414123456")
    const fixed = await fieldState(page, "phone")
    assert.equal(fixed.invalid, null)
    assert.equal(fixed.error, "")
    await submit(page)
    await page.waitForFunction(() => (window as unknown as { __registerCalls: unknown[] }).__registerCalls.length === 1)
    const calls = await registerCalls(page)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].phone, "3414123456")
  } finally {
    await close(page)
  }
})

test("teléfono A (teclado): tipear 00 351… o +1… tecla por tecla conserva el prefijo internacional y nunca queda un número argentino", async () => {
  const page = await open()
  try {
    await fillAll(page, { "#phone": "" })
    await page.locator("#phone").pressSequentially("00 351 15 4123456")
    assert.equal(await page.inputValue("#phone"), "00351154123456")
    await page.fill("#phone", "")
    await page.locator("#phone").pressSequentially("+1 305 555 1234")
    assert.equal(await page.inputValue("#phone"), "+13055551234")
    await submit(page)
    await waitFocused(page, "phone")
    assert.match((await fieldState(page, "phone")).error, /teléfono de Argentina/)
    assert.equal((await registerCalls(page)).length, 0)

    await page.fill("#phone", "")
    await page.locator("#phone").pressSequentially("0341 15 412 3456")
    assert.equal(await page.inputValue("#phone"), "3414123456")
    await submit(page)
    await page.waitForFunction(() => (window as unknown as { __registerCalls: unknown[] }).__registerCalls.length === 1)
    assert.equal((await registerCalls(page))[0].phone, "3414123456")
  } finally {
    await close(page)
  }
})

test("teléfono C: 0054 9 341 4123456 se normaliza y se envía 3414123456", async () => {
  const page = await open()
  try {
    await fillAll(page, { "#phone": "0054 9 341 4123456" })
    assert.equal(await page.inputValue("#phone"), "3414123456")
    await page.locator("#phone").blur()
    assert.equal((await fieldState(page, "phone")).error, "")
    await submit(page)
    await page.waitForFunction(() => (window as unknown as { __registerCalls: unknown[] }).__registerCalls.length === 1)
    assert.equal((await registerCalls(page))[0].phone, "3414123456")
  } finally {
    await close(page)
  }
})

test("teléfono: 0 nacional + 54 (pegado, tecla por tecla, editado y al salir del campo) no se transforma ni se envía; al corregirlo se envía el nacional", async () => {
  const page = await open()
  try {
    await fillAll(page, { "#phone": "0543414123" })
    assert.equal(await page.inputValue("#phone"), "0543414123", "no se quita el 0 para obtener 543414123")
    // Salir del campo no reescribe ni borra lo escrito (el error del teléfono
    // se muestra al enviar, como el resto del formulario ya aprobado).
    await page.locator("#phone").focus()
    await page.locator("#phone").blur()
    assert.equal(await page.inputValue("#phone"), "0543414123")
    await submit(page)
    await waitFocused(page, "phone")
    const state = await fieldState(page, "phone")
    assert.equal(state.invalid, "true")
    assert.match(state.error, /No pudimos interpretar el formato del teléfono/)
    assert.match(await page.locator('[role="alert"]').innerText(), /Teléfono/)
    assert.equal((await registerCalls(page)).length, 0)
    await expectOtherFieldsIntact(page)

    for (const typed of ["05412345678", "0 54 34141234"]) {
      await page.fill("#phone", "")
      await page.locator("#phone").pressSequentially(typed)
      assert.equal(await page.inputValue("#phone"), typed.replace(/\s/g, ""), typed)
      await page.locator("#phone").blur()
      assert.equal(await page.inputValue("#phone"), typed.replace(/\s/g, ""), typed)
      await submit(page)
      await waitFocused(page, "phone")
      assert.match((await fieldState(page, "phone")).error, /No pudimos interpretar/, typed)
      assert.equal((await registerCalls(page)).length, 0, typed)
    }

    // Edición: borrar el 54 sobrante deja un número con 0 + indicativo válido.
    await page.fill("#phone", "0543414123456")
    await page.locator("#phone").press("Home")
    await page.locator("#phone").press("ArrowRight")
    await page.locator("#phone").press("Delete")
    await page.locator("#phone").press("Delete")
    assert.equal(await page.inputValue("#phone"), "3414123456")
    assert.equal((await fieldState(page, "phone")).error, "", "al corregirlo el error desaparece")
    await page.locator("#phone").blur()
    await submit(page)
    await page.waitForFunction(() => (window as unknown as { __registerCalls: unknown[] }).__registerCalls.length === 1)
    const calls = await registerCalls(page)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].phone, "3414123456")
    await expectOtherFieldsIntact(page)
  } finally {
    await close(page)
  }
})

test("teléfono: +54 sin número e indicativo inexistente con 15 se informan junto al campo y conservan lo escrito", async () => {
  const page = await open()
  try {
    await fillAll(page, { "#phone": "+54" })
    assert.equal(await page.inputValue("#phone"), "+54")
    await submit(page)
    await waitFocused(page, "phone")
    assert.match((await fieldState(page, "phone")).error, /incompleto/)

    await page.fill("#phone", "0200 15 412 3456")
    assert.equal(await page.inputValue("#phone"), "200154123456", "el 15 no se quita sin un indicativo asignado")
    await submit(page)
    await waitFocused(page, "phone")
    assert.match((await fieldState(page, "phone")).error, /Revisá el código de área/)
    assert.equal((await registerCalls(page)).length, 0)
    await expectOtherFieldsIntact(page)
  } finally {
    await close(page)
  }
})

test("escenario 3: \"Database error saving new user\" queda como error general (no marca Usuario), conserva datos y el reintento funciona", async () => {
  const page = await open()
  try {
    await page.evaluate(() => {
      (window as unknown as { __registerResults: unknown[] }).__registerResults.push(
        { supabaseError: { message: "Database error saving new user", status: 500, code: "unexpected_failure" } },
        { supabaseError: { message: "Gateway Timeout", status: 504 } },
      )
    })
    await fillAll(page)
    await submit(page)
    await page.waitForSelector("text=No pudimos completar tu registro. Tus datos se conservaron.")
    assert.equal(await page.locator('[aria-invalid="true"]').count(), 0, "ningún campo marcado")
    assert.equal((await fieldState(page, "register-username")).error, "")
    assert.equal(await page.locator('button[type="submit"]').isDisabled(), false, "el botón vuelve a estar disponible")
    for (const [selector, value] of Object.entries(VALID)) {
      const expected = selector === "#apartment" ? value.toLocaleUpperCase("es-AR") : selector === "#phone" ? "2804123456" : value
      assert.equal(await page.inputValue(selector), expected, selector)
    }
    assert.doesNotMatch(await page.locator(".beyonix-register-form").innerText(), /Database|profiles|unique|SQL/i)

    await submit(page)
    await page.waitForSelector("text=No pudimos conectarnos para crear la cuenta")
    assert.equal(await page.locator('[aria-invalid="true"]').count(), 0)

    await submit(page)
    await page.waitForSelector("text=Cuenta creada con éxito!")
    assert.equal((await registerCalls(page)).length, 3)
  } finally {
    await close(page)
  }
})

test("escenario 4: localidad extensa + celular con 0 y 15 + referencias con puntuación: se registra sin errores injustificados", async () => {
  const page = await open({ territorial: { province: "CHUBUT", locality: "DOCTOR OSCAR ATILIO VIGLIONE (FRONTERA DE RÍO PICO)", postalCode: "9225" } })
  try {
    await fillAll(page, {
      "#phone": "02945 15 41 2345",
      "#references": "Casa (portón negro). Timbre 2, depto B: llamar al llegar.",
    })
    assert.equal(await page.inputValue("#phone"), "2945412345")
    await submit(page)
    await page.waitForFunction(() => (window as unknown as { __registerCalls: unknown[] }).__registerCalls.length === 1)
    const [payload] = await registerCalls(page)
    assert.equal(payload.locality, "DOCTOR OSCAR ATILIO VIGLIONE (FRONTERA DE RÍO PICO)")
    assert.equal(payload.phone, "2945412345")
    assert.equal(payload.postalCode, "9225")
    assert.equal(payload.references, "Casa (portón negro). Timbre 2, depto B: llamar al llegar.")
    assert.equal(await page.locator('[aria-invalid="true"]').count(), 0)
  } finally {
    await close(page)
  }
})

test("formulario vacío: cada obligatorio marcado con su mensaje; los opcionales no", async () => {
  const page = await open({ territorial: { province: "", locality: "", postalCode: "" } })
  try {
    await submit(page)
    await waitFocused(page, "register-username")
    for (const id of ["register-username", "password", "confirm-password", "first-name", "last-name", "dni", "email", "phone", "street", "street-number", "localidad", "cpDestino"]) {
      assert.notEqual((await fieldState(page, id)).error, "", id)
    }
    assert.match(await page.locator("#provincia-error").innerText(), /Seleccioná tu provincia/)
    for (const id of ["floor", "apartment", "references"]) {
      assert.equal((await fieldState(page, id)).error, "", id)
    }
    assert.equal((await registerCalls(page)).length, 0)
  } finally {
    await close(page)
  }
})

test("sin truncamientos: nombres largos, localidad, CP y referencias se conservan y el exceso se explica", async () => {
  const page = await open()
  try {
    const longFirst = "María de los Ángeles Guadalupe"
    const longLast = "Fernández de la Fuente Rodríguez Alvarado"
    await fillAll(page, { "#first-name": longFirst, "#last-name": longLast, "#references": "x".repeat(85) })
    await page.fill("#localidad", "L".repeat(81))
    await page.fill("#cpDestino", "91201")
    assert.equal(await page.inputValue("#first-name"), longFirst)
    assert.equal(await page.inputValue("#last-name"), longLast)
    assert.equal((await page.inputValue("#references")).length, 85)
    assert.equal((await page.inputValue("#localidad")).length, 81)
    assert.equal(await page.inputValue("#cpDestino"), "91201")

    await submit(page)
    await waitFocused(page, "localidad")
    assert.equal((await fieldState(page, "first-name")).error, "")
    assert.equal((await fieldState(page, "last-name")).error, "")
    assert.match((await fieldState(page, "localidad")).error, /Máximo 80 caracteres para la localidad \(ingresaste 81\)/)
    assert.match((await fieldState(page, "cpDestino")).error, /4 números/)
    assert.match((await fieldState(page, "references")).error, /Máximo 80 caracteres para las referencias \(ingresaste 85\)/)

    const maxLengths = await page.evaluate(() =>
      [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(".beyonix-register-form input, .beyonix-register-form textarea")]
        .filter((element) => element.maxLength > 0 && element.id !== "phone")
        .map((element) => element.id),
    )
    assert.deepEqual(maxLengths, [], "ningún campo del registro recorta en silencio (el teléfono sólo tiene un techo de 32 caracteres crudos)")

    // CPA completo: aceptado y se informa a qué se normaliza.
    await page.fill("#cpDestino", "U9120ABC")
    assert.equal((await fieldState(page, "cpDestino")).error, "")
    assert.match(await page.locator("#cpDestino-hint").innerText(), /Se guardará como 9120/)
  } finally {
    await close(page)
  }
})

test("errores del proveedor: email existente junto al campo (se limpia al cambiarlo); conectividad como error general; reintento sin perder datos", async () => {
  const page = await open()
  try {
    await page.evaluate(() => {
      (window as unknown as { __registerResults: unknown[] }).__registerResults.push(
        { ok: false, field: "email", error: "Ya existe una cuenta con ese email. Iniciá sesión o recuperá tu contraseña." },
        "throw",
        { ok: false, error: "Se enviaron demasiados correos. Esperá unos minutos e intentá nuevamente." },
      )
    })
    await fillAll(page)
    await submit(page)
    await waitFocused(page, "email")
    assert.match((await fieldState(page, "email")).error, /Ya existe una cuenta con ese email/)
    await shot(page, "04-error-proveedor-email")

    await page.fill("#email", "juan.pablo2@example.com")
    assert.equal((await fieldState(page, "email")).error, "", "al cambiar el email el error del proveedor desaparece")

    await submit(page)
    await page.waitForSelector("text=No pudimos conectarnos para crear la cuenta")
    assert.equal(await page.locator('[aria-invalid="true"]').count(), 0, "un error de red no se atribuye a ningún campo")
    assert.equal(await page.inputValue("#first-name"), "Juan Pablo")

    await submit(page)
    await page.waitForSelector("text=Se enviaron demasiados correos")

    await submit(page)
    await page.waitForSelector("text=Cuenta creada con éxito!")
    assert.equal((await registerCalls(page)).length, 4)
  } finally {
    await close(page)
  }
})

test("móvil (toque): el primer toque en \"Crear cuenta\" funciona aunque el campo activo tenga un error que aparecería al salir", async () => {
  const page = await open()
  try {
    await fillAll(page, { "#references": "x".repeat(85) })
    await page.focus("#references")
    await page.locator('button[type="submit"]').scrollIntoViewIfNeeded()
    await page.tap('button[type="submit"]')
    await waitFocused(page, "references")
    assert.match((await fieldState(page, "references")).error, /Máximo 80 caracteres/)
    assert.equal(await page.locator('[role="alert"]').count(), 1, "el envío se procesó con el primer toque")

    await page.fill("#references", "Casa (portón negro).")
    await page.locator('button[type="submit"]').scrollIntoViewIfNeeded()
    await page.tap('button[type="submit"]')
    await page.waitForFunction(() => (window as unknown as { __registerCalls: unknown[] }).__registerCalls.length === 1)
  } finally {
    await close(page)
  }
})

test("doble envío (doble toque + Enter durante una conexión lenta): una sola solicitud de registro", async () => {
  const page = await open()
  try {
    await page.evaluate(() => { (window as unknown as { __registerDelay: number }).__registerDelay = 1200 })
    await fillAll(page)
    await page.locator('button[type="submit"]').scrollIntoViewIfNeeded()
    await page.locator('button[type="submit"]').dblclick()
    await page.press("#references", "Enter")
    await page.press("#email", "Enter")
    await page.waitForSelector("text=Cuenta creada con éxito!", { timeout: 10_000 })
    assert.equal((await registerCalls(page)).length, 1)
  } finally {
    await close(page)
  }
})

test("cuenta creada: un Enter antes de salir de la pantalla no vuelve a registrarla", async () => {
  const page = await open()
  try {
    await fillAll(page)
    // En el mismo instante en que aparece el éxito, sin depender de cuánto dura el aviso.
    await page.evaluate(() => {
      new MutationObserver((_, observer) => {
        if (!document.body.textContent?.includes("Cuenta creada con éxito!")) return
        observer.disconnect()
        document.querySelector("form")?.requestSubmit()
        ;(window as unknown as { __retried: boolean }).__retried = true
      }).observe(document.body, { childList: true, subtree: true, characterData: true })
    })
    await submit(page)
    await page.waitForFunction(() => (window as unknown as { __retried?: boolean }).__retried)
    assert.equal((await registerCalls(page)).length, 1)
  } finally {
    await close(page)
  }
})

test("seguridad: un intento de HTML en los campos se muestra como texto, nunca se interpreta", async () => {
  const page = await open()
  try {
    await page.fill("#register-username", '<img src=x onerror="window.__xss=1">')
    await page.fill("#references", '<script>window.__xss=2</script>')
    await submit(page)
    await waitFocused(page, "register-username")
    assert.match((await fieldState(page, "register-username")).error, /«<»|espacios/)
    const injected = await page.evaluate(() => ({
      xss: (window as unknown as { __xss?: number }).__xss,
      images: document.querySelectorAll(".beyonix-register-form img").length,
      scripts: document.querySelectorAll(".beyonix-register-form script").length,
    }))
    assert.deepEqual(injected, { xss: undefined, images: 0, scripts: 0 })
  } finally {
    await close(page)
  }
})

test("modo y URL sincronizados: cambiar de pestaña hace replace conservando el regreso al checkout; el login no muestra validaciones de registro", async () => {
  const page = await open({ mobile: false, width: 1280, height: 900 })
  try {
    await fillAll(page, { "#register-username": "juan pablo" })
    await submit(page)
    await page.click('button[aria-label="Iniciar sesión"]')
    await page.click('button[aria-label="Registrarme"]')
    const calls = (await page.evaluate(() => (window as unknown as { __routerCalls: string[][] }).__routerCalls))
      .filter(([, href]) => href.startsWith("/login"))
    assert.deepEqual(calls.slice(-2), [
      ["replace", "/login?redirect=%2Fcheckout"],
      ["replace", "/login?mode=register&redirect=%2Fcheckout"],
    ])
    // Al volver al registro sólo queda el aviso inmediato del usuario (sigue
    // teniendo un espacio); los errores que dependían del intento se limpian.
    assert.deepEqual(
      await page.evaluate(() => [...document.querySelectorAll('[aria-invalid="true"]')].map((element) => element.id)),
      ["register-username"],
    )
    assert.equal(await page.locator('[role="alert"]').count(), 0)

    await page.click('button[aria-label="Iniciar sesión"]')
    await page.waitForSelector('input[autocomplete="current-password"]')
    // Contraseña antigua que no cumple la política nueva: se envía íntegra.
    await page.fill("#username", "juan pablo")
    await page.fill('input[autocomplete="current-password"]', " vieja con espacios ")
    await page.click('button[type="submit"]')
    await page.waitForSelector("text=Usuario o contraseña incorrectos.")
    assert.equal(await page.locator('[id$="-error"]').count(), 0, "ninguna validación de registro en el login")
    assert.deepEqual(
      await page.evaluate(() => (window as unknown as { __loginCalls: unknown[] }).__loginCalls),
      [{ identifier: "juan pablo", password: " vieja con espacios " }],
    )
  } finally {
    await close(page)
  }
})

for (const theme of ["light", "dark"] as const) {
  for (const viewport of [{ name: "mobile", width: 390, height: 844, mobile: true }, { name: "desktop", width: 1280, height: 900, mobile: false }]) {
    test(`errores legibles en ${theme} ${viewport.name}: borde y texto con el token de error, sin overflow horizontal`, async () => {
      const page = await open({ theme, width: viewport.width, height: viewport.height, mobile: viewport.mobile })
      try {
        await fillAll(page, { "#register-username": "juan pablo", "#phone": "1234", "#email": "juan@" })
        await submit(page)
        await waitFocused(page, "register-username")
        const look = await page.evaluate(() => {
          const input = document.getElementById("register-username")!
          const error = document.getElementById("register-username-error")!
          const probe = document.createElement("span")
          probe.style.color = "var(--account-danger-text)"
          document.body.appendChild(probe)
          const danger = getComputedStyle(probe).color
          probe.remove()
          return {
            border: getComputedStyle(input).borderTopColor,
            text: getComputedStyle(error).color,
            danger,
            overflow: document.documentElement.scrollWidth - window.innerWidth,
          }
        })
        assert.equal(look.text, look.danger, "texto del error con el token de error del tema")
        assert.equal(look.border, look.danger, "borde del campo resaltado con el mismo token (no tapado por el tema claro)")
        assert.ok(look.overflow <= 0, `sin scroll horizontal: ${look.overflow}px`)
        await shot(page, `05-errores-${theme}-${viewport.name}`)
      } finally {
        await close(page)
      }
    })
  }
}
