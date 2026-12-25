/**
 * Exclusiones administrativas. Un destino excluido sólo vuelve a cotizarse
 * cuando un administrador lo pide y lo confirma: ni una sugerencia, ni una
 * regeneración, ni un cambio de reglas, de origen o de tarifa vigente pueden
 * levantarla por atrás. Puro y sin E/S.
 */

import { CORREO_ARGENTINO_PROVINCE_CODES } from "../provinces.ts"
import type { GeoRule, TariffDocument } from "./types.ts"
import { normalizeLocality } from "./zones.ts"

/** Código con el que el servidor pide confirmar: ver `exclusionGuard`. */
export const EXCLUSION_CONFIRMATION = "EXCLUSION_CONFIRMATION_REQUIRED"
export interface LiftedExclusion { id: string; label: string }

const nameOf = (code: string | null) => (code && Object.hasOwn(CORREO_ARGENTINO_PROVINCE_CODES, code) ? CORREO_ARGENTINO_PROVINCE_CODES[code as keyof typeof CORREO_ARGENTINO_PROVINCE_CODES] : code ?? "—")
export const describeRuleTarget = (rule: GeoRule) => rule.kind === "province" ? nameOf(rule.provinceCode)
  : rule.kind === "locality" ? `${rule.locality} (${nameOf(rule.provinceCode)})`
    : rule.kind === "postal_code" ? `CP ${rule.postalCode}` : `CP ${rule.postalFrom} a ${rule.postalTo}`

const RANK: Record<GeoRule["kind"], number> = { postal_code: 4, postal_range: 3, locality: 2, province: 1 }
const isPostal = (rule: GeoRule) => rule.kind === "postal_code" || rule.kind === "postal_range"
const bounds = (rule: GeoRule): [number, number] => rule.kind === "postal_code" ? [Number(rule.postalCode), Number(rule.postalCode)] : [Number(rule.postalFrom), Number(rule.postalTo)]
const sameLocality = (a: GeoRule, b: GeoRule) => a.provinceCode === b.provinceCode && normalizeLocality(a.locality) === normalizeLocality(b.locality)
const applies = (document: TariffDocument) => (rule: GeoRule) => !rule.originCode || rule.originCode === document.origin.code

/** ¿Todo lo que alcanza `inner` lo alcanza también `outer`? */
function covers(outer: GeoRule, inner: GeoRule) {
  if (outer.provinceCode && outer.provinceCode !== inner.provinceCode) return false
  if (outer.kind === "province") return true
  if (outer.kind === "locality") return inner.kind === "locality" && sameLocality(outer, inner)
  if (!isPostal(inner)) return false
  const [a, b] = [bounds(outer), bounds(inner)]
  return a[0] <= b[0] && b[1] <= a[1]
}

/** ¿Pueden alcanzar un mismo destino? Entre un código postal y una localidad no se sabe: se supone que sí. */
function overlaps(a: GeoRule, b: GeoRule) {
  if (a.provinceCode && b.provinceCode && a.provinceCode !== b.provinceCode) return false
  if (a.kind === "locality" && b.kind === "locality") return sameLocality(a, b)
  if (!isPostal(a) || !isPostal(b)) return true
  const [x, y] = [bounds(a), bounds(b)]
  return x[0] <= y[1] && y[0] <= x[1]
}

/** Sin cobertura nacional gana la regla más específica: una inclusión igual o más específica le gana (o la vuelve un conflicto). */
const outranks = (include: GeoRule, exclusion: GeoRule) => RANK[include.kind] > RANK[exclusion.kind]
  || (RANK[include.kind] === RANK[exclusion.kind] && (Boolean(include.originCode) || !exclusion.originCode))

/** Inclusiones que hoy funcionan como excepción de esa exclusión. Con cobertura nacional no hay: la exclusión gana siempre. */
const exceptionsTo = (document: TariffDocument, exclusion: GeoRule) => document.coverage ? []
  : document.geoRules.filter((rule) => rule.effect === "include" && applies(document)(rule) && overlaps(rule, exclusion) && outranks(rule, exclusion))

const exclusionsOf = (document: TariffDocument) => document.geoRules.filter((rule) => rule.effect === "exclude" && applies(document)(rule))

/** Exclusiones de `before` que en `after` dejan de alcanzar a algún destino que alcanzaban. Ante la duda, cuenta como levantada. */
export function liftedExclusions(before: TariffDocument, after: TariffDocument): LiftedExclusion[] {
  const remaining = exclusionsOf(after)
  return exclusionsOf(before).filter((exclusion) => {
    const known = exceptionsTo(before, exclusion)
    const isKnown = (rule: GeoRule) => known.some((other) => covers(other, rule))
    return !remaining.some((other) => covers(other, exclusion) && exceptionsTo(after, other).every((rule) => !overlaps(rule, exclusion) || isKnown(rule)))
  }).map((rule) => ({ id: rule.id, label: describeRuleTarget(rule) }))
}

/** El documento regenerado con las exclusiones del anterior. Se quitan las inclusiones que las levantarían. */
export function preserveExclusions(previous: TariffDocument, regenerated: TariffDocument): TariffDocument {
  const exclusions = previous.geoRules.filter((rule) => rule.effect === "exclude")
  if (exclusions.length === 0) return regenerated
  const taken = new Set(exclusions.map((rule) => rule.id))
  const lifts = (include: GeoRule) => exclusions.some((exclusion) => overlaps(include, exclusion) && outranks(include, exclusion) && !exceptionsTo(previous, exclusion).some((other) => covers(other, include)))
  return { ...regenerated, geoRules: [...regenerated.geoRules.filter((rule) => rule.effect === "exclude" || (!taken.has(rule.id) && !lifts(rule))), ...exclusions] }
}
