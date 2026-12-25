import assert from "node:assert/strict"
import test from "node:test"

import { priceBreakdown, shippingResult } from "../../shipping/shipping-breakdown.ts"
import { CORREO_ARGENTINO_PROVINCE_CODES } from "../provinces.ts"
import { buildBaselineTariff } from "./baseline.ts"
import { costOutcome, costStatistics } from "./cost-metrics.ts"
import { applySuggestions, evidenceSuggestions, isBroadSuggestion, quotePackage, reproduceCases, validationMetrics } from "./evidence.ts"
import { coverageSummary, documentedZoneCode, extendNationally, provinceCoverage, removeNationalCoverage, restoreDocumentedProvinces, setException, setProvinceZone, zoneAssignment } from "./national-coverage.ts"
import type { EvidenceCase, TariffDocument } from "./types.ts"
import { analyzeTariffDocument, hasBlockingIssues, parseTariffDocument } from "./validation.ts"
import { resolveZone } from "./zones.ts"

// Estas pruebas ejercitan el motor y las reglas. Los destinos de la lista NO son
// cotizaciones reales de MiCorreo: sólo seis códigos postales lo son.

const BASE = buildBaselineTariff().document
const extend = (document: TariffDocument = BASE) => { const result = extendNationally(document); assert.ok(result.ok, result.ok ? "" : result.message); return result }
const NATIONAL = extend().document
const zoneOf = (document: TariffDocument, provinceCode: string, postalCode: string, locality: string | null = null) => {
  const result = resolveZone(document, { provinceCode, postalCode, locality }, document.origin.code)
  return result.ok ? result.zone.code : result.code
}
const quote = (document: TariffDocument, provinceCode: string, postalCode: string, weightG = 1000, dims: [number, number, number] = [10, 10, 10], locality: string | null = null) =>
  quotePackage(document, { service: "paqar_clasico", deliveryMode: "home", provinceCode, postalCode, locality, dims, weightG, contentValueCents: null })

const ZONES: Record<string, string> = {
  S: "Z2", B: "Z2", C: "Z2", X: "Z2", E: "Z2", W: "Z2", H: "Z2", P: "Z2", G: "Z2", D: "Z2",
  M: "Z3", J: "Z3", F: "Z3", K: "Z3", T: "Z3", A: "Z3", Y: "Z3", N: "Z3", L: "Z3", Q: "Z4", R: "Z4", U: "Z4", Z: "Z4", V: "Z4",
}
const DESTINATIONS: Array<[string, string, string, string]> = [
  ["Rosario", "S", "2000", "Z1"], ["Funes", "S", "2132", "Z2"], ["Santa Fe", "S", "3000", "Z2"], ["Rafaela", "S", "2300", "Z2"], ["CABA", "C", "1193", "Z2"], ["Mar del Plata", "B", "7600", "Z2"],
  ["Córdoba", "X", "5000", "Z2"], ["Paraná", "E", "3100", "Z2"], ["Corrientes", "W", "3400", "Z2"], ["Resistencia", "H", "3500", "Z2"], ["Formosa", "P", "3600", "Z2"], ["Santiago del Estero", "G", "4200", "Z2"],
  ["San Luis", "D", "5700", "Z2"], ["Mendoza", "M", "5500", "Z3"], ["San Juan", "J", "5400", "Z3"], ["La Rioja", "F", "5300", "Z3"], ["Catamarca", "K", "4700", "Z3"], ["Tucumán", "T", "4000", "Z3"],
  ["Salta", "A", "4400", "Z3"], ["Jujuy", "Y", "4600", "Z3"], ["Posadas", "N", "3300", "Z3"], ["Santa Rosa", "L", "6300", "Z3"], ["Neuquén", "Q", "8300", "Z4"], ["Bariloche", "R", "8400", "Z4"],
  ["Rawson", "U", "9103", "Z4"], ["Río Gallegos", "Z", "9400", "Z4"], ["Ushuaia", "V", "9410", "Z4"],
]
const PRICES = { Z1: [9041, 9921, 10219, 13505, 16805], Z2: [10841, 11161, 11785, 17929, 23980], Z3: [11808, 12195, 13293, 20090, 28565], Z4: [11894, 12896, 14182, 22161, 34346] }

test("las 23 provincias y CABA tienen la zona de la matriz; el mismo código postal que el origen es Zona 1", () => {
  assert.deepEqual(Object.keys(ZONES).sort(), Object.keys(CORREO_ARGENTINO_PROVINCE_CODES).sort())
  for (const [province, zone] of Object.entries(ZONES)) {
    assert.equal(documentedZoneCode("S", province), zone)
    assert.equal(zoneOf(NATIONAL, province, "9998"), zone, province)
  }
  // También sin la regla puntual cotizada.
  const withoutQuotes = { ...NATIONAL, geoRules: NATIONAL.geoRules.filter((rule) => rule.kind === "province") }
  assert.equal(zoneOf(withoutQuotes, "S", "2000"), "Z1")
  assert.equal(zoneOf(withoutQuotes, "B", "2000"), "Z2", "mismo número en otra provincia no es el origen")
  assert.equal(coverageSummary(NATIONAL).provinces, 24)
})

test("27 destinos por 5 escalones dan los 20 importes originales", () => {
  const seen = new Set<string>()
  for (const [name, province, postalCode, zone] of DESTINATIONS) {
    ;[1000, 2000, 3000, 5000, 10_000].forEach((weight, tier) => {
      const result = quote(NATIONAL, province, postalCode, weight, [10, 10, 10], name)
      assert.deepEqual([result.status, result.zone?.code, result.price?.carrierCostCents], ["quoted", zone, PRICES[zone as keyof typeof PRICES][tier] * 100], `${name} ${weight} g`)
      seen.add(`${zone}-${tier}`)
    })
  }
  assert.equal(seen.size, 20)
})

test("la ampliación conserva importes, parámetros, cotizaciones y reglas; no modifica el original", () => {
  const before = structuredClone(BASE)
  const { document, added, kept } = extend()
  assert.deepEqual(BASE, before)
  assert.deepEqual([document.rates, document.packaging, document.insurance, document.origin, document.evidence], [BASE.rates, BASE.packaging, BASE.insurance, BASE.origin, BASE.evidence])
  assert.deepEqual(document.geoRules.slice(0, 6), BASE.geoRules)
  assert.deepEqual([added.length, kept.length, document.rates.length], [24, 0, 20])
  const rows = reproduceCases(document)
  assert.deepEqual([rows.length, rows.filter((row) => row.differenceCents === 0).length], [43, 43])
  assert.deepEqual([validationMetrics(document).count, validationMetrics(document).exact], [5, 5])
  assert.deepEqual(parseTariffDocument(JSON.parse(JSON.stringify(document))), document, "ida y vuelta por el parser")
  assert.equal(hasBlockingIssues(analyzeTariffDocument(document)), false)
})

test("una provincia o excepción cargada a mano no se pisa", () => {
  const custom = { ...BASE, geoRules: [...BASE.geoRules,
    { ...BASE.geoRules[0], id: "manual-x", kind: "province" as const, provinceCode: "X", postalCode: null, zoneCode: "Z3" },
    { ...BASE.geoRules[0], id: "manual-n", kind: "province" as const, provinceCode: "N", postalCode: null, zoneCode: null, effect: "exclude" as const }] }
  const { document, added, kept } = extend(custom)
  assert.deepEqual([[...kept].sort(), added.length], [["N", "X"], 22])
  assert.deepEqual([zoneOf(document, "X", "5800"), zoneOf(document, "X", "5000"), zoneOf(document, "N", "3300")], ["Z3", "Z2", "DESTINATION_EXCLUDED"])
})

test("prioridad: exclusión, código postal, localidad, mismo CP que el origen, provincia", () => {
  let document = setException(NATIONAL, { provinceCode: "B", postalCode: null, locality: "Mar del Plata" }, "Z3", null, "loc")
  assert.deepEqual([zoneOf(document, "B", "7600", "MAR DEL PLATA"), zoneOf(document, "B", "7600", "Batán"), zoneOf(document, "X", "7600", "Mar del Plata")], ["Z3", "Z2", "Z2"])
  document = setException(document, { provinceCode: "B", postalCode: "7600", locality: null }, "Z4", null, "cp")
  assert.equal(zoneOf(document, "B", "7600", "Mar del Plata"), "Z4", "código postal > localidad")
  document = setException(document, { provinceCode: "B", postalCode: null, locality: "mar del plata" }, null, null, "loc-2")
  assert.equal(zoneOf(document, "B", "7600", "Mar del Plata"), "DESTINATION_EXCLUDED", "la exclusión gana a la excepción más específica")
  assert.equal(document.geoRules.filter((rule) => rule.kind === "locality").length, 1, "reemplaza la excepción del mismo destino")
  assert.equal(quote(document, "B", "7600", 1000, [10, 10, 10], "Mar del Plata").price, null)
  // Reactivar: sin la exclusión vuelve lo anterior.
  document = { ...document, geoRules: document.geoRules.filter((rule) => rule.id !== "loc-2") }
  assert.equal(zoneOf(document, "B", "7600", "Mar del Plata"), "Z4")
  // El origen: una excepción de localidad le gana a la regla del mismo código postal.
  const origin = { ...NATIONAL, geoRules: NATIONAL.geoRules.filter((rule) => rule.kind === "province") }
  assert.equal(zoneOf(setException(origin, { provinceCode: "S", postalCode: null, locality: "Rosario" }, "Z2", null, "ros"), "S", "2000", "Rosario"), "Z2")
  assert.equal(zoneOf(setProvinceZone(origin, "S", null), "S", "2000"), "DESTINATION_EXCLUDED")
})

test("conflictos y datos insuficientes no cotizan, y nunca caen en Zona 4", () => {
  const conflict = { ...NATIONAL, geoRules: [...NATIONAL.geoRules, { ...BASE.geoRules[0], id: "a", postalCode: "7600", provinceCode: "B", zoneCode: "Z2" }, { ...BASE.geoRules[0], id: "b", postalCode: "7600", provinceCode: null, zoneCode: "Z3" }] }
  assert.equal(zoneOf(conflict, "B", "7600"), "ZONE_CONFLICT")
  for (const [province, postalCode] of [["", "7600"], ["ZZ", "7600"], ["B", ""], ["B", "76"], ["B", "abcd"]]) {
    const result = quote(NATIONAL, province, postalCode)
    assert.deepEqual([result.price, result.zone], [null, null], `${province}/${postalCode}`)
  }
  assert.equal(quote(NATIONAL, "C", "B7600XXX").errors[0].code, "PROVINCE_POSTAL_MISMATCH")
  const missing = { ...NATIONAL, geoRules: NATIONAL.geoRules.filter((rule) => rule.provinceCode !== "Q") }
  assert.equal(zoneOf(missing, "Q", "8300"), "NO_ZONE")
})

test("otro origen: la matriz de Santa Fe no se aplica y no se puede publicar", () => {
  const moved = { ...NATIONAL, origin: { ...NATIONAL.origin, postalCode: "5000", provinceCode: "X" } }
  assert.equal(zoneOf(moved, "B", "7600"), "ORIGIN_NOT_COVERED")
  assert.equal(zoneOf(moved, "X", "5800"), "ORIGIN_NOT_COVERED")
  assert.ok(analyzeTariffDocument(moved).some((issue) => issue.code === "COVERAGE_ORIGIN_MISMATCH" && issue.level === "error"))
  assert.equal(provinceCoverage(moved).filter((item) => item.status === "assigned").length, 0)
  const result = extendNationally({ ...BASE, origin: moved.origin })
  assert.equal(result.ok ? "ok" : result.code, "ORIGIN_NOT_DOCUMENTED")
  const cleaned = removeNationalCoverage(moved)
  assert.deepEqual([cleaned.coverage, cleaned.geoRules.length], [undefined, 6])
  assert.deepEqual(extendNationally({ ...BASE, zones: BASE.zones.slice(0, 3) }).ok, false)
})

test("sólo lo cotizado figura como verificado; el resto explica de dónde sale la zona", () => {
  const sourceOf = (document: TariffDocument, province: string, postalCode: string) => zoneAssignment(document, { provinceCode: province, postalCode }, quote(document, province, postalCode).zone)?.source
  const observed = DESTINATIONS.filter(([, province, postalCode]) => sourceOf(NATIONAL, province, postalCode) === "observed").map(([, , postalCode]) => postalCode)
  assert.deepEqual(observed.sort(), ["1193", "2000", "4400", "5000", "5500", "9410"])
  assert.equal(sourceOf(NATIONAL, "B", "7600"), "matrix")
  assert.equal(sourceOf(setProvinceZone(NATIONAL, "B", "Z3"), "B", "7600"), "manual")
  assert.equal(sourceOf(setException(NATIONAL, { provinceCode: "B", postalCode: "7600", locality: null }, "Z3", null, "e"), "B", "7600"), "manual")
  assert.equal(sourceOf({ ...NATIONAL, evidence: undefined, geoRules: NATIONAL.geoRules.filter((rule) => rule.kind === "province") }, "S", "2000"), "origin")
  // Cotizado, pero con otro importe: deja de estar verificado.
  const wrong = { ...NATIONAL, rates: NATIONAL.rates.map((rate) => (rate.zoneCode === "Z3" ? { ...rate, baseCents: rate.baseCents + 100 } : rate)) }
  assert.equal(sourceOf(wrong, "M", "5500"), "manual")
  assert.deepEqual([coverageSummary(NATIONAL).verifiedDestinations, coverageSummary(wrong).verifiedDestinations], [6, 4])
})

test("cambiar, excluir y restaurar provincias conserva las excepciones", () => {
  let document = setProvinceZone(setProvinceZone(NATIONAL, "B", "Z3"), "N", null)
  document = setException(document, { provinceCode: "B", postalCode: "7600", locality: null }, "Z4", "nota", "e")
  assert.deepEqual([coverageSummary(document).byMatrix, coverageSummary(document).byAdmin, coverageSummary(document).excluded, coverageSummary(document).exceptions], [22, 1, 1, 7])
  assert.equal(provinceCoverage(document).find((item) => item.provinceCode === "B")?.documentedZoneCode, "Z2")
  const restored = restoreDocumentedProvinces(document)
  assert.deepEqual([coverageSummary(restored).byMatrix, zoneOf(restored, "B", "7600"), zoneOf(restored, "B", "1900")], [23, "Z4", "Z2"])
  assert.equal(coverageSummary(restored).excluded, 1, "restaurar no levanta una exclusión: hay que elegir esa provincia")
  assert.equal(coverageSummary(restoreDocumentedProvinces(document, ["N"])).excluded, 0)
  assert.deepEqual(setProvinceZone(document, "N", "Z3").geoRules.find((rule) => rule.id === "matriz-N")?.notes, "Matriz de Correo Argentino de enero de 2024.")
  assert.equal(hasBlockingIssues(analyzeTariffDocument(document)), false)
})

test("límites de peso y volumen", () => {
  const price = (weight: number, dims: [number, number, number] = [10, 10, 10]) => (quote(NATIONAL, "B", "7600", weight, dims).price?.carrierCostCents ?? 0) / 100
  assert.deepEqual([999, 1000, 1001, 2000, 2001, 3000, 3001, 5000, 5001, 9999, 10_000, 10_001].map((weight) => price(weight)), [10841, 10841, 11161, 11161, 11785, 11785, 17929, 17929, 23980, 23980, 23980, 0])
  assert.equal(price(500, [30, 20, 20]), 11161, "12.000 cm³ / 6000 = 2 kg")
  assert.equal(price(500, [30, 20, 21]), 11785, "2,1 kg volumétricos")
  assert.equal(quote(NATIONAL, "B", "7600", 500, [50, 40, 31]).errors[0].code, "NO_RATE_FOR_WEIGHT")
})

test("recargos de 0, 1, 5 y 10 % y bonificaciones: el costo del transportista no cambia", () => {
  const shipping = { defaultShippingCost: 0, freeShippingMinAmount: 100_000, shippingBonusMax: 25_000, freeShippingMode: "full" as const, logisticsBaseSubsidy: 0 }
  const at = (markup: number, productsTotal: number, max = 25_000) => priceBreakdown({ providerAmount: 10_841, markupBasisPoints: markup * 100, productsTotal, shipping: { ...shipping, shippingBonusMax: max } })
  assert.deepEqual([0, 1, 5, 10].map((markup) => at(markup, 1000).finalAmount), [10_840, 10_950, 11_380, 11_930])
  assert.deepEqual([0, 1, 5, 10].map((markup) => shippingResult(at(markup, 1000))), [
    { carrierCost: 10_841, absorbed: 1, difference: -1 }, { carrierCost: 10_841, absorbed: 0, difference: 109 }, { carrierCost: 10_841, absorbed: 0, difference: 539 }, { carrierCost: 10_841, absorbed: 0, difference: 1089 },
  ])
  assert.deepEqual([at(1, 200_000).finalAmount, shippingResult(at(1, 200_000))], [0, { carrierCost: 10_841, absorbed: 10_841, difference: -10_841 }])
  assert.equal(shippingResult({ ...at(0, 1000), markupPercent: null }), null, "Envío BEYONIX no tiene transportista")
})

let sequence = 0
const real = (values: Partial<EvidenceCase>): EvidenceCase => ({
  id: `real-${++sequence}`, role: "validation", service: "paqar_clasico", deliveryMode: "home", postalCode: "7600", provinceCode: "B", locality: "Mar del Plata", dims: [10, 10, 10], weightG: 1000, contentValueCents: null,
  observedCents: 1_084_100, observedOn: "2026-12-24", source: "MiCorreo", notes: null, estimatedCents: 1_084_100, recordedAt: null, recordedBy: null, ...values,
})
const withCases = (...cases: EvidenceCase[]) => ({ ...NATIONAL, evidence: { ...NATIONAL.evidence!, cases: [...NATIONAL.evidence!.cases, ...cases] } })

test("costos reales: tarifa, cobro y bonificación son tres cuentas distintas", () => {
  const cost = { zoneCode: "Z2", volumetricWeightG: 167, billableWeightG: 1000, markupBp: 100, commercialCents: 1_095_000, orderRef: "BX-1", chargedCents: 0, bonusCents: 1_095_000 }
  assert.deepEqual(costOutcome(real({ cost })), { tariffDifferenceCents: 0, customerDifferenceCents: -1_084_100, bonusCents: 1_095_000 })
  assert.deepEqual(costOutcome(real({ estimatedCents: null })), { tariffDifferenceCents: null, customerDifferenceCents: null, bonusCents: null })
  const base = costStatistics(NATIONAL.evidence!.cases)
  assert.deepEqual([base.comparisons, base.exact, base.exactBp, base.maxAbsoluteCents, base.repeated], [5, 5, 10_000, 0, []], "las 43 de construcción no cuentan")
  assert.deepEqual([costStatistics([real({})]).exactBp, costStatistics([real({})]).sufficient], [null, false], "con pocas no se informa un porcentaje")
  const some = costStatistics([...NATIONAL.evidence!.cases, real({ observedCents: 1_180_800, cost }), real({ observedCents: 1_084_000 })])
  assert.deepEqual([some.comparisons, some.exact, some.maxAbsoluteCents, some.accumulatedCents, some.repeated[0]?.deviations, some.bonuses], [7, 5, 96_700, -96_600, 2, { count: 1, totalCents: 1_095_000 }])
})

test("propuestas: una cotización no alcanza; localidad y provincia piden varios destinos sin contradicción", () => {
  const Z3 = (values: Partial<EvidenceCase>, tier = 0) => real({ weightG: [1000, 2000][tier], observedCents: [1_180_800, 1_219_500][tier], estimatedCents: null, ...values })
  assert.deepEqual(evidenceSuggestions(NATIONAL), [])
  assert.equal(evidenceSuggestions(withCases(Z3({}))).some((item) => item.ready), false)
  const single = evidenceSuggestions(withCases(Z3({}), Z3({}, 1)))
  assert.deepEqual(single.filter((item) => item.ready).map((item) => item.kind), ["assign_zone"])
  const two = withCases(Z3({}), Z3({ postalCode: "7601" }))
  assert.deepEqual(evidenceSuggestions(two).filter((item) => item.ready).map((item) => [item.kind, isBroadSuggestion(item)]).sort(), [["assign_locality", true], ["assign_province", true]])
  const province = evidenceSuggestions(two).find((item) => item.kind === "assign_province")!
  const changed = applySuggestions(two, [province.id])!
  assert.deepEqual([zoneOf(changed, "B", "1900"), zoneOf(NATIONAL, "B", "1900"), coverageSummary(changed).byAdmin], ["Z3", "Z2", 1])
  const locality = applySuggestions(two, [evidenceSuggestions(two).find((item) => item.kind === "assign_locality")!.id])!
  assert.deepEqual([zoneOf(locality, "B", "7605", "mar del plata"), zoneOf(locality, "B", "1900", "La Plata")], ["Z3", "Z2"])
  // Otro destino de la provincia que coincide con la zona actual la contradice.
  assert.equal(evidenceSuggestions(withCases(Z3({}), Z3({ postalCode: "7601" }), real({ postalCode: "1900", locality: "La Plata" }))).some((item) => item.kind === "assign_province"), false)
  // Otro escalón de la misma zona: se revisa el peso, no se toca la tarifa.
  const review = evidenceSuggestions(withCases(real({ dims: [30, 20, 21], weightG: 1000, observedCents: 1_084_100, estimatedCents: 1_178_500 })))
  assert.deepEqual(review.filter((item) => item.kind === "review").map((item) => [item.ready, item.title]), [[false, "Revisar las medidas del paquete o el divisor volumétrico"]])
})
