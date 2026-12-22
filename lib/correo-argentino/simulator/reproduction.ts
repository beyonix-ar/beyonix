/**
 * Reproducción histórica y comparación de simulaciones guardadas (CA-02).
 * Puro: sin E/S. Dos acciones distintas:
 *
 *   A. Reproducir: recalcula con TODO lo original (fecha de cálculo, origen,
 *      productos con los precios y medidas de ese momento, correcciones,
 *      política, servicio y la misma versión inmutable de la tarifa). Una
 *      tarifa hoy vencida se evalúa en su fecha original. Es de sólo lectura:
 *      nunca se guarda ni habilita una cotización comercial.
 *   B. Comparar: recalcula el mismo escenario con otra versión, otra fecha y,
 *      si corresponde, otro origen; informa las diferencias. Puede guardarse
 *      como un registro nuevo enlazado; la simulación original no cambia.
 */

import { deviationBasisPoints } from "./calibration.ts"
import { argentinaDate } from "./dates.ts"
import { diffTariffVersions, type TariffChange } from "./diff.ts"
import { quoteCorreoSimulation, type EngineTariff } from "./engine.ts"
import { parseStoredSimulationInput, type StoredInputGap } from "./request.ts"
import { engineCompatibility, type EngineCompatibility } from "./engine-versions.ts"
import type { QuoteInput, QuoteResult, TariffMetadata } from "./types.ts"

export interface StoredSimulationRecord {
  id: string
  tariffVersionId: string
  input: unknown
  result: unknown
  createdAt: string
}

/** Resumen del resultado guardado, leído de forma defensiva. */
export interface StoredOutcome {
  status: string
  carrierCostCents: number | null
  customerAmountCents: number | null
  billableWeightG: number | null
  zoneCode: string | null
  rateRuleId: string | null
}

export interface OutcomeDifference {
  field: keyof Omit<StoredOutcome, "status"> | "status"
  original: string | number | null
  recalculated: string | number | null
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)
const safeInt = (value: unknown) => (Number.isSafeInteger(value) ? (value as number) : null)
const text = (value: unknown) => (typeof value === "string" ? value : null)

export function readStoredOutcome(result: unknown): StoredOutcome {
  const source = isObject(result) ? result : {}
  const price = isObject(source.price) ? source.price : {}
  const parcel = isObject(source.parcel) ? source.parcel : {}
  const zone = isObject(source.zone) ? source.zone : {}
  return {
    status: text(source.status) ?? "desconocido",
    carrierCostCents: safeInt(price.carrierCostCents),
    customerAmountCents: safeInt(price.customerAmountCents),
    billableWeightG: safeInt(parcel.billableWeightG),
    zoneCode: text(zone.code),
    rateRuleId: text(source.rateRuleId),
  }
}

export function outcomeOf(result: QuoteResult): StoredOutcome {
  return readStoredOutcome(result)
}

export function outcomeDifferences(original: StoredOutcome, recalculated: StoredOutcome): OutcomeDifference[] {
  const fields = ["status", "carrierCostCents", "customerAmountCents", "billableWeightG", "zoneCode", "rateRuleId"] as const
  return fields
    .filter((field) => original[field] !== recalculated[field])
    .map((field) => ({ field, original: original[field], recalculated: recalculated[field] }))
}

function loadStored(record: StoredSimulationRecord) {
  return parseStoredSimulationInput(record.input, argentinaDate(record.createdAt))
}

export interface ReproductionResult {
  /**
   * reproduced: el motor actual es compatible con la versión guardada y se
   * recalculó. original_only: la versión del motor no está disponible (CA-02):
   * NO se recalcula; sólo se muestra el resultado original guardado.
   */
  mode: "reproduced" | "original_only"
  /** Exacta sólo si el motor es compatible, no faltan datos del snapshot Y el resultado coincide con el guardado. */
  exact: boolean
  /** complete: el snapshot tiene todo lo necesario; incomplete: faltan datos (ver gaps). */
  completeness: "complete" | "incomplete"
  gaps: StoredInputGap[]
  differences: OutcomeDifference[]
  quoteDate: string
  originCode: string
  engine: EngineCompatibility
  original: StoredOutcome
  /** null en original_only. */
  recalculated: StoredOutcome | null
  /** null en original_only. */
  result: QuoteResult | null
}

/** A. Reproducción con los datos originales. `originalTariff` debe ser la versión guardada (inmutable). */
export function reproduceSimulation(record: StoredSimulationRecord, originalTariff: EngineTariff): ReproductionResult {
  if (originalTariff.id !== record.tariffVersionId) throw new RangeError("La reproducción exige la versión original de la tarifa.")
  const stored = loadStored(record)
  const engine = engineCompatibility(stored.engineVersion)
  const original = readStoredOutcome(record.result)
  const completeness = stored.gaps.length === 0 ? "complete" : "incomplete"
  if (!engine.reproducible) {
    return {
      mode: "original_only",
      exact: false,
      completeness,
      gaps: stored.gaps,
      differences: [],
      quoteDate: stored.input.quoteDate,
      originCode: stored.input.originCode,
      engine,
      original,
      recalculated: null,
      result: null,
    }
  }
  const result = quoteCorreoSimulation(originalTariff, stored.input, engine.original ?? undefined)
  const recalculated = outcomeOf(result)
  const differences = outcomeDifferences(original, recalculated)
  return {
    mode: "reproduced",
    exact: completeness === "complete" && differences.length === 0,
    completeness,
    gaps: stored.gaps,
    differences,
    quoteDate: stored.input.quoteDate,
    originCode: stored.input.originCode,
    engine,
    original,
    recalculated,
    result,
  }
}

export interface ComparisonOptions {
  comparisonDate: string
  /** null = origen de la nueva versión. */
  originCode: string | null
}

export interface ComparisonResult {
  input: QuoteInput
  result: QuoteResult
  gaps: StoredInputGap[]
  original: StoredOutcome & { tariffVersionId: string; quoteDate: string; originCode: string }
  recalculated: StoredOutcome & { tariffVersionId: string; quoteDate: string; originCode: string }
  /** Recalculado − original, sobre el costo estimado Correo. null si alguno no tiene importe. */
  differenceCents: number | null
  /** Sobre el costo original, mismo redondeo que la calibración. */
  differenceBp: number | null
  originChanged: boolean
  dateChanged: boolean
  versionChanged: boolean
  /** Compatibilidad del motor actual con el que calculó el original: una comparación nunca es una reproducción. */
  engine: EngineCompatibility
  parameterChanges: TariffChange[]
  /** Lo que se guarda en el registro de comparación. */
  snapshot: ComparisonSnapshot
}

export interface ComparisonSnapshot {
  originalSimulationId: string
  originalTariffVersionId: string
  originalQuoteDate: string
  originalOriginCode: string
  originalCarrierCostCents: number | null
  comparisonDate: string
  comparisonOriginCode: string
  differenceCents: number | null
  differenceBp: number | null
  parameterChanges: number
}

const metadataOf = (tariff: EngineTariff): TariffMetadata => ({
  name: tariff.name, validFrom: tariff.validFrom, validUntil: tariff.validUntil, source: null, verifiedOn: null, notes: null,
})

/** B. Comparación con otra versión, fecha y origen. */
export function compareSimulation(
  record: StoredSimulationRecord,
  originalTariff: EngineTariff | null,
  newTariff: EngineTariff,
  options: ComparisonOptions,
): ComparisonResult {
  const stored = loadStored(record)
  const originCode = options.originCode ?? newTariff.document.origin.code
  const input: QuoteInput = { ...stored.input, quoteDate: options.comparisonDate, originCode }
  const result = quoteCorreoSimulation(newTariff, input)
  const original = readStoredOutcome(record.result)
  const recalculated = outcomeOf(result)
  const differenceCents = original.carrierCostCents != null && recalculated.carrierCostCents != null
    ? recalculated.carrierCostCents - original.carrierCostCents
    : null
  const differenceBp = differenceCents != null && original.carrierCostCents != null && original.carrierCostCents > 0
    ? deviationBasisPoints(differenceCents, original.carrierCostCents)
    : null
  const parameterChanges = originalTariff
    ? diffTariffVersions({ metadata: metadataOf(originalTariff), document: originalTariff.document }, { metadata: metadataOf(newTariff), document: newTariff.document })
    : []
  const originalSide = { ...original, tariffVersionId: record.tariffVersionId, quoteDate: stored.input.quoteDate, originCode: stored.input.originCode }
  const newSide = { ...recalculated, tariffVersionId: newTariff.id ?? "", quoteDate: options.comparisonDate, originCode }
  return {
    input,
    result,
    gaps: stored.gaps,
    original: originalSide,
    recalculated: newSide,
    differenceCents,
    differenceBp,
    originChanged: originCode !== stored.input.originCode,
    dateChanged: options.comparisonDate !== stored.input.quoteDate,
    versionChanged: newTariff.id !== record.tariffVersionId,
    engine: engineCompatibility(stored.engineVersion),
    parameterChanges,
    snapshot: {
      originalSimulationId: record.id,
      originalTariffVersionId: record.tariffVersionId,
      originalQuoteDate: stored.input.quoteDate,
      originalOriginCode: stored.input.originCode,
      originalCarrierCostCents: original.carrierCostCents,
      comparisonDate: options.comparisonDate,
      comparisonOriginCode: originCode,
      differenceCents,
      differenceBp,
      parameterChanges: parameterChanges.length,
    },
  }
}
