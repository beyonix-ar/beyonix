/** Configuración del motor: valores iniciales, biblioteca de cajas de ejemplo y validación estricta. */

import {
  INDIVIDUAL_PACKAGING,
  PRODUCT_AXES,
  PROFILE_IDS,
  type Dims,
  type LogisticsCorrection,
  type PackingConfig,
  type PackingParams,
  type PackingRule,
  type PackingRuleValues,
  type ProductAxis,
  type PackagingProfile,
  type StockBox,
  type ContainerKind,
  type MeasurementEstimate,
  type WeightMeasurement,
} from "./types.ts"

export const EMPTY_RULE: PackingRuleValues = {
  fragile: null, maxTopLoadG: null, verticalAxes: null, bottomOnly: null, protectionCm: null, shipAlone: null,
  individualPackaging: null, maxStackLevels: null, profile: null, incompatibleWith: null,
}

/** Supuestos de armado, no datos oficiales: se muestran como estimados y se pueden cambiar. */
export const DEFAULT_PARAMS: PackingParams = {
  wallMm: 3,
  cardboardGsm: 500,
  flapLayers: 2,
  closureCm: 0.5,
  cushionDensityGL: 25,
  fillerDensityGL: 15,
  tapeGPerM: 5,
  separatorMm: 3,
  factoryBoxCm: 0.5,
  innerProtectionCm: 1,
  readyCm: 1.5,
  tapePasses: 2,
  fragileTopLoadG: 0,
  defaultLoadFactor: 2,
  heavyUnitG: 1000,
  reinforcedUnitG: 10_000,
  maxStackLevels: 3,
  minSupportPct: 80,
  comMarginPct: 10,
  contactFactor: 2,
  maxSlenderness: 3,
}

/** Perfiles iniciales: valores experimentales, no mediciones de BEYONIX. */
export const DEFAULT_PROFILES: readonly PackagingProfile[] = [
  { id: "ready", sideCm: 0, bottomCm: 0, topCm: 0, betweenCm: 0, clearanceCm: 0, separators: false },
  { id: "standard", sideCm: 0.5, bottomCm: 0.5, topCm: 0.5, betweenCm: 0, clearanceCm: 0.5, separators: false },
  { id: "fragile", sideCm: 1.5, bottomCm: 1.5, topCm: 1.5, betweenCm: 1, clearanceCm: 0.5, separators: true },
  { id: "reinforced", sideCm: 2.5, bottomCm: 2.5, topCm: 2.5, betweenCm: 1.5, clearanceCm: 0.5, separators: true },
]
export const PROFILE_LABELS = { ready: "Listo para despacho", standard: "Estándar", fragile: "Frágil", reinforced: "Protección reforzada" } as const
export const PACKAGING_LABELS = {
  none: "Sin embalaje propio", bag: "Bolsa", blister: "Blister", factory_box: "Caja de fábrica", rigid_box: "Caja rígida", inner_protection: "Caja con protección interior", ready: "Listo para despacho",
} as const

const example = (id: string, label: string, inner: Dims, tareG: number, maxContentG: number): StockBox => ({
  id, label, inner, outer: [inner[0] + 0.6, inner[1] + 0.6, inner[2] + 1.2].map((side) => Math.round(side * 10) / 10) as Dims,
  tareG, maxContentG, status: "example", active: true,
})

/** Medidas orientativas para poder comparar desde el primer uso. NO son cajas confirmadas de BEYONIX. */
export const EXAMPLE_BOXES: readonly StockBox[] = [
  example("ejemplo-20x15x10", "Ejemplo chica 20×15×10", [20, 15, 10], 90, 3000),
  example("ejemplo-25x20x10", "Ejemplo mediana 25×20×10", [25, 20, 10], 130, 5000),
  example("ejemplo-30x20x15", "Ejemplo mediana 30×20×15", [30, 20, 15], 190, 8000),
  example("ejemplo-30x30x15", "Ejemplo cuadrada 30×30×15", [30, 30, 15], 270, 10_000),
  example("ejemplo-40x30x20", "Ejemplo grande 40×30×20", [40, 30, 20], 400, 15_000),
  example("ejemplo-40x30x30", "Ejemplo grande 40×30×30", [40, 30, 30], 500, 20_000),
  example("ejemplo-50x40x40", "Ejemplo extra grande 50×40×40", [50, 40, 40], 850, 25_000),
]

export function defaultPackingConfig(): PackingConfig {
  return { schemaVersion: 2, boxes: EXAMPLE_BOXES.map((box) => ({ ...box })), rules: [], corrections: [], params: { ...DEFAULT_PARAMS }, profiles: DEFAULT_PROFILES.map((profile) => ({ ...profile })), measurements: [] }
}

export class PackingValidationError extends Error {
  readonly path: string
  constructor(path: string, message: string) {
    super(`${path}: ${message}`)
    this.name = "PackingValidationError"
    this.path = path
  }
}

type Json = Record<string, unknown>
export const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value)

export function numberIn(value: unknown, path: string, min: number, max: number, decimals = 2): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new PackingValidationError(path, "debe ser un número")
  const rounded = Math.round(value * 10 ** decimals) / 10 ** decimals
  if (rounded < min || rounded > max) throw new PackingValidationError(path, `debe estar entre ${min} y ${max}`)
  return rounded
}
export const integerIn = (value: unknown, path: string, min: number, max: number) => {
  if (!Number.isSafeInteger(value)) throw new PackingValidationError(path, "debe ser un número entero")
  return numberIn(value, path, min, max, 0)
}
export const optional = <T>(value: unknown, parse: (value: unknown) => T): T | null => (value === null || value === undefined ? null : parse(value))
const bool = (value: unknown, path: string) => {
  if (typeof value !== "boolean") throw new PackingValidationError(path, "debe ser verdadero o falso")
  return value
}
function text(value: unknown, path: string, max: number) {
  if (typeof value !== "string") throw new PackingValidationError(path, "debe ser texto")
  const clean = value.normalize("NFC").replace(/\s+/g, " ").trim()
  if (!clean || clean.length > max) throw new PackingValidationError(path, `debe tener entre 1 y ${max} caracteres`)
  return clean
}
function list(value: unknown, path: string, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max) throw new PackingValidationError(path, `debe ser una lista de hasta ${max} elementos`)
  return value
}
function dims(value: unknown, path: string): Dims {
  const values = list(value, path, 3)
  if (values.length !== 3) throw new PackingValidationError(path, "debe tener largo, ancho y alto")
  return values.map((side, index) => numberIn(side, `${path}[${index}]`, 0.1, 300)) as Dims
}

function oneOf<T extends string>(value: unknown, options: readonly T[], path: string): T {
  const found = options.find((option) => option === value)
  if (!found) throw new PackingValidationError(path, "valor inválido")
  return found
}

export function parseRuleValues(value: unknown, path: string): PackingRuleValues {
  if (!isObject(value)) throw new PackingValidationError(path, "debe ser un objeto")
  const axes = optional(value.verticalAxes, (raw) => {
    const parsed = list(raw, `${path}.verticalAxes`, 3)
    if (parsed.length === 0 || parsed.some((axis) => !(PRODUCT_AXES as readonly unknown[]).includes(axis))) throw new PackingValidationError(`${path}.verticalAxes`, "elegí al menos una orientación válida")
    return PRODUCT_AXES.filter((axis) => parsed.includes(axis)) as ProductAxis[]
  })
  return {
    fragile: optional(value.fragile, (raw) => bool(raw, `${path}.fragile`)),
    maxTopLoadG: optional(value.maxTopLoadG, (raw) => integerIn(raw, `${path}.maxTopLoadG`, 0, 1_000_000)),
    verticalAxes: axes,
    bottomOnly: optional(value.bottomOnly, (raw) => bool(raw, `${path}.bottomOnly`)),
    protectionCm: optional(value.protectionCm, (raw) => numberIn(raw, `${path}.protectionCm`, 0, 20)),
    shipAlone: optional(value.shipAlone, (raw) => bool(raw, `${path}.shipAlone`)),
    individualPackaging: optional(value.individualPackaging, (raw) => (raw === "flexible" ? "bag" : oneOf(raw, INDIVIDUAL_PACKAGING, `${path}.individualPackaging`))),
    maxStackLevels: optional(value.maxStackLevels, (raw) => integerIn(raw, `${path}.maxStackLevels`, 0, 50)),
    profile: optional(value.profile, (raw) => oneOf(raw, PROFILE_IDS, `${path}.profile`)),
    incompatibleWith: optional(value.incompatibleWith, (raw) => [...new Set(list(raw, `${path}.incompatibleWith`, 100).map((id, index) => targetId(id, `${path}.incompatibleWith[${index}]`)))].sort((a, b) => a - b)),
  }
}

function parseBox(value: unknown, path: string): StockBox {
  if (!isObject(value)) throw new PackingValidationError(path, "debe ser un objeto")
  if (typeof value.id !== "string" || !/^[a-z0-9-]{3,60}$/.test(value.id)) throw new PackingValidationError(`${path}.id`, "identificador inválido")
  const inner = dims(value.inner, `${path}.inner`)
  const outer = dims(value.outer, `${path}.outer`)
  if (outer.some((side, index) => side < inner[index])) throw new PackingValidationError(`${path}.outer`, "las medidas exteriores no pueden ser menores que las interiores")
  if (value.status !== "example" && value.status !== "confirmed") throw new PackingValidationError(`${path}.status`, "estado inválido")
  return {
    id: value.id,
    label: text(value.label, `${path}.label`, 80),
    inner, outer,
    tareG: integerIn(value.tareG, `${path}.tareG`, 0, 50_000),
    maxContentG: optional(value.maxContentG, (raw) => integerIn(raw, `${path}.maxContentG`, 1, 1_000_000)),
    status: value.status,
    active: bool(value.active, `${path}.active`),
  }
}

const targetId = (value: unknown, path: string) => integerIn(value, path, 1, Number.MAX_SAFE_INTEGER)

function parseRule(value: unknown, path: string): PackingRule {
  if (!isObject(value)) throw new PackingValidationError(path, "debe ser un objeto")
  if (value.scope !== "product" && value.scope !== "category") throw new PackingValidationError(`${path}.scope`, "alcance inválido")
  return { scope: value.scope, targetId: targetId(value.targetId, `${path}.targetId`), label: text(value.label, `${path}.label`, 200), values: parseRuleValues(value.values, `${path}.values`) }
}

function parseCorrection(value: unknown, path: string): LogisticsCorrection {
  if (!isObject(value)) throw new PackingValidationError(path, "debe ser un objeto")
  const cm = (raw: unknown, field: string) => optional(raw, (side) => numberIn(side, `${path}.${field}`, 0.1, 1000))
  return {
    productId: targetId(value.productId, `${path}.productId`),
    variantId: optional(value.variantId, (raw) => targetId(raw, `${path}.variantId`)),
    weightG: optional(value.weightG, (raw) => integerIn(raw, `${path}.weightG`, 1, 10_000_000)),
    lengthCm: cm(value.lengthCm, "lengthCm"), widthCm: cm(value.widthCm, "widthCm"), heightCm: cm(value.heightCm, "heightCm"),
  }
}

export function parseParams(value: unknown): PackingParams {
  if (!isObject(value)) throw new PackingValidationError("params", "debe ser un objeto")
  return {
    wallMm: numberIn(value.wallMm, "params.wallMm", 0, 20, 1),
    cardboardGsm: integerIn(value.cardboardGsm, "params.cardboardGsm", 0, 3000),
    flapLayers: integerIn(value.flapLayers, "params.flapLayers", 1, 4),
    closureCm: numberIn(value.closureCm, "params.closureCm", 0, 10),
    cushionDensityGL: numberIn(value.cushionDensityGL, "params.cushionDensityGL", 0, 500, 1),
    fillerDensityGL: numberIn(value.fillerDensityGL, "params.fillerDensityGL", 0, 500, 1),
    tapeGPerM: numberIn(value.tapeGPerM, "params.tapeGPerM", 0, 100, 1),
    // Agregados después: un documento anterior toma el valor inicial.
    separatorMm: numberIn(value.separatorMm ?? DEFAULT_PARAMS.separatorMm, "params.separatorMm", 1, 20, 1),
    factoryBoxCm: numberIn(value.factoryBoxCm ?? DEFAULT_PARAMS.factoryBoxCm, "params.factoryBoxCm", 0, 5),
    innerProtectionCm: numberIn(value.innerProtectionCm ?? DEFAULT_PARAMS.innerProtectionCm, "params.innerProtectionCm", 0, 5),
    readyCm: numberIn(value.readyCm ?? DEFAULT_PARAMS.readyCm, "params.readyCm", 0, 5),
    tapePasses: integerIn(value.tapePasses, "params.tapePasses", 0, 10),
    fragileTopLoadG: integerIn(value.fragileTopLoadG, "params.fragileTopLoadG", 0, 1_000_000),
    defaultLoadFactor: numberIn(value.defaultLoadFactor, "params.defaultLoadFactor", 0, 100, 1),
    heavyUnitG: integerIn(value.heavyUnitG, "params.heavyUnitG", 1, 1_000_000),
    reinforcedUnitG: integerIn(value.reinforcedUnitG, "params.reinforcedUnitG", 1, 1_000_000),
    maxStackLevels: integerIn(value.maxStackLevels, "params.maxStackLevels", 0, 50),
    // Pisos de seguridad: estos controles se pueden endurecer, no anular.
    minSupportPct: integerIn(value.minSupportPct, "params.minSupportPct", 75, 100),
    comMarginPct: integerIn(value.comMarginPct, "params.comMarginPct", 5, 40),
    contactFactor: numberIn(value.contactFactor, "params.contactFactor", 1, 5, 1),
    maxSlenderness: numberIn(value.maxSlenderness, "params.maxSlenderness", 1, 5, 1),
  }
}

function assertUnique<T>(values: readonly T[], key: (value: T) => string, path: string) {
  if (new Set(values.map(key)).size !== values.length) throw new PackingValidationError(path, "hay elementos repetidos")
}

function parseProfiles(value: unknown): PackagingProfile[] {
  const parsed = list(value, "profiles", PROFILE_IDS.length).map((raw, index): PackagingProfile => {
    const path = `profiles[${index}]`
    if (!isObject(raw)) throw new PackingValidationError(path, "debe ser un objeto")
    const cm = (field: "sideCm" | "bottomCm" | "topCm" | "betweenCm" | "clearanceCm") => numberIn(raw[field], `${path}.${field}`, 0, 20)
    return { id: oneOf(raw.id, PROFILE_IDS, `${path}.id`), sideCm: cm("sideCm"), bottomCm: cm("bottomCm"), topCm: cm("topCm"), betweenCm: cm("betweenCm"), clearanceCm: cm("clearanceCm"), separators: bool(raw.separators, `${path}.separators`) }
  })
  assertUnique(parsed, (profile) => profile.id, "profiles")
  if (parsed.length !== PROFILE_IDS.length) throw new PackingValidationError("profiles", "faltan perfiles")
  return PROFILE_IDS.map((id) => parsed.find((profile) => profile.id === id)!)
}

const CONTAINERS: readonly ContainerKind[] = ["own_packaging", "estimated_box", "stock_box", "manual_box"]
function parseEstimate(value: unknown, path: string): MeasurementEstimate {
  if (!isObject(value) || !isObject(value.weight) || !isObject(value.materials)) throw new PackingValidationError(path, "estimación inválida")
  const { weight, materials } = value
  const grams = (field: keyof MeasurementEstimate["weight"]) => integerIn(weight[field], `${path}.weight.${field}`, 0, 1_000_000)
  return {
    container: oneOf(value.container, CONTAINERS, `${path}.container`), outer: dims(value.outer, `${path}.outer`),
    weight: { productsG: grams("productsG"), boxG: grams("boxG"), protectionG: grams("protectionG"), separatorsG: grams("separatorsG"), fillerG: grams("fillerG"), tapeG: grams("tapeG") },
    materials: {
      cardboardGsm: integerIn(materials.cardboardGsm, `${path}.materials.cardboardGsm`, 0, 3000), cushionDensityGL: numberIn(materials.cushionDensityGL, `${path}.materials.cushionDensityGL`, 0, 500, 1),
      fillerDensityGL: numberIn(materials.fillerDensityGL, `${path}.materials.fillerDensityGL`, 0, 500, 1), tapeGPerM: numberIn(materials.tapeGPerM, `${path}.materials.tapeGPerM`, 0, 100, 1),
      closureCm: numberIn(materials.closureCm, `${path}.materials.closureCm`, 0, 10),
    },
  }
}

export const MAX_MEASUREMENTS = 500

/** Con el historial lleno salen primero las que ya no se pueden aplicar, de la más vieja a la más nueva. */
export function trimHistory(list: WeightMeasurement[]) {
  if (list.length <= MAX_MEASUREMENTS) return list
  const expendable = (item: WeightMeasurement) => (item.active && item.origin !== "imported" ? 1 : 0)
  const drop = new Set([...list].sort((a, b) => expendable(a) - expendable(b) || a.recordedAt.localeCompare(b.recordedAt)).slice(0, list.length - MAX_MEASUREMENTS))
  return list.filter((item) => !drop.has(item))
}

/**
 * De dónde sale el documento. "database" sólo lo usa el servidor al leer la
 * tabla; todo lo demás (solicitud, almacenamiento del navegador, archivo) es
 * "untrusted": no puede declararse registrado por el servidor ni comprobado
 * con un equipo.
 */
export type ConfigSource = "database" | "untrusted"
function originOf(declared: unknown, source: ConfigSource): WeightMeasurement["origin"] {
  if (source === "database") return declared === "server" ? "server" : "imported"
  return declared === "server" || declared === "local" ? "local" : "imported"
}

/** Las mediciones del formato anterior no tienen firma física: se conservan como historial y nunca se aplican. */
function parseMeasurement(value: unknown, path: string, source: ConfigSource): WeightMeasurement {
  if (!isObject(value)) throw new PackingValidationError(path, "debe ser un objeto")
  const recordedAt = text(value.recordedAt, `${path}.recordedAt`, 40)
  if (Number.isNaN(Date.parse(recordedAt))) throw new PackingValidationError(`${path}.recordedAt`, "fecha inválida")
  const signature = text(value.signature, `${path}.signature`, 2000)
  return {
    id: text(value.id ?? signature, `${path}.id`, 2000), signature,
    composition: text(value.composition ?? signature.split("|")[0], `${path}.composition`, 2000),
    label: text(value.label, `${path}.label`, 300),
    weightG: integerIn(value.weightG, `${path}.weightG`, 1, 1_000_000),
    outer: optional(value.outer, (raw) => dims(raw, `${path}.outer`)),
    boxLabel: optional(value.boxLabel, (raw) => text(raw, `${path}.boxLabel`, 120)),
    materials: optional(value.materials, (raw) => text(raw, `${path}.materials`, 300)),
    method: source === "database" && value.method === "instrument" ? "instrument" : "declared",
    origin: originOf(value.origin, source),
    active: value.active === undefined ? true : bool(value.active, `${path}.active`),
    recordedAt, recordedBy: optional(value.recordedBy, (raw) => text(raw, `${path}.recordedBy`, 120)),
    estimate: optional(value.estimate, (raw) => parseEstimate(raw, `${path}.estimate`)),
  }
}

/**
 * Documentos v1 (los que quedaron en navegadores): conservan cajas, reglas,
 * correcciones y parámetros cambiados. Los límites de carga que seguían en su
 * valor inicial pasan al valor conservador nuevo.
 */
function upgradeV1(value: Json): Json {
  const params: Json = isObject(value.params) ? value.params : {}
  const kept: Json = {}
  for (const field of ["wallMm", "cardboardGsm", "heavyUnitG"] as const) if (params[field] !== undefined) kept[field] = params[field]
  if (params.fragileTopLoadG !== undefined && params.fragileTopLoadG !== 500) kept.fragileTopLoadG = params.fragileTopLoadG
  if (params.defaultLoadFactor !== undefined && params.defaultLoadFactor !== 4) kept.defaultLoadFactor = params.defaultLoadFactor
  const profiles = DEFAULT_PROFILES.map((profile) => ({ ...profile, betweenCm: profile.id === "fragile" && typeof params.fragileProtectionCm === "number" ? params.fragileProtectionCm : profile.betweenCm }))
  return { ...value, schemaVersion: 2, params: { ...DEFAULT_PARAMS, ...kept }, profiles, measurements: [] }
}

export function parsePackingConfig(input: unknown, source: ConfigSource = "untrusted"): PackingConfig {
  if (!isObject(input) || (input.schemaVersion !== 1 && input.schemaVersion !== 2)) throw new PackingValidationError("config", "configuración incompatible")
  const value = input.schemaVersion === 1 ? upgradeV1(input) : input
  const measurements = list(value.measurements, "measurements", MAX_MEASUREMENTS).map((item, index) => parseMeasurement(item, `measurements[${index}]`, source))
  assertUnique(measurements, (item) => item.id, "measurements")
  const boxes = list(value.boxes, "boxes", 60).map((box, index) => parseBox(box, `boxes[${index}]`))
  const rules = list(value.rules, "rules", 1000).map((rule, index) => parseRule(rule, `rules[${index}]`))
  const corrections = list(value.corrections, "corrections", 1000).map((item, index) => parseCorrection(item, `corrections[${index}]`))
  assertUnique(boxes, (box) => box.id, "boxes")
  assertUnique(rules, (rule) => `${rule.scope}:${rule.targetId}`, "rules")
  assertUnique(corrections, (item) => `${item.productId}:${item.variantId ?? "-"}`, "corrections")
  return { schemaVersion: 2, boxes, rules, corrections, params: parseParams(value.params), profiles: parseProfiles(value.profiles), measurements }
}
