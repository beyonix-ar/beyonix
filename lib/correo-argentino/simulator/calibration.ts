/**
 * Calibración: compara la estimación del simulador con una cotización
 * observada manualmente en MiCorreo. Diferencia = estimado − observado
 * (positiva = sobreestimación). Las sugerencias son informativas: nunca
 * modifican la tarifa.
 */

import { CORREO_SIM_MAX_AMOUNT_CENTS, type CorreoSimDeliveryMode, type CorreoSimService } from "./types.ts"

/**
 * Redondeo explícito y común a TypeScript y PostgreSQL: mitad alejándose de
 * cero (round() de numeric en PostgreSQL). Math.round redondea -2,5 a -2;
 * esta función lo lleva a -3, igual que SQL.
 */
export function roundHalfAwayFromZero(value: number) {
  return value < 0 ? -Math.round(-value) : Math.round(value)
}

/**
 * Desvío en puntos básicos = (estimado − observado) / observado × 10.000,
 * redondeado mitad alejándose de cero con aritmética entera. Con importes
 * dentro de CORREO_SIM_MAX_AMOUNT_CENTS cada operación intermedia es menor a
 * 2^53 (|dif| × 20.000 + obs < 2,1 × 10^14): cálculo exacto, sin Infinity ni NaN.
 * La base usa la misma fórmula en numeric y la guarda en bigint.
 */
export function deviationBasisPoints(differenceCents: number, observedCents: number) {
  if (!Number.isSafeInteger(observedCents) || observedCents < 1 || observedCents > CORREO_SIM_MAX_AMOUNT_CENTS) {
    throw new RangeError("El importe observado debe estar entre $ 0,01 y $ 100.000.000: con 0 el porcentaje no está definido.")
  }
  if (!Number.isSafeInteger(differenceCents) || Math.abs(differenceCents) > CORREO_SIM_MAX_AMOUNT_CENTS) {
    throw new RangeError("La diferencia está fuera del rango admitido.")
  }
  const magnitude = Math.floor((Math.abs(differenceCents) * 20_000 + observedCents) / (observedCents * 2))
  return differenceCents < 0 ? -magnitude : magnitude
}

export interface ObservationComparison {
  differenceCents: number
  /** Desviación porcentual en puntos básicos sobre lo observado (607 = +6,07 %). */
  deviationBp: number
  direction: "over" | "under" | "exact"
  /** Lo que BEYONIX absorbería si el costo real fuera el observado. */
  absorbedCents: number
}

export function compareWithObservation(estimatedCents: number, observedCents: number, customerAmountCents: number | null): ObservationComparison {
  if (!Number.isSafeInteger(estimatedCents) || estimatedCents < 0 || estimatedCents > CORREO_SIM_MAX_AMOUNT_CENTS) {
    throw new RangeError("La estimación está fuera del rango admitido.")
  }
  const differenceCents = estimatedCents - observedCents
  const deviationBp = deviationBasisPoints(differenceCents, observedCents)
  return {
    differenceCents,
    deviationBp,
    direction: differenceCents > 0 ? "over" : differenceCents < 0 ? "under" : "exact",
    absorbedCents: Math.max(0, observedCents - (customerAmountCents ?? 0)),
  }
}

export interface CalibrationPoint {
  zoneCode: string | null
  service: CorreoSimService
  deliveryMode: CorreoSimDeliveryMode
  differenceCents: number
  deviationBp: number
}

export interface CalibrationMetrics {
  count: number
  meanAbsoluteErrorCents: number | null
  meanAbsolutePercentErrorBp: number | null
  maxAbsoluteDifferenceCents: number | null
  meanDeviationBp: number | null
  underestimates: number
  overestimates: number
  exact: number
}

export function calibrationMetrics(points: readonly CalibrationPoint[]): CalibrationMetrics {
  if (points.length === 0) {
    return { count: 0, meanAbsoluteErrorCents: null, meanAbsolutePercentErrorBp: null, maxAbsoluteDifferenceCents: null, meanDeviationBp: null, underestimates: 0, overestimates: 0, exact: 0 }
  }
  const abs = points.map((point) => Math.abs(point.differenceCents))
  return {
    count: points.length,
    meanAbsoluteErrorCents: roundHalfAwayFromZero(abs.reduce((sum, value) => sum + value, 0) / points.length),
    meanAbsolutePercentErrorBp: roundHalfAwayFromZero(points.reduce((sum, point) => sum + Math.abs(point.deviationBp), 0) / points.length),
    maxAbsoluteDifferenceCents: Math.max(...abs),
    meanDeviationBp: roundHalfAwayFromZero(points.reduce((sum, point) => sum + point.deviationBp, 0) / points.length),
    underestimates: points.filter((point) => point.differenceCents < 0).length,
    overestimates: points.filter((point) => point.differenceCents > 0).length,
    exact: points.filter((point) => point.differenceCents === 0).length,
  }
}

export interface CalibrationSuggestion {
  zoneCode: string | null
  service: CorreoSimService
  deliveryMode: CorreoSimDeliveryMode
  observations: number
  meanDeviationBp: number
  message: string
}

/** Mínimo de observaciones del mismo grupo para sugerir algo. */
export const SUGGESTION_MIN_OBSERVATIONS = 3
/** Desviación media mínima (±3 %) para considerar un sesgo. */
export const SUGGESTION_MIN_DEVIATION_BP = 300

/** Estadística por grupo (zona + servicio + modalidad): la calcula la base sobre TODO el conjunto filtrado. */
export interface CalibrationGroupStats {
  zoneCode: string | null
  service: CorreoSimService
  deliveryMode: CorreoSimDeliveryMode
  count: number
  overCount: number
  underCount: number
  meanDeviationBp: number
}

export function groupCalibrationPoints(points: readonly CalibrationPoint[]): CalibrationGroupStats[] {
  const groups = new Map<string, CalibrationPoint[]>()
  for (const point of points) {
    const key = `${point.zoneCode ?? "-"}|${point.service}|${point.deliveryMode}`
    groups.set(key, [...(groups.get(key) ?? []), point])
  }
  return [...groups.values()].map((group) => ({
    zoneCode: group[0].zoneCode,
    service: group[0].service,
    deliveryMode: group[0].deliveryMode,
    count: group.length,
    overCount: group.filter((point) => point.differenceCents > 0).length,
    underCount: group.filter((point) => point.differenceCents < 0).length,
    meanDeviationBp: roundHalfAwayFromZero(group.reduce((sum, point) => sum + point.deviationBp, 0) / group.length),
  }))
}

/**
 * Sugiere revisar un grupo sólo si hay evidencia suficiente: al menos 3
 * observaciones, todas con el mismo signo y desviación media de al menos ±3 %.
 * Nunca propone un importe exacto.
 */
export function suggestionsFromGroups(groups: readonly CalibrationGroupStats[]): CalibrationSuggestion[] {
  const suggestions: CalibrationSuggestion[] = []
  for (const group of groups) {
    if (group.count < SUGGESTION_MIN_OBSERVATIONS) continue
    const allOver = group.overCount === group.count
    const allUnder = group.underCount === group.count
    if (!allOver && !allUnder) continue
    if (Math.abs(group.meanDeviationBp) < SUGGESTION_MIN_DEVIATION_BP) continue
    const percent = new Intl.NumberFormat("es-AR", { maximumFractionDigits: 2 }).format(Math.abs(group.meanDeviationBp) / 100)
    suggestions.push({
      zoneCode: group.zoneCode,
      service: group.service,
      deliveryMode: group.deliveryMode,
      observations: group.count,
      meanDeviationBp: group.meanDeviationBp,
      message: `${group.count} observaciones ${allOver ? "sobreestiman" : "subestiman"} en promedio un ${percent} %. Revisá manualmente los importes de este grupo.`,
    })
  }
  return suggestions
}

export function calibrationSuggestions(points: readonly CalibrationPoint[]): CalibrationSuggestion[] {
  return suggestionsFromGroups(groupCalibrationPoints(points))
}

export function formatDeviation(bp: number) {
  const value = new Intl.NumberFormat("es-AR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Math.abs(bp) / 100)
  return `${bp > 0 ? "+" : bp < 0 ? "−" : ""}${value} %`
}

// ---------------------------------------------------------------------------
// Observaciones repetidas y métricas ponderadas por escenario (H-04)
// ---------------------------------------------------------------------------

/** Conteos del conjunto filtrado: originales, repeticiones confirmadas, posibles duplicados y escenarios. */
export interface ObservationRepetitionSummary {
  total: number
  /** Observaciones no marcadas como repetición confirmada. */
  originals: number
  /** Repeticiones confirmadas por el administrador (nueva medición de un escenario ya observado). */
  confirmedRepeats: number
  /** Sin confirmar y con una observación anterior del mismo escenario, fecha e importe. */
  possibleDuplicates: number
  /** Escenarios comparables distintos (tarifa, ruta, modalidad, servicio y paquete). */
  scenarios: number
}

/**
 * Métricas donde cada escenario comparable pesa 1, sin importar cuántas veces
 * se observó: promedio por escenario redondeado a entero (mitad alejándose de
 * cero) y luego promedio redondeado de esos promedios. Evita que un escenario
 * cotizado muchas veces domine el error. Las métricas "sobre todas las
 * observaciones" (calibrationMetrics) se informan aparte.
 */
export interface WeightedCalibrationMetrics {
  scenarioCount: number
  meanAbsoluteErrorCents: number | null
  meanAbsolutePercentErrorBp: number | null
  meanDeviationBp: number | null
}

export interface ScenarioCalibrationPoint {
  scenarioKey: string
  differenceCents: number
  deviationBp: number
}

/** División entera con redondeo mitad alejándose de cero, exacta (igual que round(numeric) de PostgreSQL). */
function roundDivision(numerator: bigint, denominator: bigint): bigint {
  const negative = numerator < BigInt(0)
  const magnitude = negative ? -numerator : numerator
  const rounded = (magnitude * BigInt(2) + denominator) / (denominator * BigInt(2))
  return negative ? -rounded : rounded
}

export function weightedCalibrationMetrics(points: readonly ScenarioCalibrationPoint[]): WeightedCalibrationMetrics {
  const scenarios = new Map<string, { count: bigint; abs: bigint; absBp: bigint; bp: bigint }>()
  for (const point of points) {
    const entry = scenarios.get(point.scenarioKey) ?? { count: BigInt(0), abs: BigInt(0), absBp: BigInt(0), bp: BigInt(0) }
    const difference = BigInt(point.differenceCents)
    const deviation = BigInt(point.deviationBp)
    entry.count += BigInt(1)
    entry.abs += difference < BigInt(0) ? -difference : difference
    entry.absBp += deviation < BigInt(0) ? -deviation : deviation
    entry.bp += deviation
    scenarios.set(point.scenarioKey, entry)
  }
  if (scenarios.size === 0) return { scenarioCount: 0, meanAbsoluteErrorCents: null, meanAbsolutePercentErrorBp: null, meanDeviationBp: null }
  let mae = BigInt(0)
  let mape = BigInt(0)
  let md = BigInt(0)
  for (const entry of scenarios.values()) {
    mae += roundDivision(entry.abs, entry.count)
    mape += roundDivision(entry.absBp, entry.count)
    md += roundDivision(entry.bp, entry.count)
  }
  const count = BigInt(scenarios.size)
  return {
    scenarioCount: scenarios.size,
    meanAbsoluteErrorCents: Number(roundDivision(mae, count)),
    meanAbsolutePercentErrorBp: Number(roundDivision(mape, count)),
    meanDeviationBp: Number(roundDivision(md, count)),
  }
}
