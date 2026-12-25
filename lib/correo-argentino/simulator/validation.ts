/**
 * Validación estricta del tarifario del simulador.
 *
 * - parse*: estructura y tipos (fail-closed). Lo que no pasa acá no se guarda
 *   (400). Nunca se completa un dato faltante con un valor supuesto.
 * - analyzeTariffDocument: coherencia de negocio. Los `error` impiden
 *   publicar; un borrador puede guardarse con errores para seguir editándolo.
 */

import {
  BILLABLE_WEIGHT_METHODS,
  CORREO_SIM_DELIVERY_MODES,
  CORREO_SIM_MAX_AMOUNT_CENTS,
  CORREO_SIM_SERVICES,
  EVIDENCE_ROLES,
  GEO_RULE_KINDS,
  ROUNDING_METHODS,
  type CorreoSimService,
  type EvidenceCase,
  type GeoRule,
  type InsuranceParams,
  type PackagingBox,
  type PackagingParams,
  type RateRule,
  type ServiceLimits,
  type SimZone,
  type RecordedCost,
  type TariffCoverage,
  type TariffDocument,
  type TariffEvidence,
  type TariffMetadata,
  type TariffOrigin,
} from "./types.ts"
import { isValidVolumetricDivisor } from "./parcel.ts"
import { isCalendarDate, isIsoTimestamp } from "./strict-values.ts"
import { coverageMatchesOrigin, normalizeLocality } from "./zones.ts"
import { CORREO_ARGENTINO_PROVINCE_CODES } from "../provinces.ts"

export class TariffValidationError extends Error {
  readonly path: string
  constructor(path: string, message: string) {
    super(`${path}: ${message}`)
    this.name = "TariffValidationError"
    this.path = path
  }
}

export const TARIFF_LIMITS = {
  zones: 60,
  geoRules: 3_000,
  rates: 3_000,
  boxes: 40,
  evidenceCases: 500,
  maxCents: CORREO_SIM_MAX_AMOUNT_CENTS,
  maxWeightG: 1_000_000,
  maxCm: 1_000,
  maxVolumeCm3: 1_000_000_000,
  maxBp: 100_000,
  maxDays: 365,
} as const

type Json = Record<string, unknown>
const DATE = /^\d{4}-\d{2}-\d{2}$/
const CODE = /^[A-Za-z0-9_.-]{1,40}$/
const PROVINCE_CODES = new Set(Object.keys(CORREO_ARGENTINO_PROVINCE_CODES))

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function obj(value: unknown, path: string): Json {
  if (!isObject(value)) throw new TariffValidationError(path, "debe ser un objeto")
  return value
}

function arr(value: unknown, path: string, max: number): unknown[] {
  if (!Array.isArray(value)) throw new TariffValidationError(path, "debe ser una lista")
  if (value.length > max) throw new TariffValidationError(path, `admite como máximo ${max} elementos`)
  return value
}

function int(value: unknown, path: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new TariffValidationError(path, `debe ser un entero entre ${min} y ${max}`)
  }
  return value
}

/** Versión de una fila para el control de concurrencia. */
export const parseRowVersion = (value: unknown, path: string) => int(value, path, 1, Number.MAX_SAFE_INTEGER)

function optInt(value: unknown, path: string, min: number, max: number): number | null {
  return value === null || value === undefined ? null : int(value, path, min, max)
}

function num(value: unknown, path: string, min: number, max: number, { exclusiveMin = false } = {}): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max || (exclusiveMin && value === min)) {
    throw new TariffValidationError(path, `debe ser un número ${exclusiveMin ? "mayor a" : "entre"} ${min}${exclusiveMin ? "" : ` y ${max}`}`)
  }
  if (Math.abs(value * 100 - Math.round(value * 100)) > 1e-6) {
    throw new TariffValidationError(path, "admite como máximo 2 decimales")
  }
  return Math.round(value * 100) / 100
}

/** Texto humano: cualquier Unicode, espacios normalizados, sin caracteres de control. */
export function cleanText(value: unknown, path: string, max: number, { required = false } = {}): string | null {
  if (value === null || value === undefined || value === "") {
    if (required) throw new TariffValidationError(path, "es obligatorio")
    return null
  }
  if (typeof value !== "string") throw new TariffValidationError(path, "debe ser texto")
  const text = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").replace(/\s+/g, " ").trim()
  if (!text) {
    if (required) throw new TariffValidationError(path, "es obligatorio")
    return null
  }
  if (text.length > max) throw new TariffValidationError(path, `admite como máximo ${max} caracteres`)
  return text
}

function code(value: unknown, path: string): string {
  if (typeof value !== "string" || !CODE.test(value)) {
    throw new TariffValidationError(path, "debe ser un código de 1 a 40 caracteres (letras, números, guion, punto o guion bajo)")
  }
  return value
}

function oneOf<T extends string>(value: unknown, options: readonly T[], path: string): T {
  if (typeof value !== "string" || !(options as readonly string[]).includes(value)) {
    throw new TariffValidationError(path, `debe ser uno de: ${options.join(", ")}`)
  }
  return value as T
}

export function parseDate(value: unknown, path: string): string {
  if (typeof value !== "string" || !DATE.test(value)) throw new TariffValidationError(path, "debe ser una fecha AAAA-MM-DD")
  if (!isCalendarDate(value)) throw new TariffValidationError(path, "no es una fecha válida")
  return value
}

function optDate(value: unknown, path: string) {
  return value === null || value === undefined || value === "" ? null : parseDate(value, path)
}

function province(value: unknown, path: string, required: boolean): string | null {
  if (value === null || value === undefined || value === "") {
    if (required) throw new TariffValidationError(path, "es obligatoria")
    return null
  }
  if (typeof value !== "string" || !PROVINCE_CODES.has(value)) throw new TariffValidationError(path, "no es un código de provincia válido")
  return value
}

function postal(value: unknown, path: string, required: boolean): string | null {
  if (value === null || value === undefined || value === "") {
    if (required) throw new TariffValidationError(path, "es obligatorio")
    return null
  }
  if (typeof value !== "string" || !/^\d{4}$/.test(value)) throw new TariffValidationError(path, "debe ser un código postal de 4 dígitos")
  return value
}

function parseOrigin(value: unknown): TariffOrigin {
  const source = obj(value, "origin")
  return {
    code: code(source.code, "origin.code"),
    label: cleanText(source.label, "origin.label", 120, { required: true }) as string,
    postalCode: postal(source.postalCode, "origin.postalCode", false),
    provinceCode: province(source.provinceCode, "origin.provinceCode", false),
  }
}

function parseZone(value: unknown, index: number): SimZone {
  const path = `zones[${index}]`
  const source = obj(value, path)
  return {
    code: code(source.code, `${path}.code`),
    name: cleanText(source.name, `${path}.name`, 80, { required: true }) as string,
    description: cleanText(source.description, `${path}.description`, 300),
  }
}

function parseGeoRule(value: unknown, index: number): GeoRule {
  const path = `geoRules[${index}]`
  const source = obj(value, path)
  const kind = oneOf(source.kind, GEO_RULE_KINDS, `${path}.kind`)
  const effect = oneOf(source.effect, ["include", "exclude"] as const, `${path}.effect`)
  const rule: GeoRule = {
    id: code(source.id, `${path}.id`),
    kind,
    effect,
    zoneCode: effect === "include" ? code(source.zoneCode, `${path}.zoneCode`) : null,
    provinceCode: province(source.provinceCode, `${path}.provinceCode`, kind === "province" || kind === "locality"),
    locality: kind === "locality" ? cleanText(source.locality, `${path}.locality`, 120, { required: true }) : null,
    postalCode: kind === "postal_code" ? postal(source.postalCode, `${path}.postalCode`, true) : null,
    postalFrom: kind === "postal_range" ? postal(source.postalFrom, `${path}.postalFrom`, true) : null,
    postalTo: kind === "postal_range" ? postal(source.postalTo, `${path}.postalTo`, true) : null,
    originCode: source.originCode === null || source.originCode === undefined || source.originCode === ""
      ? null
      : code(source.originCode, `${path}.originCode`),
    notes: cleanText(source.notes, `${path}.notes`, 300),
  }
  return rule
}

function parseRate(value: unknown, index: number): RateRule {
  const path = `rates[${index}]`
  const source = obj(value, path)
  const L = TARIFF_LIMITS
  return {
    id: code(source.id, `${path}.id`),
    zoneCode: code(source.zoneCode, `${path}.zoneCode`),
    service: oneOf(source.service, CORREO_SIM_SERVICES, `${path}.service`),
    deliveryMode: oneOf(source.deliveryMode, CORREO_SIM_DELIVERY_MODES, `${path}.deliveryMode`),
    minWeightG: int(source.minWeightG, `${path}.minWeightG`, 0, L.maxWeightG),
    maxWeightG: int(source.maxWeightG, `${path}.maxWeightG`, 1, L.maxWeightG),
    minVolumeCm3: optInt(source.minVolumeCm3, `${path}.minVolumeCm3`, 0, L.maxVolumeCm3),
    maxVolumeCm3: optInt(source.maxVolumeCm3, `${path}.maxVolumeCm3`, 1, L.maxVolumeCm3),
    baseCents: int(source.baseCents, `${path}.baseCents`, 0, L.maxCents),
    extraPerKgCents: int(source.extraPerKgCents ?? 0, `${path}.extraPerKgCents`, 0, L.maxCents),
    extraFromWeightG: optInt(source.extraFromWeightG, `${path}.extraFromWeightG`, 0, L.maxWeightG),
    fixedSurchargeCents: int(source.fixedSurchargeCents ?? 0, `${path}.fixedSurchargeCents`, 0, L.maxCents),
    percentSurchargeBp: int(source.percentSurchargeBp ?? 0, `${path}.percentSurchargeBp`, 0, L.maxBp),
    additionalCostCents: int(source.additionalCostCents ?? 0, `${path}.additionalCostCents`, 0, L.maxCents),
    minDays: optInt(source.minDays, `${path}.minDays`, 0, L.maxDays),
    maxDays: optInt(source.maxDays, `${path}.maxDays`, 0, L.maxDays),
    active: source.active === undefined ? true : source.active === true,
    notes: cleanText(source.notes, `${path}.notes`, 300),
  }
}

function parseServiceLimits(value: unknown, path: string): ServiceLimits {
  const source = obj(value, path)
  return {
    maxWeightG: optInt(source.maxWeightG, `${path}.maxWeightG`, 1, TARIFF_LIMITS.maxWeightG),
    maxSideCm: optInt(source.maxSideCm, `${path}.maxSideCm`, 1, TARIFF_LIMITS.maxCm),
    maxSidesSumCm: optInt(source.maxSidesSumCm, `${path}.maxSidesSumCm`, 1, TARIFF_LIMITS.maxCm * 3),
  }
}

function parseBox(value: unknown, index: number): PackagingBox {
  const path = `packaging.boxes[${index}]`
  const source = obj(value, path)
  return {
    code: code(source.code, `${path}.code`),
    label: cleanText(source.label, `${path}.label`, 80, { required: true }) as string,
    lengthCm: num(source.lengthCm, `${path}.lengthCm`, 0, TARIFF_LIMITS.maxCm, { exclusiveMin: true }),
    widthCm: num(source.widthCm, `${path}.widthCm`, 0, TARIFF_LIMITS.maxCm, { exclusiveMin: true }),
    heightCm: num(source.heightCm, `${path}.heightCm`, 0, TARIFF_LIMITS.maxCm, { exclusiveMin: true }),
    tareWeightG: int(source.tareWeightG ?? 0, `${path}.tareWeightG`, 0, 100_000),
  }
}

function parsePackaging(value: unknown): PackagingParams {
  const source = obj(value, "packaging")
  const limitsSource = source.serviceLimits === undefined || source.serviceLimits === null ? {} : obj(source.serviceLimits, "packaging.serviceLimits")
  const serviceLimits: Partial<Record<CorreoSimService, ServiceLimits>> = {}
  for (const key of Object.keys(limitsSource)) {
    const service = oneOf(key, CORREO_SIM_SERVICES, "packaging.serviceLimits")
    serviceLimits[service] = parseServiceLimits(limitsSource[key], `packaging.serviceLimits.${key}`)
  }
  const divisor = source.volumetricDivisor
  return {
    volumetricDivisor: divisor === null || divisor === undefined ? null : int(divisor, "packaging.volumetricDivisor", 100, 20_000),
    billableWeightMethod: oneOf(source.billableWeightMethod, BILLABLE_WEIGHT_METHODS, "packaging.billableWeightMethod"),
    extraPackaging: oneOf(source.extraPackaging, ["never", "always"] as const, "packaging.extraPackaging"),
    extraPackagingWeightG: int(source.extraPackagingWeightG ?? 0, "packaging.extraPackagingWeightG", 0, 100_000),
    extraLengthCm: num(source.extraLengthCm ?? 0, "packaging.extraLengthCm", 0, 100),
    extraWidthCm: num(source.extraWidthCm ?? 0, "packaging.extraWidthCm", 0, 100),
    extraHeightCm: num(source.extraHeightCm ?? 0, "packaging.extraHeightCm", 0, 100),
    volumetricAdjustmentBp: int(source.volumetricAdjustmentBp ?? 10_000, "packaging.volumetricAdjustmentBp", 5_000, 30_000),
    roundingMethod: oneOf(source.roundingMethod, ROUNDING_METHODS, "packaging.roundingMethod"),
    roundingStepG: int(source.roundingStepG ?? 1, "packaging.roundingStepG", 1, 10_000),
    minBillableWeightG: int(source.minBillableWeightG ?? 0, "packaging.minBillableWeightG", 0, TARIFF_LIMITS.maxWeightG),
    maxWeightG: int(source.maxWeightG, "packaging.maxWeightG", 1, TARIFF_LIMITS.maxWeightG),
    maxSideCm: int(source.maxSideCm, "packaging.maxSideCm", 1, TARIFF_LIMITS.maxCm),
    maxSidesSumCm: int(source.maxSidesSumCm, "packaging.maxSidesSumCm", 1, TARIFF_LIMITS.maxCm * 3),
    serviceLimits,
    boxSelection: oneOf(source.boxSelection ?? "none", ["none", "smallest_fitting"] as const, "packaging.boxSelection"),
    boxes: arr(source.boxes ?? [], "packaging.boxes", TARIFF_LIMITS.boxes).map(parseBox),
  }
}

function parseInsurance(value: unknown): InsuranceParams {
  const source = obj(value, "insurance")
  return {
    mode: oneOf(source.mode, ["none", "percent"] as const, "insurance.mode"),
    percentBp: int(source.percentBp ?? 0, "insurance.percentBp", 0, 10_000),
    minCents: int(source.minCents ?? 0, "insurance.minCents", 0, TARIFF_LIMITS.maxCents),
    maxCents: optInt(source.maxCents, "insurance.maxCents", 0, TARIFF_LIMITS.maxCents),
  }
}

export function parseEvidenceCase(value: unknown, path: string): EvidenceCase {
  const source = obj(value, path)
  const dims = arr(source.dims, `${path}.dims`, 3)
  if (dims.length !== 3) throw new TariffValidationError(`${path}.dims`, "necesita largo, ancho y alto")
  const [length, width, height] = dims.map((side, index) => num(side, `${path}.dims[${index}]`, 0, TARIFF_LIMITS.maxCm, { exclusiveMin: true }))
  if (source.recordedAt != null && !isIsoTimestamp(source.recordedAt)) throw new TariffValidationError(`${path}.recordedAt`, "no es un instante válido")
  return {
    id: code(source.id, `${path}.id`),
    role: oneOf(source.role, EVIDENCE_ROLES, `${path}.role`),
    service: oneOf(source.service, CORREO_SIM_SERVICES, `${path}.service`),
    deliveryMode: oneOf(source.deliveryMode, CORREO_SIM_DELIVERY_MODES, `${path}.deliveryMode`),
    postalCode: postal(source.postalCode, `${path}.postalCode`, true) as string,
    provinceCode: province(source.provinceCode, `${path}.provinceCode`, true) as string,
    locality: cleanText(source.locality, `${path}.locality`, 120),
    dims: [length, width, height],
    weightG: int(source.weightG, `${path}.weightG`, 1, TARIFF_LIMITS.maxWeightG),
    contentValueCents: optInt(source.contentValueCents, `${path}.contentValueCents`, 0, TARIFF_LIMITS.maxCents),
    observedCents: int(source.observedCents, `${path}.observedCents`, 1, TARIFF_LIMITS.maxCents),
    observedOn: parseDate(source.observedOn, `${path}.observedOn`),
    source: cleanText(source.source, `${path}.source`, 200, { required: true }) as string,
    notes: cleanText(source.notes, `${path}.notes`, 500),
    estimatedCents: optInt(source.estimatedCents, `${path}.estimatedCents`, 1, TARIFF_LIMITS.maxCents),
    recordedAt: isIsoTimestamp(source.recordedAt) ? source.recordedAt : null,
    recordedBy: cleanText(source.recordedBy, `${path}.recordedBy`, 200),
    ...(source.cost == null ? {} : { cost: parseCost(source.cost, `${path}.cost`) }),
  }
}

function parseCost(value: unknown, path: string): RecordedCost {
  const source = obj(value, path)
  const cents = (field: string) => optInt(source[field], `${path}.${field}`, 0, TARIFF_LIMITS.maxCents)
  return {
    zoneCode: source.zoneCode == null ? null : code(source.zoneCode, `${path}.zoneCode`),
    volumetricWeightG: optInt(source.volumetricWeightG, `${path}.volumetricWeightG`, 0, TARIFF_LIMITS.maxVolumeCm3),
    billableWeightG: optInt(source.billableWeightG, `${path}.billableWeightG`, 0, TARIFF_LIMITS.maxVolumeCm3),
    markupBp: optInt(source.markupBp, `${path}.markupBp`, 0, TARIFF_LIMITS.maxBp),
    commercialCents: cents("commercialCents"),
    orderRef: cleanText(source.orderRef, `${path}.orderRef`, 60),
    chargedCents: cents("chargedCents"),
    bonusCents: cents("bonusCents"),
  }
}

function parseCoverage(value: unknown): TariffCoverage {
  const source = obj(value, "coverage")
  if (source.schemaVersion !== 1) throw new TariffValidationError("coverage.schemaVersion", "versión de esquema no soportada")
  const origin = obj(source.origin, "coverage.origin")
  return {
    schemaVersion: 1,
    matrix: code(source.matrix, "coverage.matrix"),
    origin: {
      code: code(origin.code, "coverage.origin.code"),
      postalCode: postal(origin.postalCode, "coverage.origin.postalCode", true) as string,
      provinceCode: province(origin.provinceCode, "coverage.origin.provinceCode", true) as string,
    },
    sameOriginZoneCode: code(source.sameOriginZoneCode, "coverage.sameOriginZoneCode"),
  }
}

function parseEvidence(value: unknown): TariffEvidence {
  const source = obj(value, "evidence")
  if (source.schemaVersion !== 1) throw new TariffValidationError("evidence.schemaVersion", "versión de esquema no soportada")
  const cases = arr(source.cases, "evidence.cases", TARIFF_LIMITS.evidenceCases).map((item, index) => parseEvidenceCase(item, `evidence.cases[${index}]`))
  if (new Set(cases.map((item) => item.id)).size !== cases.length) throw new TariffValidationError("evidence.cases", "hay cotizaciones con el mismo identificador")
  return { schemaVersion: 1, baseline: source.baseline == null ? null : code(source.baseline, "evidence.baseline"), cases }
}

export function parseTariffDocument(value: unknown): TariffDocument {
  const source = obj(value, "document")
  if (source.schemaVersion !== 1) throw new TariffValidationError("schemaVersion", "versión de esquema no soportada")
  if (source.multiParcelPolicy !== "unsupported") {
    throw new TariffValidationError("multiParcelPolicy", "en esta etapa sólo se admite “unsupported” (varios bultos no se cotizan)")
  }
  return {
    schemaVersion: 1,
    origin: parseOrigin(source.origin),
    zones: arr(source.zones, "zones", TARIFF_LIMITS.zones).map(parseZone),
    geoRules: arr(source.geoRules, "geoRules", TARIFF_LIMITS.geoRules).map(parseGeoRule),
    rates: arr(source.rates, "rates", TARIFF_LIMITS.rates).map(parseRate),
    packaging: parsePackaging(source.packaging),
    insurance: parseInsurance(source.insurance),
    multiParcelPolicy: "unsupported",
    ...(source.evidence == null ? {} : { evidence: parseEvidence(source.evidence) }),
    ...(source.coverage == null ? {} : { coverage: parseCoverage(source.coverage) }),
  }
}

export function parseTariffMetadata(value: unknown): TariffMetadata {
  const source = obj(value, "metadata")
  const validFrom = parseDate(source.validFrom, "validFrom")
  const validUntil = optDate(source.validUntil, "validUntil")
  if (validUntil && validUntil < validFrom) throw new TariffValidationError("validUntil", "no puede ser anterior a la fecha de vigencia")
  return {
    name: cleanText(source.name, "name", 120, { required: true }) as string,
    validFrom,
    validUntil,
    source: cleanText(source.source, "source", 200),
    verifiedOn: optDate(source.verifiedOn, "verifiedOn"),
    notes: cleanText(source.notes, "notes", 1_000),
  }
}

// ---------------------------------------------------------------------------
// Análisis de coherencia
// ---------------------------------------------------------------------------

export interface TariffIssue {
  level: "error" | "warning"
  code: string
  message: string
}

export function createEmptyTariffDocument(): TariffDocument {
  return {
    schemaVersion: 1,
    origin: { code: "origen-1", label: "Origen principal", postalCode: null, provinceCode: null },
    zones: [],
    geoRules: [],
    rates: [],
    packaging: {
      // Sin divisor supuesto: hay que configurarlo para usar el método volumétrico.
      volumetricDivisor: null,
      billableWeightMethod: "max_real_volumetric",
      extraPackaging: "never",
      extraPackagingWeightG: 0,
      extraLengthCm: 0,
      extraWidthCm: 0,
      extraHeightCm: 0,
      volumetricAdjustmentBp: 10_000,
      roundingMethod: "none",
      roundingStepG: 1,
      minBillableWeightG: 0,
      // Límites de cotización MiCorreo documentados en lib/correo-argentino/packaging.ts.
      maxWeightG: 50_000,
      maxSideCm: 200,
      maxSidesSumCm: 300,
      serviceLimits: {},
      boxSelection: "none",
      boxes: [],
    },
    insurance: { mode: "none", percentBp: 0, minCents: 0, maxCents: null },
    multiParcelPolicy: "unsupported",
  }
}

const SERVICE_MODE_KEYS = CORREO_SIM_SERVICES.flatMap((service) => CORREO_SIM_DELIVERY_MODES.map((mode) => ({ service, mode })))

function geoRuleKey(rule: GeoRule) {
  const target = rule.kind === "province"
    ? rule.provinceCode
    : rule.kind === "locality"
      ? `${rule.provinceCode}:${normalizeLocality(rule.locality)}`
      : rule.kind === "postal_code"
        ? `${rule.provinceCode ?? "*"}:${rule.postalCode}`
        : `${rule.provinceCode ?? "*"}:${rule.postalFrom}-${rule.postalTo}`
  return `${rule.kind}|${target}|${rule.originCode ?? "*"}`
}

export function analyzeTariffDocument(document: TariffDocument, metadata?: Pick<TariffMetadata, "validFrom" | "validUntil">, today?: string): TariffIssue[] {
  const issues: TariffIssue[] = []
  const error = (codeValue: string, message: string) => issues.push({ level: "error", code: codeValue, message })
  const warning = (codeValue: string, message: string) => issues.push({ level: "warning", code: codeValue, message })

  const zoneCodes = new Set<string>()
  for (const zone of document.zones) {
    if (zoneCodes.has(zone.code)) error("DUPLICATE_ZONE", `La zona “${zone.code}” está repetida.`)
    zoneCodes.add(zone.code)
  }
  if (document.zones.length === 0) error("NO_ZONES", "No hay zonas configuradas.")

  // Reglas geográficas
  const ids = new Set<string>()
  const byKey = new Map<string, GeoRule>()
  for (const rule of document.geoRules) {
    if (ids.has(rule.id)) error("DUPLICATE_RULE_ID", `El identificador de regla “${rule.id}” está repetido.`)
    ids.add(rule.id)
    if (rule.effect === "include" && rule.zoneCode && !zoneCodes.has(rule.zoneCode)) {
      error("GEO_RULE_UNKNOWN_ZONE", `Una regla geográfica apunta a la zona inexistente “${rule.zoneCode}”.`)
    }
    if (rule.originCode && rule.originCode !== document.origin.code) {
      warning("GEO_RULE_OTHER_ORIGIN", `Una regla aplica sólo al origen “${rule.originCode}”, distinto del origen de la tarifa.`)
    }
    if (rule.kind === "postal_range" && Number(rule.postalFrom) > Number(rule.postalTo)) {
      error("INVALID_POSTAL_RANGE", `El rango postal ${rule.postalFrom}–${rule.postalTo} es inválido.`)
    }
    const key = geoRuleKey(rule)
    const previous = byKey.get(key)
    if (previous) {
      const sameOutcome = previous.effect === rule.effect && previous.zoneCode === rule.zoneCode
      if (sameOutcome) error("DUPLICATE_GEO_RULE", `La regla geográfica ${key.replace(/\|/g, " · ")} está duplicada.`)
      else error("GEO_RULE_CONFLICT", `Hay reglas con el mismo alcance (${key.replace(/\|/g, " · ")}) y resultados distintos.`)
    } else {
      byKey.set(key, rule)
    }
  }
  const ranges = document.geoRules.filter((rule) => rule.kind === "postal_range")
  for (let i = 0; i < ranges.length; i += 1) {
    for (let j = i + 1; j < ranges.length; j += 1) {
      const a = ranges[i]
      const b = ranges[j]
      if ((a.originCode ?? "") !== (b.originCode ?? "")) continue
      if ((a.provinceCode ?? "") !== (b.provinceCode ?? "")) continue
      const overlap = Number(a.postalFrom) <= Number(b.postalTo) && Number(b.postalFrom) <= Number(a.postalTo)
      const sameWidth = Number(a.postalTo) - Number(a.postalFrom) === Number(b.postalTo) - Number(b.postalFrom)
      const sameOutcome = a.effect === b.effect && a.zoneCode === b.zoneCode
      if (overlap && sameWidth && !sameOutcome && geoRuleKey(a) !== geoRuleKey(b)) {
        error("POSTAL_RANGE_AMBIGUOUS", `Los rangos ${a.postalFrom}–${a.postalTo} y ${b.postalFrom}–${b.postalTo} se superponen con el mismo ancho y resultados distintos.`)
      }
    }
  }
  if (document.geoRules.filter((rule) => rule.effect === "include").length === 0) {
    error("NO_GEO_COVERAGE", "Ninguna regla geográfica asigna destinos a una zona.")
  }

  // Cobertura nacional
  if (document.coverage) {
    if (!coverageMatchesOrigin(document)) error("COVERAGE_ORIGIN_MISMATCH", "La zonificación se cargó para otro origen. No se aplica al actual: hay que asignar las zonas de nuevo.")
    if (!zoneCodes.has(document.coverage.sameOriginZoneCode)) error("COVERAGE_UNKNOWN_ZONE", `La zona de los envíos dentro del mismo código postal (“${document.coverage.sameOriginZoneCode}”) no existe.`)
    const assigned = new Set(document.geoRules.filter((rule) => rule.kind === "province").map((rule) => rule.provinceCode))
    const missing = [...PROVINCE_CODES].filter((item) => !assigned.has(item))
    if (missing.length > 0) warning("PROVINCES_WITHOUT_ZONE", `Hay ${missing.length} provincias sin zona: ${missing.join(", ")}.`)
    const excluded = new Set(document.geoRules.filter((rule) => rule.kind === "province" && rule.effect === "exclude").map((rule) => rule.provinceCode))
    if (document.geoRules.some((rule) => rule.kind !== "province" && rule.effect === "include" && excluded.has(rule.provinceCode))) {
      warning("EXCEPTION_IN_EXCLUDED_PROVINCE", "Hay excepciones dentro de provincias excluidas: la exclusión gana y esos destinos no se cotizan.")
    }
  }

  // Tarifas
  const rateIds = new Set<string>()
  for (const rate of document.rates) {
    if (rateIds.has(rate.id)) error("DUPLICATE_RATE_ID", `El identificador de tarifa “${rate.id}” está repetido.`)
    rateIds.add(rate.id)
    if (!zoneCodes.has(rate.zoneCode)) error("RATE_UNKNOWN_ZONE", `Una tarifa apunta a la zona inexistente “${rate.zoneCode}”.`)
    if (rate.minWeightG >= rate.maxWeightG) error("INVALID_WEIGHT_RANGE", `Rango de peso inválido ${rate.minWeightG}–${rate.maxWeightG} g.`)
    if ((rate.minVolumeCm3 == null) !== (rate.maxVolumeCm3 == null)) {
      error("INCOMPLETE_VOLUME_RANGE", "Un rango de volumen necesita mínimo y máximo.")
    } else if (rate.minVolumeCm3 != null && rate.maxVolumeCm3 != null && rate.minVolumeCm3 >= rate.maxVolumeCm3) {
      error("INVALID_VOLUME_RANGE", `Rango de volumen inválido ${rate.minVolumeCm3}–${rate.maxVolumeCm3} cm³.`)
    }
    if (rate.active && rate.baseCents <= 0) {
      error("ZERO_BASE_RATE", "Una tarifa activa tiene importe base 0: una tarifa nunca puede interpretarse como envío gratuito.")
    }
    if (rate.extraPerKgCents > 0 && rate.extraFromWeightG == null) {
      error("EXTRA_KG_WITHOUT_THRESHOLD", "Una tarifa tiene importe por kg adicional sin peso desde el que se aplica.")
    }
    if (rate.minDays != null && rate.maxDays != null && rate.minDays > rate.maxDays) {
      error("INVALID_DAYS", "El plazo mínimo es mayor que el máximo.")
    }
  }

  for (const zone of document.zones) {
    for (const { service, mode } of SERVICE_MODE_KEYS) {
      const scope = document.rates
        .filter((rate) => rate.active && rate.zoneCode === zone.code && rate.service === service && rate.deliveryMode === mode && rate.minWeightG < rate.maxWeightG)
        .sort((a, b) => a.minWeightG - b.minWeightG)
      for (let index = 1; index < scope.length; index += 1) {
        const previous = scope[index - 1]
        const current = scope[index]
        if (current.minWeightG < previous.maxWeightG) {
          const volumeDisjoint = previous.minVolumeCm3 != null && current.minVolumeCm3 != null &&
            previous.maxVolumeCm3 != null && current.maxVolumeCm3 != null &&
            (current.minVolumeCm3 >= previous.maxVolumeCm3 || previous.minVolumeCm3 >= current.maxVolumeCm3)
          if (!volumeDisjoint) {
            error("OVERLAPPING_RATES", `${zone.name} · ${service} · ${mode}: los rangos ${previous.minWeightG}–${previous.maxWeightG} g y ${current.minWeightG}–${current.maxWeightG} g se superponen.`)
          }
        } else if (current.minWeightG > previous.maxWeightG) {
          warning("RATE_GAP", `${zone.name} · ${service} · ${mode}: no hay tarifa entre ${previous.maxWeightG} g y ${current.minWeightG} g.`)
        }
      }
      if (scope.length > 0 && scope[0].minWeightG > 0) {
        warning("RATE_GAP", `${zone.name} · ${service} · ${mode}: no hay tarifa para pesos de hasta ${scope[0].minWeightG} g.`)
      }
    }
    if (!document.rates.some((rate) => rate.active && rate.zoneCode === zone.code)) {
      warning("ZONE_WITHOUT_RATES", `La zona “${zone.name}” no tiene tarifas activas.`)
    }
  }
  if (!document.rates.some((rate) => rate.active)) error("NO_ACTIVE_RATES", "No hay tarifas activas.")

  // Embalaje
  const packaging = document.packaging
  if (packaging.billableWeightMethod === "max_real_volumetric" && !isValidVolumetricDivisor(packaging.volumetricDivisor)) {
    error("VOLUMETRIC_DIVISOR_MISSING", "El método de peso facturable usa peso volumétrico: configurá el divisor.")
  }
  if (packaging.minBillableWeightG > packaging.maxWeightG) error("INVALID_MIN_WEIGHT", "El peso mínimo facturable supera el peso máximo.")
  if (packaging.maxSideCm > packaging.maxSidesSumCm) warning("SIDE_OVER_SUM", "El lado máximo supera la suma máxima de lados.")
  if (packaging.boxSelection === "smallest_fitting" && packaging.boxes.length === 0) {
    error("NO_BOXES", "La selección de caja está activa pero no hay cajas configuradas.")
  }
  if (packaging.extraPackaging === "always") {
    warning("EXTRA_PACKAGING_ON", "El embalaje adicional está activo: el catálogo ya carga unidades listas para despacho, verificá que no se duplique.")
  }
  const boxCodes = new Set<string>()
  for (const box of packaging.boxes) {
    if (boxCodes.has(box.code)) error("DUPLICATE_BOX", `La caja “${box.code}” está repetida.`)
    boxCodes.add(box.code)
  }

  // Seguro
  const insurance = document.insurance
  if (insurance.mode === "percent" && insurance.percentBp <= 0) error("INSURANCE_WITHOUT_RATE", "El cargo por valor declarado está activo sin porcentaje.")
  if (insurance.maxCents != null && insurance.maxCents < insurance.minCents) error("INSURANCE_LIMITS", "El tope del cargo por valor declarado es menor que el mínimo.")

  // Vigencia
  if (metadata && today) {
    if (metadata.validUntil && metadata.validUntil < today) warning("TARIFF_EXPIRED", "La tarifa está vencida.")
    if (metadata.validFrom > today) warning("TARIFF_NOT_YET_VALID", "La tarifa todavía no entró en vigencia.")
  }
  return issues
}

export const hasBlockingIssues = (issues: readonly TariffIssue[]) => issues.some((issue) => issue.level === "error")
