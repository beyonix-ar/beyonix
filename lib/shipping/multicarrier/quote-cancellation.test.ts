import assert from "node:assert/strict"
import test, { beforeEach, type TestContext } from "node:test"

import { quoteAndreaniCheckout, resetAndreaniCheckoutQuoteStateForTests } from "../../andreani/checkout-quote.ts"
import { resetNominatimGeocodeCacheForTests } from "../../geocoding/nominatim.ts"
import { resetAndreaniRuntimeStateForTests } from "../../andreani/client.ts"
import { resetCorreoArgentinoCheckoutQuoteStateForTests, quoteCorreoArgentinoCheckout } from "../../correo-argentino/checkout-quote.ts"
import { resetCorreoArgentinoTokenCache, createCorreoArgentinoClient, type CorreoArgentinoTransport } from "../../correo-argentino/client.ts"
import { BEYONIX_LAB_ATTESTATION } from "../carrier-availability.ts"
import { parseCarrierRules } from "./modalities.ts"
import { parseLocalSchedule } from "../local-delivery-schedule.ts"
import { quoteAllCarriers, withTimeout } from "./central-quote.ts"
import { previewCheckout } from "./preview-server.ts"
import { DEFAULT_CARRIER_RULES } from "./modalities.ts"
import { DEFAULT_LOCAL_SCHEDULE } from "../local-delivery-schedule.ts"

// Cotizador central real contra una red simulada (PostgREST + Andreani): se
// observa cada solicitud HTTP, si quedó cancelada y cuántas lecturas se hacen.

Object.assign(process.env, {
  NEXT_PUBLIC_SUPABASE_URL: "https://local-test.invalid", SUPABASE_SERVICE_ROLE_KEY: "clave-ficticia-de-prueba-con-mas-de-32-caracteres", BEYONIX_MULTICARRIER_ENABLED: "true",
  ANDREANI_ENV: "QA", ANDREANI_QA_API_URL: "https://apisqa.andreani.com", ANDREANI_QA_USERNAME: "usuario-prueba", ANDREANI_QA_PASSWORD: "clave-prueba",
  ANDREANI_QA_CLIENT: "CLIENTE-QA", ANDREANI_QA_HOME_CONTRACT: "CONTRATO-DOM", ANDREANI_QA_BRANCH_CONTRACT: "CONTRATO-SUC", ANDREANI_QA_ORIGIN_BRANCH: "RAC",
})

interface Call { target: string; aborted: boolean; settled: boolean }
interface Network { calls: Call[]; hang: (target: string) => boolean; price: number; markup: number; count: (part: string) => number }

const money = (total: number) => ({ distribucion: String(total), seguroDistribucion: "0", total: String(total) })
const SITE: Record<string, unknown> = {
  shipping: { defaultShippingCost: 0, freeShippingMinAmount: 15_000, shippingBonusMax: 3000, freeShippingMode: "full", logisticsBaseSubsidy: 0 },
  andreani_commercial: { enabled: true },
  local_delivery: { enabled: true, customerPrice: 2500, internalDeliveryCost: 2000, freeThreshold: 50_000, postalCodes: ["2000"], returnReservationDays: 3 },
}

function respond(url: URL, network: Network): Response {
  if (url.host === "apisqa.andreani.com") {
    if (url.pathname === "/login") return new Response("{}", { headers: { "x-authorization-token": "token-prueba" } })
    if (url.pathname === "/v1/localidades") return Response.json([{ idDeProvLocalidad: 1, localidad: "ROSARIO", provincia: "SANTA FE", codigosPostales: ["2000"] }])
    if (url.pathname === "/v2/sucursales") return Response.json([{ id: 10, codigo: "ROS", numero: "1", descripcion: "ROSARIO", canal: "B2C", direccion: { calle: "Mitre", numero: "1", provincia: "Santa Fe", localidad: "Rosario", region: "Litoral", pais: "Argentina", codigoPostal: "2000" } }])
    return Response.json({ pesoAforado: chargeableGrams, tarifaSinIva: money(8000), tarifaConIva: money(9680) })
  }
  if (url.host !== "local-test.invalid") return Response.json([])
  const table = url.pathname.split("/").pop()
  if (table === "productos") return Response.json([{ id: 10, nombre: "Producto", sku: "P-10", precio: network.price, peso_empaquetado_kg: 1, alto_paquete_cm: 10, ancho_paquete_cm: 20, largo_paquete_cm: 30 }])
  if (table === "storefront_logistics_config") return Response.json([{ document: {}, row_version: 1 }])
  if (table === "site_settings") {
    const key = url.searchParams.get("key") ?? ""
    const rows = Object.entries({ ...SITE, shipping_quote: { logisticsMarkupPercent: network.markup } }).filter(([name]) => key === `eq.${name}` || (key.startsWith("in.") && key.includes(name)))
    return Response.json(rows.map(([name, value]) => ({ key: name, value, updated_at: "2026-12-23T12:00:00+00:00" })))
  }
  return Response.json([], { status: url.pathname.endsWith("andreani_quote_snapshots") ? 201 : 200 })
}

/** Peso aforado que informa Andreani, en gramos (como la respuesta real). */
let chargeableGrams = "2100.00"

function simulate(t: TestContext): Network {
  const network: Network = { calls: [], hang: () => false, price: 20_000, markup: 10, count: (part) => network.calls.filter((call) => call.target.includes(part)).length }
  t.mock.method(console, "info", () => {})
  t.mock.method(console, "warn", () => {})
  t.mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    const call: Call = { target: `${init?.method ?? "GET"} ${url.host}${url.pathname}?${url.searchParams.get("key") ?? ""}`, aborted: false, settled: false }
    network.calls.push(call)
    return new Promise<Response>((resolve, reject) => {
      const cancel = () => { if (!call.settled) { call.aborted = true; reject(init!.signal!.reason) } }
      if (init?.signal?.aborted) return cancel()
      init?.signal?.addEventListener("abort", cancel)
      if (network.hang(call.target)) return
      setImmediate(() => { if (!call.aborted) { call.settled = true; resolve(respond(url, network)) } })
    })
  })
  return network
}

const unhandled: unknown[] = []
process.on("unhandledRejection", (reason) => unhandled.push(reason))
const tick = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (ready: () => boolean) => { for (let n = 0; n < 200 && !ready(); n++) await tick(5); assert.ok(ready(), "no llegó al estado esperado") }

beforeEach(() => {
  resetAndreaniCheckoutQuoteStateForTests()
  resetAndreaniRuntimeStateForTests()
  resetNominatimGeocodeCacheForTests()
  resetCorreoArgentinoCheckoutQuoteStateForTests()
  resetCorreoArgentinoTokenCache()
})

const payload = { cpDestino: "2000", localidad: "Rosario", provincia: "Santa Fe", items: [{ productId: 10, quantity: 1, variantId: null, conditionedStockId: null }] } as never
const andreani = (options: { timeoutMs?: number; signal?: AbortSignal } = {}) => quoteAllCarriers(payload, { timeoutMs: options.timeoutMs }, ["andreani"], options.signal)
const pending = (network: Network) => network.calls.filter((call) => !call.settled && !call.aborted)

for (const [name, target] of [["la tarifa", "/v1/tarifas"], ["la autenticación", "/login"], ["las sucursales", "/v2/sucursales"], ["el catálogo de localidades", "/v1/localidades"], ["los productos en la base", "/productos"], ["la configuración en la base", "site_settings"]] as const) {
  test(`tiempo agotado durante ${name}: la solicitud se cancela y no queda nada en curso`, async (t) => {
    const network = simulate(t)
    network.hang = (call) => call.includes(target)
    assert.equal((await andreani({ timeoutMs: 700 })).andreani.status, "timeout")
    await tick()
    const stuck = network.calls.filter((call) => call.target.includes(target))
    assert.ok(stuck.length > 0 && stuck.every((call) => call.aborted), JSON.stringify(stuck))
    assert.deepEqual(pending(network), [])
    const total = network.calls.length
    await tick(60)
    assert.equal(network.calls.length, total, "no empieza ni reintenta nada después")
    // Con las sucursales colgadas la tarifa a domicilio sí llegó: ese registro es real.
    if (target !== "/v2/sucursales") assert.equal(network.count("andreani_quote_snapshots"), 0, "no registra una cotización cancelada")
    network.hang = () => false
    assert.equal((await andreani()).andreani.status, "quoted", "la siguiente consulta empieza limpia")
    assert.deepEqual(unhandled, [])
  })
}

test("el navegador cambia destino o carrito: se cancela lo que estaba en curso y no se responde", async (t) => {
  const network = simulate(t)
  network.hang = (call) => call.includes("/v1/tarifas")
  const request = new AbortController()
  const quoting = andreani({ signal: request.signal })
  await until(() => network.count("/v1/tarifas") === 2)
  request.abort()
  await assert.rejects(quoting, { name: "AbortError" })
  await tick()
  assert.deepEqual(pending(network), [])
  assert.equal(network.calls.filter((call) => call.target.includes("/v1/tarifas")).every((call) => call.aborted), true)
  const already = network.calls.length
  await assert.rejects(andreani({ signal: request.signal }), { name: "AbortError" })
  assert.equal(network.calls.length, already, "una solicitud ya cancelada no consulta nada")
  assert.deepEqual(unhandled, [])
})

test("cotización compartida: que se vaya un comprador no afecta al otro; si se van todos, se cancela", async (t) => {
  const network = simulate(t)
  network.hang = (call) => call.includes("/v1/tarifas")
  const [first, second, third] = [new AbortController(), new AbortController(), new AbortController()]
  const a = andreani({ signal: first.signal }), b = andreani({ signal: second.signal })
  await until(() => network.count("/v1/tarifas") === 2)
  await tick()
  assert.equal(network.count("/v1/tarifas"), 2, "domicilio y sucursal una sola vez para los dos")
  first.abort()
  await assert.rejects(a, { name: "AbortError" })
  assert.equal(network.calls.some((call) => call.aborted), false, "el otro comprador todavía la necesita")
  const c = andreani({ signal: third.signal })
  await tick(30)
  assert.equal(network.count("/v1/tarifas"), 2, "un comprador nuevo se suma a la misma consulta")
  second.abort()
  third.abort()
  await Promise.all([assert.rejects(b), assert.rejects(c)])
  assert.equal(network.calls.filter((call) => call.target.includes("/v1/tarifas")).every((call) => call.aborted), true)
  assert.deepEqual(unhandled, [])
})

test("el checkout anterior no participa de la cancelación: su cotización termina aunque se vaya otro", async (t) => {
  const network = simulate(t)
  let release = false
  network.hang = (call) => call.includes("/v2/sucursales") && !release
  const request = new AbortController()
  const central = andreani({ signal: request.signal })
  await until(() => network.count("/v2/sucursales") === 1)
  release = true
  const legacy = quoteAndreaniCheckout(payload)
  await tick(30)
  request.abort()
  await assert.rejects(central)
  assert.equal(network.calls.find((call) => call.target.includes("/v2/sucursales"))?.aborted, false, "el catálogo lo espera el checkout anterior")
  void legacy.catch(() => {})
})

test("vista previa y ventas no comparten consultas: cancelar una no toca la otra", async (t) => {
  const network = simulate(t)
  network.hang = (call) => call.includes("/v1/tarifas")
  const preview = new AbortController()
  const { createAdminClient } = await import("../../supabase/admin.ts")
  const previewing = previewCheckout(createAdminClient() as never, "admin", {
    mode: "experimental",
    items: [{ productId: 10, variantId: null, quantity: 1 }], destination: { provincia: "Santa Fe", localidad: "Rosario", cpDestino: "2000" },
    carriers: { andreani: true, beyonix: false, correo_argentino: false }, now: "2026-12-23T12:00", accreditedAt: null, payment: "mercadopago",
    rules: parseCarrierRules(DEFAULT_CARRIER_RULES), schedule: parseLocalSchedule(DEFAULT_LOCAL_SCHEDULE),
  }, preview.signal)
  const sale = new AbortController()
  const selling = andreani({ signal: sale.signal })
  await until(() => network.count("/v1/tarifas") === 4)
  preview.abort()
  await assert.rejects(previewing)
  const rates = () => network.calls.filter((call) => call.target.includes("/v1/tarifas"))
  await until(() => pending(network).length === 2)
  assert.equal(rates().filter((call) => call.aborted).length, 2, "sólo se cancela lo de la vista previa")
  sale.abort()
  await assert.rejects(selling)
})

test("lecturas: productos y configuración se leen una sola vez, con los mismos importes que el checkout anterior", async (t) => {
  const network = simulate(t)
  const central = await andreani()
  const reads = network.calls.filter((call) => call.target.startsWith("GET local-test.invalid")).map((call) => call.target.replace("GET local-test.invalid/rest/v1/", "").slice(0, 60)).sort()
  t.diagnostic(`lecturas de base por cotización central: ${reads.length} -> ${reads.join(" | ")}`)
  assert.equal(network.count("/productos"), 1)
  assert.equal(network.count("GET local-test.invalid/rest/v1/site_settings"), 2, "configuración general y recargo")
  assert.equal(network.count("storefront_logistics_config"), 1)
  assert.equal(network.count("POST local-test.invalid/rest/v1/andreani_quote_snapshots"), 2, "el registro de tarifas se conserva")

  resetAndreaniCheckoutQuoteStateForTests()
  const legacy = await quoteAndreaniCheckout(payload)
  assert.deepEqual(central.andreani.options.map(({ type, price, costCharged }) => ({ type, price, costCharged })), legacy.map(({ type, price, costCharged }) => ({ type, price, costCharged })))
  // 9680 + 10% = 10648 → $10.650; bonificación de $3000 desde $15.000.
  assert.deepEqual(central.andreani.options.map((option) => [option.type, option.price, option.costCharged]), [["domicilio", 10_650, 7650], ["sucursal", 10_650, 7650]])
})

test("el contexto dura una solicitud: un precio o un recargo nuevos se usan en la siguiente", async (t) => {
  const network = simulate(t)
  assert.equal((await andreani()).andreani.options[0]?.costCharged, 7650)
  network.price = 10_000
  assert.equal((await andreani()).andreani.options[0]?.costCharged, 10_650, "por debajo del mínimo ya no hay bonificación")
  network.markup = 20
  assert.equal((await andreani()).andreani.options[0]?.price, 11_620)
})

test("withTimeout: sin temporizadores pendientes y sin rechazos tardíos", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  let seen: AbortSignal | undefined
  assert.equal(await withTimeout(async (signal) => { seen = signal; return 1 }, 50), 1)
  t.mock.timers.tick(100)
  assert.equal(seen?.aborted, false, "el temporizador se limpió al terminar")
  t.mock.timers.reset()
  await assert.rejects(withTimeout((signal) => new Promise((_, reject) => signal.addEventListener("abort", () => setTimeout(() => reject(new Error("tardío")), 5))), 10), /CARRIER_TIMEOUT/)
  await tick()
  assert.deepEqual(unhandled, [])
})

const CORREO_ENV = {
  NODE_ENV: "test", CORREO_ARGENTINO_ENV: "TEST", CORREO_ARGENTINO_TEST_USER: "u", CORREO_ARGENTINO_TEST_PASSWORD: "p", CORREO_ARGENTINO_TEST_CUSTOMER_ID: "0001", CORREO_ARGENTINO_TEST_ORIGIN_POSTAL_CODE: "2000",
} as unknown as NodeJS.ProcessEnv

test("vista previa de Andreani: el desglose usa sólo lo que informa y coincide con el precio de venta", async (t) => {
  simulate(t)
  const { createAdminClient } = await import("../../supabase/admin.ts")
  const data = await previewCheckout(createAdminClient() as never, "admin", {
    mode: "experimental",
    items: [{ productId: 10, variantId: null, quantity: 1 }], destination: { provincia: "Santa Fe", localidad: "Rosario", cpDestino: "2000" },
    carriers: { andreani: true, beyonix: false, correo_argentino: false }, now: "2026-12-23T12:00", accreditedAt: null, payment: "mercadopago",
    rules: parseCarrierRules(DEFAULT_CARRIER_RULES), schedule: parseLocalSchedule(DEFAULT_LOCAL_SCHEDULE),
  })
  const sold = await andreani({})
  for (const type of ["domicilio", "sucursal"] as const) {
    const breakdown = data.breakdowns[`andreani:${type}`]
    // 9.680 + 10 % = 10.648 → 10.650; menos 3.000 de bonificación.
    assert.deepEqual(breakdown.price, { baseAmount: 9680, markupPercent: 10, markupAmount: 968, roundingAmount: 2, logisticsAmount: 10_650, bonusAmount: 3000, bonusKind: "purchase", finalAmount: 7650 })
    assert.deepEqual(breakdown.parcels, [{ dims: [30, 20, 10], realWeightG: 1000, volumetricWeightG: null, billableWeightG: 2100 }])
    assert.deepEqual([breakdown.zone, breakdown.weightRange, breakdown.evidence], [null, null, null], "lo que Andreani no informa no se inventa")
    assert.equal(data.options.find((option) => option.key === `andreani:${type}`)!.finalPrice, 7650)
  }
  // La respuesta pública no lleva nada del cálculo interno.
  assert.doesNotMatch(JSON.stringify(sold), /markup|providerAmount|breakdown|9680|chargeable/i)
})

test("vista previa de Andreani: un peso facturable menor que el físico no se muestra", async (t) => {
  simulate(t)
  const previous = chargeableGrams
  chargeableGrams = "1"
  t.after(() => { chargeableGrams = previous })
  const { createAdminClient } = await import("../../supabase/admin.ts")
  const data = await previewCheckout(createAdminClient() as never, "admin", {
    mode: "experimental",
    items: [{ productId: 10, variantId: null, quantity: 2 }], destination: { provincia: "Santa Fe", localidad: "Rosario", cpDestino: "2000" },
    carriers: { andreani: true, beyonix: false, correo_argentino: false }, now: "2026-12-23T12:00", accreditedAt: null, payment: "mercadopago",
    rules: parseCarrierRules(DEFAULT_CARRIER_RULES), schedule: parseLocalSchedule(DEFAULT_LOCAL_SCHEDULE),
  })
  assert.ok(data.breakdowns["andreani:domicilio"].parcels.every((parcel) => parcel.billableWeightG === null))
})

test("Correo Argentino: la cancelación llega al transporte y no se reintenta", async () => {
  const sent: Array<{ path: string; signal?: AbortSignal }> = []
  const transport: CorreoArgentinoTransport = (request) => new Promise((_, reject) => {
    sent.push({ path: new URL(request.url).pathname, signal: request.signal })
    request.signal?.addEventListener("abort", () => reject(request.signal!.reason))
  })
  const request = new AbortController()
  const client = createCorreoArgentinoClient({ env: CORREO_ENV, transport, signal: request.signal, retryBaseDelayMs: 1 })
  const agencies = client.getAgencies({ provinceCode: "S" })
  await tick()
  request.abort()
  await assert.rejects(agencies, { name: "AbortError" })
  await tick(30)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].signal?.aborted, true)
  assert.deepEqual(unhandled, [])
})

test("Correo Argentino: la tarifa compartida sólo se cancela cuando nadie la espera", async () => {
  const signals: AbortSignal[] = []
  const wait = (_: unknown, signal?: AbortSignal) => new Promise<never>((_resolve, reject) => { signals.push(signal!); signal!.addEventListener("abort", () => reject(signal!.reason)) })
  const quote = (signal: AbortSignal) => quoteCorreoArgentinoCheckout(payload, {
    env: { ...CORREO_ENV, CORREO_ARGENTINO_ALLOW_TEST_CHECKOUT: "true", NEXT_PUBLIC_SITE_URL: "https://beyonix.lab.invalid", NEXT_PUBLIC_SUPABASE_URL: "https://127.0.0.1:54321" },
    readLabAttestation: () => BEYONIX_LAB_ATTESTATION, getCarrierSettings: async () => ({ primaryCarrier: "andreani", correoArgentino: { enabled: true } }),
    getShippingQuoteSettings: async () => ({ logisticsMarkupPercent: 0 }), getShippingSettings: async () => ({}), quoteRates: wait, getAgencies: wait, signal,
    loadItems: async () => [{ product: { id: 10, nombre: "Producto", precio: 20_000, peso_empaquetado_kg: 1, alto_paquete_cm: 10, ancho_paquete_cm: 20, largo_paquete_cm: 30 }, variant: null, quantity: 1, discountPercent: 0 }],
  })
  const [first, second] = [new AbortController(), new AbortController()]
  const a = quote(first.signal), b = quote(second.signal)
  await until(() => signals.length === 2)
  first.abort()
  await assert.rejects(a, { name: "AbortError" })
  assert.deepEqual(signals.map((signal) => signal.aborted), [false, false])
  second.abort()
  await assert.rejects(b, { name: "AbortError" })
  assert.deepEqual(signals.map((signal) => signal.aborted), [true, true])
  assert.deepEqual(unhandled, [])
})
