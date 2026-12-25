/**
 * Zonificación geográfica configurable del simulador.
 *
 * PRECEDENCIA (de la regla más específica a la más general; gana la primera
 * que coincide con el destino):
 *   1. Código postal exacto.
 *   2. Rango de códigos postales (el rango más angosto primero).
 *   3. Localidad (provincia + nombre, sin distinguir tildes ni mayúsculas).
 *   4. Provincia completa.
 * Dentro del mismo nivel, una regla con origen específico gana sobre la
 * genérica. El TIPO manda primero: un código postal exacto genérico (para
 * cualquier origen) gana sobre una provincia configurada para un origen
 * específico. Para que un origen tenga otra zona en ese CP hay que cargar el
 * CP exacto con ese origen. Esta prioridad es deliberada y no se cambia sin
 * una decisión comercial explícita; el simulador muestra qué regla ganó y
 * cuáles quedaron descartadas. Una regla `exclude` que gana deja el destino sin cobertura; una
 * `include` más específica funciona como excepción de una regla general.
 * Si en el nivel ganador hay reglas con resultados distintos (otra zona o
 * incluir/excluir) el resultado es ZONE_CONFLICT: nunca se elige al azar.
 *
 * COBERTURA NACIONAL (tarifas con `coverage`). Cambia dos cosas y conserva el
 * resto; las tarifas anteriores no la tienen y se resuelven como arriba:
 *   1. Una exclusión que coincide gana siempre, aunque haya una regla más específica.
 *   2. Excepciones: código postal > rango > localidad.
 *   3. Mismo código postal (y provincia) que el origen.
 *   4. Provincia, sólo si el origen es el de la matriz documentada.
 *   5. Sin datos suficientes no hay zona: nunca se supone una.
 */

import type { GeoRule, GeoRuleKind, SimDestination, SimZone, TariffDocument } from "./types.ts"

const KIND_RANK: Record<GeoRuleKind, number> = {
  postal_code: 4,
  postal_range: 3,
  locality: 2,
  province: 1,
}

const POSTAL_CODE = /^\d{4}$/
const CPA = /^([A-HJ-NP-Z])(\d{4})([A-Z]{3})?$/

/** "1193", "C1193ABC" o "c1193" → { postalCode: "1193", provinceFromCpa: "C" }. */
export function normalizePostalCode(value: string | null | undefined): { postalCode: string; provinceFromCpa: string | null } | null {
  if (typeof value !== "string") return null
  const text = value.trim().toUpperCase().replace(/\s+/g, "")
  if (POSTAL_CODE.test(text)) return { postalCode: text, provinceFromCpa: null }
  const cpa = CPA.exec(text)
  return cpa ? { postalCode: cpa[2], provinceFromCpa: cpa[1] } : null
}

export function normalizeLocality(value: string | null | undefined) {
  return (value ?? "")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLocaleLowerCase("es-AR")
    .replace(/[.,]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
}

function ruleMatches(rule: GeoRule, destination: SimDestination, originCode: string) {
  if (rule.originCode && rule.originCode !== originCode) return false
  if (rule.provinceCode && rule.provinceCode !== destination.provinceCode) return false
  const postal = Number(destination.postalCode)
  switch (rule.kind) {
    case "province":
      return rule.provinceCode === destination.provinceCode
    case "locality":
      return rule.provinceCode === destination.provinceCode &&
        normalizeLocality(rule.locality) !== "" &&
        normalizeLocality(rule.locality) === normalizeLocality(destination.locality)
    case "postal_code":
      return rule.postalCode === destination.postalCode
    case "postal_range":
      return Number(rule.postalFrom) <= postal && postal <= Number(rule.postalTo)
  }
}

function rangeWidth(rule: GeoRule) {
  return rule.kind === "postal_range" ? Number(rule.postalTo) - Number(rule.postalFrom) : 0
}

/** Clave de orden: mayor = más específica. */
function specificity(rule: GeoRule): [number, number, number] {
  return [KIND_RANK[rule.kind], rule.originCode ? 1 : 0, -rangeWidth(rule)]
}

function sameSpecificity(left: GeoRule, right: GeoRule) {
  const a = specificity(left)
  const b = specificity(right)
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2]
}

const outcomeKey = (rule: GeoRule) => (rule.effect === "exclude" ? "exclude" : `include:${rule.zoneCode}`)

const KIND_TEXT: Record<GeoRuleKind, string> = {
  postal_code: "código postal exacto",
  postal_range: "rango de códigos postales",
  locality: "localidad",
  province: "provincia",
}

export function describeGeoRule(rule: GeoRule) {
  const target = rule.kind === "postal_code" ? `CP ${rule.postalCode}`
    : rule.kind === "postal_range" ? `CP ${rule.postalFrom}–${rule.postalTo}`
    : rule.kind === "locality" ? `${rule.locality} (${rule.provinceCode})`
    : `provincia ${rule.provinceCode}`
  const origin = rule.originCode ? `sólo origen ${rule.originCode}` : "cualquier origen"
  const effect = rule.effect === "exclude" ? "excluye" : `zona ${rule.zoneCode}`
  return `${target} · ${KIND_TEXT[rule.kind]} · ${origin} · ${effect} [${rule.id}]`
}

/** Por qué una regla coincidente perdió frente a la ganadora. */
function lossReason(rule: GeoRule, winner: GeoRule) {
  if (KIND_RANK[rule.kind] < KIND_RANK[winner.kind]) return `tipo menos específico (${KIND_TEXT[rule.kind]} < ${KIND_TEXT[winner.kind]})`
  if (!rule.originCode && winner.originCode) return "mismo tipo, pero genérica frente a una regla del origen"
  if (rangeWidth(rule) > rangeWidth(winner)) return "rango más amplio"
  return "mismo nivel y mismo resultado"
}

export interface ZoneTrace {
  explanation: string
  discarded: Array<{ rule: string; reason: string }>
}

function traceOf(candidates: readonly GeoRule[], winner: GeoRule, precedence: string): ZoneTrace {
  return {
    explanation: `Ganó ${describeGeoRule(winner)}. Precedencia: ${precedence}`,
    discarded: candidates.filter((rule) => rule !== winner).map((rule) => ({ rule: describeGeoRule(rule), reason: lossReason(rule, winner) })),
  }
}

export type ZoneResolution =
  | { ok: true; zone: SimZone; rule: GeoRule; trace: ZoneTrace; sameOrigin?: true }
  | { ok: false; code: "NO_ZONE" | "DESTINATION_EXCLUDED" | "ZONE_CONFLICT" | "ZONE_NOT_FOUND" | "ORIGIN_NOT_COVERED"; message: string; rule: GeoRule | null }

type ZoneRules = Pick<TariffDocument, "zones" | "geoRules"> & Partial<Pick<TariffDocument, "coverage" | "origin">>

/** La matriz documentada vale sólo para el origen con el que se cargó. */
export function coverageMatchesOrigin({ coverage, origin }: Partial<Pick<TariffDocument, "coverage" | "origin">>) {
  return Boolean(coverage && origin && coverage.origin.code === origin.code && coverage.origin.postalCode === origin.postalCode && coverage.origin.provinceCode === origin.provinceCode)
}

/** Regla implícita: mismo código postal que el origen. */
const SAME_ORIGIN_RULE_ID = "mismo-cp-que-origen"

export function resolveZone(
  document: ZoneRules,
  destination: SimDestination,
  originCode: string,
): ZoneResolution {
  const candidates = document.geoRules
    .filter((rule) => ruleMatches(rule, destination, originCode))
    .sort((left, right) => {
      const a = specificity(left)
      const b = specificity(right)
      return b[0] - a[0] || b[1] - a[1] || b[2] - a[2]
    })
  const { coverage } = document
  if (!coverage) return pickWinner(document, candidates, PRECEDENCE)

  const excluded = candidates.find((rule) => rule.effect === "exclude")
  if (excluded) return { ok: false, code: "DESTINATION_EXCLUDED", message: "El destino está excluido de la cobertura configurada.", rule: excluded }
  if (candidates.some((rule) => rule.kind !== "province")) return pickWinner(document, candidates, NATIONAL_PRECEDENCE)
  if (!coverageMatchesOrigin(document)) {
    return { ok: false, code: "ORIGIN_NOT_COVERED", message: "La zonificación se cargó para otro origen: hay que revisarla antes de cotizar.", rule: null }
  }
  if (destination.postalCode === coverage.origin.postalCode && destination.provinceCode === coverage.origin.provinceCode) {
    const rule: GeoRule = { id: SAME_ORIGIN_RULE_ID, kind: "postal_code", effect: "include", zoneCode: coverage.sameOriginZoneCode, provinceCode: destination.provinceCode, locality: null, postalCode: destination.postalCode, postalFrom: null, postalTo: null, originCode, notes: null }
    const result = pickWinner(document, [rule, ...candidates], NATIONAL_PRECEDENCE)
    return result.ok ? { ...result, sameOrigin: true } : result
  }
  return pickWinner(document, candidates, NATIONAL_PRECEDENCE)
}

const PRECEDENCE = "código postal > rango (el más angosto) > localidad > provincia; dentro del mismo tipo, la regla del origen gana a la genérica."
const NATIONAL_PRECEDENCE = "exclusiones > código postal > rango > localidad > mismo código postal que el origen > provincia; dentro del mismo tipo, la regla del origen gana a la genérica."

/** `candidates`: reglas que coinciden, de la más específica a la más general. */
function pickWinner(document: ZoneRules, candidates: readonly GeoRule[], precedence: string): ZoneResolution {
  if (candidates.length === 0) {
    return { ok: false, code: "NO_ZONE", message: "Ninguna regla geográfica cubre este destino.", rule: null }
  }
  const winner = candidates[0]
  const tied = candidates.filter((rule) => sameSpecificity(rule, winner))
  if (new Set(tied.map(outcomeKey)).size > 1) {
    return {
      ok: false,
      code: "ZONE_CONFLICT",
      message: "Hay reglas geográficas del mismo nivel con resultados distintos para este destino.",
      rule: winner,
    }
  }
  if (winner.effect === "exclude") {
    return { ok: false, code: "DESTINATION_EXCLUDED", message: "El destino está excluido de la cobertura configurada.", rule: winner }
  }
  const zone = document.zones.find((item) => item.code === winner.zoneCode)
  if (!zone) {
    return { ok: false, code: "ZONE_NOT_FOUND", message: `La regla apunta a la zona “${winner.zoneCode}”, que no existe.`, rule: winner }
  }
  return { ok: true, zone, rule: winner, trace: traceOf(candidates, winner, precedence) }
}
