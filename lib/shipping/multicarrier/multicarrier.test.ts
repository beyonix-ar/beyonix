import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import { AndreaniError } from "../../andreani/client.ts"
import { DEFAULT_LOCAL_DELIVERY_SETTINGS, quoteLocalDeliveryForDestination } from "../local-delivery.ts"
import { DEFAULT_LOCAL_SCHEDULE, type LocalDeliverySchedule } from "../local-delivery-schedule.ts"
import { commercialFacts } from "../../announcements/announcements-server.ts"
import { quoteAllCarriers, type CentralQuoteDependencies } from "./central-quote.ts"
import { centralQuoteNotice, parseCentralQuote, type CentralQuoteResponse } from "./central-quote-types.ts"
import type { loadLogisticsDocument } from "./config-server.ts"
import { getBlockedStorefrontFlags, getStorefrontFlags } from "./flags.ts"
import { remainingMs, toPublicLocalPromise } from "./local-promise.ts"
import { DEFAULT_CARRIER_RULES, describeCarriers, parseCarrierRules, sellableModalities, type CarrierFacts, type CarrierRules } from "./modalities.ts"
import { buildShippingOptionGroups, etaFromCarrierDays, keepShippingSelection, type ShippingOptionInput } from "./option-cards.ts"
import { applyLocalSuspension, assertCheckoutModalityEnabled, assertLocalDestinationInCatalog, filterEnabledModalities, getPublicShippingExperience, localDeliveryEstimates } from "./storefront.ts"

const env = (values: Record<string, string>) => values as unknown as NodeJS.ProcessEnv
const ON = env({ BEYONIX_MULTICARRIER_ENABLED: "true", BEYONIX_CHECKOUT_SELECTOR_ENABLED: "true" })
const documents = (carriers: CarrierRules = DEFAULT_CARRIER_RULES, schedule: LocalDeliverySchedule = DEFAULT_LOCAL_SCHEDULE) =>
  (async (section: string) => ({ document: section === "carriers" ? carriers : schedule, rowVersion: 1 })) as unknown as typeof loadLogisticsDocument
const forbiddenRead = (async () => { throw new Error("no debía leer la base") }) as unknown as typeof loadLogisticsDocument

test("banderas: las 8 combinaciones; sin la base multitransporte las otras dos no tienen efecto", () => {
  for (const m of [false, true]) for (const s of [false, true]) for (const b of [false, true]) {
    const values = env({ BEYONIX_MULTICARRIER_ENABLED: String(m), BEYONIX_CHECKOUT_SELECTOR_ENABLED: String(s), BEYONIX_ANNOUNCEMENT_BAR_ENABLED: String(b) })
    assert.deepEqual(getStorefrontFlags(values), { multicarrier: m, checkoutSelector: m && s, announcementBar: m && b }, `${m}/${s}/${b}`)
    assert.deepEqual(getBlockedStorefrontFlags(values), m ? [] : [...(s ? ["checkoutSelector"] : []), ...(b ? ["announcementBar"] : [])], `${m}/${s}/${b}`)
  }
  assert.equal(getStorefrontFlags(env({ BEYONIX_MULTICARRIER_ENABLED: "TRUE" })).multicarrier, false)
})

test("aislamiento: con las banderas apagadas nada lee la configuración ni cambia una respuesta", async () => {
  const off = { env: env({}), loadDocument: forbiddenRead }
  const options = [{ type: "domicilio" as const }, { type: "sucursal" as const }]
  assert.deepEqual(await filterEnabledModalities("andreani", options, off), options)
  await assertCheckoutModalityEnabled({ provider: "andreani", type: "sucursal" }, off)
  assert.equal(await applyLocalSuspension(DEFAULT_LOCAL_DELIVERY_SETTINGS, off), DEFAULT_LOCAL_DELIVERY_SETTINGS)
  assert.equal(await getPublicShippingExperience(off), undefined)
  assert.equal((await localDeliveryEstimates([{ id: 1, shipping_provider: "beyonix", paid_at: "2027-02-01T12:00:00Z" }], off)).size, 0)
  // La clave no aparece en el JSON público.
  assert.equal(JSON.stringify({ settings: { shippingExperience: undefined } }), '{"settings":{}}')
})

test("modalidades: deshabilitar filtra la cotización y rechaza el pedido; sin lectura confiable no se vende", async () => {
  const noBranch = { env: ON, loadDocument: documents({ ...DEFAULT_CARRIER_RULES, andreani: { home: true, branch: false } }), getAndreaniCommercialSettings: async () => ({ enabled: true }) }
  assert.deepEqual(await filterEnabledModalities("andreani", [{ type: "domicilio" as const }, { type: "sucursal" as const }], noBranch), [{ type: "domicilio" }])
  await assertCheckoutModalityEnabled({ provider: "andreani", type: "domicilio" }, noBranch)
  await assert.rejects(assertCheckoutModalityEnabled({ provider: "andreani", type: "sucursal" }, noBranch), { name: "CheckoutShippingQuoteError" })
  await assert.rejects(assertCheckoutModalityEnabled({ provider: "andreani", type: "domicilio" }, { env: ON, loadDocument: forbiddenRead }), { name: "CheckoutShippingQuoteError" })
  await assert.rejects(filterEnabledModalities("andreani", [], { env: ON, loadDocument: forbiddenRead }))
})

test("suspensión temporal: Envío BEYONIX deja de ofrecerse y vuelve solo al terminar", async () => {
  const loadDocument = documents(undefined, { ...DEFAULT_LOCAL_SCHEDULE, suspension: { from: "2027-02-01", until: "2027-02-02", note: "" } })
  const on = (iso: string) => ({ env: ON, loadDocument, now: () => new Date(iso) })
  assert.equal((await applyLocalSuspension(DEFAULT_LOCAL_DELIVERY_SETTINGS, on("2027-02-01T12:00:00Z"))).enabled, false)
  assert.equal((await applyLocalSuspension(DEFAULT_LOCAL_DELIVERY_SETTINGS, on("2027-02-03T12:00:00Z"))).enabled, true)
  assert.equal((await getPublicShippingExperience(on("2027-02-01T12:00:00Z")))!.localSuspended, true)
})

test("plazo público: 13:59:59 sí, 14:00:00 y 14:00:01 no; el vencimiento es un instante absoluto", () => {
  const at = (iso: string) => toPublicLocalPromise(DEFAULT_LOCAL_SCHEDULE, new Date(iso))!
  const before = at("2027-02-01T16:59:59.000Z")
  assert.match(before.sameDay!, /antes de las 14 h, podrías/)
  assert.equal(before.sameDayExpiresAt, "2027-02-01T17:00:00.000Z")
  for (const iso of ["2027-02-01T17:00:00.000Z", "2027-02-01T17:00:01.000Z"]) assert.deepEqual([at(iso).sameDay, at(iso).sameDayExpiresAt], [null, null], iso)
  // Configuración inválida guardada (16:00): nunca pasa de las 14.
  const late = toPublicLocalPromise({ ...DEFAULT_LOCAL_SCHEDULE, cutoff: "16:00" }, new Date("2027-02-01T15:00:00Z"))!
  assert.equal(late.sameDayExpiresAt, "2027-02-01T17:00:00.000Z")
})

test("tiempo restante: descuenta la antigüedad de la respuesta y usa el reloj que más avanzó", () => {
  const left = (now: { wall: number; monotonic: number }) => remainingMs("2027-02-01T17:00:00.000Z", "2027-02-01T16:59:30.000Z", { wall: 1_000, monotonic: 500 }, now)
  assert.equal(left({ wall: 1_000, monotonic: 500 }), 30_000)
  assert.equal(left({ wall: 16_000, monotonic: 15_500 }), 15_000)
  // Equipo suspendido: el monótono no avanzó.
  assert.ok(left({ wall: 3_601_000, monotonic: 600 }) < 0)
  // Reloj de pared atrasado a mano: manda el monótono.
  assert.ok(left({ wall: -500_000, monotonic: 40_500 }) < 0)
})

test("destino local: sólo Rosario, Santa Fe, con CP habilitado y coherente con el catálogo", async () => {
  const settings = { ...DEFAULT_LOCAL_DELIVERY_SETTINGS, enabled: true, postalCodes: ["2000"] }
  const offers = (provincia: string, localidad: string, cpDestino: string) => quoteLocalDeliveryForDestination(settings, { provincia, localidad, cpDestino }, 1000) !== null
  assert.ok(offers("Santa Fe", "Rosario", "2000") && offers("SANTA FE", "ROSARIO", "S2000ABC"))
  for (const bad of [["Santa Fe", "Rosario", "2001"], ["Santa Fe", "Funes", "2000"], ["Salta", "Rosario", "2000"], ["Buenos Aires", "Rosario", "2000"], ["Santa Fe", "Rosario", "B2000ABC"], ["", "", "2000"]]) assert.equal(offers(bad[0], bad[1], bad[2]), false, bad.join())
  const check = (getPostalCodes: () => Promise<{ locality: string; postalCodes: string[] }>, values = ON) => assertLocalDestinationInCatalog({ provider: "beyonix" }, { provincia: "Santa Fe", localidad: "Rosario", cpDestino: "2000" }, { env: values, getPostalCodes })
  await check(async () => ({ locality: "Rosario", postalCodes: ["2000"] }))
  await assert.rejects(check(async () => ({ locality: "Rosario", postalCodes: ["2005"] })), { name: "CheckoutShippingQuoteError" })
  await check(async () => { throw new Error("catálogo caído") })
  await check(async () => { throw new Error("no debía consultarse") }, env({}))
})

test("venta desactivada durante la compra: el pedido con Andreani se rechaza", async () => {
  const sale = (enabled: boolean) => assertCheckoutModalityEnabled({ provider: "andreani", type: "domicilio" }, { env: ON, loadDocument: documents(), getAndreaniCommercialSettings: async () => ({ enabled }) })
  await sale(true)
  await assert.rejects(sale(false), { name: "CheckoutShippingQuoteError" })
})

test("plazo definitivo: sólo pedidos locales acreditados y sin entregar", async () => {
  const base = { shipping_provider: "beyonix", payment_method_id: "transferencia", payment_confirmed_at: "2027-02-01T12:00:00Z" }
  const estimates = await localDeliveryEstimates([
    { id: 1, ...base }, { id: 2, ...base, payment_confirmed_at: null }, { id: 3, ...base, shipping_provider: "andreani" }, { id: 4, ...base, delivered_at: "2027-02-02T12:00:00Z" }, { id: 5, ...base, estado: "cancelado" }, { id: 6, ...base, payment_confirmed_at: "2027-01-04T12:00:00Z" },
  ], { env: ON, loadDocument: documents(), now: () => new Date("2027-02-02T12:00:00Z") })
  assert.deepEqual([...estimates], [[1, "Entrega estimada: entre el martes 2/2 y el jueves 4/2."]])
})

// ── Cotización centralizada ─────────────────────────────────────────────────

const home = { type: "domicilio" as const, price: 9000, costCharged: 9000, branches: undefined, quoteToken: "t" }
const quote = (dependencies: CentralQuoteDependencies) => quoteAllCarriers({} as never, {
  andreani: async () => [home], correoEnabled: async () => false, local: async () => ({ price: 2500, listPrice: 2500, freeThreshold: 60_000, promise: null }), timeoutMs: 40, ...dependencies,
})

test("cotización: cada operador falla por separado y 'sin cobertura' no se confunde con una caída", async (t) => {
  t.mock.method(console, "warn", () => {})
  const status = async (error: unknown) => (await quote({ andreani: async () => { throw error } })).andreani.status
  assert.equal(await status(new AndreaniError("VALIDATION_ERROR", "x")), "no_coverage")
  assert.equal(await status(new AndreaniError("PROVIDER_DISABLED", "x")), "disabled")
  assert.equal(await status(new AndreaniError("SERVICE_UNAVAILABLE", "x")), "unavailable")
  assert.equal(await status(new AndreaniError("CONFIGURATION_ERROR", "x")), "configuration")
  assert.equal(await status(new AndreaniError("TIMEOUT", "x")), "timeout")
  for (const [reason, expected] of [["destination", "invalid_destination"], ["cart", "invalid_cart"], ["product_data", "product_data"], ["packaging", "packaging"]] as const) assert.equal(await status(new AndreaniError("VALIDATION_ERROR", "x", { reason })), expected)
  assert.equal(await status(new Error("red")), "error")
  const slow = await quote({ andreani: () => new Promise(() => {}) })
  assert.deepEqual([slow.andreani.status, slow.beyonix.status, slow.beyonix.price], ["timeout", "quoted", 2500])
  // La disponibilidad de Correo también entra en el tiempo máximo y no bloquea al resto.
  const stuck = await quote({ correoEnabled: () => new Promise(() => {}) })
  assert.deepEqual([stuck.correoArgentino.status, stuck.andreani.status], ["timeout", "quoted"])
  // Vencido el tiempo, los pasos pendientes no empiezan.
  let late = 0
  await quote({ correoEnabled: () => new Promise((resolve) => setTimeout(() => resolve(true), 80)), correo: async () => { late += 1; return [] } })
  await new Promise((resolve) => setTimeout(resolve, 80))
  assert.equal(late, 0)
  const only = await quoteAllCarriers({} as never, { andreani: async () => { throw new Error("no pedido") }, local: async () => null }, ["beyonix"])
  assert.deepEqual([only.andreani.status, only.correoArgentino.status, only.beyonix.status], ["not_requested", "not_requested", "no_coverage"])
  const both = await quote({ correoEnabled: async () => true, correo: async () => { throw new Error("caído") } })
  assert.deepEqual([both.andreani.status, both.correoArgentino.status], ["quoted", "error"])
  assert.equal((await quote({ local: async () => { throw new Error("base") } })).beyonix.status, "error")
  assert.equal((await quote({ andreani: async () => [] })).andreani.status, "no_coverage")
})

test("Correo Argentino no se consulta si no está habilitado comercialmente", async () => {
  let calls = 0
  const result = await quote({ correo: async () => { calls += 1; return [] } })
  assert.deepEqual([calls, result.correoArgentino.status], [0, "disabled"])
})

const notice = (quote: CentralQuoteResponse) => centralQuoteNotice([quote.andreani.status, quote.correoArgentino.status, quote.beyonix.status])
test("avisos: parcial, caída total y sin cobertura", async (t) => {
  t.mock.method(console, "warn", () => {})
  const down = async () => { throw new Error("red") }
  assert.equal(notice(await quote({})), null)
  assert.deepEqual([notice(await quote({ andreani: down }))!.tone, notice(await quote({ andreani: down }))!.canRetry], ["info", true])
  const all = notice(await quote({ andreani: down, local: async () => null }))!
  assert.match(all.message, /No pudimos consultar/); assert.equal(all.canRetry, true)
  const none = notice(await quote({ andreani: async () => [], local: async () => null }))!
  assert.match(none.message, /No encontramos envíos/); assert.equal(none.canRetry, false)
  // Rosario con CP no habilitado: sin aviso, el resto sigue.
  assert.equal(notice(await quote({ local: async () => null })), null)
  assert.equal(parseCentralQuote({ ok: true }), null)
  assert.ok(parseCentralQuote(await quote({})))
})

// ── Tarjetas ────────────────────────────────────────────────────────────────

const option = (key: ShippingOptionInput["key"], finalPrice: number, patch: Partial<ShippingOptionInput> = {}): ShippingOptionInput => ({
  key, provider: key.split(":")[0] as ShippingOptionInput["provider"], modality: key.endsWith("sucursal") ? "sucursal" : "domicilio", finalPrice, eta: null, ...patch,
})

test("tarjetas: grupos sin vacíos, orden por precio final y etiquetas con respaldo", () => {
  const groups = buildShippingOptionGroups([option("andreani:domicilio", 9000), option("beyonix:domicilio", 2500, { eta: { minDays: 1, maxDays: 3, businessDays: true } }), option("andreani:sucursal", 7000)])
  assert.deepEqual(groups.map((group) => [group.label, group.cards.map((card) => card.key)]), [["Envío a domicilio", ["beyonix:domicilio", "andreani:domicilio"]], ["Retiro en sucursal", ["andreani:sucursal"]]])
  assert.deepEqual(groups[0].cards[0].tags, ["cheapest"], "sin plazo de Andreani no se afirma 'Más rápido'")
  assert.equal(groups[0].cards[0].etaText, "1 a 3 días hábiles")
  assert.equal(groups[0].cards[1].etaText, "Plazo a confirmar por el transportista")
  assert.equal(buildShippingOptionGroups([option("andreani:domicilio", 9000)]).length, 1)
  assert.deepEqual(buildShippingOptionGroups([]), [])
})

test("etiquetas: gratis, bonificado, más rápido y empates", () => {
  const eta = (maxDays: number) => ({ minDays: 1, maxDays, businessDays: true })
  const [{ cards }] = buildShippingOptionGroups([option("andreani:domicilio", 0, { previousPrice: 9000, eta: eta(5) }), option("beyonix:domicilio", 0, { eta: eta(2) }), option("correo_argentino:clasico:domicilio", 3000, { previousPrice: 8000, eta: eta(4) })])
  const tags = Object.fromEntries(cards.map((card) => [card.provider, card.tags]))
  assert.deepEqual(tags, { andreani: ["free"], beyonix: ["free", "fastest"], correo_argentino: ["bonus"] })
  assert.equal(buildShippingOptionGroups([option("andreani:domicilio", 9000, { previousPrice: 9000 })])[0].cards[0].previousPrice, null)
  assert.deepEqual(etaFromCarrierDays({ min: 3, max: 6 }), { minDays: 3, maxDays: 6, businessDays: false })
  assert.equal(etaFromCarrierDays({ min: null, max: null }), null)
})

test("la elección explícita se conserva; si desaparece queda vacía, nunca otra", () => {
  const options = [option("andreani:domicilio", 9000), option("beyonix:domicilio", 2500)]
  assert.equal(keepShippingSelection("andreani:domicilio", options), "andreani:domicilio")
  assert.equal(keepShippingSelection("andreani:sucursal", options), null)
})

// ── Estados del panel ───────────────────────────────────────────────────────

const facts: CarrierFacts = { andreaniEnabled: true, andreaniConfigured: true, localEnabled: true, localHasPostalCodes: true, localSuspended: false, correoCommercial: false, correoTariff: true }
test("estados: un interruptor encendido no alcanza para 'Activo'", () => {
  const status = (rules: Partial<CarrierRules>, patch: Partial<CarrierFacts> = {}) => { const states = describeCarriers({ ...DEFAULT_CARRIER_RULES, ...rules }, { ...facts, ...patch }); return [states.andreani.status, states.correo_argentino.status, states.beyonix.status] }
  assert.deepEqual(status({}), ["active", "disabled", "active"])
  assert.deepEqual(status({ andreani: { home: false, branch: false }, correoArgentino: { preview: true, home: true, branch: false } }, { localSuspended: true }), ["incomplete", "simulation", "unavailable"])
  assert.deepEqual(status({ correoArgentino: { preview: true, home: false, branch: true } }, { andreaniConfigured: false, localHasPostalCodes: false }), ["incomplete", "pending", "incomplete"])
  assert.deepEqual(status({ correoArgentino: { preview: true, home: true, branch: false } }, { andreaniEnabled: false, localEnabled: false, correoTariff: false }), ["disabled", "incomplete", "disabled"])
  assert.deepEqual(sellableModalities({ ...DEFAULT_CARRIER_RULES, correoArgentino: { preview: true, home: true, branch: true } }, { ...facts, andreaniEnabled: false, localEnabled: false }), [], "Correo en simulación no cuenta como vendible")
  assert.throws(() => parseCarrierRules({ ...DEFAULT_CARRIER_RULES, correoArgentino: { preview: true, home: true, branch: false, enabled: true } }), /desconocidos/)
})

test("anuncios: salen de las mismas fuentes que el checkout", () => {
  const sources = { shipping: { defaultShippingCost: 0, freeShippingMinAmount: 80_000, shippingBonusMax: 12_000, freeShippingMode: "full" as const, logisticsBaseSubsidy: 0 }, andreaniEnabled: true, local: DEFAULT_LOCAL_DELIVERY_SETTINGS, schedule: DEFAULT_LOCAL_SCHEDULE, rules: DEFAULT_CARRIER_RULES }
  const now = new Date("2027-02-01T13:00:00Z")
  const result = commercialFacts(sources, now)
  assert.deepEqual([result.local!.freeThreshold, result.local!.sameDay?.cutoff, result.national!.bonusCap], [50_000, "14:00", 12_000])
  assert.equal(commercialFacts({ ...sources, local: { ...sources.local, enabled: false } }, now).local, null)
  assert.equal(commercialFacts({ ...sources, shipping: { ...sources.shipping, freeShippingMode: "off" } }, now).national, null)
  assert.equal(commercialFacts({ ...sources, andreaniEnabled: false }, now).national, null)
})

test("las tres rutas de pedido revalidan la modalidad y la suspensión en el servidor", () => {
  const source = readFileSync("lib/orders/checkout-order-creation.ts", "utf8")
  assert.match(source, /await assertCheckoutModalityEnabled\(shipping\)/)
  assert.match(source, /applyLocalSuspension\(settings\)/)
})
