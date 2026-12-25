/**
 * Cobertura nacional: zonificación documentada por Correo Argentino, cómo se
 * agrega a un tarifario existente y qué respalda la zona de cada destino.
 * Puro y sin E/S. No contiene importes: salen siempre de la tarifa.
 *
 * La matriz asigna zonas; NO informa si Correo entrega en una localidad.
 */

import { CORREO_ARGENTINO_PROVINCE_CODES, type CorreoArgentinoProvinceCode } from "../provinces.ts"
import { evidenceCases, locateCases } from "./evidence.ts"
import type { GeoRule, QuoteResult, SimZone, TariffDocument } from "./types.ts"
import { coverageMatchesOrigin, normalizeLocality } from "./zones.ts"

export const PROVINCE_CODES = Object.keys(CORREO_ARGENTINO_PROVINCE_CODES).filter((code): code is CorreoArgentinoProvinceCode => code in CORREO_ARGENTINO_PROVINCE_CODES)
  .sort((a, b) => CORREO_ARGENTINO_PROVINCE_CODES[a].localeCompare(CORREO_ARGENTINO_PROVINCE_CODES[b], "es"))
export const provinceName = (code: string | null) => PROVINCE_CODES.includes(code as CorreoArgentinoProvinceCode) ? CORREO_ARGENTINO_PROVINCE_CODES[code as CorreoArgentinoProvinceCode] : code ?? "—"

type ZoneNumber = 1 | 2 | 3 | 4
export interface DocumentedMatrix {
  id: string
  title: string
  url: string
  /** Mes al que corresponde el documento (AAAA-MM). */
  issued: string
  note: string
  /** Provincia de origen → zona de cada provincia de destino. Un origen que no está acá no se puede ampliar. */
  origins: Partial<Record<CorreoArgentinoProvinceCode, Record<CorreoArgentinoProvinceCode, ZoneNumber>>>
}

/** «Zonificación PAQ.AR Clásico y Expreso», página 6, columna Santa Fe, y mapa de la página 26. */
export const DOCUMENTED_MATRIX: DocumentedMatrix = {
  id: "micorreo-2024-01",
  title: "Cómo cotizar un envío en MiCorreo",
  url: "https://www.correoargentino.com.ar/MiCorreo/public/files/como_cotizar_un_envio_en_mi_correo_version_ene_24.pdf",
  issued: "2024-01",
  note: "La tabla no menciona CABA: su zona sale del mapa del mismo documento.",
  origins: {
    S: {
      S: 2, B: 2, C: 2, X: 2, E: 2, W: 2, H: 2, P: 2, G: 2, D: 2,
      M: 3, J: 3, F: 3, K: 3, T: 3, A: 3, Y: 3, N: 3, L: 3,
      Q: 4, R: 4, U: 4, Z: 4, V: 4,
    },
  },
}
/** Mismo código postal en origen y destino: Zona 1 (regla para orígenes del interior). */
const SAME_ORIGIN_ZONE: ZoneNumber = 1
const zoneCode = (zone: ZoneNumber) => `Z${zone}`

export const documentedZoneCode = (originProvince: string | null, province: string): string | null => {
  const row = DOCUMENTED_MATRIX.origins[originProvince as CorreoArgentinoProvinceCode]
  const zone = row?.[province as CorreoArgentinoProvinceCode]
  return zone ? zoneCode(zone) : null
}

const ruleId = (province: string) => `matriz-${province}`
const documentedRule = (document: TariffDocument, province: string): GeoRule => ({
  id: ruleId(province), kind: "province", effect: "include", zoneCode: documentedZoneCode(document.origin.provinceCode, province), provinceCode: province, locality: null,
  postalCode: null, postalFrom: null, postalTo: null, originCode: document.origin.code, notes: `Matriz de Correo Argentino de enero de 2024${province === "C" ? ", según el mapa" : ""}.`,
})
const isDocumented = (document: TariffDocument, rule: GeoRule) => rule.id === ruleId(rule.provinceCode ?? "") && rule.kind === "province" && rule.effect === "include"
  && rule.zoneCode === documentedZoneCode(document.coverage?.origin.provinceCode ?? null, rule.provinceCode ?? "")

const appliesHere = (document: TariffDocument) => (rule: GeoRule) => !rule.originCode || rule.originCode === document.origin.code
/** Regla provincial que rige hoy para esa provincia (la del origen gana a la genérica). */
export const provinceRule = (document: TariffDocument, province: string): GeoRule | null => {
  const rules = document.geoRules.filter((rule) => rule.kind === "province" && rule.provinceCode === province && appliesHere(document)(rule))
  return rules.find((rule) => rule.effect === "exclude") ?? rules.find((rule) => rule.originCode) ?? rules[0] ?? null
}
const exceptionsOf = (document: TariffDocument) => document.geoRules.filter((rule) => rule.kind !== "province")

const GENERATED_ZONE_TEXT = "Provisional: sólo los códigos postales cotizados en MiCorreo."
const NATIONAL_ZONE_TEXT = "Asignada con la matriz de Correo Argentino de enero de 2024. No garantiza que haya entrega en cada localidad."
const GENERATED_NOTE = "Zonas provisionales: cubren únicamente los códigos postales cotizados."
const NATIONAL_NOTE = "Cobertura nacional: las provincias toman la zona de la matriz de Correo Argentino de enero de 2024; sólo los destinos cotizados están verificados."
export const nationalNotes = (notes: string | null) => {
  if (notes?.includes(NATIONAL_NOTE)) return notes
  const next = notes?.includes(GENERATED_NOTE) ? notes.replace(GENERATED_NOTE, NATIONAL_NOTE) : `${notes ? `${notes} ` : ""}${NATIONAL_NOTE}`
  return next.length <= 1_000 ? next : notes
}

export interface CoverageExtension {
  document: TariffDocument
  /** Provincias que pasan a tener zona. */
  added: string[]
  /** Provincias que ya tenían una regla propia: no se tocan. */
  kept: string[]
}
export type ExtensionOutcome = ({ ok: true } & CoverageExtension) | { ok: false; code: "ORIGIN_NOT_DOCUMENTED" | "ZONES_MISSING" | "RATES_MISSING"; message: string }

/** Agrega las reglas nacionales sin tocar importes, parámetros, cotizaciones ni reglas existentes. */
export function extendNationally(source: TariffDocument): ExtensionOutcome {
  const { origin } = source
  if (!origin.postalCode || !origin.provinceCode || !DOCUMENTED_MATRIX.origins[origin.provinceCode as CorreoArgentinoProvinceCode]) {
    return { ok: false, code: "ORIGIN_NOT_DOCUMENTED", message: "La matriz documentada sólo está cargada para un origen de Santa Fe con código postal. Para otro origen hay que cargar su columna antes." }
  }
  const needed = ([1, 2, 3, 4] as const).map(zoneCode)
  const missing = needed.filter((code) => !source.zones.some((zone) => zone.code === code))
  if (missing.length > 0) return { ok: false, code: "ZONES_MISSING", message: `A la tarifa le faltan las zonas ${missing.join(", ")}.` }
  const withoutRates = needed.filter((code) => !source.rates.some((rate) => rate.active && rate.zoneCode === code))
  if (withoutRates.length > 0) return { ok: false, code: "RATES_MISSING", message: `No hay importes activos para ${withoutRates.join(", ")}.` }

  const { code, postalCode, provinceCode } = origin
  const base: TariffDocument = { ...source, coverage: { schemaVersion: 1, matrix: DOCUMENTED_MATRIX.id, origin: { code, postalCode, provinceCode }, sameOriginZoneCode: zoneCode(SAME_ORIGIN_ZONE) } }
  const kept = PROVINCE_CODES.filter((province) => provinceRule(source, province))
  const added = PROVINCE_CODES.filter((province) => !kept.includes(province))
  return { ok: true, added, kept, document: {
    ...base,
    zones: base.zones.map((zone) => (zone.description === GENERATED_ZONE_TEXT ? { ...zone, description: NATIONAL_ZONE_TEXT } : zone)),
    geoRules: [...base.geoRules, ...added.map((province) => documentedRule(base, province))],
  } }
}

/** Vuelve las provincias a la matriz. Las excepciones se conservan y, sin nombrarla, una provincia excluida también: restaurar no levanta exclusiones. */
export function restoreDocumentedProvinces(document: TariffDocument, provinces: readonly string[] = PROVINCE_CODES.filter((province) => provinceRule(document, province)?.effect !== "exclude")): TariffDocument {
  if (!document.coverage || !coverageMatchesOrigin(document)) return document
  return { ...document, geoRules: [
    ...document.geoRules.filter((rule) => !(rule.kind === "province" && provinces.includes(rule.provinceCode ?? "") && appliesHere(document)(rule))),
    ...provinces.map((province) => documentedRule(document, province)),
  ] }
}

/** Zona (o exclusión, con null) de una provincia. Reemplaza las reglas provinciales que hoy le aplican. */
export function setProvinceZone(document: TariffDocument, province: string, zone: string | null): TariffDocument {
  if (zone !== null && zone === documentedZoneCode(document.coverage?.origin.provinceCode ?? null, province)) return restoreDocumentedProvinces(document, [province])
  const current = provinceRule(document, province)
  const rule: GeoRule = { ...documentedRule(document, province), effect: zone === null ? "exclude" : "include", zoneCode: zone, notes: "Modificada en Admin." }
  const index = current ? document.geoRules.indexOf(current) : document.geoRules.length
  const others = document.geoRules.filter((item) => !(item.kind === "province" && item.provinceCode === province && appliesHere(document)(item)))
  return { ...document, geoRules: [...others.slice(0, index), rule, ...others.slice(index)] }
}

/** Deja la tarifa sin las reglas documentadas (por ejemplo, porque cambió el origen). Lo cargado a mano se conserva. */
export function removeNationalCoverage(document: TariffDocument): TariffDocument {
  const rest = { ...document }
  delete rest.coverage
  return { ...rest, geoRules: document.geoRules.filter((rule) => !isDocumented(document, rule)) }
}

export interface ExceptionTarget { postalCode: string | null; provinceCode: string; locality: string | null }
/** Excepción por código postal o, sin él, por localidad. Reemplaza la que hubiera para el mismo destino. `zone` null excluye. */
export function setException(document: TariffDocument, target: ExceptionTarget, zone: string | null, notes: string | null, id: string): TariffDocument {
  const kind = target.postalCode ? "postal_code" : "locality"
  return { ...document, geoRules: [...document.geoRules.filter((rule) => !sameException(document, rule, target)), {
    id, kind, effect: zone === null ? "exclude" : "include", zoneCode: zone, provinceCode: target.provinceCode, locality: kind === "locality" ? target.locality : null,
    postalCode: target.postalCode, postalFrom: null, postalTo: null, originCode: null, notes,
  }] }
}
const sameException = (document: TariffDocument, rule: GeoRule, target: ExceptionTarget) => appliesHere(document)(rule) && (target.postalCode
  ? rule.kind === "postal_code" && rule.postalCode === target.postalCode && (rule.provinceCode === null || rule.provinceCode === target.provinceCode)
  : rule.kind === "locality" && rule.provinceCode === target.provinceCode && normalizeLocality(rule.locality) === normalizeLocality(target.locality))

// ---------------------------------------------------------------------------
// Destinos verificados y respaldo de una zona
// ---------------------------------------------------------------------------

export interface QuotedDestination { postalCode: string; provinceCode: string; locality: string | null; quotes: number; lastOn: string; matches: boolean }

/** Destinos con cotizaciones reales comparables con la tarifa. `matches`: las más recientes dan el mismo importe. */
export function quotedDestinations(document: TariffDocument): QuotedDestination[] {
  const groups = new Map<string, QuotedDestination>()
  for (const { item, estimatedCents } of locateCases(document)) {
    if (!document.rates.some((rate) => rate.active && rate.service === item.service && rate.deliveryMode === item.deliveryMode)) continue
    const key = `${item.postalCode}${item.provinceCode}`
    const exact = estimatedCents === item.observedCents
    const group = groups.get(key)
    if (!group) { groups.set(key, { postalCode: item.postalCode, provinceCode: item.provinceCode, locality: item.locality, quotes: 1, lastOn: item.observedOn, matches: exact }); continue }
    group.quotes += 1
    group.locality ??= item.locality
    if (item.observedOn > group.lastOn) Object.assign(group, { lastOn: item.observedOn, matches: exact })
    else if (item.observedOn === group.lastOn) group.matches &&= exact
  }
  return [...groups.values()]
}

/** observed: cotizado en MiCorreo. origin: mismo CP que el origen. matrix: matriz documentada. manual: cargada en Admin. */
export type AssignmentSource = "observed" | "origin" | "matrix" | "manual"
export const ASSIGNMENT_LABELS: Record<AssignmentSource, string> = {
  observed: "Verificada con cotización real",
  origin: "Mismo código postal que el origen",
  matrix: "Matriz documentada (enero de 2024)",
  manual: "Asignada en Admin",
}
export interface ZoneAssignment { source: AssignmentSource; label: string; detail: string }

/** Por qué ese destino tiene esa zona. Un código postal que nunca se cotizó no figura como verificado. */
export function zoneAssignment(document: TariffDocument, destination: { postalCode: string; provinceCode: string }, zone: Pick<NonNullable<QuoteResult["zone"]>, "ruleId" | "sameOrigin" | "name"> | null): ZoneAssignment | null {
  if (!zone) return null
  const quoted = quotedDestinations(document).find((item) => item.postalCode === destination.postalCode && item.provinceCode === destination.provinceCode)
  const of = (source: AssignmentSource, detail: string): ZoneAssignment => ({ source, label: ASSIGNMENT_LABELS[source], detail })
  if (quoted?.matches) return of("observed", `MiCorreo dio los importes de ${zone.name} para este código postal.`)
  const pending = quoted ? "La última cotización de MiCorreo para este código postal da otro importe." : "Este código postal nunca se cotizó en MiCorreo."
  if (zone.sameOrigin) return of("origin", `Origen y destino tienen el mismo código postal. ${pending}`)
  const rule = document.geoRules.find((item) => item.id === zone.ruleId)
  if (rule && isDocumented(document, rule)) return of("matrix", `${provinceName(rule.provinceCode)} es ${zone.name} para envíos desde ${provinceName(document.origin.provinceCode)}. ${pending}`)
  return of("manual", `${rule?.kind === "province" ? "Zona de la provincia" : "Excepción"} cargada en Admin. ${pending}`)
}

// ---------------------------------------------------------------------------
// Vista por provincia
// ---------------------------------------------------------------------------

export interface ProvinceCoverage {
  provinceCode: string
  name: string
  zone: SimZone | null
  /** partial: sin zona provincial, pero con destinos puntuales. */
  status: "assigned" | "partial" | "excluded" | "unassigned"
  source: "matrix" | "manual" | null
  documentedZoneCode: string | null
  quoted: QuotedDestination[]
  lastCheck: string | null
  exceptions: GeoRule[]
}
export const PROVINCE_STATUS_LABELS: Record<ProvinceCoverage["status"], string> = { assigned: "Cubierta", partial: "Sólo destinos puntuales", excluded: "Excluida", unassigned: "Sin zona" }

export function provinceCoverage(document: TariffDocument): ProvinceCoverage[] {
  const quoted = quotedDestinations(document)
  const national = coverageMatchesOrigin(document)
  return PROVINCE_CODES.map((provinceCode) => {
    const rule = provinceRule(document, provinceCode)
    const own = quoted.filter((item) => item.provinceCode === provinceCode)
    const exceptions = exceptionsOf(document).filter((item) => item.provinceCode === provinceCode && appliesHere(document)(item))
    const usable = rule && (!document.coverage || national) ? rule : null
    const status = usable ? (usable.effect === "exclude" ? "excluded" : "assigned") : exceptions.some((item) => item.effect === "include") ? "partial" : "unassigned"
    return {
      provinceCode, name: provinceName(provinceCode), status, exceptions, quoted: own,
      zone: usable?.effect === "include" ? document.zones.find((zone) => zone.code === usable.zoneCode) ?? null : null,
      source: usable ? (isDocumented(document, usable) ? "matrix" : "manual") : null,
      documentedZoneCode: national ? documentedZoneCode(document.origin.provinceCode, provinceCode) : null,
      lastCheck: own.reduce<string | null>((max, item) => (max === null || item.lastOn > max ? item.lastOn : max), null),
    }
  })
}

export interface CoverageSummary { national: boolean; provinces: number; byMatrix: number; byAdmin: number; excluded: number; exceptions: number; quotedDestinations: number; verifiedDestinations: number }
export function coverageSummary(document: TariffDocument): CoverageSummary {
  const provinces = provinceCoverage(document)
  const quoted = quotedDestinations(document)
  const count = (test: (item: ProvinceCoverage) => boolean) => provinces.filter(test).length
  return {
    national: document.coverage !== undefined,
    provinces: count((item) => item.status === "assigned"), byMatrix: count((item) => item.status === "assigned" && item.source === "matrix"), byAdmin: count((item) => item.status === "assigned" && item.source === "manual"),
    excluded: count((item) => item.status === "excluded"), exceptions: exceptionsOf(document).length,
    quotedDestinations: quoted.length, verifiedDestinations: quoted.filter((item) => item.matches).length,
  }
}

/** Cotizaciones que respaldan una tarifa, para comparar que una versión derivada las conserva. */
export const evidenceCount = (document: TariffDocument) => evidenceCases(document).length
