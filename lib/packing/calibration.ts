/**
 * Calibración progresiva: compara armados reales con lo que el motor estimaba
 * y SUGIERE ajustes. No cambia nada solo, y nunca propone tocar reglas de
 * seguridad (apoyo, carga, niveles, protección): sólo pesos de materiales y
 * espacio de cierre.
 */

import type { Dims, PackingConfig, PackingParams, WeightMeasurement } from "./types.ts"

/** Mínimos para sugerir: una medición aislada no dice nada sobre el resto. */
export const MIN_OBSERVATIONS = 5
export const MIN_DISTINCT = 3
/** Dispersión máxima (desvío mediano sobre la mediana) y diferencia que vale la pena corregir. */
const MAX_SPREAD = 0.25
const MIN_CHANGE = 0.05

type Adjustable = "cardboardGsm" | "cushionDensityGL" | "fillerDensityGL" | "tapeGPerM" | "closureCm"
export interface CalibrationSuggestion { field: Adjustable; current: number; suggested: number }
export interface CalibrationReport {
  /** Mediciones con la estimación de su momento: las de la base o, sin la tabla, las de este navegador. Nunca las importadas. */
  observations: number
  distinct: number
  /** Peso real del embalaje sobre el estimado, en mediana. null si no alcanza la cantidad. */
  packagingRatio: number | null
  /** Diferencia mediana por lado entre lo medido y lo estimado: largo, ancho, alto (cm). Sólo cajas a medida. */
  outerDeltaCm: Dims | null
  suggestions: CalibrationSuggestion[]
  /** Hay datos suficientes, pero no coinciden entre sí. */
  inconsistent: boolean
}

const median = (values: readonly number[]) => {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}
const spread = (values: readonly number[]) => { const center = median(values); return median(values.map((value) => Math.abs(value - center))) }

type Observed = WeightMeasurement & { estimate: NonNullable<WeightMeasurement["estimate"]> }
const enough = (list: readonly Observed[]) => list.length >= MIN_OBSERVATIONS && new Set(list.map((item) => item.signature)).size >= MIN_DISTINCT

export function calibrate(config: PackingConfig): CalibrationReport {
  // Valen también las que dejaron de aplicar: siguen siendo un armado real. Las anuladas y las importadas, no.
  const usable = config.measurements.filter((item): item is Observed => item.active && item.origin !== "imported" && item.estimate !== null && item.estimate.container !== "own_packaging")
  const report: CalibrationReport = { observations: usable.length, distinct: new Set(usable.map((item) => item.signature)).size, packagingRatio: null, outerDeltaCm: null, suggestions: [], inconsistent: false }
  const { params } = config
  const suggest = (field: Adjustable, value: number, max: number, decimals: number) => {
    const suggested = Math.min(max, Math.max(0, Math.round(value * 10 ** decimals) / 10 ** decimals))
    const current: PackingParams[Adjustable] = params[field]
    if (Math.abs(suggested - current) > Math.max(0.05, MIN_CHANGE * current)) report.suggestions.push({ field, current, suggested })
  }

  // Lo que depende de los parámetros: la caja sólo cuenta si se estimó; una caja real ya trae su peso.
  const weights = usable.flatMap((item) => {
    const { weight, container } = item.estimate
    const known = weight.productsG + (container === "stock_box" ? weight.boxG : 0)
    const estimated = weight.protectionG + weight.separatorsG + weight.fillerG + weight.tapeG + (container === "stock_box" ? 0 : weight.boxG)
    return estimated > 0 && item.weightG > known ? [{ item, ratio: (item.weightG - known) / estimated }] : []
  })
  if (enough(weights.map(({ item }) => item))) {
    const ratio = median(weights.map((entry) => entry.ratio))
    report.packagingRatio = Math.round(ratio * 1000) / 1000
    if (spread(weights.map((entry) => entry.ratio)) / ratio > MAX_SPREAD) report.inconsistent = true
    else {
      // Se corrige sobre el valor que regía al medir, no sobre el actual: aplicar dos veces no acumula.
      const scaled = (field: Exclude<Adjustable, "closureCm">) => median(weights.map(({ item, ratio: own }) => item.estimate.materials[field] * own))
      suggest("cardboardGsm", scaled("cardboardGsm"), 3000, 0)
      suggest("cushionDensityGL", scaled("cushionDensityGL"), 500, 1)
      suggest("fillerDensityGL", scaled("fillerDensityGL"), 500, 1)
      suggest("tapeGPerM", scaled("tapeGPerM"), 100, 1)
    }
  }

  const sized = usable.flatMap((item) => (item.outer !== null && item.estimate.container === "estimated_box" ? [{ item, delta: item.outer.map((side, axis) => side - item.estimate.outer[axis]) }] : []))
  if (enough(sized.map(({ item }) => item))) {
    const delta = [0, 1, 2].map((axis) => Math.round(median(sized.map((entry) => entry.delta[axis])) * 10) / 10) as Dims
    report.outerDeltaCm = delta
    if (spread(sized.map((entry) => entry.delta[2])) > 0.5) report.inconsistent = true
    else suggest("closureCm", median(sized.map(({ item, delta: own }) => item.estimate.materials.closureCm + own[2])), 10, 1)
  }
  return report
}
