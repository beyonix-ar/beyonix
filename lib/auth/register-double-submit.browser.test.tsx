import assert from "node:assert/strict"
import test from "node:test"
import { build, type Plugin } from "esbuild"
import { chromium, type Browser, type Page, type Route } from "playwright-core"

// Una cuenta creada = una sola solicitud de alta. Página REAL de /login, AuthProvider REAL y supabase-js REAL:
// sólo se simulan las respuestas HTTP de GoTrue, con la forma que devuelve con confirmación automática
// (200 con sesión; 422 user_already_exists si se repite) y con confirmación obligatoria (200 sin sesión).
// La carrera original: con confirmación automática el alta se informaba como error y se volvía a habilitar el envío.

const ORIGIN = "https://registro.test"
const AUTH = "https://auth.registro.test"
const EMAIL = "juan.pablo@example.com"
const USER_ID = "11111111-1111-4111-8111-111111111111"
const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*" }

const stubs: Plugin = {
  name: "register-double-submit-stubs",
  setup(pluginBuild) {
    const modules: Record<string, string> = {
      "next/navigation": `
        import { useMemo, useSyncExternalStore } from "react"
        const router = { push() {}, replace(href) { window.__replaced.push(String(href)) }, refresh() {}, prefetch() {}, back() {} }
        // Como Next: history.replaceState actualiza useSearchParams.
        const listeners = new Set(), original = history.replaceState.bind(history)
        history.replaceState = (...args) => { original(...args); listeners.forEach((listener) => listener()) }
        const subscribe = (listener) => { listeners.add(listener); return () => listeners.delete(listener) }
        export function useRouter() { return router }
        export function useSearchParams() {
          const search = useSyncExternalStore(subscribe, () => window.location.search)
          return useMemo(() => new URLSearchParams(search), [search])
        }
        export function usePathname() { return "/login" }`,
      "next/link": `import { createElement, forwardRef } from "react"; export default forwardRef(function Link({ href, prefetch, ...props }, ref) { return createElement("a", { ...props, href: String(href), ref }) })`,
      "@/context/account-theme-context": `export function useAccountTheme() { return { theme: "dark", toggleTheme() {} } }`,
      "@/hooks/use-territorial-selector": `
        const noop = () => {}
        export function useTerritorialSelector() {
          return {
            province: "CHUBUT", provinceOptions: [{ value: "CHUBUT", label: "Chubut" }], handleProvinceChange: noop,
            manualLocalityMode: true, locality: "PUERTO MADRYN", setLocality: noop, disableManualLocality: noop, enableManualLocality: noop,
            localityOptions: [], handleLocalityChange: noop, localitiesLoading: false, localityLoadError: "", cpEntryIsManual: true,
            postalCode: "9120", handlePostalCodeChange: noop, postalCodeOptions: [], postalCodesLoading: false, postalCodeLoadError: "",
            showManualPostalCodeOption: false, retryPostalCodes: noop, handlePostalCodeSelect: noop, noPostalCodes: false, postalAssist: null,
            choosePostalDestination: noop, resumeAfterPostalLookup: () => false, enableManualPostalCode: noop,
          }
        }`,
    }
    for (const name of Object.keys(modules)) {
      pluginBuild.onResolve({ filter: new RegExp(`^${name.replace(/[/.]/g, "\\$&")}$`) }, () => ({ path: name, namespace: "stub" }))
    }
    pluginBuild.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({ contents: modules[args.path], loader: "js", resolveDir: process.cwd() }))
  },
}

const entry = (body: string) => `
import { createElement as h } from "react"
import { createRoot } from "react-dom/client"
import { AuthProvider } from "@/context/auth-context"
${body}
createRoot(document.getElementById("root")).render(h(AuthProvider, null, h(Screen)))
`

let browser: Browser
let loginBundle: string
let accountBundle: string

async function bundle(body: string) {
  const result = await build({
    stdin: { contents: entry(body), resolveDir: process.cwd(), loader: "tsx", sourcefile: "register-double-submit-fixture.tsx" },
    bundle: true, format: "iife", write: false, jsx: "automatic", plugins: [stubs], logLevel: "error",
    define: {
      "process.env.NODE_ENV": '"production"',
      "process.env.NEXT_PUBLIC_SUPABASE_URL": JSON.stringify(AUTH),
      "process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY": '"anon-ficticia"',
    },
  })
  return result.outputFiles[0].text
}

test.before(async () => {
  loginBundle = await bundle(`import Screen from "@/app/login/page"`)
  accountBundle = await bundle(`import { RegisterForm } from "@/components/account/auth-forms"
const Screen = () => h(RegisterForm, { onSwitch: () => { window.__switched = true } })`)
  browser = await chromium.launch({ channel: process.platform === "win32" ? "msedge" : "chrome", headless: true })
})

test.after(async () => { await browser?.close() })

type Reply = { status: number; body: unknown }
type Options = {
  confirmation: "automatic" | "required"
  /** Demora de cada respuesta, en ms. */
  signupDelay?: number
  logoutDelay?: number
  logout?: "ok" | "error" | "offline"
  /** Respuestas de alta previas a la normal (errores legítimos). */
  signupReplies?: Reply[]
  bundle?: string
}

const base64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")

function authUser(confirmed: boolean) {
  const now = new Date().toISOString()
  return {
    id: USER_ID, aud: "authenticated", role: "authenticated", email: EMAIL, phone: "", created_at: now, updated_at: now,
    ...(confirmed ? { email_confirmed_at: now, confirmed_at: now } : { confirmation_sent_at: now }),
    app_metadata: { provider: "email", providers: ["email"] }, user_metadata: {},
    identities: [{ id: USER_ID, user_id: USER_ID, identity_id: USER_ID, provider: "email", identity_data: { email: EMAIL } }],
  }
}

async function open(options: Options) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  const page = await context.newPage()
  const seen = { signup: [] as number[], logout: 0, login: 0, errors: [] as string[] }
  const replies = [...(options.signupReplies ?? [])]
  let accounts = 0
  page.on("pageerror", (error) => { seen.errors.push(error.message) })
  const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))
  const json = (route: Route, status: number, body: unknown) => route.fulfill({ status, headers: CORS, contentType: "application/json", body: JSON.stringify(body) }).catch(() => {})

  await page.route("**/*", async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: CORS })
    if (url.origin === ORIGIN && url.pathname === "/login") {
      return route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: `<!doctype html><html lang="es"><body><div id="root"></div><script>window.__name=(value)=>value;window.process={env:{}};window.__replaced=[]</script><script src="/app.js"></script></body></html>`,
      })
    }
    if (url.pathname === "/app.js") return route.fulfill({ contentType: "text/javascript; charset=utf-8", body: options.bundle ?? loginBundle })
    if (url.pathname === "/rest/v1/rpc/is_client_registration_blocked") return json(route, 200, false)
    if (url.pathname === "/api/auth/register/address") return json(route, 200, { ok: true, status: "confirmed" })
    if (url.pathname === "/api/auth/confirmation-status") return json(route, 200, { confirmed: false })
    if (url.pathname === "/api/auth/login") { seen.login++; return json(route, 401, { ok: false, error: "Usuario o contraseña incorrectos." }) }
    if (url.pathname === "/auth/v1/signup") {
      const reply = replies.shift() ?? (accounts++ > 0 && options.confirmation === "automatic"
        ? { status: 422, body: { code: 422, error_code: "user_already_exists", msg: "User already registered" } }
        : options.confirmation === "automatic"
          ? { status: 200, body: {
              access_token: `${base64url({ alg: "HS256", typ: "JWT" })}.${base64url({ sub: USER_ID, exp: Math.floor(Date.now() / 1000) + 3600 })}.firma`,
              token_type: "bearer", expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, refresh_token: "refresh-ficticio", user: authUser(true),
            } }
          : { status: 200, body: authUser(false) })
      seen.signup.push(reply.status)
      await wait(options.signupDelay)
      return json(route, reply.status, reply.body)
    }
    if (url.pathname === "/auth/v1/logout") {
      seen.logout++
      await wait(options.logoutDelay)
      if (options.logout === "offline") return route.abort()
      return options.logout === "error" ? json(route, 500, { code: 500, msg: "unexpected" }) : route.fulfill({ status: 204, headers: CORS })
    }
    return route.abort()
  })
  await page.goto(`${ORIGIN}/login?mode=register`)
  await page.locator('input[type="password"]').first().waitFor({ timeout: 10_000 }).catch((error) => { throw new Error(seen.errors.join(" | ") || String(error)) })
  return { page, seen, close: () => context.close() }
}

async function fillLogin(page: Page) {
  for (const [selector, value] of Object.entries({
    "#register-username": "juan.pablo", "#password": "Ficticia2026", "#confirm-password": "Ficticia2026", "#first-name": "Juan Pablo", "#last-name": "Pérez",
    "#dni": "30123456", "#email": EMAIL, "#phone": "2804123456", "#street": "Av. Gales", "#street-number": "123",
  })) await page.fill(selector, value)
}

/** Reintenta enviar en cada cuadro: cualquier instante en que el envío quede habilitado se nota. */
const insist = (page: Page) => page.evaluate(() => {
  const again = () => {
    const form = document.querySelector<HTMLFormElement>("form")
    if (form) form.requestSubmit()
    requestAnimationFrame(again)
  }
  again()
})
/** El verificador PKCE (`…-code-verifier`) lo guarda supabase-js en toda alta y no es una sesión. */
const hasStoredSession = (page: Page) => page.evaluate(() => /auth-token(?!-code-verifier)/.test(`${document.cookie} ${Object.keys(localStorage).join(" ")}`))
const create = (page: Page) => page.getByRole("button", { name: "Crear cuenta", exact: true })

const LATENCIES = [[0, 0], [0, 400], [150, 0], [400, 150], [30, 900]] as const

for (const confirmation of ["automatic", "required"] as const) {
  for (const [signupDelay, logoutDelay] of LATENCIES) {
    test(`confirmación ${confirmation}, alta ${signupDelay} ms y cierre ${logoutDelay} ms: doble clic, Enter y reenvíos continuos hacen una sola alta`, async () => {
      const { page, seen, close } = await open({ confirmation, signupDelay, logoutDelay })
      try {
        await fillLogin(page)
        await create(page).dblclick()
        await page.keyboard.press("Enter")
        await insist(page)
        await page.getByText(confirmation === "automatic" ? "Tu cuenta ya está creada" : "Usuario creado con éxito").waitFor({ timeout: 10_000 })
        await page.waitForTimeout(300)
        assert.deepEqual(seen.signup, [200])
        assert.equal(await hasStoredSession(page), false, "no queda una sesión iniciada")
        assert.equal(await page.getByText(/Supabase/).count(), 0)
        assert.equal(seen.login, 0, "un reenvío no inicia sesión")
        assert.equal(seen.logout, confirmation === "automatic" ? 1 : 0)
        assert.deepEqual(seen.errors, [])
      } finally { await close() }
    })
  }
}

test("confirmación automática: queda en el inicio de sesión con el correo cargado y sin la contraseña", async () => {
  const { page, close } = await open({ confirmation: "automatic" })
  try {
    await fillLogin(page)
    await create(page).click()
    await page.getByText("Tu cuenta ya está creada").waitFor({ timeout: 10_000 })
    assert.equal(await page.locator('input[name="username"]').inputValue(), EMAIL)
    assert.equal(await page.locator('input[name="password"]').inputValue(), "")
    assert.equal(new URL(page.url()).searchParams.get("mode"), null)
    await page.waitForTimeout(300)
    assert.equal(await page.getByText("Tu cuenta ya está creada").count(), 1, "el aviso permanece")
  } finally { await close() }
})

for (const logout of ["error", "offline"] as const) {
  test(`confirmación automática con el cierre de sesión fallido (${logout}): una sola alta y ninguna sesión guardada`, async () => {
    const { page, seen, close } = await open({ confirmation: "automatic", logout })
    try {
      await fillLogin(page)
      await create(page).dblclick()
      await insist(page)
      await page.getByText("Tu cuenta ya está creada").waitFor({ timeout: 15_000 })
      assert.deepEqual(seen.signup, [200])
      assert.equal(await hasStoredSession(page), false)
    } finally { await close() }
  })
}

test("cambiar de pestaña durante el alta o apenas creada la cuenta no habilita otra", async () => {
  for (const moment of ["durante", "después"]) {
    const { page, seen, close } = await open({ confirmation: "required", signupDelay: 500 })
    try {
      await fillLogin(page)
      await create(page).click()
      if (moment === "después") await page.getByText("Cuenta creada con éxito!").waitFor()
      await page.evaluate(() => {
        for (const name of ["Iniciar sesión", "Registrarme"]) document.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)?.click()
      })
      await insist(page)
      await page.getByText("Usuario creado con éxito").waitFor({ timeout: 10_000 })
      assert.deepEqual(seen.signup, [200], moment)
    } finally { await close() }
  }
})

for (const confirmation of ["automatic", "required"] as const) {
  test(`confirmación ${confirmation}: un error legítimo permite reintentar`, async () => {
    const { page, seen, close } = await open({ confirmation, signupReplies: [{ status: 500, body: { code: 500, error_code: "unexpected_failure", msg: "Database error saving new user" } }] })
    try {
      await fillLogin(page)
      await create(page).click()
      await page.getByText("No pudimos completar tu registro").waitFor()
      await create(page).click()
      await page.getByText("Cuenta creada con éxito!").waitFor()
      assert.deepEqual(seen.signup, [500, 200])
    } finally { await close() }
  })
}

test("formulario de /cuenta con confirmación automática: una sola alta y ofrece iniciar sesión", async () => {
  const { page, seen, close } = await open({ confirmation: "automatic", logoutDelay: 200, bundle: accountBundle })
  try {
    for (const [placeholder, value] of Object.entries({
      "usuario.tech": "juan.pablo", "Nombre Apellido": "Juan Pablo Pérez", "12345678": "30123456", "nombre@email.com": EMAIL,
      "San Martín": "Av. Gales", "1234": "123", "Rosario": "PUERTO MADRYN", "1001": "9120",
    })) await page.getByPlaceholder(placeholder, { exact: true }).fill(value)
    await page.locator("#register-form-phone").fill("2804123456")
    await page.locator('input[type="password"]').first().fill("Ficticia2026")
    await page.getByRole("button", { name: /provincia/i }).first().click()
    await page.getByRole("option", { name: /chubut/i }).or(page.getByRole("button", { name: /^chubut$/i })).first().click()
    await insist(page)
    await page.getByText("Tu cuenta ya está creada").waitFor({ timeout: 15_000 }).catch(async (error) => { throw new Error(`${await page.locator("body").innerText()} ${error}`) })
    assert.deepEqual(seen.signup, [200])
    assert.equal(await hasStoredSession(page), false)
    await page.getByRole("button", { name: "Iniciar sesión" }).click()
    assert.equal(await page.evaluate(() => (window as unknown as { __switched?: boolean }).__switched), true)
  } finally { await close() }
})
