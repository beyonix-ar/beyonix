/**
 * Costos reales de MiCorreo contra lo estimado y lo cobrado. Tres preguntas
 * distintas que no se mezclan:
 *   A. ¿La tarifa estima bien lo que cobra Correo?
 *   B. ¿Lo que pagó el cliente alcanza para ese costo?
 *   C. ¿Cuánto decidió bonificar BEYONIX? (no es un error de la tarifa)
 */

import type { EvidenceCase } from "./types.ts"

export interface CostOutcome {
  /** A: estimado − real. null si no había estimación. */
  tariffDifferenceCents: number | null
  /** B: cobrado al cliente − real. null si no se informó el cobro. */
  customerDifferenceCents: number | null
  /** C: bonificación voluntaria. */
  bonusCents: number | null
}
export const costOutcome = ({ estimatedCents, observedCents, cost }: Pick<EvidenceCase, "estimatedCents" | "observedCents" | "cost">): CostOutcome => ({
  tariffDifferenceCents: estimatedCents == null ? null : estimatedCents - observedCents,
  customerDifferenceCents: cost?.chargedCents == null ? null : cost.chargedCents - observedCents,
  bonusCents: cost?.bonusCents ?? null,
})

/** Con menos comparaciones, un porcentaje no dice nada. */
export const MIN_COMPARISONS = 5
/** Un destino que se desvía una vez es un dato; dos o más, una tendencia. */
export const REPEATED_DEVIATIONS = 2

export interface CostStatistics {
  /** Cotizaciones posteriores al armado de la tarifa: las de construcción nunca cuentan acá. */
  comparisons: number
  sufficient: boolean
  exact: number
  exactBp: number | null
  meanAbsoluteCents: number | null
  maxAbsoluteCents: number | null
  /** Suma de estimado − real: positiva si la tarifa sobreestima. */
  accumulatedCents: number | null
  repeated: Array<{ postalCode: string; provinceCode: string; locality: string | null; deviations: number }>
  /** B y C, sólo de los envíos que informaron esos datos. */
  charged: { count: number; differenceCents: number }
  bonuses: { count: number; totalCents: number }
}

export function costStatistics(cases: readonly EvidenceCase[]): CostStatistics {
  const validations = [...new Map(cases.map((item) => [item.id, item])).values()].filter((item) => item.role === "validation")
  const compared = validations.flatMap((item) => (item.estimatedCents == null ? [] : [{ item, difference: item.estimatedCents - item.observedCents }]))
  const absolute = compared.map(({ difference }) => Math.abs(difference))
  const exact = absolute.filter((value) => value === 0).length
  const sufficient = compared.length >= MIN_COMPARISONS
  const sum = (values: number[]) => values.reduce((total, value) => total + value, 0)
  const deviations = new Map<string, CostStatistics["repeated"][number]>()
  for (const { item, difference } of compared) {
    if (difference === 0) continue
    const key = `${item.postalCode}${item.provinceCode}`
    const current = deviations.get(key) ?? { postalCode: item.postalCode, provinceCode: item.provinceCode, locality: item.locality, deviations: 0 }
    deviations.set(key, { ...current, locality: current.locality ?? item.locality, deviations: current.deviations + 1 })
  }
  const charged = validations.map(costOutcome).flatMap((item) => (item.customerDifferenceCents === null ? [] : [item.customerDifferenceCents]))
  const bonuses = validations.map(costOutcome).flatMap((item) => (item.bonusCents ? [item.bonusCents] : []))
  return {
    comparisons: compared.length, sufficient, exact,
    exactBp: sufficient ? Math.round((exact * 10_000) / compared.length) : null,
    meanAbsoluteCents: sufficient ? Math.round(sum(absolute) / compared.length) : null,
    maxAbsoluteCents: sufficient ? Math.max(...absolute) : null,
    accumulatedCents: sufficient ? sum(compared.map(({ difference }) => difference)) : null,
    repeated: [...deviations.values()].filter((item) => item.deviations >= REPEATED_DEVIATIONS).sort((a, b) => b.deviations - a.deviations),
    charged: { count: charged.length, differenceCents: sum(charged) },
    bonuses: { count: bonuses.length, totalCents: sum(bonuses) },
  }
}
