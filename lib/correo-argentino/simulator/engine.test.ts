import assert from "node:assert/strict"
import test from "node:test"

import { compareWithObservation, calibrationMetrics, calibrationSuggestions, formatDeviation } from "./calibration.ts"
import { computePolicy, EMPTY_POLICY, quoteCorreoSimulation } from "./engine.ts"
import { buildSimParcel, roundBillableWeight, volumetricWeightGrams } from "./parcel.ts"
import { applyBasisPoints, extraWeightCents, inRange, selectRate } from "./rates.ts"
import { analyzeTariffDocument, createEmptyTariffDocument, hasBlockingIssues, parseTariffDocument, TariffValidationError } from "./validation.ts"
import { normalizePostalCode, resolveZone } from "./zones.ts"
import { diffTariffVersions } from "./diff.ts"
import { item, quoteInput, rate, ROSARIO_CABA_CASE, testDocument, testTariff } from "./fixtures.test-support.ts"
import type { GeoRule } from "./types.ts"

const geo = (overrides: Partial<GeoRule> & Pick<GeoRule, "id" | "kind">): GeoRule => ({
  effect: "include", zoneCode: "Z1", provinceCode: null, locality: null, postalCode: null,
  postalFrom: null, postalTo: null, originCode: null, notes: null, ...overrides,
})

// ---------------------------------------------------------------------------
// Peso, volumetría y redondeo
// ---------------------------------------------------------------------------

test("peso real superior al volumétrico: factura el real", () => {
  const doc = testDocument()
  const outcome = buildSimParcel([item({ weightG: 4000, lengthCm: 10, widthCm: 10, heightCm: 10 })], null, doc.packaging, "paqar_clasico")
  assert.ok(outcome.ok)
  assert.equal(outcome.parcel.volumetricWeightG, 200) // 1000 cm³ / 5000 = 0,2 kg
  assert.equal(outcome.parcel.billableWeightG, 4000)
})

test("peso volumétrico superior al real: factura el volumétrico", () => {
  const doc = testDocument()
  const outcome = buildSimParcel([item({ weightG: 300, lengthCm: 30, widthCm: 30, heightCm: 16 })], null, doc.packaging, "paqar_clasico")
  assert.ok(outcome.ok)
  assert.equal(outcome.parcel.volumetricWeightG, 2880) // 14.400 cm³ / 5000
  assert.equal(outcome.parcel.billableWeightG, 2880)
})

test("método sólo peso real ignora el volumétrico y no exige divisor", () => {
  const doc = testDocument()
  const packaging = { ...doc.packaging, billableWeightMethod: "real_only" as const, volumetricDivisor: null }
  const outcome = buildSimParcel([item({ weightG: 300, lengthCm: 30, widthCm: 30, heightCm: 16 })], null, packaging, "paqar_clasico")
  assert.ok(outcome.ok)
  assert.equal(outcome.parcel.volumetricWeightG, null)
  assert.equal(outcome.parcel.billableWeightG, 300)
})

test("divisor inválido o ausente: configuración insuficiente, sin importe", () => {
  for (const volumetricDivisor of [null, 0, 50, 6000.5]) {
    const doc = testDocument()
    doc.packaging = { ...doc.packaging, volumetricDivisor: volumetricDivisor as number | null }
    const result = quoteCorreoSimulation(testTariff(doc), quoteInput())
    assert.equal(result.status, "insufficient_configuration", String(volumetricDivisor))
    assert.equal(result.price, null)
    assert.equal(result.errors[0].code, "VOLUMETRIC_DIVISOR_MISSING")
  }
})

test("volumétrico con factor de ajuste y aritmética entera", () => {
  assert.equal(volumetricWeightGrams([30, 30, 16], 5000), 2880)
  assert.equal(volumetricWeightGrams([30, 30, 16], 6000), 2400)
  assert.equal(volumetricWeightGrams([30, 30, 16], 5000, 11_000), 3168)
  assert.equal(volumetricWeightGrams([10.01, 10, 10], 5000), 202) // 10,01 cm → 101 mm (hacia arriba): 1010 cm³ / 5000 → 202 g
})

test("dimensiones inválidas en modo manual", () => {
  const doc = testDocument()
  const partial = buildSimParcel([item()], { lengthCm: 10, widthCm: null, heightCm: null, weightG: null, declaredValueCents: null, parcels: null }, doc.packaging, "paqar_clasico")
  assert.equal(partial.ok, false)
  assert.equal(!partial.ok && partial.issue.code, "MANUAL_DIMENSIONS_INCOMPLETE")
  const negative = buildSimParcel([item()], { lengthCm: 10, widthCm: -1, heightCm: 2, weightG: null, declaredValueCents: null, parcels: null }, doc.packaging, "paqar_clasico")
  assert.equal(!negative.ok && negative.issue.code, "INVALID_DIMENSIONS")
})

test("peso cero o negativo: datos incompletos o inválidos", () => {
  const doc = testDocument()
  for (const weightG of [0, -10, null]) {
    const outcome = buildSimParcel([item({ weightG })], null, doc.packaging, "paqar_clasico")
    assert.equal(outcome.ok, false)
    assert.equal(!outcome.ok && outcome.issue.code, "CATALOG_LOGISTICS_INCOMPLETE")
  }
  const manual = buildSimParcel([item()], { lengthCm: null, widthCm: null, heightCm: null, weightG: 0, declaredValueCents: null, parcels: null }, doc.packaging, "paqar_clasico")
  assert.equal(!manual.ok && manual.issue.code, "INVALID_WEIGHT")
})

test("conversión gramos y redondeos a la fracción facturable", () => {
  assert.equal(roundBillableWeight(1801, "ceil", 1000), 2000)
  assert.equal(roundBillableWeight(2000, "ceil", 1000), 2000)
  assert.equal(roundBillableWeight(1250, "ceil", 500), 1500)
  assert.equal(roundBillableWeight(1249, "round", 500), 1000)
  assert.equal(roundBillableWeight(1250, "round", 500), 1500)
  assert.equal(roundBillableWeight(100, "round", 500), 500)
  assert.equal(roundBillableWeight(1801, "none", 1000), 1801)
  const doc = testDocument()
  doc.packaging = { ...doc.packaging, billableWeightMethod: "real_only", roundingMethod: "ceil", roundingStepG: 1000, minBillableWeightG: 500 }
  const outcome = buildSimParcel([item({ weightG: 72 })], null, doc.packaging, "paqar_clasico")
  assert.ok(outcome.ok)
  assert.equal(outcome.parcel.realWeightG, 72)
  assert.equal(outcome.parcel.billableWeightRawG, 500)
  assert.equal(outcome.parcel.billableWeightG, 1000)
})

// ---------------------------------------------------------------------------
// Rangos tarifarios
// ---------------------------------------------------------------------------

test("límites exactos de rangos (min exclusivo, max inclusivo)", () => {
  assert.equal(inRange(1, 0, 1000), true)
  assert.equal(inRange(0, 0, 1000), false)
  assert.equal(inRange(1000, 0, 1000), true)
  assert.equal(inRange(1000, 1000, 5000), false)
  assert.equal(inRange(1001, 1000, 5000), true)
  const rates = testDocument().rates
  const at1000 = selectRate(rates, "Z2", "paqar_clasico", "home", 1000, 1)
  const at1001 = selectRate(rates, "Z2", "paqar_clasico", "home", 1001, 1)
  assert.equal(at1000.ok && at1000.rule.id, "r1")
  assert.equal(at1001.ok && at1001.rule.id, "r2")
})

test("rangos superpuestos: error de análisis y conflicto en tiempo de cotización", () => {
  const doc = testDocument()
  doc.rates.push(rate({ id: "dup", zoneCode: "Z2", minWeightG: 800, maxWeightG: 2000, baseCents: 900_000 }))
  const issues = analyzeTariffDocument(doc)
  assert.ok(issues.some((issue) => issue.code === "OVERLAPPING_RATES"))
  assert.ok(hasBlockingIssues(issues))
  const selection = selectRate(doc.rates, "Z2", "paqar_clasico", "home", 900, 1)
  assert.equal(!selection.ok && selection.code, "RATE_CONFLICT")
})

test("rango inexistente: configuración insuficiente, nunca envío gratis", () => {
  const result = quoteCorreoSimulation(testTariff(), quoteInput({ items: [item({ weightG: 20_000, lengthCm: 10, widthCm: 10, heightCm: 10 })] }))
  assert.equal(result.status, "insufficient_configuration")
  assert.equal(result.errors[0].code, "NO_RATE_FOR_WEIGHT")
  assert.equal(result.price, null)
})

test("tarifas vencidas o no vigentes no cotizan", () => {
  const expired = quoteCorreoSimulation(testTariff(undefined, { validUntil: "2026-06-30" }), quoteInput())
  assert.equal(expired.status, "insufficient_configuration")
  assert.equal(expired.errors[0].code, "TARIFF_NOT_IN_FORCE")
  const future = quoteCorreoSimulation(testTariff(undefined, { validFrom: "2027-01-01" }), quoteInput())
  assert.equal(future.errors[0].code, "TARIFF_NOT_IN_FORCE")
  const issues = analyzeTariffDocument(testDocument(), { validFrom: "2026-01-01", validUntil: "2026-06-30" }, "2026-12-21")
  assert.ok(issues.some((issue) => issue.code === "TARIFF_EXPIRED"))
})

test("tarifas desactivadas no se usan", () => {
  const doc = testDocument()
  doc.rates = doc.rates.map((rule) => (rule.id === "r1" ? { ...rule, active: false } : rule))
  const result = quoteCorreoSimulation(testTariff(doc), quoteInput({ items: [item({ weightG: 500, lengthCm: 5, widthCm: 5, heightCm: 5 })] }))
  assert.equal(result.status, "insufficient_configuration")
  assert.equal(result.errors[0].code, "NO_RATE_FOR_WEIGHT")
})

test("tarifa activa con base 0 es un error de publicación", () => {
  const doc = testDocument()
  doc.rates[0] = { ...doc.rates[0], baseCents: 0 }
  assert.ok(analyzeTariffDocument(doc).some((issue) => issue.code === "ZERO_BASE_RATE" && issue.level === "error"))
})

test("adicional por kg o fracción", () => {
  const rule = rate({ id: "x", zoneCode: "Z1", minWeightG: 0, maxWeightG: 25_000, baseCents: 500_000, extraPerKgCents: 50_000, extraFromWeightG: 5000 })
  assert.equal(extraWeightCents(rule, 5000), 0)
  assert.equal(extraWeightCents(rule, 5001), 50_000)
  assert.equal(extraWeightCents(rule, 7000), 100_000)
  assert.equal(extraWeightCents(rule, 7001), 150_000)
})

// ---------------------------------------------------------------------------
// Zonas
// ---------------------------------------------------------------------------

test("zona inexistente y destino sin cobertura", () => {
  const noRule = quoteCorreoSimulation(testTariff(), quoteInput({ destination: { provinceCode: "X", locality: null, postalCode: "5000" } }))
  assert.equal(noRule.status, "insufficient_configuration")
  assert.equal(noRule.errors[0].code, "NO_ZONE")
  const doc = testDocument()
  doc.geoRules.push(geo({ id: "g-x", kind: "province", provinceCode: "X", zoneCode: "Z9" }))
  const missing = quoteCorreoSimulation(testTariff(doc), quoteInput({ destination: { provinceCode: "X", locality: null, postalCode: "5000" } }))
  assert.equal(missing.errors[0].code, "ZONE_NOT_FOUND")
  assert.ok(analyzeTariffDocument(doc).some((issue) => issue.code === "GEO_RULE_UNKNOWN_ZONE"))
})

test("precedencia: CP exacto > rango (angosto primero) > localidad > provincia; origen específico gana", () => {
  const doc = {
    zones: [1, 2, 3, 4, 5, 6].map((n) => ({ code: `Z${n}`, name: `Zona ${n}`, description: null })),
    geoRules: [
      geo({ id: "prov", kind: "province", provinceCode: "B", zoneCode: "Z1" }),
      geo({ id: "loc", kind: "locality", provinceCode: "B", locality: "La Plata", zoneCode: "Z2" }),
      geo({ id: "wide", kind: "postal_range", postalFrom: "1800", postalTo: "1999", zoneCode: "Z3" }),
      geo({ id: "narrow", kind: "postal_range", postalFrom: "1900", postalTo: "1909", zoneCode: "Z4" }),
      geo({ id: "exact", kind: "postal_code", postalCode: "1900", zoneCode: "Z5" }),
      geo({ id: "exact-origin", kind: "postal_code", postalCode: "1901", zoneCode: "Z6", originCode: "ros-17" }),
      geo({ id: "exact-generic", kind: "postal_code", postalCode: "1901", zoneCode: "Z5" }),
    ],
  }
  const at = (postalCode: string, locality: string | null = null, origin = "ros-17") => {
    const resolution = resolveZone(doc, { provinceCode: "B", postalCode, locality }, origin)
    return resolution.ok ? resolution.rule.id : resolution.code
  }
  assert.equal(at("7000"), "prov")
  assert.equal(at("7000", "La Plata Norte"), "prov") // la localidad tiene que coincidir completa
  assert.equal(at("7000", "LA PLATÁ"), "loc") // sin distinguir tildes ni mayúsculas
  assert.equal(at("7000", "la plata"), "loc")
  assert.equal(at("1850", "La Plata"), "wide")
  assert.equal(at("1905"), "narrow")
  assert.equal(at("1900"), "exact")
  assert.equal(at("1901"), "exact-origin")
  assert.equal(at("1901", null, "otro"), "exact-generic")
})

test("excepciones y exclusiones de códigos postales", () => {
  const doc = testDocument()
  doc.geoRules.push(
    geo({ id: "exc-1405", kind: "postal_code", postalCode: "1405", zoneCode: "Z1" }),
    geo({ id: "excl-1010", kind: "postal_code", postalCode: "1010", effect: "exclude", zoneCode: null }),
  )
  const exception = resolveZone(doc, { provinceCode: "C", postalCode: "1405", locality: null }, "ros-17")
  assert.equal(exception.ok && exception.zone.code, "Z1")
  const excluded = quoteCorreoSimulation(testTariff(doc), quoteInput({ destination: { provinceCode: "C", postalCode: "1010", locality: null } }))
  assert.equal(excluded.status, "unsupported")
  assert.equal(excluded.errors[0].code, "DESTINATION_EXCLUDED")
})

test("conflicto en el mismo nivel nunca elige al azar", () => {
  const doc = testDocument()
  doc.geoRules.push(
    geo({ id: "a", kind: "postal_range", postalFrom: "1100", postalTo: "1199", zoneCode: "Z1" }),
    geo({ id: "b", kind: "postal_range", postalFrom: "1150", postalTo: "1249", zoneCode: "Z3" }),
  )
  const resolution = resolveZone(doc, { provinceCode: "C", postalCode: "1193", locality: null }, "ros-17")
  assert.equal(!resolution.ok && resolution.code, "ZONE_CONFLICT")
  assert.ok(analyzeTariffDocument(doc).some((issue) => issue.code === "POSTAL_RANGE_AMBIGUOUS"))
})

test("normalización de código postal y CPA", () => {
  assert.deepEqual(normalizePostalCode(" 1193 "), { postalCode: "1193", provinceFromCpa: null })
  assert.deepEqual(normalizePostalCode("c1193abc"), { postalCode: "1193", provinceFromCpa: "C" })
  assert.equal(normalizePostalCode("119"), null)
  assert.equal(normalizePostalCode("I1193"), null)
  const mismatch = quoteCorreoSimulation(testTariff(), quoteInput({ destination: { provinceCode: "B", postalCode: "C1193ABC", locality: null } }))
  assert.equal(mismatch.errors[0].code, "PROVINCE_POSTAL_MISMATCH")
})

// ---------------------------------------------------------------------------
// Productos, variantes, cantidades y embalaje
// ---------------------------------------------------------------------------

test("producto individual: el bulto es la unidad del catálogo, sin embalaje extra", () => {
  const result = quoteCorreoSimulation(testTariff(), quoteInput())
  assert.equal(result.status, "quoted")
  assert.deepEqual(result.parcel?.dims, [20, 15, 10])
  assert.equal(result.parcel?.realWeightG, 500)
  assert.equal(result.parcel?.approximate, false)
  assert.equal(result.parcel?.extraPackagingApplied, false)
})

test("múltiples productos, variantes y cantidades", () => {
  const items = [
    item({ productId: 1, variantId: 11, weightG: 200, lengthCm: 10, widthCm: 10, heightCm: 5, quantity: 3, unitPriceCents: 100_000 }),
    item({ productId: 1, variantId: 12, weightG: 200, lengthCm: 10, widthCm: 10, heightCm: 5, quantity: 1, unitPriceCents: 100_000 }),
    item({ productId: 2, weightG: 600, lengthCm: 20, widthCm: 12, heightCm: 8, quantity: 2, unitPriceCents: 250_000 }),
  ]
  const result = quoteCorreoSimulation(testTariff(), quoteInput({ items }))
  assert.equal(result.status, "quoted")
  assert.equal(result.subtotalCents, 900_000)
  assert.equal(result.declaredValueCents, 900_000)
  assert.equal(result.parcel?.productsWeightG, 2000)
  assert.equal(result.parcel?.approximate, true)
  assert.ok(result.warnings.some((warning) => warning.code === "APPROXIMATE_PARCEL"))
  // nunca suma todas las dimensiones linealmente
  assert.ok((result.parcel?.dims[0] ?? 0) < 10 * 4 + 20 * 2)
})

test("embalaje adicional sólo si se activa explícitamente", () => {
  const doc = testDocument()
  doc.packaging = { ...doc.packaging, extraPackaging: "always", extraPackagingWeightG: 150, extraLengthCm: 2, extraWidthCm: 2, extraHeightCm: 1 }
  const result = quoteCorreoSimulation(testTariff(doc), quoteInput())
  assert.deepEqual(result.parcel?.dims, [22, 17, 11])
  assert.equal(result.parcel?.realWeightG, 650)
  assert.ok(result.warnings.some((warning) => warning.code === "EXTRA_PACKAGING_APPLIED"))
})

test("prevención de doble embalaje: caja o medidas manuales no suman márgenes", () => {
  const doc = testDocument()
  doc.packaging = {
    ...doc.packaging,
    extraPackaging: "always", extraPackagingWeightG: 150, extraLengthCm: 2, extraWidthCm: 2, extraHeightCm: 1,
    boxSelection: "smallest_fitting",
    boxes: [
      { code: "chica", label: "Chica", lengthCm: 15, widthCm: 15, heightCm: 15, tareWeightG: 80 },
      { code: "media", label: "Media", lengthCm: 25, widthCm: 20, heightCm: 12, tareWeightG: 120 },
      { code: "grande", label: "Grande", lengthCm: 40, widthCm: 30, heightCm: 30, tareWeightG: 300 },
    ],
  }
  const boxed = quoteCorreoSimulation(testTariff(doc), quoteInput())
  assert.equal(boxed.parcel?.boxCode, "media")
  assert.deepEqual(boxed.parcel?.dims, [25, 20, 12])
  assert.equal(boxed.parcel?.realWeightG, 620)
  assert.equal(boxed.parcel?.extraPackagingApplied, false)

  const manual = quoteCorreoSimulation(testTariff(doc), quoteInput({
    simulationMode: "manual",
    overrides: { lengthCm: 30, widthCm: 30, heightCm: 16, weightG: 1800, declaredValueCents: null, parcels: 1 },
  }))
  assert.equal(manual.parcel?.source, "manual")
  assert.deepEqual(manual.parcel?.dims, [30, 30, 16])
  assert.equal(manual.parcel?.realWeightG, 1800)
  assert.equal(manual.parcel?.extraPackagingApplied, false)
})

test("múltiples bultos no soportados: sin importe inventado", () => {
  const doc = testDocument()
  doc.packaging = { ...doc.packaging, maxWeightG: 5000 }
  const heavy = quoteCorreoSimulation(testTariff(doc), quoteInput({ items: [item({ weightG: 3000, quantity: 3 })] }))
  assert.equal(heavy.status, "unsupported")
  assert.equal(heavy.errors[0].code, "MULTIPLE_PARCELS_UNSUPPORTED")
  assert.equal(heavy.price, null)
  const manual = quoteCorreoSimulation(testTariff(), quoteInput({
    simulationMode: "manual",
    overrides: { lengthCm: null, widthCm: null, heightCm: null, weightG: null, declaredValueCents: null, parcels: 2 },
  }))
  assert.equal(manual.status, "unsupported")
})

test("límites por servicio", () => {
  const doc = testDocument()
  doc.packaging = { ...doc.packaging, serviceLimits: { paqar_expreso: { maxWeightG: 1000, maxSideCm: null, maxSidesSumCm: null } } }
  const express = quoteCorreoSimulation(testTariff(doc), quoteInput({ service: "paqar_expreso", items: [item({ weightG: 1500 })] }))
  assert.equal(express.status, "unsupported")
  // La unidad del catálogo supera por sí sola el límite del servicio (código específico desde CA-01).
  assert.equal(express.errors[0].code, "PRODUCT_EXCEEDS_MAX_WEIGHT")
  const side = quoteCorreoSimulation(testTariff(), quoteInput({ items: [item({ lengthCm: 210 })] }))
  assert.equal(side.errors[0].code, "PRODUCT_EXCEEDS_MAX_SIDE")
})

// ---------------------------------------------------------------------------
// Importes, recargos, seguro y bonificaciones
// ---------------------------------------------------------------------------

test("desglose: base, recargos, seguro y margen en centavos exactos", () => {
  const doc = testDocument()
  doc.rates[0] = { ...doc.rates[0], fixedSurchargeCents: 12_345, percentSurchargeBp: 333, additionalCostCents: 1 }
  doc.insurance = { mode: "percent", percentBp: 75, minCents: 0, maxCents: null }
  const result = quoteCorreoSimulation(testTariff(doc), quoteInput({ policy: { ...EMPTY_POLICY, safetyMarginBp: 500 } }))
  assert.equal(result.status, "quoted")
  const price = result.price!
  assert.equal(price.baseCents, 800_000)
  assert.equal(price.percentSurchargeCents, 26_640) // 800.000 × 3,33 %
  assert.equal(price.insuranceCents, 7_500) // $10.000 × 0,75 %
  assert.equal(price.carrierCostCents, 800_000 + 12_345 + 26_640 + 1 + 7_500)
  assert.equal(price.safetyMarginCents, applyBasisPoints(price.carrierCostCents, 500))
  assert.equal(price.logisticCostCents, price.carrierCostCents + price.safetyMarginCents)
  assert.ok(Object.values(price).filter((value) => typeof value === "number").every((value) => Number.isSafeInteger(value)))
})

test("bonificaciones: no se duplican, respetan topes y nunca dan negativo", () => {
  const policy = { ...EMPTY_POLICY, fixedBonusCents: 300_000, percentBonusBp: 5_000 }
  assert.deepEqual(computePolicy(1_000_000, 0, policy, null), { bonusCents: 500_000, customerAmountCents: 500_000, bonusReason: "percent" })
  assert.equal(computePolicy(1_000_000, 0, { ...policy, maxBonusCents: 200_000 }, null).bonusCents, 200_000)
  assert.deepEqual(computePolicy(100_000, 0, { ...EMPTY_POLICY, fixedBonusCents: 900_000 }, null), { bonusCents: 100_000, customerAmountCents: 0, bonusReason: "fixed" })
  const free = computePolicy(1_000_000, 8_000_000, { ...policy, freeShippingThresholdCents: 7_500_000 }, null)
  assert.deepEqual(free, { bonusCents: 1_000_000, customerAmountCents: 0, bonusReason: "free_shipping_threshold" })
  const capped = computePolicy(1_000_000, 8_000_000, { ...EMPTY_POLICY, freeShippingThresholdCents: 7_500_000, maxBonusCents: 600_000 }, null)
  assert.equal(capped.customerAmountCents, 400_000)
  const minimum = computePolicy(1_000_000, 0, { ...EMPTY_POLICY, fixedBonusCents: 950_000, minCustomerChargeCents: 200_000 }, null)
  assert.deepEqual(minimum, { bonusCents: 800_000, customerAmountCents: 200_000, bonusReason: "fixed" })
  assert.equal(computePolicy(1_000_000, 0, policy, 100_000).bonusCents, 100_000)
})

test("tope por margen sin costos: no se aplica y se advierte; con costos calcula rentabilidad", () => {
  const withoutCosts = quoteCorreoSimulation(testTariff(), quoteInput({ policy: { ...EMPTY_POLICY, maxProfitShareBp: 1000, fixedBonusCents: 100_000 } }))
  assert.ok(withoutCosts.warnings.some((warning) => warning.code === "PROFIT_CAP_WITHOUT_COSTS"))
  assert.equal(withoutCosts.profitability?.status, "incomplete")
  assert.equal(withoutCosts.profitability?.remainingMarginCents, null)

  const withCosts = quoteCorreoSimulation(testTariff(), quoteInput({
    items: [item({ unitCostCents: 600_000 })],
    policy: { ...EMPTY_POLICY, maxProfitShareBp: 5000, fixedBonusCents: 800_000, knownCommissionsCents: 50_000, packagingCostCents: 10_000 },
  }))
  // margen bruto 1.000.000 − 600.000 = 400.000; tope 50 % = 200.000
  assert.equal(withCosts.price?.bonusCents, 200_000)
  assert.equal(withCosts.profitability?.status, "complete")
  assert.equal(withCosts.profitability?.remainingMarginCents, 400_000 - 50_000 - 10_000 - 200_000)
})

test("prevención de envío gratuito accidental: sin tarifas no hay importe 0", () => {
  const doc = testDocument({ rates: [] })
  const result = quoteCorreoSimulation(testTariff(doc), quoteInput())
  assert.equal(result.status, "insufficient_configuration")
  assert.equal(result.price, null)
  assert.ok(analyzeTariffDocument(doc).some((issue) => issue.code === "NO_ACTIVE_RATES"))
  const empty = createEmptyTariffDocument()
  assert.equal(empty.packaging.volumetricDivisor, null)
  assert.equal(empty.rates.length, 0)
})

test("origen distinto al de la tarifa", () => {
  const result = quoteCorreoSimulation(testTariff(), quoteInput({ originCode: "otro" }))
  assert.equal(result.status, "invalid_input")
  assert.equal(result.errors[0].code, "ORIGIN_MISMATCH")
})

// ---------------------------------------------------------------------------
// Calibración y caso Rosario–CABA
// ---------------------------------------------------------------------------

test("comparación: ejemplo $12.500 vs $11.785 = +$715 (+6,07 %)", () => {
  const comparison = compareWithObservation(1_250_000, 1_178_500, 1_250_000)
  assert.equal(comparison.differenceCents, 71_500)
  assert.equal(comparison.deviationBp, 607)
  assert.equal(formatDeviation(comparison.deviationBp), "+6,07 %")
  assert.equal(comparison.direction, "over")
  assert.equal(comparison.absorbedCents, 0)
  const under = compareWithObservation(1_100_000, 1_178_500, 0)
  assert.equal(under.direction, "under")
  assert.equal(under.deviationBp, -666)
  assert.equal(under.absorbedCents, 1_178_500)
  assert.throws(() => compareWithObservation(1, 0, 0), RangeError)
})

test("métricas y sugerencias informativas sólo con evidencia suficiente", () => {
  const point = (difference: number, deviation: number) => ({ zoneCode: "Z2", service: "paqar_clasico" as const, deliveryMode: "home" as const, differenceCents: difference, deviationBp: deviation })
  assert.equal(calibrationMetrics([]).meanAbsoluteErrorCents, null)
  const metrics = calibrationMetrics([point(71_500, 607), point(-20_000, -200), point(10_000, 100)])
  assert.equal(metrics.count, 3)
  assert.equal(metrics.meanAbsoluteErrorCents, 33_833)
  assert.equal(metrics.meanAbsolutePercentErrorBp, 302)
  assert.equal(metrics.maxAbsoluteDifferenceCents, 71_500)
  assert.equal(metrics.underestimates, 1)
  assert.equal(metrics.overestimates, 2)
  assert.equal(calibrationSuggestions([point(71_500, 607), point(10_000, 100)]).length, 0)
  assert.equal(calibrationSuggestions([point(71_500, 607), point(-1, -1), point(50_000, 450)]).length, 0)
  const suggestions = calibrationSuggestions([point(71_500, 607), point(40_000, 350), point(50_000, 450)])
  assert.equal(suggestions.length, 1)
  assert.match(suggestions[0].message, /sobreestiman/)
})

test("caso Rosario–CABA: el motor calcula con su configuración, sin forzar los importes observados", () => {
  const doc = testDocument()
  // Datos del caso: 3 productos reales del ejemplo, CP 1193, domicilio.
  const automatic = quoteCorreoSimulation(testTariff(doc), quoteInput({ items: [...ROSARIO_CABA_CASE.items] }))
  assert.equal(automatic.status, "quoted")
  assert.equal(automatic.subtotalCents, 5_900_000)
  assert.equal(automatic.declaredValueCents, 5_900_000)
  assert.equal(automatic.parcel?.productsWeightG, 1590)
  assert.equal(automatic.parcel?.approximate, true)
  assert.equal(automatic.zone?.code, "Z2")

  const manual = quoteCorreoSimulation(testTariff(doc), quoteInput({
    items: [...ROSARIO_CABA_CASE.items],
    simulationMode: "manual",
    overrides: { ...ROSARIO_CABA_CASE.manual },
  }))
  assert.equal(manual.status, "quoted")
  assert.deepEqual(manual.parcel?.dims, [30, 30, 16])
  assert.equal(manual.parcel?.realWeightG, 1800)
  assert.equal(manual.parcel?.volumeCm3, 14_400)
  assert.equal(manual.parcel?.volumetricWeightG, 2880) // con el divisor de PRUEBA 5000, no oficial
  assert.equal(manual.parcel?.billableWeightG, 2880)
  assert.equal(manual.rateRuleId, "r2")
  // La tarifa de prueba no es la real: la diferencia con MiCorreo es la que dé, no 0.
  const comparison = compareWithObservation(manual.price!.carrierCostCents, ROSARIO_CABA_CASE.observed.paqar_clasico, manual.price!.customerAmountCents)
  assert.equal(comparison.differenceCents, 1_000_000 - 1_178_500)
  assert.equal(comparison.direction, "under")

  const express = quoteCorreoSimulation(testTariff(doc), quoteInput({
    items: [...ROSARIO_CABA_CASE.items], service: "paqar_expreso", simulationMode: "manual", overrides: { ...ROSARIO_CABA_CASE.manual },
  }))
  assert.equal(express.status, "quoted")
  assert.deepEqual(express.eta, { minDays: 1, maxDays: 3 })
})

test("modo automático ignora correcciones manuales enviadas por error", () => {
  const result = quoteCorreoSimulation(testTariff(), quoteInput({
    simulationMode: "automatic",
    overrides: { lengthCm: 99, widthCm: 99, heightCm: 99, weightG: 9999, declaredValueCents: null, parcels: 1 },
  }))
  assert.deepEqual(result.parcel?.dims, [20, 15, 10])
})

// ---------------------------------------------------------------------------
// Validación estructural y diferencias de versiones
// ---------------------------------------------------------------------------

test("parse estricto rechaza importes negativos, tipos inválidos y políticas no soportadas", () => {
  const valid = JSON.parse(JSON.stringify(testDocument()))
  assert.deepEqual(parseTariffDocument(valid).rates.length, 5)
  const negative = JSON.parse(JSON.stringify(testDocument()))
  negative.rates[0].baseCents = -1
  assert.throws(() => parseTariffDocument(negative), TariffValidationError)
  const decimal = JSON.parse(JSON.stringify(testDocument()))
  decimal.rates[0].baseCents = 10.5
  assert.throws(() => parseTariffDocument(decimal), TariffValidationError)
  const multi = JSON.parse(JSON.stringify(testDocument()))
  multi.multiParcelPolicy = "sum"
  assert.throws(() => parseTariffDocument(multi), /unsupported/)
  const badProvince = JSON.parse(JSON.stringify(testDocument()))
  badProvince.geoRules[0].provinceCode = "Ñ"
  assert.throws(() => parseTariffDocument(badProvince), TariffValidationError)
  const unicode = JSON.parse(JSON.stringify(testDocument()))
  unicode.zones[0].name = "Zona Ñandú — Córdoba y Güemes"
  assert.equal(parseTariffDocument(unicode).zones[0].name, "Zona Ñandú — Córdoba y Güemes")
})

test("análisis detecta duplicados, huecos y reglas geográficas en conflicto", () => {
  const doc = testDocument()
  doc.rates.push(rate({ id: "r1", zoneCode: "Z2", minWeightG: 10_000, maxWeightG: 20_000, baseCents: 1 }))
  doc.rates.push(rate({ id: "gap", zoneCode: "Z2", minWeightG: 25_000, maxWeightG: 30_000, baseCents: 1 }))
  doc.geoRules.push(geo({ id: "g-caba-2", kind: "province", provinceCode: "C", zoneCode: "Z3" }))
  const codes = analyzeTariffDocument(doc).map((issue) => issue.code)
  assert.ok(codes.includes("DUPLICATE_RATE_ID"))
  assert.ok(codes.includes("RATE_GAP"))
  assert.ok(codes.includes("GEO_RULE_CONFLICT"))
})

test("diferencias entre versiones", () => {
  const before = { metadata: { name: "A", validFrom: "2026-01-01", validUntil: null, source: null, verifiedOn: null, notes: null }, document: testDocument() }
  const nextDocument = testDocument()
  nextDocument.rates[0] = { ...nextDocument.rates[0], baseCents: 850_000 }
  nextDocument.rates.pop()
  nextDocument.packaging = { ...nextDocument.packaging, volumetricDivisor: 4000 }
  const changes = diffTariffVersions(before, { metadata: { ...before.metadata, name: "B" }, document: nextDocument })
  assert.ok(changes.some((change) => change.section === "metadata" && change.key === "name"))
  assert.ok(changes.some((change) => change.section === "rates" && change.key === "r1.baseCents" && change.after === 850_000))
  assert.ok(changes.some((change) => change.section === "rates" && change.kind === "removed" && change.key === "r5"))
  assert.ok(changes.some((change) => change.section === "packaging" && change.key === "volumetricDivisor"))
})
