import assert from "node:assert/strict"
import test, { mock } from "node:test"
import { JSDOM } from "jsdom"
import { act } from "react"

import { testDocument } from "./fixtures.test-support"

// CA-05: protección centralizada de cambios sin guardar en el simulador
// (componentes reales en JSDOM, API simulada con fetch; sin red ni base).

const TARIFF_A = "20000000-0000-4000-8000-00000000000a"
const TARIFF_B = "20000000-0000-4000-8000-00000000000b"

function tariff(id: string, name: string, rowVersion = 1) {
  return {
    id, familyId: id, versionNumber: 1, name, status: "draft", validFrom: "2026-12-01", validUntil: null, source: null, verifiedOn: null,
    notes: null, document: testDocument(), basedOnVersionId: null, restoredFromVersionId: null, rowVersion,
    createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", publishedAt: null,
  }
}
const summary = (row: ReturnType<typeof tariff>) => ({
  id: row.id, familyId: row.familyId, versionNumber: 1, name: row.name, status: "draft", validFrom: row.validFrom, validUntil: null,
  rowVersion: row.rowVersion, updatedAt: row.updatedAt, publishedAt: null, zones: 4, geoRules: 3, rates: 5, errors: 0, warnings: 0, postalCodes: [], automatic: false,
})

test("cambios pendientes: pestañas, teclado, versión, navegación, guardado fallido/exitoso, descarte y cancelación", async () => {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost/admin/logistica/correo-argentino", pretendToBeVisual: true })
  for (const [key, value] of Object.entries({ window: dom.window, self: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, HTMLAnchorElement: dom.window.HTMLAnchorElement, Element: dom.window.Element, Node: dom.window.Node, navigator: dom.window.navigator, IS_REACT_ACT_ENVIRONMENT: true })) {
    Object.defineProperty(globalThis, key, { value, writable: true, configurable: true })
  }
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://correo-sim-ui.invalid"
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "correo-sim-ui-key"
  const { createRoot } = await import("react-dom/client")
  const { AppRouterContext } = await import("next/dist/shared/lib/app-router-context.shared-runtime")
  const { supabase } = await import("../../supabase/client")
  const { AdminCorreoSimulator } = await import("../../../app/admin/sections/logistica/correo-argentino/admin-correo-simulator")
  const authMock = mock.method(supabase.auth, "getSession", async () => ({ data: { session: { access_token: "test-token" } }, error: null }))

  const pushes: string[] = []
  const router = { bfcacheId: "test-router", back() {}, forward() {}, refresh() {}, hmrRefresh() {}, push(href: string) { pushes.push(href) }, replace() {}, async prefetch() {} }
  const rows: Record<string, ReturnType<typeof tariff>> = { [TARIFF_A]: tariff(TARIFF_A, "Tarifa A"), [TARIFF_B]: tariff(TARIFF_B, "Tarifa B") }
  let settings = { mode: "disabled", activeTariffVersionId: null as string | null, rowVersion: 1, updatedAt: "2026-12-01T00:00:00Z" }
  let failPatch = false
  const patches: Array<{ id: string; body: { metadata: { name: string }; document: ReturnType<typeof testDocument> } }> = []
  const settingsPuts: unknown[] = []

  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost")
    const method = init?.method ?? "GET"
    const path = url.pathname.replace("/api/admin/logistics/correo-argentino-simulator", "")
    if (path === "" && method === "GET") {
      return Response.json({ settings, tariffs: Object.values(rows).map(summary), simulationsCount: 0, observations: { count: 0, meanDeviationBp: null, meanAbsolutePercentErrorBp: null }, warnings: [], today: "2026-12-21" })
    }
    const detail = /^\/tariffs\/([0-9a-f-]+)$/.exec(path)
    if (detail && method === "GET") return Response.json({ tariff: rows[detail[1]], issues: [] })
    if (detail && method === "PATCH") {
      if (failPatch) return Response.json({ error: "La base no respondió." }, { status: 500 })
      const body = JSON.parse(String(init?.body))
      patches.push({ id: detail[1], body })
      const current = rows[detail[1]]
      rows[detail[1]] = { ...current, name: body.metadata.name, document: body.document, rowVersion: current.rowVersion + 1 }
      return Response.json({ tariff: rows[detail[1]], issues: [] })
    }
    if (path === "/settings" && method === "PUT") {
      const body = JSON.parse(String(init?.body))
      settingsPuts.push(body)
      settings = { ...settings, mode: body.mode, rowVersion: settings.rowVersion + 1 }
      return Response.json({ settings })
    }
    if (path === "/catalog") return Response.json({ products: [] })
    return Response.json({ error: `inesperado ${method} ${path}` }, { status: 599 })
  }) as typeof fetch

  const document = dom.window.document
  const root = createRoot(document.getElementById("root")!)
  const settle = async (ms = 30) => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)) }) }
  const byText = <T extends Element>(selector: string, text: string | RegExp) =>
    [...document.querySelectorAll<T>(selector)].find((node) => (typeof text === "string" ? node.textContent?.trim() === text : text.test(node.textContent ?? "")))
  const tab = (label: string) => byText<HTMLButtonElement>("[role=tab]", label)!
  const advanced = (label: string) => byText<HTMLButtonElement>("nav[aria-label='Configuración avanzada'] button", label)!
  const selectedSection = () => document.querySelector("nav[aria-label='Configuración avanzada'] [aria-current=page]")?.textContent?.trim()
  const selectedTab = () => document.querySelector("[role=tab][aria-selected=true]")?.textContent?.trim()
  const dialog = () => document.querySelector("[role=dialog]")
  const dialogButton = (label: string) => byText<HTMLButtonElement>("[role=dialog] button", label)!
  const click = async (element: Element) => { await act(async () => { (element as HTMLElement).click() }); await settle() }
  const inputByLabel = (label: string) => {
    // Último campo con esa etiqueta: en Tarifas, el de la versión (el primero es el de "Nuevo tarifario").
    const spans = [...document.querySelectorAll<HTMLSpanElement>("label > span")].filter((node) => new RegExp(`^${label}`).test(node.textContent ?? ""))
    const input = spans.at(-1)?.parentElement?.querySelector("input")
    assert.ok(input, `campo ${label}`)
    return input
  }
  const type = async (input: HTMLInputElement, value: string) => {
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!
    await act(async () => {
      setter.call(input, value)
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }))
    })
    await act(async () => { input.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })) })
    await settle()
  }
  const beforeUnloadBlocked = () => {
    const event = new dom.window.Event("beforeunload", { cancelable: true })
    dom.window.dispatchEvent(event)
    return event.defaultPrevented
  }

  try {
    await act(async () => { root.render(<AppRouterContext.Provider value={router}><AdminCorreoSimulator /></AppRouterContext.Provider>) })
    await settle(80)
    assert.equal(selectedTab(), "Resumen")

    // 1. Sin cambios: cambiar de pestaña no pregunta y recargar no avisa.
    await click(tab("Tarifas"))
    assert.equal(selectedTab(), "Tarifas")
    assert.equal(dialog(), null)
    assert.equal(beforeUnloadBlocked(), false)
    await settle(60)

    // 2. Edición en Tarifas, Zonas y Embalaje (mismo borrador): moverse entre ellas no pregunta.
    await type(inputByLabel("Nombre"), "Tarifa A — Ñandú")
    assert.match(document.body.textContent ?? "", /cambios sin guardar/)
    await click(tab("Configuración avanzada"))
    assert.equal(selectedSection(), "Cobertura y zonas")
    assert.equal(dialog(), null, "Zonas edita el mismo borrador: no se pierde nada")
    await click(byText<HTMLButtonElement>("button", "Agregar zona")!)
    await click(advanced("Embalaje y parámetros"))
    assert.equal(dialog(), null)
    await type(inputByLabel("Divisor volumétrico"), "4000")
    assert.equal(beforeUnloadBlocked(), true, "recarga o cierre con cambios: aviso del navegador")

    // 3. Salir del borrador hacia otra pestaña: diálogo único; Cancelar conserva todo.
    await click(tab("Resumen"))
    assert.ok(dialog(), "diálogo de cambios pendientes")
    assert.equal(document.querySelectorAll("[role=dialog]").length, 1, "sin confirmaciones duplicadas")
    assert.equal(selectedSection(), "Embalaje y parámetros")
    await click(dialogButton("Cancelar"))
    assert.equal(dialog(), null)
    assert.equal(selectedSection(), "Embalaje y parámetros")
    assert.equal(inputByLabel("Divisor volumétrico").value, "4000", "restauración del estado tras cancelar")

    // 4. Teclado: la flecha también pasa por la protección.
    const active = tab("Configuración avanzada")
    await act(async () => { active.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })) })
    await settle()
    assert.ok(dialog(), "cambio de pestaña por teclado protegido")
    assert.equal(selectedSection(), "Embalaje y parámetros")
    await click(dialogButton("Cancelar"))

    // Cambiar a una subsección que no edita el borrador también está protegido.
    await click(advanced("Integración"))
    assert.ok(dialog(), "subsección ajena al borrador protegida")
    await click(dialogButton("Cancelar"))

    // 5. Guardado fallido: no se abandona, no se pierden datos, se muestra el motivo y se puede reintentar.
    failPatch = true
    await click(tab("Resumen"))
    await click(dialogButton("Guardar y continuar"))
    await settle(60)
    assert.ok(dialog(), "el diálogo sigue abierto")
    assert.match(dialog()!.textContent ?? "", /No se pudo guardar/)
    assert.equal(selectedSection(), "Embalaje y parámetros")
    assert.equal(patches.length, 0)

    // 6. Reintento exitoso: un solo PATCH con los cambios de los tres apartados y recién ahí cambia de pestaña.
    failPatch = false
    await click(dialogButton("Guardar y continuar"))
    await settle(80)
    assert.equal(dialog(), null)
    assert.equal(selectedTab(), "Resumen")
    assert.equal(patches.length, 1)
    assert.equal(patches[0].body.metadata.name, "Tarifa A — Ñandú")
    assert.equal(patches[0].body.document.zones.length, 5)
    assert.equal(patches[0].body.document.packaging.volumetricDivisor, 4000)
    assert.equal(beforeUnloadBlocked(), false)

    // 7. Cambio de versión con cambios: protegido; Descartar restaura la versión guardada.
    await click(tab("Tarifas"))
    await settle(60)
    await type(inputByLabel("Nombre"), "Nombre que se descarta")
    const versionB = [...document.querySelectorAll<HTMLButtonElement>("li button")].find((node) => node.closest("ul")?.closest("li")?.querySelector("p")?.textContent === "Tarifa B")
    assert.ok(versionB, "botón de la versión de Tarifa B")
    await click(versionB)
    assert.ok(dialog(), "cambio de versión protegido")
    await click(dialogButton("Descartar cambios"))
    await settle(80)
    assert.equal(dialog(), null)
    assert.equal(inputByLabel("Nombre").value, "Tarifa B")
    assert.equal(patches.length, 1, "descartar no guarda")

    // 8. Navegación interna (enlace de Admin) con cambios: protegida; sin cambios, pasa directo.
    await type(inputByLabel("Nombre"), "Tarifa B editada")
    const back = byText<HTMLAnchorElement>("a", /Volver a Logística/)!
    await click(back)
    assert.ok(dialog(), "navegación interna protegida")
    assert.deepEqual(pushes, [])
    await click(dialogButton("Descartar cambios"))
    assert.deepEqual(pushes, ["/admin/logistica"])

    // 9. Integración: su propio estado pendiente; sin cambios no pregunta.
    await click(tab("Configuración avanzada"))
    await click(advanced("Integración"))
    assert.equal(dialog(), null)
    await click(tab("Resumen"))
    assert.equal(dialog(), null, "formulario sin cambios: sin advertencia")
    await click(tab("Configuración avanzada"))
    assert.equal(selectedSection(), "Integración", "vuelve a la última subsección")
    assert.equal(document.querySelector("[role=radio]"), null, "la simulación se activa sólo desde el Resumen")
    assert.match(document.querySelector("[data-simulator-mode]")!.textContent ?? "", /desactivada/)
    await click(tab("Resumen"))
    await click(byText<HTMLButtonElement>("button", "Activar simulador")!)
    assert.ok(dialog())
    assert.match(dialog()!.textContent ?? "", /Correo Argentino sigue sin venderse/)
    await click(dialogButton("Activar"))
    await settle(80)
    assert.equal(selectedTab(), "Resumen")
    assert.equal(settingsPuts.length, 1)
    assert.equal((settingsPuts[0] as { mode: string }).mode, "simulation")

    // Un modo comercial no aparece por ningún lado.
    await click(tab("Configuración avanzada"))
    assert.equal(selectedSection(), "Integración", "vuelve a la última subsección")
    assert.match(document.querySelector("[data-simulator-mode]")!.textContent ?? "", /activa/)
    assert.equal(document.querySelector("[role=radio]"), null)

  } finally {
    await act(async () => { root.unmount() })
    authMock.mock.restore()
    globalThis.fetch = originalFetch
    supabase.auth.stopAutoRefresh()
    await supabase.removeAllChannels()
    supabase.realtime.disconnect()
    const channel: unknown = Reflect.get(supabase.auth, "broadcastChannel")
    if (channel instanceof BroadcastChannel) channel.close()
    dom.window.close()
  }
})
