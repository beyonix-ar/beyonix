/**
 * Selección de la regla tarifaria y aritmética monetaria (centavos enteros).
 *
 * Rango de peso (min, max]: el mínimo es exclusivo (salvo 0, que admite
 * cualquier peso > 0) y el máximo es inclusivo. Ej.: 0–1000 g y 1000–5000 g:
 * 1000 g cae en el primero; 1001 g, en el segundo. El volumen, si se
 * configura, usa la misma convención.
 */

import type { CorreoSimDeliveryMode, CorreoSimService, RateRule } from "./types.ts"

/** cents × bp / 10000 con redondeo half-up (sólo valores ≥ 0). */
export function applyBasisPoints(cents: number, bp: number) {
  if (cents <= 0 || bp <= 0) return 0
  return Math.floor((cents * bp + 5_000) / 10_000)
}

export function inRange(value: number, min: number, max: number) {
  return (min === 0 ? value > 0 : value > min) && value <= max
}

export function rateMatches(rule: RateRule, billableG: number, volume: number) {
  if (!inRange(billableG, rule.minWeightG, rule.maxWeightG)) return false
  if (rule.minVolumeCm3 != null && rule.maxVolumeCm3 != null) {
    return inRange(volume, rule.minVolumeCm3, rule.maxVolumeCm3)
  }
  return true
}

export type RateSelection =
  | { ok: true; rule: RateRule }
  | { ok: false; code: "NO_RATES_FOR_SCOPE" | "NO_RATE_FOR_WEIGHT" | "RATE_CONFLICT"; message: string }

export function selectRate(
  rates: readonly RateRule[],
  zoneCode: string,
  service: CorreoSimService,
  deliveryMode: CorreoSimDeliveryMode,
  billableG: number,
  volume: number,
): RateSelection {
  const scope = rates.filter((rule) =>
    rule.active && rule.zoneCode === zoneCode && rule.service === service && rule.deliveryMode === deliveryMode)
  if (scope.length === 0) {
    return { ok: false, code: "NO_RATES_FOR_SCOPE", message: "No hay tarifas activas para esta zona, servicio y modalidad." }
  }
  const matches = scope.filter((rule) => rateMatches(rule, billableG, volume))
  if (matches.length === 0) {
    return { ok: false, code: "NO_RATE_FOR_WEIGHT", message: "Ningún rango tarifario activo cubre el peso o volumen facturable." }
  }
  if (matches.length > 1) {
    return { ok: false, code: "RATE_CONFLICT", message: "Hay rangos tarifarios superpuestos para este peso: corregí la tarifa." }
  }
  return { ok: true, rule: matches[0] }
}

/** Importe por kg o fracción por encima del umbral de la regla. */
export function extraWeightCents(rule: RateRule, billableG: number) {
  if (rule.extraPerKgCents <= 0 || rule.extraFromWeightG == null || billableG <= rule.extraFromWeightG) return 0
  return Math.ceil((billableG - rule.extraFromWeightG) / 1000) * rule.extraPerKgCents
}
