import assert from "node:assert/strict"
import test from "node:test"

import { argentinaDate } from "./dates.ts"
import { quoteCorreoSimulation, type EngineTariff } from "./engine.ts"
import { item, quoteInput, testDocument, testTariff } from "./fixtures.test-support.ts"
import { simulationSnapshot } from "./history.ts"
import { CORREO_SIM_ENGINE_REGISTRY, engineCompatibility } from "./engine-versions.ts"
import { compareSimulation, reproduceSimulation, type StoredSimulationRecord } from "./reproduction.ts"
import { CORREO_SIM_ENGINE_VERSION, type QuoteInput, type QuoteResult } from "./types.ts"
import { TariffValidationError } from "./validation.ts"

// CA-02: la reproducción usa los datos originales; la comparación es una acción aparte.

const ORIGINAL_ID = "00000000-0000-4000-8000-000000000001"
const V2_ID = "00000000-0000-4000-8000-000000000002"
const SIMULATION_ID = "30000000-0000-4000-8000-000000000001"

/** Tarifa vigente sólo en el primer semestre de 2026: hoy (21/12/2026) está vencida. */
const expired: EngineTariff = testTariff(testDocument(), { id: ORIGINAL_ID, validFrom: "2026-01-01", validUntil: "2026-06-30" })

function record(tariff: EngineTariff, input: QuoteInput, createdAt = "2026-03-10T15:00:00Z"): StoredSimulationRecord {
  const result = quoteCorreoSimulation(tariff, input)
  assert.equal(result.status, "quoted")
  const { input: storedInput, comparison, ...storedResult } = simulationSnapshot(input, result)
  assert.equal(comparison, null)
  return { id: SIMULATION_ID, tariffVersionId: tariff.id as string, input: storedInput, result: storedResult, createdAt }
}

/** Reproducción con motor compatible: el resultado recalculado existe. */
function recalculated(result: QuoteResult | null): QuoteResult {
  assert.ok(result, "se esperaba un recálculo")
  return result
}

const originalInput = quoteInput({ quoteDate: "2026-03-10", items: [item({ unitPriceCents: 2_500_000, weightG: 500, lengthCm: 20, widthCm: 15, heightCm: 10 })] })

test("reproducción exacta con los datos originales", () => {
  const stored = record(expired, originalInput)
  const reproduction = reproduceSimulation(stored, expired)
  assert.equal(reproduction.exact, true)
  assert.equal(reproduction.completeness, "complete")
  assert.deepEqual(reproduction.differences, [])
  assert.equal(reproduction.quoteDate, "2026-03-10")
  assert.equal(reproduction.originCode, "ros-17")
  assert.equal(reproduction.mode, "reproduced")
  assert.equal(reproduction.engine.status, "compatible")
  assert.equal(reproduction.engine.original, CORREO_SIM_ENGINE_VERSION)
  assert.equal(reproduction.engine.current, CORREO_SIM_ENGINE_VERSION)
})

test("tarifa hoy vencida: se reproduce en su fecha original, pero una cotización de hoy no la usa", () => {
  const stored = record(expired, originalInput)
  assert.equal(recalculated(reproduceSimulation(stored, expired).result).status, "quoted")
  const today = quoteCorreoSimulation(expired, { ...originalInput, quoteDate: "2026-12-21" })
  assert.equal(today.status, "insufficient_configuration")
  assert.equal(today.errors[0].code, "TARIFF_NOT_IN_FORCE")
})

test("cambios posteriores del catálogo (precio, medidas, producto eliminado) no alteran la reproducción", () => {
  const stored = record(expired, originalInput)
  const before = reproduceSimulation(stored, expired)
  // Lo que hoy diría el catálogo: otro precio y otras medidas. La reproducción no lo consulta.
  const changedToday = quoteCorreoSimulation(expired, { ...originalInput, items: [item({ unitPriceCents: 9_900_000, weightG: 4_000, lengthCm: 60, widthCm: 50, heightCm: 40 })] })
  assert.notDeepEqual(changedToday.price, recalculated(before.result).price)
  const after = reproduceSimulation(stored, expired)
  assert.equal(after.exact, true)
  assert.deepEqual(recalculated(after.result).price, recalculated(before.result).price)
  assert.equal(recalculated(after.result).subtotalCents, 2_500_000)
})

test("cambio de versión: diferencia monetaria y porcentual sobre el costo original", () => {
  const stored = record(expired, originalInput)
  const document = testDocument()
  document.rates = document.rates.map((rate) => (rate.id === "r1" ? { ...rate, baseCents: 880_000 } : rate))
  const v2 = testTariff(document, { id: V2_ID, versionNumber: 2, validFrom: "2026-01-01", validUntil: null })
  const comparison = compareSimulation(stored, expired, v2, { comparisonDate: "2026-12-21", originCode: null })
  assert.equal(comparison.result.status, "quoted")
  assert.equal(comparison.original.carrierCostCents, 800_000)
  assert.equal(comparison.recalculated.carrierCostCents, 880_000)
  assert.equal(comparison.differenceCents, 80_000)
  assert.equal(comparison.differenceBp, 1_000)
  assert.equal(comparison.versionChanged, true)
  assert.equal(comparison.dateChanged, true)
  assert.equal(comparison.original.quoteDate, "2026-03-10")
  assert.equal(comparison.recalculated.quoteDate, "2026-12-21")
  assert.ok(comparison.parameterChanges.some((change) => change.section === "rates" && change.key.startsWith("r1")))
  assert.equal(comparison.snapshot.originalSimulationId, SIMULATION_ID)
})

test("cambio de fecha con la misma versión: dentro de la vigencia da lo mismo; fuera, no cotiza", () => {
  const stored = record(expired, originalInput)
  const inRange = compareSimulation(stored, expired, expired, { comparisonDate: "2026-05-01", originCode: null })
  assert.equal(inRange.differenceCents, 0)
  assert.equal(inRange.versionChanged, false)
  const outOfRange = compareSimulation(stored, expired, expired, { comparisonDate: "2026-12-21", originCode: null })
  assert.equal(outOfRange.result.status, "insufficient_configuration")
  assert.equal(outOfRange.differenceCents, null)
  assert.equal(outOfRange.differenceBp, null)
})

test("cambio de origen: se informa; forzar el origen original contra otra tarifa no cotiza", () => {
  const stored = record(expired, originalInput)
  const cordoba = testTariff(testDocument({ origin: { code: "cba-1", label: "Córdoba", postalCode: "5000", provinceCode: "X" } }), { id: V2_ID, validUntil: null })
  const newOrigin = compareSimulation(stored, expired, cordoba, { comparisonDate: "2026-12-21", originCode: null })
  assert.equal(newOrigin.originChanged, true)
  assert.equal(newOrigin.original.originCode, "ros-17")
  assert.equal(newOrigin.recalculated.originCode, "cba-1")
  const forced = compareSimulation(stored, expired, cordoba, { comparisonDate: "2026-12-21", originCode: "ros-17" })
  assert.equal(forced.result.status, "invalid_input")
  assert.equal(forced.result.errors[0].code, "ORIGIN_MISMATCH")
})

test("zona horaria argentina: la fecha civil es la de Buenos Aires (UTC−3)", () => {
  assert.equal(argentinaDate("2026-12-22T02:59:59Z"), "2026-12-21")
  assert.equal(argentinaDate("2026-12-22T03:00:00Z"), "2026-12-22")
  assert.throws(() => argentinaDate("no-es-fecha"), RangeError)
  // Snapshot sin fecha: se toma la fecha argentina del alta (no la UTC) y se marca incompleta.
  const stored = record(expired, originalInput, "2026-03-11T01:30:00Z")
  const withoutDate = { ...stored, input: { ...(stored.input as Record<string, unknown>), quoteDate: undefined } }
  const reproduction = reproduceSimulation(withoutDate, expired)
  assert.equal(reproduction.quoteDate, "2026-03-10")
  assert.equal(reproduction.completeness, "incomplete")
  assert.equal(reproduction.exact, false)
})

test("datos históricos insuficientes: reproducción incompleta, nunca presentada como exacta", () => {
  const stored = record(expired, originalInput)
  const legacy = { ...stored, input: { ...(stored.input as Record<string, unknown>), engineVersion: undefined, policy: undefined } }
  const reproduction = reproduceSimulation(legacy, expired)
  assert.equal(reproduction.completeness, "incomplete")
  assert.equal(reproduction.exact, false)
  assert.deepEqual(reproduction.gaps.map((gap) => gap.field).sort(), ["engineVersion", "policy"])
  // Sin versión del motor no se puede verificar compatibilidad: sólo el original guardado.
  assert.equal(reproduction.mode, "original_only")
  assert.equal(reproduction.engine.status, "missing")
  assert.equal(reproduction.result, null)

  const olderEngine = { ...stored, input: { ...(stored.input as Record<string, unknown>), engineVersion: 1 } }
  const old = reproduceSimulation(olderEngine, expired)
  assert.equal(old.exact, false)
  assert.match(old.gaps[0].message, /motor v1/)

  const broken = { ...stored, input: { originCode: "ros-17" } }
  assert.throws(() => reproduceSimulation(broken, expired), TariffValidationError)
})

test("versiones del motor (CA-02): compatible recalcula; antigua o desconocida muestra sólo el original", () => {
  const stored = record(expired, originalInput)
  const withEngine = (version: number) => ({ ...stored, input: { ...(stored.input as Record<string, unknown>), engineVersion: version } })

  // Compatible: la versión actual se reproduce a sí misma.
  assert.ok(CORREO_SIM_ENGINE_REGISTRY[CORREO_SIM_ENGINE_VERSION].reproducibleBy.includes(CORREO_SIM_ENGINE_VERSION))
  const current = reproduceSimulation(withEngine(CORREO_SIM_ENGINE_VERSION), expired)
  assert.equal(current.mode, "reproduced")
  assert.equal(current.exact, true)

  // Antigua (v1, registrada pero sin implementación vigente): no se recalcula.
  const old = reproduceSimulation(withEngine(1), expired)
  assert.equal(old.mode, "original_only")
  assert.equal(old.engine.status, "unavailable")
  assert.equal(old.exact, false)
  assert.equal(old.recalculated, null)
  assert.equal(old.result, null)
  assert.deepEqual(old.differences, [])
  assert.equal(old.original.carrierCostCents, current.original.carrierCostCents)
  assert.match(old.engine.message, /no es una reproducción exacta/)
  assert.match(old.engine.message, /Comparar/)

  // Desconocida (posterior o inventada): tampoco.
  const unknown = reproduceSimulation(withEngine(99), expired)
  assert.equal(unknown.mode, "original_only")
  assert.equal(unknown.engine.status, "unknown")
  assert.equal(unknown.result, null)
  assert.match(unknown.engine.message, /v99/)

  // Compatibilidad explícita entre versiones distintas (registro preparado para el futuro).
  assert.equal(engineCompatibility(1, 3).status, "unavailable")
  assert.equal(engineCompatibility(2, 3).status, "compatible")
  assert.equal(engineCompatibility(3, 2).status, "unavailable")
  assert.equal(engineCompatibility(null).reproducible, false)

  // Comparar con el motor actual es otra operación: se calcula, pero informa que no es reproducción.
  const comparison = compareSimulation(withEngine(1), expired, testTariff(testDocument(), { id: V2_ID, validUntil: null }), { comparisonDate: "2026-12-21", originCode: null })
  assert.equal(comparison.engine.reproducible, false)
  assert.equal(comparison.engine.original, 1)
  assert.ok(comparison.gaps.some((gap) => gap.field === "engineVersion"))
})

test("una simulación guardada con el motor v2 se reproduce exacta, con sus medidas sin normalizar", () => {
  const input = quoteInput({ quoteDate: "2026-03-10", items: [item({ unitPriceCents: 2_500_000, weightG: 500, lengthCm: 20.4, widthCm: 15.2, heightCm: 10.1 })] })
  const { input: storedInput, comparison: _comparison, ...result } = simulationSnapshot(input, quoteCorreoSimulation(expired, input, 2))
  assert.equal(_comparison, null)
  const stored: StoredSimulationRecord = { id: SIMULATION_ID, tariffVersionId: ORIGINAL_ID, input: { ...storedInput, engineVersion: 2 }, result, createdAt: "2026-03-10T15:00:00Z" }
  const reproduction = reproduceSimulation(stored, expired)
  assert.equal(reproduction.exact, true)
  assert.deepEqual(recalculated(reproduction.result).parcel?.dims, [20.4, 15.2, 10.1])
  assert.deepEqual(quoteCorreoSimulation(expired, input).parcel?.dims, [21, 16, 11])
})

test("la reproducción exige la versión original de la tarifa", () => {
  const stored = record(expired, originalInput)
  assert.throws(() => reproduceSimulation(stored, testTariff(testDocument(), { id: V2_ID })), RangeError)
})

test("inmutabilidad: reproducir y comparar no modifican el registro guardado", () => {
  const stored = record(expired, originalInput)
  const snapshot = structuredClone(stored)
  const deepFreeze = (value: unknown): unknown => {
    if (value && typeof value === "object") {
      Object.values(value).forEach(deepFreeze)
      Object.freeze(value)
    }
    return value
  }
  deepFreeze(stored)
  reproduceSimulation(stored, expired)
  compareSimulation(stored, expired, testTariff(testDocument(), { id: V2_ID, validUntil: null }), { comparisonDate: "2026-12-21", originCode: null })
  assert.deepEqual(stored, snapshot)
})
