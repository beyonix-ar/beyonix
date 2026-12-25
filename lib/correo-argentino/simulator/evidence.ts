/**
 * Respaldo de una tarifa con cotizaciones leídas en MiCorreo: qué está
 * comprobado, qué se infiere, qué falta, y qué correcciones sugieren las
 * observaciones nuevas. Puro y sin E/S. Todo precio sale del motor
 * (quoteCorreoSimulation): acá no hay importes ni excepciones por caso.
 *
 * Nada se corrige solo: las sugerencias se aplican cuando alguien las acepta.
 */

import { calibrationMetrics, deviationBasisPoints, type CalibrationMetrics } from "./calibration.ts"
import { EMPTY_POLICY, quoteCorreoSimulation } from "./engine.ts"
import { buildSimParcel } from "./parcel.ts"
import { inRange } from "./rates.ts"
import type { CorreoSimDeliveryMode, CorreoSimService, EvidenceCase, GeoRule, QuoteResult, RateRule, SimZone, TariffDocument } from "./types.ts"
import { coverageMatchesOrigin, normalizeLocality, resolveZone } from "./zones.ts"

export type ObservedPackage = Pick<EvidenceCase, "service" | "deliveryMode" | "postalCode" | "provinceCode" | "locality" | "dims" | "weightG" | "contentValueCents">
/** Lo que informa quien registra una cotización; el resto de EvidenceCase lo pone el servidor. */
export type ObservedQuote = Omit<EvidenceCase, "role" | "estimatedCents" | "recordedAt" | "recordedBy">
export interface RateScope { service: CorreoSimService; deliveryMode: CorreoSimDeliveryMode }

const inScope = (scope: RateScope) => (item: RateScope) => item.service === scope.service && item.deliveryMode === scope.deliveryMode
export const evidenceCases = (document: TariffDocument) => document.evidence?.cases ?? []

/** Cotiza el paquete observado con las reglas generales de la tarifa. */
export function quotePackage(document: TariffDocument, item: ObservedPackage): QuoteResult {
  return quoteCorreoSimulation({ id: null, name: "Tarifa", versionNumber: null, status: "published", validFrom: "2000-01-01", validUntil: null, document }, {
    originCode: document.origin.code,
    destination: { postalCode: item.postalCode, provinceCode: item.provinceCode, locality: item.locality },
    service: item.service, deliveryMode: item.deliveryMode, items: [], simulationMode: "manual",
    overrides: { lengthCm: item.dims[0], widthCm: item.dims[1], heightCm: item.dims[2], weightG: item.weightG, declaredValueCents: item.contentValueCents ?? 0, parcels: 1 },
    policy: { ...EMPTY_POLICY }, quoteDate: "2000-01-01",
  })
}

const estimateOf = (document: TariffDocument, item: ObservedPackage) => quotePackage(document, item).price?.carrierCostCents ?? null

const postalRule = (item: Pick<ObservedPackage, "postalCode" | "provinceCode">, zoneCode: string, id: string, notes: string | null): GeoRule => ({
  id, kind: "postal_code", effect: "include", zoneCode, provinceCode: item.provinceCode, locality: null, postalCode: item.postalCode, postalFrom: null, postalTo: null, originCode: null, notes,
})

/** Qué costaría el mismo paquete si su destino fuera de esa zona. */
const estimateInZone = (document: TariffDocument, item: ObservedPackage, zoneCode: string) =>
  estimateOf({ ...document, geoRules: [postalRule(item, zoneCode, "hipotesis", null)] }, item)

function billableWeight(document: TariffDocument, item: ObservedPackage): number | null {
  const outcome = buildSimParcel([], { lengthCm: item.dims[0], widthCm: item.dims[1], heightCm: item.dims[2], weightG: item.weightG, declaredValueCents: null, parcels: 1 }, document.packaging, item.service)
  return outcome.ok ? outcome.parcel.billableWeightG : null
}

const ratesOf = (document: TariffDocument, zoneCode: string, scope: RateScope) =>
  document.rates.filter((rate) => rate.active && rate.zoneCode === zoneCode && inScope(scope)(rate)).sort((a, b) => a.minWeightG - b.minWeightG)

const zoneOf = (document: TariffDocument, item: Pick<ObservedPackage, "postalCode" | "provinceCode" | "locality">): SimZone | null => {
  const zone = resolveZone(document, item, document.origin.code)
  return zone.ok ? zone.zone : null
}

const sameDestination = (a: Pick<ObservedPackage, "postalCode" | "provinceCode">, b: Pick<ObservedPackage, "postalCode" | "provinceCode">) =>
  a.postalCode === b.postalCode && a.provinceCode === b.provinceCode

// ---------------------------------------------------------------------------
// Nivel de respaldo
// ---------------------------------------------------------------------------

/**
 * observed: ese destino, con ese mismo peso facturable, se cotizó y coincide.
 * deduced:  ese destino se cotizó con otro peso del mismo escalón.
 * inferred: sólo se cotizó en otro destino de la zona.
 * conflict: la última cotización de ese destino da otro importe.
 * pending:  no hay ninguna cotización que lo respalde.
 */
export type EvidenceLevel = "observed" | "deduced" | "inferred" | "conflict" | "pending"

export const EVIDENCE_LEVEL_LABELS: Record<EvidenceLevel, string> = {
  observed: "Cotización observada",
  deduced: "Escalón deducido",
  inferred: "Importe inferido",
  conflict: "No coincide",
  pending: "Sin verificar",
}

export interface LocatedCase { item: EvidenceCase; zoneCode: string | null; billableWeightG: number | null; estimatedCents: number | null }

const locatedByDocument = new WeakMap<TariffDocument, LocatedCase[]>()

/** Cada cotización ubicada en la tarifa actual (zona, peso facturable y estimación). Se calcula una vez por documento, que no se modifica. */
export function locateCases(document: TariffDocument): LocatedCase[] {
  let located = locatedByDocument.get(document)
  if (!located) {
    located = evidenceCases(document).map((item) => ({ item, zoneCode: zoneOf(document, item)?.code ?? null, billableWeightG: billableWeight(document, item), estimatedCents: estimateOf(document, item) }))
    locatedByDocument.set(document, located)
  }
  return located
}

const matches = (entry: LocatedCase) => entry.estimatedCents === entry.item.observedCents
/** Las de la fecha más reciente: una cotización vieja no desmiente un precio actualizado. */
const latest = (entries: readonly LocatedCase[]) => {
  const date = entries.reduce((max, entry) => (entry.item.observedOn > max ? entry.item.observedOn : max), "")
  return entries.filter((entry) => entry.item.observedOn === date)
}

export interface CellEvidence { level: Exclude<EvidenceLevel, "deduced">; observations: number }

function cellEvidence(located: readonly LocatedCase[], destination: Pick<ObservedPackage, "postalCode" | "provinceCode">, rate: RateRule): CellEvidence {
  const inTier = located.filter((entry) => entry.zoneCode === rate.zoneCode && inScope(rate)(entry.item) && entry.billableWeightG != null && inRange(entry.billableWeightG, rate.minWeightG, rate.maxWeightG))
  const own = inTier.filter((entry) => sameDestination(entry.item, destination))
  if (own.length > 0) return { level: latest(own).every(matches) ? "observed" : "conflict", observations: own.length }
  const siblings = latest(inTier)
  return siblings.length > 0 && siblings.every(matches) ? { level: "inferred", observations: 0 } : { level: "pending", observations: 0 }
}

export interface QuoteEvidence { level: EvidenceLevel; message: string }

/** Respaldo de una cotización concreta. null si la tarifa no registra cotizaciones o no hay importe. */
export function quoteEvidence(document: TariffDocument, destination: Pick<ObservedPackage, "postalCode" | "provinceCode">, result: QuoteResult): QuoteEvidence | null {
  if (!document.evidence || !result.price || !result.parcel) return null
  const rate = document.rates.find((item) => item.id === result.rateRuleId)
  if (!rate) return null
  const located = locateCases(document)
  const cell = cellEvidence(located, destination, rate)
  if (cell.level === "conflict") return { level: "conflict", message: "La última cotización de MiCorreo para este destino y escalón da otro importe." }
  if (cell.level === "inferred") return { level: "inferred", message: "Este destino no se cotizó en este escalón: se usa el importe de otro destino de la misma zona." }
  if (cell.level === "pending") return { level: "pending", message: "El importe está cargado en la tarifa, pero ninguna cotización de MiCorreo lo respalda." }
  const exact = located.some((entry) => matches(entry) && sameDestination(entry.item, destination) && inScope(rate)(entry.item) && entry.billableWeightG === result.parcel!.billableWeightG)
  return exact
    ? { level: "observed", message: "MiCorreo dio este importe para este destino y este peso facturable." }
    : { level: "deduced", message: "MiCorreo dio este importe para este destino con otro peso del mismo escalón." }
}

/** Mensaje simple cuando falta cobertura; null si el resultado no es un problema de cobertura. */
export function coverageNotice(result: Pick<QuoteResult, "status" | "errors" | "parcel">): string | null {
  switch (result.status === "quoted" ? null : result.errors[0]?.code) {
    case "NO_ZONE": return "Cobertura pendiente: todavía no hay una zona confirmada para este código postal."
    case "ORIGIN_NOT_COVERED": return "Cobertura pendiente: la zonificación se cargó para otro origen."
    case "DESTINATION_EXCLUDED": return "Destino excluido en Cobertura y zonas."
    case "NO_RATE_FOR_WEIGHT": return `Cobertura pendiente: la tarifa no tiene un escalón para ${result.parcel ? `${new Intl.NumberFormat("es-AR", { maximumFractionDigits: 3 }).format(result.parcel.billableWeightG / 1000)} kg facturables` : "este peso"}.`
    case "NO_RATES_FOR_SCOPE": return "Cobertura pendiente: la tarifa no tiene importes para este servicio y modalidad."
    default: return null
  }
}

// ---------------------------------------------------------------------------
// Matriz de cobertura
// ---------------------------------------------------------------------------

export interface CoverageCell extends CellEvidence { rateId: string; minWeightG: number; maxWeightG: number; baseCents: number }
export interface CoverageRow { postalCode: string; provinceCode: string; label: string; zoneCode: string; zoneName: string; cells: CoverageCell[] }
/** Dónde termina un escalón según lo observado: entre el mayor peso que pagó este importe y el menor que pagó el siguiente. */
export interface TierBoundary { maxWeightG: number; observedUpToG: number | null; nextFromG: number | null }
export interface Coverage {
  scope: RateScope
  rows: CoverageRow[]
  boundaries: TierBoundary[]
  counts: Record<CoverageCell["level"], number>
  /** Destinos cotizados que la tarifa todavía no asigna a una zona. */
  uncovered: Array<{ postalCode: string; provinceCode: string; label: string; observations: number }>
}

export function coverage(document: TariffDocument, scope: RateScope): Coverage {
  const located = locateCases(document)
  const cases = located.filter((entry) => inScope(scope)(entry.item))
  const labelOf = (destination: Pick<ObservedPackage, "postalCode" | "provinceCode">) => located.find((entry) => sameDestination(entry.item, destination) && entry.item.locality)?.item.locality ?? ""
  const counts: Coverage["counts"] = { observed: 0, inferred: 0, conflict: 0, pending: 0 }

  const destinations = new Map<string, { postalCode: string; provinceCode: string }>()
  for (const rule of document.geoRules) if (rule.kind === "postal_code" && rule.effect === "include" && rule.postalCode && rule.provinceCode) destinations.set(`${rule.postalCode}${rule.provinceCode}`, { postalCode: rule.postalCode, provinceCode: rule.provinceCode })
  for (const { item } of cases) destinations.set(`${item.postalCode}${item.provinceCode}`, { postalCode: item.postalCode, provinceCode: item.provinceCode })

  const rows: CoverageRow[] = []
  const uncovered: Coverage["uncovered"] = []
  for (const destination of destinations.values()) {
    const zone = zoneOf(document, { ...destination, locality: null })
    if (!zone) {
      uncovered.push({ ...destination, label: labelOf(destination), observations: cases.filter((entry) => sameDestination(entry.item, destination)).length })
      continue
    }
    const cells = ratesOf(document, zone.code, scope).map((rate): CoverageCell => ({ ...cellEvidence(located, destination, rate), rateId: rate.id, minWeightG: rate.minWeightG, maxWeightG: rate.maxWeightG, baseCents: rate.baseCents }))
    for (const cell of cells) counts[cell.level] += 1
    rows.push({ ...destination, label: labelOf(destination), zoneCode: zone.code, zoneName: zone.name, cells })
  }
  const zoneOrder = new Map(document.zones.map((zone, index) => [zone.code, index]))
  rows.sort((a, b) => zoneOrder.get(a.zoneCode)! - zoneOrder.get(b.zoneCode)! || a.postalCode.localeCompare(b.postalCode))

  const limits = [...new Set(document.rates.filter((rate) => rate.active && inScope(scope)(rate)).map((rate) => rate.maxWeightG))].sort((a, b) => a - b)
  const weights = cases.filter(matches).map((entry) => entry.billableWeightG!)
  const boundaries = limits.map((maxWeightG, index): TierBoundary => {
    const min = limits[index - 1] ?? 0
    const inside = weights.filter((weight) => weight > min && weight <= maxWeightG)
    const next = weights.filter((weight) => weight > maxWeightG && weight <= (limits[index + 1] ?? maxWeightG))
    return { maxWeightG, observedUpToG: inside.length ? Math.max(...inside) : null, nextFromG: next.length ? Math.min(...next) : null }
  })
  return { scope, rows, boundaries, counts, uncovered }
}

// ---------------------------------------------------------------------------
// Comparación de una cotización
// ---------------------------------------------------------------------------

export type CauseCode = "exact" | "compatible_zone" | "other_zone" | "other_tier" | "no_service" | "invalid_package" | "unknown"
export interface CompatibleRate { zoneCode: string; zoneName: string; minWeightG: number; maxWeightG: number; sameTier: boolean }
export interface EvidenceComparison {
  estimatedCents: number | null
  /** Estimado − observado. null sin estimación. */
  differenceCents: number | null
  deviationBp: number | null
  zoneName: string | null
  billableWeightG: number | null
  compatible: CompatibleRate[]
  cause: { code: CauseCode; message: string }
}

export function compareCase(document: TariffDocument, item: ObservedPackage & { observedCents: number }): EvidenceComparison {
  const estimatedCents = estimateOf(document, item)
  const billableWeightG = billableWeight(document, item)
  const zone = zoneOf(document, item)
  const compatible: CompatibleRate[] = []
  for (const candidate of document.zones) {
    for (const rate of ratesOf(document, candidate.code, item)) {
      const sameTier = billableWeightG != null && inRange(billableWeightG, rate.minWeightG, rate.maxWeightG)
      // Otro escalón: el importe de la zona para un paquete de ese peso, sin volumen que lo altere.
      const price = estimateInZone(document, sameTier ? item : { ...item, dims: [1, 1, 1], weightG: rate.maxWeightG }, candidate.code)
      if (price === item.observedCents) compatible.push({ zoneCode: candidate.code, zoneName: candidate.name, minWeightG: rate.minWeightG, maxWeightG: rate.maxWeightG, sameTier })
    }
  }
  const sameTier = compatible.filter((entry) => entry.sameTier)
  const [other] = compatible
  const cause = ((): EvidenceComparison["cause"] => {
    if (billableWeightG == null) return { code: "invalid_package", message: "Las medidas o el peso superan los límites de la tarifa." }
    if (estimatedCents === item.observedCents) return { code: "exact", message: "La tarifa da el mismo importe." }
    if (!document.rates.some((rate) => rate.active && inScope(item)(rate))) return { code: "no_service", message: "La tarifa no tiene importes de este servicio: queda sólo como observación." }
    if (sameTier.length > 0) return zone
      ? { code: "other_zone", message: `El importe corresponde a ${sameTier[0].zoneName}: el destino podría estar en la zona equivocada.` }
      : { code: "compatible_zone", message: `El importe coincide con ${sameTier[0].zoneName} en este escalón. Una sola coincidencia no alcanza para confirmar la zona.` }
    if (other) return { code: "other_tier", message: `El importe corresponde a otro escalón de ${other.zoneName}: revisá el peso, las medidas o el divisor volumétrico.` }
    return { code: "unknown", message: zone ? "Ningún importe cargado coincide: MiCorreo pudo haber actualizado sus precios." : "Ningún importe cargado coincide: puede ser una zona nueva o un precio actualizado." }
  })()
  const differenceCents = estimatedCents == null ? null : estimatedCents - item.observedCents
  return { estimatedCents, differenceCents, deviationBp: differenceCents == null ? null : deviationBasisPoints(differenceCents, item.observedCents), zoneName: zone?.name ?? null, billableWeightG, compatible, cause }
}

/** Mismo contenido observado, sin mirar lo que agrega el servidor (rol, estimación, fecha de alta y autor). */
export function sameObservation(left: ObservedQuote, right: ObservedQuote) {
  const text = (value: string | null) => value?.normalize("NFC").trim() || null
  const content = (item: ObservedQuote) => JSON.stringify([
    item.service, item.deliveryMode, item.postalCode, item.provinceCode, text(item.locality), [...item.dims].sort((a, b) => a - b), item.weightG,
    item.contentValueCents, item.observedCents, item.observedOn, text(item.source), text(item.notes),
    text(item.cost?.orderRef ?? null), item.cost?.chargedCents ?? null, item.cost?.bonusCents ?? null,
  ])
  return content(left) === content(right)
}

/** Mismo paquete, destino, fecha e importe: es la misma cotización cargada dos veces, no evidencia nueva. */
export function findRepeatedCase(cases: readonly EvidenceCase[], item: Omit<EvidenceCase, "id" | "role" | "estimatedCents" | "recordedAt" | "recordedBy" | "source" | "notes">) {
  const key = (value: typeof item) => [value.service, value.deliveryMode, value.postalCode, value.provinceCode, [...value.dims].sort((a, b) => a - b).join("x"), value.weightG, value.contentValueCents ?? "", value.observedCents, value.observedOn].join("|")
  return cases.find((other) => key(other) === key(item)) ?? null
}

// ---------------------------------------------------------------------------
// Reproducción y validación
// ---------------------------------------------------------------------------

export interface ReproductionRow { item: EvidenceCase; estimatedCents: number | null; differenceCents: number | null }

/** Cotizaciones con las que se armó la tarifa (y de referencia) recalculadas con sus reglas generales. */
export function reproduceCases(document: TariffDocument): ReproductionRow[] {
  return locateCases(document)
    .filter(({ item }) => item.role !== "validation" && document.rates.some((rate) => rate.active && inScope(item)(rate)))
    .map(({ item, estimatedCents }) => ({ item, estimatedCents, differenceCents: estimatedCents == null ? null : estimatedCents - item.observedCents }))
}

/** Precisión sobre cotizaciones NUEVAS, con lo que la tarifa estimaba al registrarlas. */
export function validationMetrics(document: TariffDocument): CalibrationMetrics & { withoutEstimate: number } {
  const cases = evidenceCases(document).filter((item) => item.role === "validation")
  const points = cases.flatMap((item) => item.estimatedCents == null ? [] : [{
    zoneCode: null, service: item.service, deliveryMode: item.deliveryMode, differenceCents: item.estimatedCents - item.observedCents, deviationBp: deviationBasisPoints(item.estimatedCents - item.observedCents, item.observedCents),
  }])
  return { ...calibrationMetrics(points), withoutEstimate: cases.length - points.length }
}

// ---------------------------------------------------------------------------
// Sugerencias
// ---------------------------------------------------------------------------

/** Escalones distintos que tienen que coincidir para proponer una zona, y cotizaciones independientes para proponer un importe. */
export const MIN_INDEPENDENT_MATCHES = 2

export interface EvidenceSuggestion {
  id: string
  /**
   * assign_zone: excepción por código postal. assign_locality / assign_province: la misma corrección, más amplia.
   * update_rate: importe de un escalón. review: algo para revisar a mano; no se aplica.
   */
  kind: "assign_zone" | "assign_locality" | "assign_province" | "update_rate" | "review"
  /** false: hay un indicio, pero falta evidencia. No se puede aplicar. */
  ready: boolean
  title: string
  detail: string
  zoneCode: string
  caseIds: string[]
  destination: { postalCode: string; provinceCode: string } | null
  /** Alcance de una corrección más amplia que un código postal. */
  area?: { provinceCode: string; locality: string | null }
  rate: { id: string; baseCents: number } | null
}
/** Correcciones que alcanzan destinos que nadie cotizó: se eligen una por una, nunca con «Aplicar todas». */
export const isBroadSuggestion = ({ kind }: Pick<EvidenceSuggestion, "kind">) => kind === "assign_locality" || kind === "assign_province"

const pesos = (cents: number) => new Intl.NumberFormat("es-AR", { style: "currency", currency: "ARS", minimumFractionDigits: 0, maximumFractionDigits: 2 }).format(cents / 100)
const kilos = (grams: number) => `${new Intl.NumberFormat("es-AR", { maximumFractionDigits: 3 }).format(grams / 1000)} kg`

export function evidenceSuggestions(document: TariffDocument): EvidenceSuggestion[] {
  const fresh = locateCases(document).filter(({ item, billableWeightG }) => item.role === "validation" && billableWeightG != null && document.rates.some((rate) => rate.active && inScope(item)(rate)))
  const suggestions: EvidenceSuggestion[] = []
  const rezoned = new Set<string>()
  const { exclude } = splitExcluded(document, fresh)
  const moved: Array<{ zone: SimZone; item: EvidenceCase; caseIds: string[] }> = []

  // 1. Destinos cuyos importes coinciden con otra zona (o con alguna, si no tenían).
  const destinations = new Map<string, LocatedCase[]>()
  for (const entry of fresh) destinations.set(`${entry.item.postalCode}-${entry.item.provinceCode}`, [...(destinations.get(`${entry.item.postalCode}-${entry.item.provinceCode}`) ?? []), entry])
  for (const [key, registered] of destinations) {
    const mismatches = registered.filter((entry) => !matches(entry))
    if (mismatches.length === 0) continue
    // Excluido por la administración: que MiCorreo lo cotice no lo vuelve a habilitar.
    if (exclude.has(key)) {
      const { item } = mismatches[0]
      rezoned.add(key)
      suggestions.push({
        id: `excluido-${key}`, kind: "review", ready: false, zoneCode: "", caseIds: mismatches.map((entry) => entry.item.id), destination: null, rate: null,
        title: `CP ${item.postalCode}${item.locality ? ` (${item.locality})` : ""} sigue excluido`,
        detail: "MiCorreo lo cotizó, pero está excluido por la administración. Para volver a cotizarlo hay que quitar la exclusión en Cobertura y zonas.",
      })
      continue
    }
    // Las que coincidían antes del cambio no contradicen una zona nueva: se mira desde la primera diferencia.
    const since = mismatches.reduce((min, entry) => (entry.item.observedOn < min ? entry.item.observedOn : min), mismatches[0].item.observedOn)
    const entries = registered.filter((entry) => entry.item.observedOn >= since)
    const candidates = document.zones.flatMap((zone) => {
      if (zone.code === entries[0].zoneCode || entries.some((entry) => estimateInZone(document, entry.item, zone.code) !== entry.item.observedCents)) return []
      const tiers = new Set(entries.map((entry) => ratesOf(document, zone.code, entry.item).find((rate) => inRange(entry.billableWeightG!, rate.minWeightG, rate.maxWeightG))?.id))
      return [{ zone, tiers: tiers.size }]
    })
    if (candidates.length === 0) continue
    rezoned.add(key)
    const [{ zone, tiers }] = candidates
    const { item } = entries[0]
    const ready = candidates.length === 1 && tiers >= MIN_INDEPENDENT_MATCHES
    if (candidates.length === 1) moved.push({ zone, item, caseIds: entries.map((entry) => entry.item.id) })
    suggestions.push({
      id: `zona-${key}-${zone.code}`, kind: "assign_zone", ready, zoneCode: zone.code, caseIds: entries.map((entry) => entry.item.id), destination: { postalCode: item.postalCode, provinceCode: item.provinceCode }, rate: null,
      title: `CP ${item.postalCode}${item.locality ? ` (${item.locality})` : ""} → ${zone.name}`,
      detail: candidates.length > 1 ? `Coincide con ${candidates.map((candidate) => candidate.zone.name).join(" y ")}: hace falta otra cotización para distinguirlas.`
        : ready ? `Coincide en ${tiers} escalones distintos y ninguna cotización lo contradice.${entries[0].zoneCode ? " Reemplaza la zona actual de ese código postal." : ""}`
          : "Coincide en un solo escalón. Cotizá el mismo destino con un peso de otro escalón para poder confirmarlo.",
    })
  }

  if (document.coverage && coverageMatchesOrigin(document)) suggestions.push(...broadSuggestions(document, fresh, moved))

  // 2. Escalones cuyo importe cambió. Con recargos o cargo por valor, el importe base no se puede despejar.
  for (const rate of document.rates) {
    if (!rate.active || rate.extraPerKgCents > 0 || rate.fixedSurchargeCents > 0 || rate.percentSurchargeBp > 0 || rate.additionalCostCents > 0 || document.insurance.mode !== "none") continue
    const inTier = latest(fresh.filter((entry) => entry.zoneCode === rate.zoneCode && inScope(rate)(entry.item) && inRange(entry.billableWeightG!, rate.minWeightG, rate.maxWeightG) && !rezoned.has(`${entry.item.postalCode}-${entry.item.provinceCode}`)))
    if (inTier.length === 0 || inTier.some(matches)) continue
    const amounts = new Set(inTier.map((entry) => entry.item.observedCents))
    const zoneName = document.zones.find((zone) => zone.code === rate.zoneCode)?.name ?? rate.zoneCode
    const [observedCents] = amounts
    // Independientes: distinto destino o distinto paquete. Cambiar sólo el valor del contenido no cuenta.
    const independent = new Set(inTier.map(({ item }) => [item.postalCode, item.provinceCode, [...item.dims].sort((a, b) => a - b).join("x"), item.weightG].join("|"))).size
    const ready = amounts.size === 1 && independent >= MIN_INDEPENDENT_MATCHES
    suggestions.push({
      id: `importe-${rate.id}-${observedCents}`, kind: "update_rate", ready, zoneCode: rate.zoneCode, caseIds: inTier.map((entry) => entry.item.id), destination: null, rate: { id: rate.id, baseCents: observedCents },
      title: `${zoneName}, hasta ${kilos(rate.maxWeightG)}: ${pesos(rate.baseCents)} → ${amounts.size === 1 ? pesos(observedCents) : "sin definir"}`,
      detail: amounts.size > 1 ? "Las cotizaciones nuevas dan importes distintos entre sí: hace falta otra para definirlo."
        : ready ? `${independent} cotizaciones independientes dan el mismo importe nuevo.` : "Una sola cotización da otro importe. Hace falta otra, con distinto destino o paquete, para confirmarlo.",
    })
  }
  // 3. El importe es de otro escalón de la misma zona: el problema es el peso considerado, no la tarifa.
  for (const { item, zoneCode, billableWeightG } of document.coverage ? fresh.filter((entry) => !matches(entry) && !rezoned.has(`${entry.item.postalCode}-${entry.item.provinceCode}`)) : []) {
    const tier = zoneCode === null ? undefined : compareCase(document, item).compatible.find((rate) => rate.zoneCode === zoneCode && !rate.sameTier)
    if (!tier) continue
    const volumetric = billableWeightG! > item.weightG
    suggestions.push({
      id: `revisar-${item.id}`, kind: "review", ready: false, zoneCode: zoneCode!, caseIds: [item.id], destination: null, rate: null,
      title: volumetric ? "Revisar las medidas del paquete o el divisor volumétrico" : "Revisar el embalaje o el peso declarado",
      detail: `CP ${item.postalCode}: MiCorreo cobró el escalón de ${kilos(tier.minWeightG)} a ${kilos(tier.maxWeightG)} y la tarifa calculó ${kilos(billableWeightG!)} facturables (${kilos(item.weightG)} en balanza).`,
    })
  }
  return suggestions
}

/** Destinos cotizados que hoy están excluidos, o que podrían estarlo por una localidad que la cotización no informa. */
function splitExcluded(document: TariffDocument, entries: readonly LocatedCase[]) {
  const exclude = new Set<string>()
  for (const { item } of entries) {
    const zone = resolveZone(document, item, document.origin.code)
    const unknownLocality = !normalizeLocality(item.locality) && !(zone.ok && RULED_BY_POSTAL.has(zone.rule.kind))
      && document.geoRules.some((rule) => rule.effect === "exclude" && rule.kind === "locality" && rule.provinceCode === item.provinceCode && (!rule.originCode || rule.originCode === document.origin.code))
    if (unknownLocality || (!zone.ok && zone.rule?.effect === "exclude")) exclude.add(`${item.postalCode}-${item.provinceCode}`)
  }
  return { exclude }
}
const RULED_BY_POSTAL: ReadonlySet<GeoRule["kind"]> = new Set(["postal_code", "postal_range"])

/** Si varios códigos postales cotizados piden el mismo cambio y ninguno lo contradice, se puede corregir la localidad o la provincia. */
function broadSuggestions(document: TariffDocument, fresh: readonly LocatedCase[], moved: ReadonlyArray<{ zone: SimZone; item: EvidenceCase; caseIds: string[] }>): EvidenceSuggestion[] {
  const { origin } = document
  const areas = new Map<string, { provinceCode: string; locality: string | null }>()
  for (const { item } of moved) {
    if (normalizeLocality(item.locality)) areas.set(`${item.provinceCode}|${normalizeLocality(item.locality)}`, { provinceCode: item.provinceCode, locality: item.locality })
    areas.set(item.provinceCode, { provinceCode: item.provinceCode, locality: null })
  }
  return [...areas].flatMap(([key, area]): EvidenceSuggestion[] => {
    const inside = (item: EvidenceCase) => item.provinceCode === area.provinceCode && (area.locality === null || normalizeLocality(item.locality) === normalizeLocality(area.locality))
      && !(item.postalCode === origin.postalCode && item.provinceCode === origin.provinceCode)
    const entries = moved.filter(({ item }) => inside(item))
    const zones = new Set(entries.map(({ zone }) => zone.code))
    const contradicted = fresh.some((entry) => inside(entry.item) && matches(entry))
    if (entries.length < MIN_INDEPENDENT_MATCHES || zones.size !== 1 || contradicted) return []
    const [{ zone }] = entries
    return [{
      id: `${area.locality === null ? "provincia" : "localidad"}-${key}-${zone.code}`.replace(/[^A-Za-z0-9-]+/g, "_"), kind: area.locality === null ? "assign_province" : "assign_locality", ready: true, zoneCode: zone.code,
      caseIds: entries.flatMap((entry) => entry.caseIds), destination: null, area, rate: null,
      title: `${area.locality === null ? `Toda la provincia ${area.provinceCode}` : `Toda la localidad de ${area.locality}`} → ${zone.name}`,
      detail: `${entries.length} códigos postales cotizados coinciden con ${zone.name} y ninguno lo contradice. También cambia destinos que no se cotizaron: elegila sólo si estás de acuerdo.`,
    }]
  })
}

function freeId(rules: readonly GeoRule[], base: string) {
  const taken = new Set(rules.map((rule) => rule.id))
  let id = base
  for (let suffix = 2; taken.has(id); suffix += 1) id = `${base}-${suffix}`
  return id
}

/**
 * Aplica sugerencias listas. Las cotizaciones usadas pasan a ser de
 * construcción: desde ese momento ya no miden la precisión de la tarifa.
 * Las exclusiones nunca se quitan ni se reemplazan desde acá.
 */
export function applySuggestions(document: TariffDocument, ids: readonly string[]): TariffDocument | null {
  const available = evidenceSuggestions(document)
  const chosen = ids.map((id) => available.find((item) => item.id === id && item.ready))
  if (chosen.length === 0 || new Set(ids).size !== ids.length) return null
  let next = document
  const used = new Set<string>()
  for (const suggestion of chosen) {
    if (!suggestion) return null
    suggestion.caseIds.forEach((id) => used.add(id))
    const { rate, destination, area } = suggestion
    if (rate) next = { ...next, rates: next.rates.map((item) => (item.id === rate.id ? { ...item, baseCents: rate.baseCents } : item)) }
    if (area) {
      const replaced = (rule: GeoRule) => rule.effect === "include" && rule.provinceCode === area.provinceCode && (!rule.originCode || rule.originCode === document.origin.code)
        && (area.locality === null ? rule.kind === "province" : rule.kind === "locality" && normalizeLocality(rule.locality) === normalizeLocality(area.locality))
      const kept = next.geoRules.filter((rule) => !replaced(rule))
      next = { ...next, geoRules: [...kept, {
        id: freeId(kept, area.locality === null ? `prov-${area.provinceCode}` : `loc-${area.provinceCode}`), kind: area.locality === null ? "province" : "locality", effect: "include", zoneCode: suggestion.zoneCode, provinceCode: area.provinceCode, locality: area.locality,
        postalCode: null, postalFrom: null, postalTo: null, originCode: document.origin.code, notes: `Corregida con ${suggestion.caseIds.length} cotizaciones de MiCorreo.`,
      }] }
    }
    if (destination) {
      const kept = next.geoRules.filter((rule) => !(rule.effect === "include" && rule.kind === "postal_code" && rule.postalCode === destination.postalCode && (rule.provinceCode === null || rule.provinceCode === destination.provinceCode)))
      const id = freeId(kept, `cp-${destination.postalCode}`)
      const locality = evidenceCases(document).find((item) => sameDestination(item, destination) && item.locality)?.locality
      next = { ...next, geoRules: [...kept, postalRule(destination, suggestion.zoneCode, id, `${locality ? `${locality}. ` : ""}Asignado por coincidencia en ${suggestion.caseIds.length} cotizaciones de MiCorreo.`)] }
    }
  }
  return { ...next, evidence: { ...document.evidence!, cases: evidenceCases(document).map((item) => (used.has(item.id) ? { ...item, role: "construction" } : item)) } }
}
