/**
 * Solicitud del armado automático (API de Admin). El navegador envía ids,
 * cantidades, reglas y correcciones explícitas; nombre, peso, medidas e imagen
 * se leen del catálogo en el servidor.
 */

import { integerIn, isObject, numberIn, optional, PackingValidationError, parsePackingConfig, parseRuleValues } from "./config.ts"
import type { Dims, ManualPackage, PackingConfig, PackingMode, PackingRuleValues } from "./types.ts"

export const MAX_PACKING_LINES = 50

export interface PackingLineRequest { productId: number; variantId: number | null; quantity: number; simulationRule: PackingRuleValues | null }
export interface PackingApiRequest {
  items: PackingLineRequest[]
  mode: PackingMode
  boxId: string | null
  extraProtectionCm: number
  manual: ManualPackage | null
  config: PackingConfig
  /** Datos de cotización sin interpretar: los valida el simulador del transportista. */
  quote: unknown
}

export interface MeasurementRequest {
  request: PackingApiRequest
  alternativeId: string
  packageIndex: number
  /** Firma del armado que veía el administrador: sólo para detectar que cambió, nunca se guarda. */
  signature: string
  weightG: number
  outer: Dims | null
  materials: string | null
  rowVersion: number | null
}

export function parseMeasurementRequest(value: unknown): MeasurementRequest {
  if (!isObject(value)) throw new PackingValidationError("body", "debe ser un objeto")
  // Una medición es una afirmación de una persona: sin su confirmación explícita no se registra.
  if (value.confirmed !== true) throw new PackingValidationError("confirmed", "falta confirmar que el paquete se armó como indica la guía")
  if (typeof value.alternativeId !== "string" || value.alternativeId.length > 100) throw new PackingValidationError("alternativeId", "alternativa inválida")
  if (typeof value.signature !== "string" || value.signature.length > 200) throw new PackingValidationError("signature", "firma inválida")
  return {
    request: parsePackingRequest(value.request), alternativeId: value.alternativeId, signature: value.signature,
    packageIndex: integerIn(value.packageIndex, "packageIndex", 1, 100), weightG: integerIn(value.weightG, "weightG", 1, 1_000_000),
    outer: optional(value.outer, (raw): Dims => {
      if (!Array.isArray(raw) || raw.length !== 3) throw new PackingValidationError("outer", "debe tener largo, ancho y alto")
      return [numberIn(raw[0], "outer[0]", 0.1, 300), numberIn(raw[1], "outer[1]", 0.1, 300), numberIn(raw[2], "outer[2]", 0.1, 300)]
    }),
    materials: optional(value.materials, (raw) => {
      const text = typeof raw === "string" ? raw.normalize("NFC").replace(/\s+/g, " ").trim() : null
      if (text === null || text.length > 300) throw new PackingValidationError("materials", "debe ser un texto de hasta 300 caracteres")
      return text || null
    }),
    rowVersion: optional(value.rowVersion, (raw) => integerIn(raw, "rowVersion", 1, 2_147_483_647)),
  }
}

export function parsePackingRequest(value: unknown): PackingApiRequest {
  if (!isObject(value)) throw new PackingValidationError("body", "debe ser un objeto")
  if (!Array.isArray(value.items) || value.items.length > MAX_PACKING_LINES) throw new PackingValidationError("items", `debe ser una lista de hasta ${MAX_PACKING_LINES} productos`)
  const seen = new Set<string>()
  const items = value.items.map((raw: unknown, index): PackingLineRequest => {
    const path = `items[${index}]`
    if (!isObject(raw)) throw new PackingValidationError(path, "debe ser un objeto")
    const line = {
      productId: integerIn(raw.productId, `${path}.productId`, 1, Number.MAX_SAFE_INTEGER),
      variantId: optional(raw.variantId, (id) => integerIn(id, `${path}.variantId`, 1, Number.MAX_SAFE_INTEGER)),
      quantity: integerIn(raw.quantity, `${path}.quantity`, 1, 999),
      simulationRule: optional(raw.simulationRule, (rule) => parseRuleValues(rule, `${path}.simulationRule`)),
    }
    const key = `${line.productId}:${line.variantId ?? "-"}`
    if (seen.has(key)) throw new PackingValidationError(path, "producto repetido: modificá la cantidad")
    seen.add(key)
    return line
  })
  if (value.mode !== "auto" && value.mode !== "optimized" && value.mode !== "boxes") throw new PackingValidationError("mode", "modalidad inválida")
  if (value.boxId != null && (typeof value.boxId !== "string" || value.boxId.length > 60)) throw new PackingValidationError("boxId", "caja inválida")
  const manual = optional(value.manual, (raw): ManualPackage => {
    if (!isObject(raw)) throw new PackingValidationError("manual", "debe ser un objeto")
    const cm = (side: unknown, field: string) => optional(side, (entry) => numberIn(entry, `manual.${field}`, 0.1, 1000))
    return { lengthCm: cm(raw.lengthCm, "lengthCm"), widthCm: cm(raw.widthCm, "widthCm"), heightCm: cm(raw.heightCm, "heightCm"), weightG: optional(raw.weightG, (entry) => integerIn(entry, "manual.weightG", 1, 1_000_000)) }
  })
  return {
    items, mode: value.mode, boxId: typeof value.boxId === "string" ? value.boxId : null,
    extraProtectionCm: numberIn(value.extraProtectionCm ?? 0, "extraProtectionCm", 0, 20),
    manual, config: parsePackingConfig(value.config), quote: value.quote ?? null,
  }
}
