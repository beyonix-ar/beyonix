import assert from "node:assert/strict"
import test from "node:test"

import { buildBaselineTariff, missingValidations, sameTariffContent } from "./baseline.ts"
import type { TariffEvidence } from "./types.ts"
import { applySuggestions, compareCase, coverage, coverageNotice, evidenceSuggestions, findRepeatedCase, quoteEvidence, quotePackage, reproduceCases, sameObservation, validationMetrics } from "./evidence.ts"
import type { EvidenceCase, TariffDocument } from "./types.ts"
import { analyzeTariffDocument, hasBlockingIssues, parseTariffDocument } from "./validation.ts"

const { document, metadata } = buildBaselineTariff()
/** Como se generaba antes de sumar las validaciones independientes. */
const original: TariffDocument = { ...document, evidence: { ...document.evidence!, cases: document.evidence!.cases.filter((item) => item.role !== "validation") } satisfies TariffEvidence }
const HOME = { service: "paqar_clasico", deliveryMode: "home" } as const
const CABA = { postalCode: "1193", provinceCode: "C", locality: null }

let sequence = 0
const observation = (values: Partial<EvidenceCase> = {}): EvidenceCase => ({
  id: `nuevo-${++sequence}`, role: "validation", ...HOME, ...CABA, dims: [20, 15, 10], weightG: 1000, contentValueCents: null, observedCents: 1_084_100,
  observedOn: "2027-01-10", source: "MiCorreo", notes: null, estimatedCents: null, recordedAt: null, recordedBy: null, ...values,
})
const withCases = (...cases: EvidenceCase[]): TariffDocument => ({ ...document, evidence: { ...document.evidence!, cases: [...document.evidence!.cases, ...cases] } })
const price = (doc: TariffDocument, values: Partial<EvidenceCase>) => quotePackage(doc, observation(values)).price?.carrierCostCents ?? null
const code = (values: Partial<EvidenceCase>) => quotePackage(document, observation(values)).errors[0]?.code

test("tarifario generado: completo, válido y estable", () => {
  assert.equal(metadata.name, "PAQ.AR Clásico - Domicilio - Rosario 17 - Dic 2026")
  assert.equal(metadata.verifiedOn, null, "es experimental: no se declara verificado")
  assert.deepEqual([document.zones.length, document.geoRules.length, document.rates.length], [4, 6, 20])
  assert.ok(document.geoRules.every((rule) => rule.kind === "postal_code"), "nunca una provincia entera")
  assert.ok(document.rates.every((rate) => rate.service === "paqar_clasico"), "sin tarifario de Expreso")
  assert.equal(hasBlockingIssues(analyzeTariffDocument(document, metadata, "2026-12-22")), false)
  assert.deepEqual(parseTariffDocument(JSON.parse(JSON.stringify(document))), document, "sobrevive a guardarse")
  assert.ok(sameTariffContent(document, buildBaselineTariff().document))
})

test("las 43 cotizaciones de Clásico se reproducen con las reglas generales", () => {
  const cases = document.evidence!.cases
  assert.equal(cases.length, 49)
  assert.deepEqual(["construction", "reference", "validation"].map((role) => cases.filter((item) => item.role === role).length), [42, 2, 5])
  assert.equal(cases.filter((item) => item.service === "paqar_expreso").length, 1)
  const rows = reproduceCases(document)
  assert.equal(rows.length, 43)
  assert.deepEqual(rows.filter((row) => row.differenceCents !== 0), [])
  // Sin ninguna cotización guardada, el precio es el mismo: el motor no mira la evidencia.
  const bare = { ...document, evidence: undefined }
  for (const { item } of rows) assert.equal(quotePackage(bare, item).price?.carrierCostCents, item.observedCents, item.id)
})

test("límites de peso al gramo, en las cuatro zonas", () => {
  const destinations = [["2000", "S"], ["1193", "C"], ["5500", "M"], ["9410", "V"]] as const
  const tiers = [1000, 2000, 3000, 5000, 10_000]
  for (const [zone, [postalCode, provinceCode]] of destinations.entries()) {
    const amounts = document.rates.filter((rate) => rate.zoneCode === `Z${zone + 1}`).map((rate) => rate.baseCents)
    for (const [index, limit] of tiers.entries()) {
      const at = (weightG: number) => price(document, { postalCode, provinceCode, weightG })
      assert.deepEqual([at(limit - 1), at(limit), at(limit + 1)], [amounts[index], amounts[index], amounts[index + 1] ?? null], `${postalCode} ${limit}`)
    }
  }
  assert.equal(code({ weightG: 10_001 }), "NO_RATE_FOR_WEIGHT", "no se extrapola")
})

test("peso volumétrico: límites, redondeos y divisor configurable", () => {
  assert.equal(price(document, { dims: [30, 20, 10] }), 1_084_100, "1000 g volumétricos exactos")
  assert.equal(price(document, { dims: [30, 20, 11] }), 1_116_100, "1100 g")
  assert.equal(price(document, { dims: [30, 20, 30] }), 1_178_500, "3000 g exactos")
  assert.equal(price(document, { dims: [30, 20, 31] }), 1_792_900, "3100 g")
  assert.equal(price(document, { dims: [50, 40, 30] }), 2_398_000, "10000 g exactos")
  assert.equal(code({ dims: [50, 40, 31] }), "NO_RATE_FOR_WEIGHT")
  assert.equal(price(document, { dims: [30, 19.2, 10] }), price(document, { dims: [30, 20, 10] }), "las medidas se declaran enteras, hacia arriba")
  assert.equal(price(document, { dims: [30, 20, 10.1] }), 1_116_100)
  const divisor5000 = { ...document, packaging: { ...document.packaging, volumetricDivisor: 5000 } }
  assert.equal(price(divisor5000, { dims: [30, 20, 10] }), 1_116_100)
})

test("sin cobertura: ni precio inventado ni gratis, con un mensaje simple", () => {
  for (const [postalCode, provinceCode] of [["2001", "S"], ["5001", "X"], ["1000", "C"], ["8300", "Q"]]) {
    const result = quotePackage(document, observation({ postalCode, provinceCode }))
    assert.equal(result.price, null)
    assert.match(coverageNotice(result)!, /Cobertura pendiente/)
  }
  assert.match(coverageNotice(quotePackage(document, observation({ weightG: 12_000 })))!, /12 kg/)
  assert.equal(coverageNotice(quotePackage(document, observation())), null)
  assert.equal(code({ service: "paqar_expreso" }), "NO_RATES_FOR_SCOPE")
})

test("validaciones independientes: cinco predicciones exactas, separadas de las que armaron la tarifa", () => {
  const cases = document.evidence!.cases.filter((item) => item.role === "validation")
  assert.deepEqual(cases.map((item) => [item.postalCode, item.dims.join("x"), item.weightG, item.observedCents, item.observedOn, item.contentValueCents]), [
    ["5000", "20x15x10", 2000, 1_116_100, "2026-12-22", 10_000_000], ["5000", "20x15x10", 5000, 1_792_900, "2026-12-22", 10_000_000],
    ["4400", "20x15x10", 2000, 1_219_500, "2026-12-22", 10_000_000], ["4400", "20x15x10", 5000, 2_009_000, "2026-12-22", 10_000_000],
    ["1193", "58x33x12", 2200, 1_792_900, "2026-12-22", 10_000_000],
  ])
  assert.ok(cases.every((item) => item.estimatedCents === item.observedCents && quotePackage(original, item).price?.carrierCostCents === item.observedCents))
  const metrics = validationMetrics(document)
  assert.deepEqual([metrics.count, metrics.meanAbsoluteErrorCents, metrics.withoutEstimate], [5, 0, 0])
  assert.ok(reproduceCases(document).every((row) => row.item.role !== "validation"), "no inflan la reproducción")
  assert.deepEqual(coverage(document, HOME).counts, { observed: 30, inferred: 0, conflict: 0, pending: 0 })
  assert.deepEqual(evidenceSuggestions(document), [])
  assert.ok(sameTariffContent(document, original), "zonas e importes no cambian")
  assert.deepEqual([missingValidations(original.evidence!.cases).length, missingValidations(document.evidence!.cases).length], [5, 0])
  // Si una ya se había registrado a mano, no se suma otra vez.
  assert.equal(missingValidations([...original.evidence!.cases, { ...cases[0], id: "a-mano", locality: null, notes: null }]).length, 4)
})

test("mismo contenido: ignora orden de medidas y forma Unicode, detecta cualquier dato distinto", () => {
  const item = observation({ locality: "Córdoba", notes: "Año" })
  assert.ok(sameObservation(item, { ...item, dims: [10, 15, 20], locality: " Co\u0301rdoba ", notes: "An\u0303o" }))
  assert.ok(sameObservation({ ...item, notes: null }, { ...item, notes: " " }))
  const changes: Array<Partial<EvidenceCase>> = [{ service: "paqar_expreso" }, { deliveryMode: "branch" }, { postalCode: "1194" }, { provinceCode: "B" }, { locality: null }, { dims: [21, 15, 10] }, { weightG: 1001 }, { contentValueCents: 0 }, { observedCents: 1 }, { observedOn: "2027-01-11" }, { source: "Otra" }, { notes: null }]
  for (const change of changes) assert.equal(sameObservation(item, { ...item, ...change }), false, JSON.stringify(change))
})

test("un cambio de zona posterior se propone aunque las cotizaciones anteriores coincidieran con la zona vieja", () => {
  const cordoba = { postalCode: "5000", provinceCode: "X" }
  const [suggestion] = evidenceSuggestions(withCases(observation({ ...cordoba, weightG: 2000, observedCents: 1_219_500 }), observation({ ...cordoba, weightG: 5000, observedCents: 2_009_000, observedOn: "2027-01-12" })))
  assert.deepEqual([suggestion.kind, suggestion.zoneCode, suggestion.ready, suggestion.caseIds.length], ["assign_zone", "Z3", true, 2])
})

test("cobertura original: 26 celdas observadas y 4 inferidas (Córdoba y Salta en 2 y 5 kg)", () => {
  const { rows, counts, boundaries, uncovered } = coverage(original, HOME)
  assert.deepEqual(counts, { observed: 26, inferred: 4, conflict: 0, pending: 0 })
  assert.deepEqual(rows.flatMap((row) => row.cells.filter((cell) => cell.level === "inferred").map((cell) => [row.postalCode, cell.maxWeightG])), [["5000", 2000], ["5000", 5000], ["4400", 2000], ["4400", 5000]])
  assert.deepEqual(boundaries.find((item) => item.maxWeightG === 3000), { maxWeightG: 3000, observedUpToG: 3000, nextFromG: 3100 })
  assert.deepEqual(uncovered, [])
})

test("respaldo de cada importe: observado, deducido, inferido, sin verificar o contradicho", () => {
  const level = (doc: TariffDocument, values: Partial<EvidenceCase>) => {
    const item = observation(values)
    return quoteEvidence(doc, item, quotePackage(doc, item))?.level ?? null
  }
  assert.equal(level(document, { weightG: 2000 }), "observed")
  assert.equal(level(document, { weightG: 1500 }), "deduced")
  assert.equal(level(original, { postalCode: "5000", provinceCode: "X", weightG: 2000 }), "inferred")
  assert.equal(level(document, { postalCode: "5000", provinceCode: "X", weightG: 2000 }), "observed")
  assert.equal(level({ ...document, evidence: { schemaVersion: 1, baseline: null, cases: [] } }, {}), "pending")
  assert.equal(level({ ...document, evidence: undefined }, {}), null)
  // Editar un importe deja en evidencia que ya no coincide con lo observado.
  const edited = { ...document, rates: document.rates.map((rate) => (rate.id === "z2-1000" ? { ...rate, baseCents: 1 } : rate)) }
  assert.equal(level(edited, {}), "conflict")
  assert.ok(reproduceCases(edited).some((row) => row.differenceCents !== 0))
})

test("comparación: diferencia, causa y zona o escalón compatible", () => {
  const exact = compareCase(document, observation())
  assert.deepEqual([exact.differenceCents, exact.deviationBp, exact.cause.code], [0, 0, "exact"])
  const newZone = compareCase(document, observation({ postalCode: "3000", provinceCode: "S", observedCents: 1_084_100 }))
  assert.deepEqual([newZone.estimatedCents, newZone.cause.code, newZone.compatible[0].zoneCode], [null, "compatible_zone", "Z2"])
  assert.equal(compareCase(document, observation({ observedCents: 1_180_800 })).cause.code, "other_zone")
  const tier = compareCase(document, observation({ observedCents: 1_792_900 }))
  assert.deepEqual([tier.cause.code, tier.compatible[0].maxWeightG, tier.compatible[0].sameTier], ["other_tier", 5000, false])
  const unknown = compareCase(document, observation({ observedCents: 1_200_000 }))
  assert.deepEqual([unknown.cause.code, unknown.differenceCents], ["unknown", -115_900])
  assert.equal(compareCase(document, observation({ service: "paqar_expreso", observedCents: 1_621_100 })).cause.code, "no_service")
})

test("zonas nuevas: un escalón es indicio, dos lo proponen, una contradicción lo descarta", () => {
  const santaFe = { postalCode: "3000", provinceCode: "S", locality: "Santa Fe" }
  const first = observation({ ...santaFe, observedCents: 1_084_100 })
  const [hint] = evidenceSuggestions(withCases(first))
  assert.deepEqual([hint.kind, hint.zoneCode, hint.ready], ["assign_zone", "Z2", false])
  assert.equal(applySuggestions(withCases(first), [hint.id]), null, "un indicio no se puede aplicar")
  // Otro paquete del MISMO escalón no es una coincidencia independiente.
  assert.equal(evidenceSuggestions(withCases(first, observation({ ...santaFe, weightG: 900, observedCents: 1_084_100 })))[0].ready, false)

  const doc = withCases(first, observation({ ...santaFe, weightG: 3000, observedCents: 1_178_500 }))
  const [ready] = evidenceSuggestions(doc)
  assert.equal(ready.ready, true)
  const applied = applySuggestions(doc, [ready.id])!
  assert.equal(price(applied, { ...santaFe, weightG: 5000 }), 1_792_900)
  assert.equal(price(applied, { postalCode: "3001", provinceCode: "S" }), null, "sólo ese código postal")
  assert.deepEqual(applied.evidence!.cases.slice(-2).map((item) => item.role), ["construction", "construction"], "ya no cuentan como validación")
  assert.deepEqual(evidenceSuggestions(applied), [])
  assert.doesNotThrow(() => parseTariffDocument(applied))
  assert.equal(doc.geoRules.length, 6, "no modifica el original")

  const contradicted = withCases(first, observation({ ...santaFe, weightG: 3000, observedCents: 1_329_300 }))
  assert.deepEqual(evidenceSuggestions(contradicted), [])
})

test("importes: hacen falta dos cotizaciones independientes y concordantes", () => {
  const one = observation({ observedCents: 1_200_000 })
  assert.equal(evidenceSuggestions(withCases(one))[0].ready, false)
  const otherContent = observation({ observedCents: 1_200_000, contentValueCents: 5_000_000 })
  assert.equal(evidenceSuggestions(withCases(one, otherContent))[0].ready, false, "cambiar sólo el valor del contenido no es otra prueba")
  const cordoba = observation({ postalCode: "5000", provinceCode: "X", observedCents: 1_200_000 })
  const doc = withCases(one, cordoba)
  const [suggestion] = evidenceSuggestions(doc)
  assert.deepEqual([suggestion.kind, suggestion.ready, suggestion.rate], ["update_rate", true, { id: "z2-1000", baseCents: 1_200_000 }])
  const applied = applySuggestions(doc, [suggestion.id])!
  assert.equal(price(applied, {}), 1_200_000)
  assert.deepEqual(evidenceSuggestions(applied), [])
  assert.equal(coverage(applied, HOME).rows.find((row) => row.postalCode === "1193")!.cells[0].level, "observed", "vale la cotización más reciente")
  assert.equal(evidenceSuggestions(withCases(one, { ...cordoba, observedCents: 1_210_000 }))[0].ready, false)
  assert.equal(applySuggestions(doc, [suggestion.id, "inexistente"]), null)
})

test("precisión: sólo cotizaciones nuevas, nunca las que armaron la tarifa", () => {
  assert.equal(validationMetrics(original).count, 0)
  const metrics = validationMetrics(withCases(observation({ observedCents: 1_000_000, estimatedCents: 1_084_100 }), observation({ postalCode: "3000", provinceCode: "S" })))
  assert.deepEqual([metrics.count, metrics.withoutEstimate], [6, 1])
})

test("repetidas: el mismo paquete, destino, fecha e importe se detecta aunque cambie el orden de las medidas", () => {
  const item = observation()
  assert.equal(findRepeatedCase([item], { ...item, dims: [10, 20, 15] })?.id, item.id)
  assert.equal(findRepeatedCase([item], { ...item, observedOn: "2027-01-11" }), null)
})
