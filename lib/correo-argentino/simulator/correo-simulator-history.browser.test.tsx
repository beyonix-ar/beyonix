import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { build, type Plugin } from "esbuild"
import postcss from "postcss"
import tailwindcss from "@tailwindcss/postcss"
import { chromium, type Browser, type Page, type Route } from "playwright-core"

import { adminConfigStubs, adminPageHtml } from "../../admin/admin-config-browser-harness"
import { testDocument } from "./fixtures.test-support"

// H-02 y H-05 en un navegador REAL (Edge) sobre un origen HTTP no seguro
// (http://admin.test: sin crypto.randomUUID). Componentes reales del
// simulador; API simulada en la red del navegador; router mínimo con el MISMO
// contrato de historial que Next.js 16 (verificado en
// next/dist/client/components/app-router.js): entradas con `__NA`, listener
// de `popstate` SIN captura registrado antes de montar la pantalla, y una
// navegación por popstate desmonta la página (si la protección fallara, los
// datos se perderían y el test lo detecta).

const ORIGIN = "http://admin.test"
const SIM = "/admin/logistica/correo-argentino"
const TARIFF = "20000000-0000-4000-8000-00000000000a"
const TARIFF_B = "20000000-0000-4000-8000-00000000000b"

const routerStub: Plugin = {
  name: "next-router-contract",
  setup(pluginBuild) {
    const modules: Record<string, string> = {
      "next/navigation": `
        import { useMemo, useSyncExternalStore } from "react"
        const listeners = new Set()
        const notify = () => listeners.forEach((listener) => listener())
        const entry = (url) => ({ __NA: true, __PRIVATE_NEXTJS_INTERNALS_TREE: { url } })
        // Hidratación: Next reemplaza la entrada inicial con su estado.
        window.history.replaceState(entry(location.pathname + location.search), "", location.href)
        // Igual que Next 16: listener sin captura, registrado antes de que monte cualquier pantalla.
        window.addEventListener("popstate", (event) => {
          if (!event.state || !event.state.__NA) return
          window.__routerPops = (window.__routerPops || 0) + 1
          notify()
        })
        const subscribe = (listener) => { listeners.add(listener); return () => listeners.delete(listener) }
        const router = {
          push(url) { window.history.pushState(entry(url), "", url); window.__routerPushes = (window.__routerPushes || []).concat(url); notify() },
          replace(url) { window.history.replaceState(entry(url), "", url); notify() },
          back() { window.history.back() },
          forward() { window.history.forward() },
          refresh() {},
          prefetch() {},
        }
        export function useRouter() { return router }
        export function usePathname() { return useSyncExternalStore(subscribe, () => window.location.pathname) }
        export function useSearchParams() {
          const search = useSyncExternalStore(subscribe, () => window.location.search)
          return useMemo(() => new URLSearchParams(search), [search])
        }`,
      "next/link": `
        import { createElement } from "react"
        import { useRouter } from "next/navigation"
        export default function Link({ href, children, ...rest }) {
          const router = useRouter()
          return createElement("a", { ...rest, href, onClick: (event) => {
            if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey) return
            event.preventDefault()
            router.push(href)
          } }, children)
        }`,
    }
    for (const name of Object.keys(modules)) {
      pluginBuild.onResolve({ filter: new RegExp(`^${name.replace(/[/.]/g, "\\$&")}$`) }, () => ({ path: name, namespace: "router-stub" }))
    }
    pluginBuild.onLoad({ filter: /.*/, namespace: "router-stub" }, (args) => ({ contents: modules[args.path], loader: "js", resolveDir: process.cwd() }))
  },
}

const sessionStub: Plugin = {
  name: "correo-sim-session",
  setup(pluginBuild) {
    pluginBuild.onResolve({ filter: /^@\/lib\/supabase\/client$/ }, () => ({ path: "session", namespace: "session-stub" }))
    pluginBuild.onLoad({ filter: /.*/, namespace: "session-stub" }, () => ({
      loader: "js",
      // Usuario de la sesión configurable para probar el aislamiento del borrador entre usuarios.
      contents: `
        const session = () => ({ access_token: "t", user: { id: window.__sessionUser || "admin-1" } })
        export const supabase = { auth: { getSession: async () => ({ data: { session: session() }, error: null }) } }
        export async function getSafeSupabaseSession() { return session() }`,
    }))
  },
}

const ENTRY = `
import { createElement as h } from "react"
import { createRoot } from "react-dom/client"
import Link from "next/link"
import { usePathname } from "next/navigation"
import { AdminCorreoSimulator } from "@/app/admin/sections/logistica/correo-argentino/admin-correo-simulator"

function App() {
  const pathname = usePathname()
  if (pathname === "${SIM}") return h(AdminCorreoSimulator)
  return h("section", null,
    h("h1", { "data-page": pathname }, pathname === "/admin/logistica" ? "Logística" : "Pedidos"),
    h(Link, { href: "${SIM}", id: "to-sim" }, "Abrir simulador"),
    h(Link, { href: "/admin/pedidos", id: "to-orders" }, "Pedidos"))
}
createRoot(document.getElementById("root")).render(h(App))
`

let browser: Browser
let html: string

test.before(async () => {
  const css = (await postcss([tailwindcss({ base: process.cwd() })]).process(readFileSync("app/globals.css", "utf8"), { from: "app/globals.css" })).css
  const result = await build({
    stdin: { contents: ENTRY, resolveDir: process.cwd(), loader: "tsx", sourcefile: "correo-sim-history-entry.tsx" },
    bundle: true, format: "iife", write: false, jsx: "automatic", plugins: [sessionStub, adminConfigStubs, routerStub],
    define: { "process.env.NODE_ENV": '"production"' }, logLevel: "error",
  })
  html = adminPageHtml("dark", css, result.outputFiles[0].text)
  browser = await chromium.launch({ channel: process.platform === "win32" ? "msedge" : "chrome", headless: true })
})

test.after(async () => {
  await browser?.close()
})

interface Api {
  failPatch: boolean
  creates: string[]
  patches: Array<{ metadata: { name: string }; document: ReturnType<typeof testDocument> }>
  /** Simula que otra persona guardó la tarifa (rowVersion nueva). */
  bumpRowVersion: (id?: string) => void
}

interface OpenOptions {
  withoutNavigationApi?: boolean
  /** Hace fallar las escrituras de las copias de recuperación (hasta `window.__allowStorage = true`). */
  storageFailure?: "QuotaExceededError" | "SecurityError"
  /** Agrega una segunda tarifa en borrador ("Tarifa B"). */
  twoTariffs?: boolean
}

async function open(options: OpenOptions = {}): Promise<{ page: Page; api: Api; errors: string[] }> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } })
  if (options.withoutNavigationApi) {
    // Navegador sin Navigation API (p. ej. versiones de Firefox que no la implementan).
    await context.addInitScript("Object.defineProperty(window, 'navigation', { value: undefined, configurable: true })")
  }
  if (options.storageFailure) {
    await context.addInitScript(`(() => {
      const original = Storage.prototype.setItem
      Storage.prototype.setItem = function (key, value) {
        if (!window.__allowStorage && String(key).startsWith("beyonix.correoSim")) throw new DOMException("fallo simulado", "${options.storageFailure}")
        return original.call(this, key, value)
      }
    })()`)
  }
  const page = await context.newPage()
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  // Las respuestas HTTP de error simuladas (500/409) las registra el propio navegador: no son errores de la página.
  page.on("console", (message) => { if (message.type() === "error" && !/Failed to load resource/.test(message.text())) errors.push(message.text()) })
  const makeRow = (id: string, name: string) => ({
    id, familyId: id, versionNumber: 1, name, status: "draft", validFrom: "2026-12-01", validUntil: null, source: null, verifiedOn: null,
    notes: null, document: testDocument(), basedOnVersionId: null, restoredFromVersionId: null, rowVersion: 1,
    createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", publishedAt: null,
  })
  const rows = new Map([[TARIFF, makeRow(TARIFF, "Tarifa A")], ...(options.twoTariffs ? [[TARIFF_B, makeRow(TARIFF_B, "Tarifa B")] as const] : [])])
  const api: Api = {
    failPatch: false, creates: [], patches: [],
    bumpRowVersion: (id = TARIFF) => { const row = rows.get(id)!; rows.set(id, { ...row, rowVersion: row.rowVersion + 1 }) },
  }
  const summary = (row: ReturnType<typeof makeRow>) => ({ id: row.id, familyId: row.familyId, versionNumber: 1, name: row.name, status: "draft", validFrom: row.validFrom, validUntil: null, rowVersion: row.rowVersion, updatedAt: row.updatedAt, publishedAt: null, zones: 4, geoRules: 3, rates: 5, errors: 0, warnings: 0, postalCodes: [], automatic: false })
  await page.route("**/*", async (route: Route) => {
    const url = new URL(route.request().url())
    if (url.origin !== ORIGIN) return route.abort()
    if (!url.pathname.startsWith("/api/")) return route.fulfill({ contentType: "text/html; charset=utf-8", body: html })
    const path = url.pathname.replace("/api/admin/logistics/correo-argentino-simulator", "")
    const method = route.request().method()
    if (path === "" && method === "GET") {
      return route.fulfill({ json: { settings: { mode: "simulation", activeTariffVersionId: null, rowVersion: 1, updatedAt: "2026-12-01T00:00:00Z" }, tariffs: [...rows.values()].map(summary), simulationsCount: 0, observations: { count: 0, meanDeviationBp: null, meanAbsolutePercentErrorBp: null }, warnings: [], today: "2026-12-21" } })
    }
    const tariffMatch = /^\/tariffs\/([0-9a-f-]{36})$/.exec(path)
    const row = tariffMatch ? rows.get(tariffMatch[1]) : undefined
    if (row && method === "GET") return route.fulfill({ json: { tariff: row, issues: [] } })
    if (row && method === "PATCH") {
      if (api.failPatch) return route.fulfill({ status: 500, json: { error: "La base no respondió." } })
      const body = route.request().postDataJSON() as Api["patches"][number]
      api.patches.push(body)
      const next = { ...row, name: body.metadata.name, document: body.document, rowVersion: row.rowVersion + 1 }
      rows.set(row.id, next)
      return route.fulfill({ json: { tariff: next, issues: [] } })
    }
    if (path === "/catalog") return route.fulfill({ json: { products: [] } })
    if (path === "/tariffs" && method === "POST") {
      api.creates.push((route.request().postDataJSON() as { idempotencyKey: string }).idempotencyKey)
      return route.fulfill({ status: 409, json: { error: "Creación no simulada en esta prueba." } })
    }
    return route.fulfill({ status: 599, json: { error: `inesperado ${method} ${path}` } })
  })
  await page.goto(`${ORIGIN}/admin/logistica`)
  return { page, api, errors }
}

const historyLength = (page: Page) => page.evaluate("history.length") as Promise<number>
const dialog = (page: Page) => page.locator("[role=dialog]")
const nameInput = (page: Page) => page.locator("label:has(> span:text-matches('^Nombre'))").last().locator("input")
const recoveryBanner = (page: Page) => page.locator("[data-draft-recovery]")
const path = (page: Page) => new URL(page.url()).pathname

/** Las subsecciones de Configuración avanzada se abren desde su propia navegación. */
async function openAdvanced(page: Page, name: string) {
  await page.getByRole("tab", { name: "Configuración avanzada" }).click()
  await page.getByRole("navigation", { name: "Configuración avanzada" }).getByRole("button", { name, exact: true }).click()
}
/** Nombre y vigencia están plegados debajo de la matriz. */
async function openVersionData(page: Page) {
  const details = page.locator("[data-tariff-details]")
  await details.waitFor()
  if (await details.getAttribute("open") === null) await details.locator("summary").first().click()
}

async function editName(page: Page, value: string) {
  await page.getByRole("tab", { name: "Tarifas" }).click()
  await openVersionData(page)
  await nameInput(page).waitFor()
  await nameInput(page).fill(value)
  await nameInput(page).press("Enter")
  await page.getByText(/cambios sin guardar/).first().waitFor()
}

async function openSimulatorAndEdit(page: Page, value = "Tarifa A — Ñandú") {
  await page.locator("#to-sim").click()
  await editName(page, value)
}

/** Atrás/Adelante del navegador (como el botón o el gesto) sin esperar una carga: puede quedar cancelado. */
async function browserTraverse(page: Page, direction: "back" | "forward") {
  const run = direction === "back" ? page.goBack({ timeout: 1500 }) : page.goForward({ timeout: 1500 })
  await run.catch(() => null)
  await page.waitForTimeout(200)
}

/** Vuelve al simulador con Adelante y abre Tarifas (pantalla recién montada, sin cambios propios). */
async function returnToSimulator(page: Page) {
  await browserTraverse(page, "forward")
  assert.equal(path(page), SIM)
  await page.getByRole("tab", { name: "Tarifas" }).click()
  await openVersionData(page)
  await nameInput(page).waitFor()
}

test("Navigation API: editar + Atrás → diálogo; Cancelar conserva datos, URL e historial; Atrás sigue protegido", async () => {
  const { page, errors } = await open()
  assert.equal(await page.evaluate("typeof window.navigation === 'object' && window.navigation !== null"), true)
  await openSimulatorAndEdit(page)
  const lengthBefore = await historyLength(page)

  await browserTraverse(page, "back")
  await dialog(page).waitFor()
  assert.equal(await dialog(page).count(), 1)
  assert.equal(path(page), SIM, "la URL sigue siendo la del simulador")
  assert.equal(await nameInput(page).inputValue(), "Tarifa A — Ñandú", "sin pérdida de datos")
  assert.equal(await page.locator("[data-page]").count(), 0, "el router no desmontó la pantalla")
  assert.equal(await page.evaluate("window.__routerPops || 0"), 0, "el router nunca recibió el popstate")

  await dialog(page).getByRole("button", { name: "Cancelar" }).click()
  await dialog(page).waitFor({ state: "detached" })
  assert.equal(path(page), SIM)
  assert.equal(await nameInput(page).inputValue(), "Tarifa A — Ñandú")
  assert.equal(await historyLength(page), lengthBefore, "historial intacto: sin entradas nuevas ni duplicadas")

  // Tras interactuar (Cancelar), Atrás vuelve a estar protegido.
  await browserTraverse(page, "back")
  await dialog(page).waitFor()
  await dialog(page).getByRole("button", { name: "Cancelar" }).click()
  assert.equal(path(page), SIM)
  assert.equal(await historyLength(page), lengthBefore)
  assert.deepEqual(errors, [])
  await page.context().close()
})

test("Navigation API: Atrás repetido sin interactuar — el navegador puede no dejar cancelar; nunca se pierden datos ni se duplican diálogos", async () => {
  const { page, errors } = await open()
  await openSimulatorAndEdit(page)
  await browserTraverse(page, "back")
  await dialog(page).waitFor()
  // Segundo Atrás sin interacción: Chromium marca ese recorrido como no cancelable
  // (protección contra "atrapar" el botón Atrás; medido: cancelable=false).
  await page.evaluate(`window.__navCancelable = []; navigation.addEventListener("navigate", (event) => window.__navCancelable.push(event.cancelable))`)
  await browserTraverse(page, "back")
  const recorded = (await page.evaluate("window.__navCancelable")) as boolean[]
  assert.equal(recorded.length, 1)
  const cancelable = recorded[0]
  if (cancelable) {
    // Si el navegador lo permite, se sigue cancelando con un único diálogo.
    assert.equal(path(page), SIM)
    assert.equal(await dialog(page).count(), 1)
    await dialog(page).getByRole("button", { name: "Cancelar" }).click()
    assert.equal(await nameInput(page).inputValue(), "Tarifa A — Ñandú")
  } else {
    await page.locator("[data-page='/admin/logistica']").waitFor()
    assert.equal(path(page), "/admin/logistica")
    assert.equal(await page.evaluate("window.__routerPops || 0"), 1, "un único recorrido llegó al router")
    await returnToSimulator(page)
    await recoveryBanner(page).waitFor()
    assert.equal(await nameInput(page).inputValue(), "Tarifa A", "no se aplica solo")
    await recoveryBanner(page).getByRole("button", { name: "Recuperar cambios" }).click()
    assert.equal(await nameInput(page).inputValue(), "Tarifa A — Ñandú", "sin pérdida de datos")
    await page.getByText(/cambios sin guardar/).first().waitFor()
    // Recuperado = cambios pendientes: Atrás (tras interactuar) vuelve a pedir confirmación.
    await browserTraverse(page, "back")
    await dialog(page).waitFor()
    assert.equal(path(page), SIM)
    await dialog(page).getByRole("button", { name: "Cancelar" }).click()
  }
  assert.deepEqual(errors, [])
  await page.context().close()
})

test("Navigation API: Descartar cambios lleva al destino real; Guardar y continuar guarda una vez y navega", async () => {
  const { page, api, errors } = await open()
  await openSimulatorAndEdit(page)
  await browserTraverse(page, "back")
  await dialog(page).getByRole("button", { name: "Descartar cambios" }).click()
  await page.locator("[data-page='/admin/logistica']").waitFor()
  assert.equal(path(page), "/admin/logistica")
  assert.equal(api.patches.length, 0)

  await openSimulatorAndEdit(page, "Tarifa A — guardada")
  await browserTraverse(page, "back")
  await dialog(page).getByRole("button", { name: "Guardar y continuar" }).click()
  await page.locator("[data-page='/admin/logistica']").waitFor()
  assert.equal(api.patches.length, 1, "un solo guardado")
  assert.equal(api.patches[0].metadata.name, "Tarifa A — guardada")
  // Adelante vuelve al simulador sin diálogo, con el dato guardado y sin ofrecer recuperar nada.
  await returnToSimulator(page)
  assert.equal(await nameInput(page).inputValue(), "Tarifa A — guardada")
  assert.equal(await recoveryBanner(page).count(), 0, "descartar o guardar limpian la copia local")
  assert.deepEqual(errors, [])
  await page.context().close()
})

test("Navigation API: error de guardado no navega; editar + Adelante también se protege", async () => {
  const { page, api, errors } = await open()
  await openSimulatorAndEdit(page)
  api.failPatch = true
  await browserTraverse(page, "back")
  await dialog(page).getByRole("button", { name: "Guardar y continuar" }).click()
  await dialog(page).getByText(/No se pudo guardar/).waitFor()
  assert.equal(path(page), SIM, "si falla el guardado no se navega")
  assert.equal(api.patches.length, 0)
  await dialog(page).getByRole("button", { name: "Cancelar" }).click()
  await dialog(page).waitFor({ state: "detached" })
  assert.equal(await nameInput(page).inputValue(), "Tarifa A — Ñandú")
  api.failPatch = false

  // Adelante: salir limpio a Logística, volver con Atrás, editar e intentar Adelante.
  await page.getByRole("button", { name: "Descartar", exact: true }).first().click()
  await page.getByRole("link", { name: /Volver a Logística/ }).click()
  await page.locator("[data-page='/admin/logistica']").waitFor()
  await browserTraverse(page, "back")
  assert.equal(path(page), SIM)
  await editName(page, "Edición antes de Adelante")
  await browserTraverse(page, "forward")
  await dialog(page).waitFor()
  assert.equal(path(page), SIM)
  assert.equal(await nameInput(page).inputValue(), "Edición antes de Adelante")
  await dialog(page).getByRole("button", { name: "Descartar cambios" }).click()
  await page.locator("[data-page='/admin/logistica']").waitFor()
  assert.equal(api.patches.length, 0)
  assert.deepEqual(errors, [])
  await page.context().close()
})

test("Navigation API: formularios compartidos sin confirmaciones internas; recarga o cierre con aviso nativo", async () => {
  const { page, errors } = await open()
  await openSimulatorAndEdit(page)
  await openAdvanced(page, "Cobertura y zonas")
  assert.equal(await dialog(page).count(), 0)
  await openAdvanced(page, "Embalaje y parámetros")
  assert.equal(await dialog(page).count(), 0)
  await browserTraverse(page, "back")
  await dialog(page).waitFor()
  assert.equal(await dialog(page).locator("li").count(), 1, "el borrador compartido aparece una vez")
  await dialog(page).getByRole("button", { name: "Cancelar" }).click()
  await page.getByRole("tab", { name: "Tarifas" }).click()
  assert.equal(await nameInput(page).inputValue(), "Tarifa A — Ñandú")
  const dialogs: string[] = []
  page.on("dialog", (nativeDialog) => { dialogs.push(nativeDialog.type()); void nativeDialog.dismiss() })
  await page.close({ runBeforeUnload: true })
  await new Promise((resolve) => setTimeout(resolve, 400))
  assert.deepEqual(dialogs, ["beforeunload"])
  assert.equal(page.isClosed(), false, "cancelar el aviso conserva la pestaña")
  assert.deepEqual(errors, [])
  await page.context().close()
})

const draftKeys = (page: Page) => page.evaluate("Object.keys(sessionStorage).filter((key) => key.startsWith('beyonix.correoSim')).sort()") as Promise<string[]>
const selectTariff = async (page: Page, name: string) => {
  await page.getByRole("tab", { name: "Tarifas" }).click()
  await page.locator("li", { has: page.locator("p", { hasText: new RegExp(`^${name}`) }) }).getByRole("button", { name: /^v1/ }).click()
  await page.waitForTimeout(300)
}
/** Sale con Atrás (sin Navigation API la navegación ocurre) y vuelve con Adelante. */
async function leaveAndReturn(page: Page) {
  await browserTraverse(page, "back")
  await page.locator("[data-page='/admin/logistica']").waitFor()
  await returnToSimulator(page)
}

test("sin Navigation API (F-02): Atrás navega, la copia se recupera o descarta; otro usuario no la ve ni la borra", async () => {
  const { page, errors } = await open({ withoutNavigationApi: true })
  assert.equal(await page.evaluate("window.navigation"), undefined)
  await openSimulatorAndEdit(page)
  await browserTraverse(page, "back")
  await page.locator("[data-page='/admin/logistica']").waitFor()
  assert.equal(path(page), "/admin/logistica", "popstate no es cancelable: la navegación ocurre")
  assert.equal(await dialog(page).count(), 0)

  // Restauración tras navegación no cancelable.
  await returnToSimulator(page)
  await recoveryBanner(page).waitFor()
  assert.equal(await nameInput(page).inputValue(), "Tarifa A", "no se aplica solo")
  await recoveryBanner(page).getByRole("button", { name: "Recuperar cambios" }).click()
  assert.equal(await nameInput(page).inputValue(), "Tarifa A — Ñandú", "sin pérdida de datos")
  await page.waitForTimeout(200)
  assert.equal((await draftKeys(page)).length, 1, "la copia recuperada se absorbe en la del trabajo actual (sin duplicados)")

  // Descartarla explícitamente.
  await leaveAndReturn(page)
  await recoveryBanner(page).getByRole("button", { name: "Descartarlos" }).click()
  assert.equal(await recoveryBanner(page).count(), 0)
  assert.equal(await nameInput(page).inputValue(), "Tarifa A")
  assert.deepEqual(await draftKeys(page), [])

  // Otro administrador en la misma pestaña: no ve la copia de admin-1 ni la elimina.
  await editName(page, "Borrador de admin-1")
  await browserTraverse(page, "back")
  await page.locator("[data-page='/admin/logistica']").waitFor()
  await page.evaluate("window.__sessionUser = 'admin-2'")
  await returnToSimulator(page)
  await page.waitForTimeout(300)
  assert.equal(await recoveryBanner(page).count(), 0)
  assert.equal((await draftKeys(page)).length, 1, "la copia de admin-1 se conserva")
  // admin-1 vuelve: la recupera.
  await browserTraverse(page, "back")
  await page.locator("[data-page='/admin/logistica']").waitFor()
  await page.evaluate("window.__sessionUser = 'admin-1'")
  await returnToSimulator(page)
  await recoveryBanner(page).getByRole("button", { name: "Recuperar cambios" }).click()
  assert.equal(await nameInput(page).inputValue(), "Borrador de admin-1")
  assert.deepEqual(errors, [])
  await page.context().close()
})

test("F-02: conflicto con una versión posterior — no se aplica ni se borra; se puede ver, copiar y descartar", async () => {
  const { page, api, errors } = await open({ withoutNavigationApi: true })
  await openSimulatorAndEdit(page, "Borrador sobre v1 — Ñandú")
  await browserTraverse(page, "back")
  await page.locator("[data-page='/admin/logistica']").waitFor()
  api.bumpRowVersion()
  await returnToSimulator(page)
  const conflict = page.locator("[data-draft-conflict]")
  await conflict.waitFor()
  assert.match(await conflict.innerText(), /versión anterior/)
  assert.equal(await recoveryBanner(page).count(), 0, "no se ofrece como recuperable")
  assert.equal(await nameInput(page).inputValue(), "Tarifa A", "la versión actual no se pisa")
  assert.equal((await draftKeys(page)).length, 1, "el borrador en conflicto se conserva")

  // Consultar el contenido recuperable.
  await conflict.getByRole("button", { name: "Ver contenido" }).click()
  const content = page.locator("[data-draft-conflict-content]")
  await content.waitFor()
  const exported = JSON.parse(await content.inputValue())
  assert.equal(exported.metadata.name, "Borrador sobre v1 — Ñandú")
  assert.equal(exported.baseRowVersion, 1)
  assert.deepEqual(exported.document, testDocument())
  // Copiar: sin portapapeles en HTTP no seguro → el texto queda seleccionado (rescate manual).
  await dialog(page).getByRole("button", { name: "Copiar", exact: true }).click()
  await dialog(page).getByText(/quedó seleccionado|Copiado/).waitFor()
  const selected = await page.evaluate("(() => { const area = document.querySelector('[data-draft-conflict-content]'); return area.selectionEnd - area.selectionStart })()") as number
  const copied = await dialog(page).getByText("Copiado.").count()
  assert.ok(copied === 1 || selected > 0, "copiado, o seleccionado para copiarlo a mano")
  // Descargar JSON.
  const download = page.waitForEvent("download")
  await dialog(page).getByRole("button", { name: "Descargar JSON" }).click()
  assert.match((await download).suggestedFilename(), /^borrador-tarifa-v1\.json$/)
  await dialog(page).getByRole("button", { name: "Cerrar", exact: true }).last().click()
  // Al volver a entrar sigue disponible (no se borra solo).
  await leaveAndReturn(page)
  await conflict.waitFor()
  // Descarte explícito.
  await conflict.getByRole("button", { name: "Descartar copia" }).click()
  assert.equal(await conflict.count(), 0)
  assert.deepEqual(await draftKeys(page), [])
  assert.deepEqual(errors, [])
  await page.context().close()
})

test("F-02: borradores A y B coexisten — recuperar A tras B, descartar A conserva B, guardar B conserva A", async () => {
  const { page, api, errors } = await open({ withoutNavigationApi: true, twoTariffs: true })
  await openSimulatorAndEdit(page, "Tarifa A — borrador A")
  // Se sale con Atrás sin guardar: la copia de A queda en la pestaña.
  await leaveAndReturn(page)
  await selectTariff(page, "Tarifa B")
  await editName(page, "Tarifa B — borrador B")
  await leaveAndReturn(page)
  assert.equal((await draftKeys(page)).length, 2, "A y B guardadas por separado")

  // Recuperar A después de guardar B (la copia de B no pisó la de A).
  await selectTariff(page, "Tarifa A")
  await recoveryBanner(page).getByRole("button", { name: "Recuperar cambios" }).click()
  assert.equal(await nameInput(page).inputValue(), "Tarifa A — borrador A")
  // Descartar A conserva B.
  await page.getByRole("button", { name: "Descartar", exact: true }).first().click()
  assert.equal((await draftKeys(page)).length, 1)
  await selectTariff(page, "Tarifa B")
  await recoveryBanner(page).getByRole("button", { name: "Recuperar cambios" }).click()
  assert.equal(await nameInput(page).inputValue(), "Tarifa B — borrador B")

  // Nueva copia de A; guardar definitivamente B conserva A.
  await page.getByRole("button", { name: "Guardar borrador" }).first().click()
  // El cliente elimina la copia al procesar la respuesta: se espera el estado "guardado".
  await page.getByText(/· guardado/).first().waitFor()
  assert.equal(api.patches.at(-1)?.metadata.name, "Tarifa B — borrador B")
  assert.deepEqual(await draftKeys(page), [], "guardar B elimina sólo su copia")
  await selectTariff(page, "Tarifa A")
  await editName(page, "Tarifa A — borrador A2")
  await leaveAndReturn(page)
  await selectTariff(page, "Tarifa B")
  await editName(page, "Tarifa B — borrador B2")
  await page.getByRole("button", { name: "Guardar borrador" }).first().click()
  await page.getByText(/· guardado/).first().waitFor()
  const remaining = await draftKeys(page)
  assert.equal(remaining.length, 1)
  assert.match(remaining[0], new RegExp(TARIFF))
  await selectTariff(page, "Tarifa A")
  await recoveryBanner(page).getByRole("button", { name: "Recuperar cambios" }).click()
  assert.equal(await nameInput(page).inputValue(), "Tarifa A — borrador A2")
  assert.deepEqual(errors, [])
  await page.context().close()
})

for (const failure of ["QuotaExceededError", "SecurityError"] as const) {
  test(`F-02: ${failure} — aviso visible mientras se edita, reintento, y Atrás sigue protegido sin prometer recuperación`, async () => {
    const { page, errors } = await open({ storageFailure: failure })
    await openSimulatorAndEdit(page)
    const warning = page.locator("[data-backup-failure]")
    await warning.waitFor()
    assert.match(await warning.innerText(), /No pudimos guardar una copia de recuperación\. Guardá los cambios antes de salir para evitar perderlos\./)
    assert.equal(await warning.getAttribute("data-backup-failure"), failure === "QuotaExceededError" ? "quota" : "denied")
    assert.deepEqual(await draftKeys(page), [])
    // Reintentar sin que se resuelva el problema: el aviso sigue.
    await warning.getByRole("button", { name: "Reintentar copia" }).click()
    await page.waitForTimeout(150)
    assert.equal(await warning.count(), 1)
    // El contenido sigue en memoria y Atrás sigue pidiendo confirmación.
    assert.equal(await nameInput(page).inputValue(), "Tarifa A — Ñandú")
    await browserTraverse(page, "back")
    await dialog(page).waitFor()
    await dialog(page).getByRole("button", { name: "Cancelar" }).click()
    // Se resuelve el almacenamiento: reintentar protege y el aviso desaparece.
    await page.evaluate("window.__allowStorage = true")
    await warning.getByRole("button", { name: "Reintentar copia" }).click()
    await warning.waitFor({ state: "detached" })
    assert.equal((await draftKeys(page)).length, 1)
    assert.deepEqual(errors, [])
    await page.context().close()
  })
}

test("H-05 en HTTP local no seguro: zonas, reglas, tarifas, cajas y claves con identificadores válidos", async () => {
  const { page, api, errors } = await open()
  assert.equal(await page.evaluate("window.isSecureContext"), false)
  assert.equal(await page.evaluate("typeof crypto.randomUUID"), "undefined", "contexto no seguro: sin randomUUID")
  await page.locator("#to-sim").click()
  await page.getByRole("tab", { name: "Tarifas" }).click()
  await openVersionData(page)
  await nameInput(page).waitFor()

  await page.getByText(/^Detalle de reglas/).click()
  await page.getByRole("button", { name: "Duplicar regla r1" }).click()
  await openAdvanced(page, "Embalaje y parámetros")
  await page.getByRole("button", { name: "Agregar caja" }).click()
  await page.getByRole("button", { name: "Agregar caja" }).click()
  await openAdvanced(page, "Cobertura y zonas")
  await page.getByRole("button", { name: "Agregar zona" }).click()
  await page.locator("[aria-label='Zona']").click()
  await page.getByRole("option").nth(1).click()
  await page.locator("[data-advanced-rules] [aria-label='Provincia']").click()
  await page.getByRole("option", { name: "Mendoza" }).click()
  await page.getByRole("button", { name: "Agregar regla" }).click()
  await page.getByRole("button", { name: "Guardar borrador" }).first().click()
  for (let attempt = 0; attempt < 50 && api.patches.length === 0; attempt += 1) await page.waitForTimeout(100)

  assert.equal(api.patches.length, 1)
  const savedDocument = api.patches[0].document
  const original = testDocument()
  const newRates = savedDocument.rates.filter((rate) => !original.rates.some((item) => item.id === rate.id))
  const newBoxes = savedDocument.packaging.boxes.filter((box) => !original.packaging.boxes.some((item) => item.code === box.code))
  const newRules = savedDocument.geoRules.filter((rule) => !original.geoRules.some((item) => item.id === rule.id))
  const newZones = savedDocument.zones.filter((zone) => !original.zones.some((item) => item.code === zone.code))
  assert.equal(newRates.length, 1)
  assert.match(newRates[0].id, /^r-[0-9a-f]{12}$/)
  assert.equal(newBoxes.length, 2)
  for (const box of newBoxes) assert.match(box.code, /^caja-[0-9a-f]{12}$/)
  assert.notEqual(newBoxes[0].code, newBoxes[1].code)
  assert.equal(newRules.length, 1)
  assert.match(newRules[0].id, /^g-[0-9a-f]{12}$/)
  assert.equal(newZones.length, 1)

  // Clave de idempotencia real del formulario de creación: UUID v4 estándar sin randomUUID.
  await page.getByRole("tab", { name: "Tarifas" }).click()
  await page.getByText("Cargar uno a mano").click()
  await page.getByPlaceholder("Ej.: PAQ.AR desde Rosario 17").fill("Tarifario HTTP — Ñ")
  await page.getByRole("button", { name: "Crear borrador vacío" }).click()
  for (let attempt = 0; attempt < 50 && api.creates.length === 0; attempt += 1) await page.waitForTimeout(100)
  assert.equal(api.creates.length, 1)
  assert.match(api.creates[0], /^tariff-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.deepEqual(errors, [], "sin errores (p. ej. 'crypto.randomUUID is not a function')")
  await page.context().close()
})
