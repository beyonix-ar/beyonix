import assert from "node:assert/strict"
import test, { mock } from "node:test"
import { JSDOM } from "jsdom"
import { act } from "react"

import { quoteCorreoSimulation } from "./engine"
import { item, quoteInput, testTariff } from "./fixtures.test-support"
import type { QuoteInput } from "./types"

// H-01: transiciones entre modalidades de la pestaña Simulador con el
// componente real (JSDOM) y el motor real detrás de un fetch simulado:
// confirmación ante pérdida de datos, caso de referencia sin acumulación,
// respuestas fuera de orden y persistencia sólo de lo compatible.

const TARIFF = "00000000-0000-4000-8000-000000000001"
const LAMP = { id: 7, name: "Lámpara Ñandú", sku: "LAM-1", active: true, priceCents: 4_500_000, weightG: 900, lengthCm: 30, widthCm: 20, heightCm: 15, variants: [] }

interface QuoteBody {
  tariffId: string
  policy: Record<string, number | null>
  destination: { provinceCode: string; postalCode: string; locality: string | null }
  service: QuoteInput["service"]
  deliveryMode: QuoteInput["deliveryMode"]
  simulationMode: "automatic" | "manual"
  overrides: QuoteInput["overrides"]
  items: Array<{ productId: number; variantId: number | null; quantity: number; unitCostCents: number | null }>
}

/** Lo que haría el servidor: datos del catálogo + motor real con la tarifa de prueba. */
function serverQuote(body: Omit<QuoteBody, "tariffId" | "policy">) {
  const input = quoteInput({
    destination: { provinceCode: body.destination.provinceCode, postalCode: body.destination.postalCode, locality: body.destination.locality },
    service: body.service,
    deliveryMode: body.deliveryMode,
    simulationMode: body.simulationMode,
    overrides: body.overrides,
    quoteDate: "2026-12-21",
    items: body.items.map((row) => item({ productId: row.productId, name: LAMP.name, quantity: row.quantity, unitPriceCents: LAMP.priceCents, weightG: LAMP.weightG, lengthCm: LAMP.lengthCm, widthCm: LAMP.widthCm, heightCm: LAMP.heightCm })),
  })
  return { result: quoteCorreoSimulation(testTariff(), input), tariff: { id: TARIFF, status: "published", versionNumber: 1, name: "Tarifa de prueba" }, quoteDate: "2026-12-21" }
}

async function mountSimulatorTab() {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost/admin/logistica/correo-argentino", pretendToBeVisual: true })
  for (const [key, value] of Object.entries({ window: dom.window, self: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, HTMLAnchorElement: dom.window.HTMLAnchorElement, Element: dom.window.Element, Node: dom.window.Node, navigator: dom.window.navigator, IS_REACT_ACT_ENVIRONMENT: true })) {
    Object.defineProperty(globalThis, key, { value, writable: true, configurable: true })
  }
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://correo-sim-tab.invalid"
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "correo-sim-tab-key"
  const { createRoot } = await import("react-dom/client")
  const { supabase } = await import("../../supabase/client")
  const { SimulatorTab } = await import("../../../app/admin/sections/logistica/correo-argentino/simulator-tab")
  const { formatCents } = await import("../../../app/admin/sections/logistica/correo-argentino/correo-sim-client")
  const authMock = mock.method(supabase.auth, "getSession", async () => ({ data: { session: { access_token: "test-token" } }, error: null }))

  // Cotizaciones controladas: cada solicitud queda pendiente hasta que el test la resuelve (en cualquier orden).
  const quotes: Array<{ body: QuoteBody; resolve: () => void }> = []
  const saves: Array<Record<string, unknown>> = []
  const state = { autoResolve: true, saveResponse: (): Response | Promise<Response> => Response.json({ simulation: {}, observationId: "obs-1", repeatOfObservationId: null, replayed: false }, { status: 201 }) }
  const requests: string[] = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost")
    const path = url.pathname.replace("/api/admin/logistics/correo-argentino-simulator", "")
    requests.push(`${init?.method ?? "GET"} ${path}`)
    if (path === "/catalog") return Response.json({ products: [LAMP] })
    if (path === "/quote") {
      const body = JSON.parse(String(init?.body)) as QuoteBody
      return new Promise<Response>((resolve) => {
        const entry = { body, resolve: () => resolve(Response.json(serverQuote(body))) }
        if (state.autoResolve) entry.resolve()
        else quotes.push(entry)
      })
    }
    if (path === "/simulations" && init?.method === "POST") {
      saves.push(JSON.parse(String(init.body)))
      return state.saveResponse()
    }
    return Response.json({ error: `inesperado ${path}` }, { status: 599 })
  }) as typeof fetch

  const overview = {
    settings: { mode: "simulation" as const, activeTariffVersionId: TARIFF, rowVersion: 2, updatedAt: "2026-12-21T00:00:00Z" },
    tariffs: [{ id: TARIFF, familyId: TARIFF, versionNumber: 1, name: "Tarifa de prueba", status: "published" as const, validFrom: "2026-01-01", validUntil: null, rowVersion: 2, updatedAt: "2026-12-01T00:00:00Z", publishedAt: "2026-12-01T00:00:00Z", zones: 4, geoRules: 3, rates: 5, errors: 0, warnings: 0, postalCodes: [], automatic: false }],
    simulationsCount: 0,
    observations: { count: 0, meanDeviationBp: null, meanAbsolutePercentErrorBp: null },
    warnings: [],
    today: "2026-12-21",
  }

  const document = dom.window.document
  const root = createRoot(document.getElementById("root")!)
  const settle = async (ms = 30) => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)) }) }
  const text = () => document.body.textContent ?? ""
  const byText = <T extends Element>(selector: string, value: string | RegExp) =>
    [...document.querySelectorAll<T>(selector)].find((node) => (typeof value === "string" ? node.textContent?.trim() === value : value.test(node.textContent ?? "")))
  const click = async (element: Element | undefined) => { assert.ok(element, "elemento"); await act(async () => { (element as HTMLElement).click() }); await settle() }
  const dialog = () => document.querySelector("[role=dialog]")
  const field = (label: string) => {
    const span = [...document.querySelectorAll<HTMLSpanElement>("label > span")].find((node) => node.textContent?.startsWith(label))
    const input = span?.parentElement?.querySelector("input")
    assert.ok(input, `campo ${label}`)
    return input
  }
  const type = async (label: string, value: string) => {
    const input = field(label)
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!
    await act(async () => { setter.call(input, value); input.dispatchEvent(new dom.window.Event("input", { bubbles: true })) })
    await settle()
  }
  const kind = () => document.querySelector("[data-scenario-kind]")?.getAttribute("data-scenario-kind")
  const waitQuote = async () => settle(450)
  const saved = { count: 0 }

  await act(async () => { root.render(<SimulatorTab overview={overview} onSaved={async () => { saved.count += 1 }} />) })
  await settle(350)
  const unmount = async () => {
    await act(async () => { root.unmount() })
    globalThis.fetch = originalFetch
    authMock.mock.restore()
    supabase.auth.stopAutoRefresh()
    await supabase.removeAllChannels()
    supabase.realtime.disconnect()
    const channel: unknown = Reflect.get(supabase.auth, "broadcastChannel")
    if (channel instanceof BroadcastChannel) channel.close()
    dom.window.close()
  }
  return { dom, document, quotes, saves, state, requests, saved, settle, text, byText, click, dialog, field, type, kind, waitQuote, formatCents, unmount }
}

test("simulador (H-01): modalidades sin datos residuales, confirmación, referencia, respuestas fuera de orden y guardado compatible", async () => {
  const tab = await mountSimulatorTab()
  const { document, quotes, saves, state, saved, settle, text, byText, click, dialog, field, type, kind, waitQuote, formatCents } = tab
  try {
    assert.equal(kind(), "empty")

    // Paquete físico medido.
    await click(byText("[role=radio]", "Manual"))
    await type("Código postal", "1193")
    await type("Largo", "30")
    await type("Ancho", "30")
    await type("Alto", "16")
    await type("Peso", "1800")
    await type("Valor declarado", "59000")
    await waitQuote()
    assert.equal(kind(), "physical_package")
    const measured = serverQuote({ destination: { provinceCode: "C", postalCode: "1193", locality: null }, service: "paqar_clasico", deliveryMode: "home", simulationMode: "manual", overrides: { lengthCm: 30, widthCm: 30, heightCm: 16, weightG: 1800, declaredValueCents: 5_900_000, parcels: 1 }, items: [] })
    assert.equal(measured.result.status, "quoted")
    assert.match(text(), new RegExp(formatCents(measured.result.price!.carrierCostCents).replace(/[.$]/g, "\\$&")))
    await type("Importe observado en MiCorreo", "11785")

    // Medido → catálogo: confirmación; Cancelar conserva todo.
    await click(byText("button", "Agregar"))
    assert.ok(dialog(), "agregar un producto descarta el paquete medido: se pide confirmación")
    assert.match(dialog()?.textContent ?? "", /paquete físico medido/)
    assert.match(dialog()?.textContent ?? "", /cotización observada/)
    await click(byText("[role=dialog] button", "Cancelar"))
    assert.equal(dialog(), null)
    assert.equal(kind(), "physical_package")
    assert.equal(field("Largo").value, "30")
    assert.equal(field("Importe observado en MiCorreo").value, "11785")

    // Confirmar: sin residuos; queda sólo lo compatible (destino) y la modalidad pasa a automática.
    await click(byText("button", "Agregar"))
    await click(byText("[role=dialog] button", "Descartar y continuar"))
    await waitQuote()
    assert.equal(kind(), "catalog")
    assert.equal(byText<HTMLButtonElement>("[role=radio]", "Automática")?.getAttribute("aria-checked"), "true")
    assert.equal(field("Código postal").value, "1193")
    assert.equal(field("Importe observado en MiCorreo").value, "")
    assert.equal(document.querySelector("input[value='30']"), null, "sin medidas manuales residuales")

    // Guardar: el servidor recibe sólo datos coherentes con la modalidad.
    await click(byText("button", "Guardar simulación"))
    assert.equal(saves.length, 1)
    const savedQuote = saves[0].quote as QuoteBody
    assert.equal(savedQuote.simulationMode, "automatic")
    assert.equal(savedQuote.overrides, null)
    assert.equal(savedQuote.items.length, 1)
    assert.equal(saves[0].observation, null)
    assert.equal(saved.count, 1)

    // Cambio de cantidad: contenido nuevo, cotización nueva (la anterior no se muestra como vigente).
    await click(document.querySelector("[aria-label='Sumar una unidad de Lámpara Ñandú']") ?? undefined)
    await waitQuote()
    assert.equal(document.querySelector("[aria-label='Cantidad de Lámpara Ñandú']")?.textContent, "2")

    // Caso de referencia desde catálogo: reemplazo completo (con confirmación) y sin acumulación.
    await click(byText("button", /Cargar caso Rosario/))
    assert.ok(dialog())
    await click(byText("[role=dialog] button", "Descartar y continuar"))
    await waitQuote()
    assert.equal(kind(), "physical_package")
    assert.equal(document.querySelector("[aria-label='Cantidad de Lámpara Ñandú']"), null, "sin productos acumulados")
    assert.equal(field("Largo").value, "30")
    assert.equal(field("Peso").value, "1800")
    assert.equal(field("Importe observado en MiCorreo").value, "11785")
    // Repetido: sin diálogo ni cambios.
    await click(byText("button", /Cargar caso Rosario/))
    assert.equal(dialog(), null)
    assert.equal(field("Importe observado en MiCorreo").value, "11785")

    // Cotización observada de otro escenario: no se compara ni se guarda hasta confirmarla.
    await type("Código postal", "1194")
    await waitQuote()
    assert.match(text(), /se cargó para otro escenario/)
    assert.equal(byText<HTMLButtonElement>("button", /Guardar simulación/)?.disabled, true)
    await click(byText("button", "Corresponde a este escenario"))
    assert.doesNotMatch(text(), /se cargó para otro escenario/)
    await type("Código postal", "1193")
    await click(byText("button", "Corresponde a este escenario"))

    // Posible duplicado (409): advertencia; registrar como repetición confirmada usa otra clave y confirmRepeat.
    state.saveResponse = () => Response.json({ code: "OBSERVATION_POSSIBLE_DUPLICATE", error: "Ya hay una cotización observada equivalente del 21/12/2026.", duplicate: null }, { status: 409 })
    await waitQuote()
    await click(byText("button", "Guardar simulación y observación"))
    assert.ok(document.querySelector("[data-duplicate-warning]"), "advertencia de posible duplicado")
    const firstKey = saves.at(-1)?.idempotencyKey as string
    state.saveResponse = () => Response.json({ simulation: {}, observationId: "obs-2", repeatOfObservationId: "obs-1", replayed: false }, { status: 201 })
    await click(byText("button", "Registrar como repetición confirmada"))
    const confirmed = saves.at(-1) as { idempotencyKey: string; observation: { confirmRepeat: boolean } }
    assert.equal(confirmed.observation.confirmRepeat, true)
    // F-03: la confirmación usa una clave propia, ligada al contexto exacto del 409.
    assert.notEqual(confirmed.idempotencyKey, firstKey)
    assert.match(confirmed.idempotencyKey, /^sim-/)
    assert.equal(document.querySelector("[data-duplicate-warning]"), null)
    assert.match(text(), /repetición confirmada/)

    // Respuestas fuera de orden: la respuesta tardía de una solicitud anterior no pisa la última.
    state.autoResolve = false
    await type("Peso", "8000")
    await waitQuote()
    await type("Peso", "1800")
    await waitQuote()
    assert.equal(quotes.length, 2)
    assert.equal(quotes[0].body.overrides?.weightG, 8000)
    assert.equal(quotes[1].body.overrides?.weightG, 1800)
    const heavy = serverQuote(quotes[0].body)
    const light = serverQuote(quotes[1].body)
    assert.notEqual(heavy.result.price?.carrierCostCents, light.result.price?.carrierCostCents, "los dos importes son distinguibles")
    await act(async () => { quotes[1].resolve() })
    await settle(50)
    await act(async () => { quotes[0].resolve() })
    await settle(50)
    const resultText = document.querySelector("[aria-live=polite]")?.textContent ?? text()
    assert.match(resultText, new RegExp(formatCents(light.result.price!.carrierCostCents).replace(/[.$]/g, "\\$&")))
    assert.doesNotMatch(resultText, new RegExp(formatCents(heavy.result.price!.carrierCostCents).replace(/[.$]/g, "\\$&")), "la respuesta tardía se descartó")
    state.autoResolve = true

    // Nueva simulación: confirma y deja todo en blanco.
    await click(byText("button", "Nueva simulación"))
    assert.ok(dialog())
    await click(byText("[role=dialog] button", "Descartar y continuar"))
    assert.equal(kind(), "empty")
    assert.equal(field("Código postal").value, "")
    assert.equal(field("Importe observado en MiCorreo").value, "")
    assert.equal(byText<HTMLButtonElement>("[role=radio]", "Automática")?.getAttribute("aria-checked"), "true")
    // Sin datos: no vuelve a preguntar.
    await click(byText("button", "Nueva simulación"))
    assert.equal(dialog(), null)
  } finally {
    await tab.unmount()
  }
})

const POLICY_FIELDS: Array<[label: string, value: string]> = [
  ["Bonificación fija", "1500"],
  ["Bonificación (", "15"],
  ["Tope de bonificación", "3000"],
  ["Umbral envío gratis", "50000"],
  ["Margen de seguridad", "8"],
  ["Mínimo a cobrar", "900"],
  ["Máx. del margen", "40"],
  ["Comisiones conocidas", "700"],
  ["Costo de embalaje", "350"],
  ["Descuentos aplicados", "200"],
]

test("simulador (F-01): el caso Rosario → CABA arranca limpio — sin política experimental, resultados ni datos anteriores", async () => {
  const tab = await mountSimulatorTab()
  const { quotes, state, requests, text, byText, click, dialog, field, type, waitQuote, settle } = tab
  // Registra el último cuerpo de /quote (se resuelva solo o no).
  const seen: { body: QuoteBody | null } = { body: null }
  const lastQuote = (): QuoteBody => {
    assert.ok(seen.body, "se envió una cotización")
    return seen.body
  }
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).endsWith("/quote")) seen.body = JSON.parse(String(init?.body)) as QuoteBody
    return originalFetch(input, init)
  }) as typeof fetch
  const loadReference = async (confirm: "confirm" | "cancel" | "none") => {
    await click(byText("button", /Cargar caso Rosario/))
    if (confirm === "none") { assert.equal(dialog(), null, "sin datos a perder no pregunta"); return }
    assert.ok(dialog(), "hay datos del administrador: se confirma")
    await click(byText("[role=dialog] button", confirm === "confirm" ? "Descartar y continuar" : "Cancelar"))
  }
  const policyValues = () => POLICY_FIELDS.map(([label]) => field(label).value)
  try {
    // Sesión limpia: referencia de base.
    await loadReference("none")
    await waitQuote()
    const clean = structuredClone(lastQuote())
    assert.equal(clean.tariffId, TARIFF)
    assert.equal(clean.simulationMode, "manual")
    assert.deepEqual(clean.policy, { fixedBonusCents: 0, percentBonusBp: 0, maxBonusCents: null, freeShippingThresholdCents: null, safetyMarginBp: 0, minCustomerChargeCents: 0, maxProfitShareBp: null, knownCommissionsCents: null, packagingCostCents: null, discountsCents: 0 })
    const cleanResult = document.querySelector("[aria-live=polite]")?.textContent

    // Cada parámetro experimental por separado (bonificación fija, %, tope, gratuidad, rentabilidad, …).
    for (const [label, value] of POLICY_FIELDS) {
      await type(label, value)
      await waitQuote()
      assert.notDeepEqual(lastQuote().policy, clean.policy, `${label} cambia la política enviada`)
      await loadReference("confirm")
      await waitQuote()
      assert.equal(dialog(), null)
      assert.deepEqual(policyValues(), POLICY_FIELDS.map(() => ""), `${label}: todos los parámetros vuelven a vacío`)
      assert.deepEqual(lastQuote(), clean, `${label}: misma solicitud que una sesión limpia`)
      assert.equal(document.querySelector("[aria-live=polite]")?.textContent, cleanResult, `${label}: mismo resultado que una sesión limpia`)
    }

    // Todos a la vez + cancelar: el diálogo lo avisa y Cancelar conserva TODO.
    for (const [label, value] of POLICY_FIELDS) await type(label, value)
    await waitQuote()
    const withPolicy = structuredClone(lastQuote())
    await click(byText("button", /Cargar caso Rosario/))
    assert.match(dialog()?.textContent ?? "", /política comercial experimental/)
    await click(byText("[role=dialog] button", "Cancelar"))
    assert.deepEqual(policyValues(), POLICY_FIELDS.map(([, value]) => value), "cancelar conserva la política")
    await waitQuote()
    assert.deepEqual(lastQuote(), withPolicy, "cancelar no cambia la solicitud")

    // Después de una simulación manual con política: la referencia descarta medidas, observación y política.
    await type("Peso", "8000")
    await type("Código postal", "5500")
    await type("Importe observado en MiCorreo", "99999")
    await waitQuote()
    // Resultado anterior visible; al cargar la referencia no debe mostrarse mientras se calcula la nueva.
    state.autoResolve = false
    await loadReference("confirm")
    await settle(450)
    assert.equal(quotes.length, 1, "nueva cotización pendiente")
    assert.match(document.querySelector("[aria-live=polite]")?.textContent ?? "", /Calculando/, "sin resultado anterior mientras se calcula")
    assert.equal(field("Importe observado en MiCorreo").value, "11785")
    assert.equal(field("Peso").value, "1800")
    assert.equal(field("Código postal").value, "1193")
    assert.deepEqual(policyValues(), POLICY_FIELDS.map(() => ""))
    assert.deepEqual(quotes[0].body, clean, "solicitud idéntica a la de una sesión limpia")
    await (async () => { quotes[0].resolve() })()
    state.autoResolve = true
    await settle(50)
    assert.equal(document.querySelector("[aria-live=polite]")?.textContent, cleanResult)

    // Cargarlo repetidamente: sin diálogo ni cambios.
    await loadReference("none")
    await loadReference("none")
    await waitQuote()
    assert.deepEqual(lastQuote(), clean)

    // El tarifario seleccionado se conserva y nunca se escribió nada del tarifario ni de políticas reales.
    assert.equal(lastQuote().tariffId, TARIFF)
    assert.deepEqual(requests.filter((request) => !/^(GET \/catalog|POST \/quote)$/.test(request)), [], "sólo cotizaciones y catálogo: ninguna escritura")
    assert.doesNotMatch(text(), /error/i)
  } finally {
    globalThis.fetch = originalFetch
    await tab.unmount()
  }
})

test("simulador (F-03): el aviso de posible duplicado vale sólo para el contexto exacto del 409; mensajes según el servidor", async () => {
  const tab = await mountSimulatorTab()
  const { saves, state, text, byText, click, field, type, waitQuote, settle } = tab
  const warning = () => document.querySelector("[data-duplicate-warning]")
  const message = () => document.querySelector("[data-save-message]")?.textContent ?? ""
  const saveButton = () => byText<HTMLButtonElement>("button", "Guardar simulación y observación")
  const duplicate409 = () => Response.json({ code: "OBSERVATION_POSSIBLE_DUPLICATE", error: "Ya hay una cotización observada equivalente del 21/12/2026.", duplicate: { observedOn: "2026-12-21" } }, { status: 409 })
  const created = (repeatOfObservationId: string | null, replayed = false) => () => Response.json({ simulation: {}, observationId: "obs-x", repeatOfObservationId, replayed }, { status: replayed ? 200 : 201 })
  const receive409 = async () => {
    state.saveResponse = duplicate409
    await click(saveButton())
    assert.ok(warning(), "aviso de posible duplicado")
  }
  try {
    await click(byText("button", /Cargar caso Rosario/))
    await waitQuote()

    // 409 y luego cambiar importe / fecha / fuente: el aviso desaparece y vuelve la acción normal.
    for (const [label, changed] of [["Importe observado en MiCorreo", "11786"], ["Fecha de la cotización", "2026-12-20"], ["Fuente", "Cotizador MiCorreo — otra consulta"]] as const) {
      await receive409()
      const original = field(label).value
      await type(label, changed)
      assert.equal(warning(), null, `${label}: el aviso no sigue vigente`)
      assert.equal(byText("button", "Registrar como repetición confirmada"), undefined)
      assert.ok(saveButton(), "acción normal de registro")
      await type(label, original)
    }

    // 409 y cambiar de simulación (destino o servicio): el aviso desaparece.
    await receive409()
    await type("Código postal", "1194")
    await waitQuote()
    assert.equal(warning(), null)
    await type("Código postal", "1193")
    await waitQuote()

    // Registrar una observación NUEVA tras el aviso (otro importe): sin confirmRepeat; mensaje según el servidor.
    await receive409()
    await type("Importe observado en MiCorreo", "11900")
    state.saveResponse = created(null)
    await click(saveButton())
    const fresh = saves.at(-1) as { idempotencyKey: string; observation: { confirmRepeat: boolean; observedAmountCents: number } }
    assert.equal(fresh.observation.confirmRepeat, false)
    assert.equal(fresh.observation.observedAmountCents, 1_190_000)
    assert.match(message(), /cotización observada nueva/)
    assert.doesNotMatch(message(), /repetición/)

    // Repetición legítima confirmada: el servidor la vincula → mensaje de repetición.
    await type("Importe observado en MiCorreo", "11785")
    await receive409()
    const plainKey = (saves.at(-1) as { idempotencyKey: string }).idempotencyKey
    state.saveResponse = created("obs-original")
    await click(byText("button", "Registrar como repetición confirmada"))
    const confirmed = saves.at(-1) as { idempotencyKey: string; observation: { confirmRepeat: boolean } }
    assert.equal(confirmed.observation.confirmRepeat, true)
    assert.notEqual(confirmed.idempotencyKey, plainKey)
    assert.match(message(), /repetición confirmada/)

    // El mensaje depende de la respuesta real: confirmRepeat enviado pero el servidor la guardó como nueva.
    await type("Importe observado en MiCorreo", "11786")
    await receive409()
    const keyOf409 = (saves.at(-1) as { idempotencyKey: string }).idempotencyKey
    state.saveResponse = created(null)
    await click(byText("button", "Registrar como repetición confirmada"))
    assert.match(message(), /cotización observada nueva/)
    assert.doesNotMatch(message(), /repetición/)
    // Solicitud ya procesada (mismo contexto, misma clave): el servidor responde replayed.
    state.saveResponse = created(null, true)
    await click(saveButton())
    assert.match(message(), /ya se había procesado/)
    // Reintento del mismo contexto: reutiliza la clave del primer envío (idempotencia, caso A).
    assert.equal((saves.at(-1) as { idempotencyKey: string }).idempotencyKey, keyOf409)

    // Respuestas tardías: un 409 o un éxito que llega después de cambiar los datos no se muestra.
    await type("Importe observado en MiCorreo", "12000")
    let release: (response: Response) => void = () => undefined
    state.saveResponse = () => new Promise<Response>((resolve) => { release = resolve })
    await click(saveButton())
    await type("Importe observado en MiCorreo", "12001")
    await (async () => { release(duplicate409()) })()
    await settle(50)
    assert.equal(warning(), null, "409 tardío de otro contexto: no se muestra")
    await click(saveButton())
    await type("Importe observado en MiCorreo", "12002")
    await (async () => { release(created(null)()) })()
    await settle(50)
    assert.equal(message(), "", "éxito tardío de otro contexto: no se anuncia sobre los datos actuales")
    assert.doesNotMatch(text(), /Posible duplicado/)
  } finally {
    await tab.unmount()
  }
})
