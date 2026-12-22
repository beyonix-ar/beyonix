/**
 * Copias de la configuración de embalaje en el navegador, su comparación con la
 * base y su importación. Puro: el almacenamiento se recibe como parámetro.
 *
 *   - Una copia por administrador y por proyecto. Nadie ve las de otro.
 *   - Las del formato anterior no dicen quién las guardó: se informan como
 *     "sin propietario" y sólo se usan si una persona lo confirma.
 *   - Importar es elegir diferencias sobre la versión ACTUAL de la base: lo que
 *     no se elige queda como está en la base.
 *   - Una copia se borra únicamente después de releer la base y comprobar que
 *     todo su contenido quedó guardado ahí.
 */

import { defaultPackingConfig, isObject, parsePackingConfig, PROFILE_LABELS } from "./config.ts"
import type { PackingConfig } from "./types.ts"

const PREFIX = "beyonix-packing-config-v2"
/** Formato anterior: una sola clave por navegador, sin dueño. */
export const LEGACY_KEY = "beyonix-packing-config-v1"
const EXPORT_FORMAT = "beyonix-packing-config"

export interface ConfigOwner { adminId: string; context: string }
export type ConfigStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">
export type StorageFailure = "unavailable" | "denied" | "quota" | "write"
export type StorageResult = { ok: true } | { ok: false; reason: StorageFailure }

export interface LocalConfig { key: string; origin: "own" | "ownerless"; savedAt: string | null; config: PackingConfig; raw: string }
export interface DamagedConfig { key: string; origin: "own" | "ownerless"; raw: string }
export interface LocalLookup { found: LocalConfig[]; damaged: DamagedConfig[]; readFailure: StorageFailure | null }

export const configKey = (owner: ConfigOwner) => `${PREFIX}:${encodeURIComponent(owner.context)}:${encodeURIComponent(owner.adminId)}`

function failureOf(error: unknown): StorageFailure {
  const name = typeof error === "object" && error !== null ? String(Reflect.get(error, "name")) : ""
  if (name === "QuotaExceededError" || name === "NS_ERROR_DOM_QUOTA_REACHED") return "quota"
  return name === "SecurityError" || name === "NotAllowedError" ? "denied" : "write"
}
export const STORAGE_FAILURE_MESSAGES: Record<StorageFailure, string> = {
  unavailable: "Este navegador no permite guardar datos: exportá la configuración para no perderla.",
  denied: "El navegador bloqueó el almacenamiento: exportá la configuración para no perderla.",
  quota: "El navegador se quedó sin espacio: exportá la configuración para no perderla.",
  write: "No se pudo guardar en este navegador: exportá la configuración para no perderla.",
}

export function storeLocalConfig(storage: ConfigStorage | null, owner: ConfigOwner, config: PackingConfig, now = new Date()): StorageResult {
  if (!storage) return { ok: false, reason: "unavailable" }
  const key = configKey(owner)
  const text = JSON.stringify({ format: EXPORT_FORMAT, version: 2, owner, savedAt: now.toISOString(), config })
  try {
    storage.setItem(key, text)
    return storage.getItem(key) === text ? { ok: true } : { ok: false, reason: "write" }
  } catch (error) {
    return { ok: false, reason: failureOf(error) }
  }
}

function parseOwn(raw: string, owner: ConfigOwner): { config: PackingConfig; savedAt: string | null } | null {
  try {
    const value: unknown = JSON.parse(raw)
    if (!isObject(value) || value.format !== EXPORT_FORMAT || value.version !== 2 || !isObject(value.owner)) return null
    if (value.owner.adminId !== owner.adminId || value.owner.context !== owner.context) return null
    return { config: parsePackingConfig(value.config), savedAt: typeof value.savedAt === "string" && !Number.isNaN(Date.parse(value.savedAt)) ? value.savedAt : null }
  } catch {
    return null
  }
}

/** Lee la copia propia y la del formato anterior. No modifica ni borra nada. */
export function lookupLocalConfigs(storage: ConfigStorage | null, owner: ConfigOwner): LocalLookup {
  const result: LocalLookup = { found: [], damaged: [], readFailure: null }
  if (!storage) return { ...result, readFailure: "unavailable" }
  try {
    const key = configKey(owner)
    const own = storage.getItem(key)
    if (own !== null) {
      const parsed = parseOwn(own, owner)
      if (parsed) result.found.push({ key, origin: "own", raw: own, ...parsed })
      else result.damaged.push({ key, origin: "own", raw: own })
    }
    const legacy = storage.getItem(LEGACY_KEY)
    if (legacy !== null) {
      try {
        result.found.push({ key: LEGACY_KEY, origin: "ownerless", raw: legacy, savedAt: null, config: parsePackingConfig(JSON.parse(legacy)) })
      } catch {
        result.damaged.push({ key: LEGACY_KEY, origin: "ownerless", raw: legacy })
      }
    }
    return result
  } catch (error) {
    return { ...result, readFailure: failureOf(error) }
  }
}

/** Borra una copia sólo si sigue siendo exactamente la que se leyó (otra pestaña pudo cambiarla). */
export function removeLocalConfig(storage: ConfigStorage | null, entry: Pick<LocalConfig, "key" | "raw">): boolean {
  try {
    if (!storage || storage.getItem(entry.key) !== entry.raw) return false
    storage.removeItem(entry.key)
    return true
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Diferencias e importación
// ---------------------------------------------------------------------------

export type ConfigSection = "boxes" | "rules" | "corrections" | "measurements" | "profiles" | "params"
export const SECTION_LABELS: Record<ConfigSection, string> = {
  boxes: "Cajas", rules: "Cuidados", corrections: "Datos corregidos", measurements: "Pesos medidos", profiles: "Perfiles", params: "Supuestos",
}
export interface ConfigDifference {
  id: string
  section: ConfigSection
  label: string
  /** added: la base no lo tiene. changed: la base tiene otro valor. */
  kind: "added" | "changed"
  local: string
  remote: string | null
}

const PARAM_LABELS: Record<keyof PackingConfig["params"], string> = {
  wallMm: "Espesor del cartón (mm)", cardboardGsm: "Gramaje del cartón (g/m²)", flapLayers: "Capas en las tapas", closureCm: "Espacio de cierre (cm)", cushionDensityGL: "Peso de la protección (g por litro)",
  fillerDensityGL: "Peso del relleno (g por litro)", tapeGPerM: "Peso de la cinta (g por metro)", tapePasses: "Pasadas de cinta", separatorMm: "Espesor de los separadores (mm)", factoryBoxCm: "Protección de una caja de fábrica (cm)", innerProtectionCm: "Protección interior de fábrica (cm)", readyCm: "Protección de un listo para despacho (cm)", fragileTopLoadG: "Peso sobre un frágil (g)", defaultLoadFactor: "Carga sin confirmar (veces su peso)",
  heavyUnitG: "Pesado desde (g)", reinforcedUnitG: "Reforzado desde (g)", maxStackLevels: "Niveles encima sin confirmar", minSupportPct: "Apoyo mínimo (%)", comMarginPct: "Margen de equilibrio (%)", contactFactor: "Factor de contacto", maxSlenderness: "Esbeltez máxima",
}
export const paramLabel = (field: keyof PackingConfig["params"]) => PARAM_LABELS[field]

interface Entry { id: string; section: ConfigSection; label: string; value: unknown; text: string }
const text = (value: unknown): string => {
  if (value === null || value === undefined) return "sin definir"
  if (typeof value === "boolean") return value ? "sí" : "no"
  if (Array.isArray(value)) return value.map(text).join(" × ")
  if (isObject(value)) return Object.values(value).map(text).join(" · ")
  return String(value).replace(".", ",")
}
const RULE_TEXT: Array<[keyof PackingConfig["rules"][number]["values"], string]> = [
  ["fragile", "frágil"], ["individualPackaging", "embalaje"], ["maxTopLoadG", "soporta (g)"], ["maxStackLevels", "niveles"], ["verticalAxes", "posiciones"], ["profile", "perfil"], ["protectionCm", "protección (cm)"], ["bottomOnly", "al fondo"], ["shipAlone", "viaja solo"], ["incompatibleWith", "separado de"],
]

function entries(config: PackingConfig): Entry[] {
  return [
    ...config.boxes.map((box): Entry => ({ id: `boxes:${box.id}`, section: "boxes", label: box.label, value: box, text: `${text(box.inner)} cm, ${box.tareG} g, ${box.status === "confirmed" ? "confirmada" : "ejemplo"}${box.active ? "" : ", inactiva"}` })),
    ...config.rules.map((rule): Entry => ({
      id: `rules:${rule.scope}:${rule.targetId}`, section: "rules", label: rule.label, value: rule.values,
      text: RULE_TEXT.filter(([field]) => rule.values[field] !== null).map(([field, name]) => `${name}: ${text(rule.values[field])}`).join(", ") || "sin definir",
    })),
    ...config.corrections.map((item): Entry => ({
      id: `corrections:${item.productId}:${item.variantId ?? "-"}`, section: "corrections", label: `Producto ${item.productId}${item.variantId ? `, variante ${item.variantId}` : ""}`, value: item,
      text: `${text(item.lengthCm)} × ${text(item.widthCm)} × ${text(item.heightCm)} cm, ${text(item.weightG)} g`,
    })),
    ...config.measurements.map((item): Entry => ({ id: `measurements:${item.id}`, section: "measurements", label: item.label, value: [item.signature, item.weightG, item.active], text: `${item.weightG} g (historial)` })),
    ...config.profiles.map((profile): Entry => ({ id: `profiles:${profile.id}`, section: "profiles", label: PROFILE_LABELS[profile.id], value: profile, text: `costados ${text(profile.sideCm)}, base ${text(profile.bottomCm)}, tapa ${text(profile.topCm)}, entre productos ${text(profile.betweenCm)}, holgura ${text(profile.clearanceCm)} cm` })),
    ...(Object.keys(PARAM_LABELS) as Array<keyof PackingConfig["params"]>).map((field): Entry => ({ id: `params:${field}`, section: "params", label: PARAM_LABELS[field], value: config.params[field], text: text(config.params[field]) })),
  ]
}
/** Igualdad sin depender del orden de las claves (jsonb las reordena). */
function same(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((value, index) => same(value, b[index]))
  if (isObject(a) && isObject(b)) { const keys = Object.keys(a); return keys.length === Object.keys(b).length && keys.every((key) => same(a[key], b[key])) }
  return a === b
}

/**
 * Lo que la copia local tiene distinto de la base. Los valores iniciales sin
 * tocar no cuentan: no son un cambio de nadie. Lo que sólo está en la base
 * tampoco: importar nunca borra.
 */
export function diffConfigs(local: PackingConfig, remote: PackingConfig): ConfigDifference[] {
  const inRemote = new Map(entries(remote).map((entry) => [entry.id, entry]))
  const initial = new Map(entries(defaultPackingConfig()).map((entry) => [entry.id, entry]))
  return entries(local).flatMap((entry): ConfigDifference[] => {
    const known = inRemote.get(entry.id)
    if (known && same(known.value, entry.value)) return []
    const start = initial.get(entry.id)
    if (start && same(start.value, entry.value)) return []
    return [{ id: entry.id, section: entry.section, label: entry.label, kind: known ? "changed" : "added", local: entry.text, remote: known?.text ?? null }]
  })
}

/** Aplica sobre la base sólo las diferencias elegidas. Repetirlo da el mismo resultado. */
export function mergeConfigs(remote: PackingConfig, local: PackingConfig, chosen: ReadonlySet<string>): PackingConfig {
  const pick = <T>(section: ConfigSection, theirs: readonly T[], ours: readonly T[], id: (value: T) => string): T[] => {
    const mine = new Map(ours.map((value) => [`${section}:${id(value)}`, value]))
    const result = theirs.map((value) => { const key = `${section}:${id(value)}`; return chosen.has(key) ? mine.get(key) ?? value : value })
    const present = new Set(theirs.map(id))
    return [...result, ...ours.filter((value) => !present.has(id(value)) && chosen.has(`${section}:${id(value)}`))]
  }
  const params = { ...remote.params }
  for (const field of Object.keys(params) as Array<keyof typeof params>) if (chosen.has(`params:${field}`)) params[field] = local.params[field]
  return parsePackingConfig({
    schemaVersion: 2, params,
    boxes: pick("boxes", remote.boxes, local.boxes, (box) => box.id),
    rules: pick("rules", remote.rules, local.rules, (rule) => `${rule.scope}:${rule.targetId}`),
    corrections: pick("corrections", remote.corrections, local.corrections, (item) => `${item.productId}:${item.variantId ?? "-"}`),
    measurements: pick("measurements", remote.measurements, local.measurements, (item) => item.id),
    profiles: pick("profiles", remote.profiles, local.profiles, (profile) => profile.id),
  })
}

// ---------------------------------------------------------------------------
// Archivo
// ---------------------------------------------------------------------------

export const exportConfigText = (config: PackingConfig, now = new Date()) => JSON.stringify({ format: EXPORT_FORMAT, version: 2, exportedAt: now.toISOString(), config }, null, 2)

/** Lee un archivo exportado (o una copia cruda anterior). Lanza PackingValidationError o SyntaxError si no es válido. */
export function importConfigText(content: string): PackingConfig {
  const value: unknown = JSON.parse(content)
  return parsePackingConfig(isObject(value) && value.format === EXPORT_FORMAT ? value.config : value)
}
