/**
 * Solicitudes del simulador (API de Admin). El navegador sólo envía
 * identificadores, cantidades, destino y correcciones manuales EXPLÍCITAS:
 * precio, peso y medidas de cada producto se leen del catálogo en el
 * servidor. Fail-closed: cualquier campo inesperado o fuera de rango → 400.
 */

import {
  CORREO_SIM_DELIVERY_MODES,
  CORREO_SIM_MAX_AMOUNT_CENTS,
  CORREO_SIM_SERVICES,
  type CommercialPolicyInput,
  type CorreoSimDeliveryMode,
  type CorreoSimService,
  type QuoteInput,
  type SimDestination,
  type SimItemInput,
  type SimManualOverrides,
} from "./types.ts"
import { cleanText, parseDate, TARIFF_LIMITS, TariffValidationError } from "./validation.ts"
import { CORREO_ARGENTINO_PROVINCE_CODES } from "../provinces.ts"
import { normalizePostalCode } from "./zones.ts"
import { isUuid } from "./strict-values.ts"
import { engineCompatibility } from "./engine-versions.ts"

export const MAX_SIM_ITEMS = 50
export const MAX_SIM_QUANTITY = 999
const MAX_CENTS = CORREO_SIM_MAX_AMOUNT_CENTS

/** Ids de las exclusiones que el administrador vio y aceptó levantar. */
export function parseConfirmedExclusions(value: unknown): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > TARIFF_LIMITS.geoRules || !value.every((id): id is string => typeof id === "string" && id.length <= 120)) throw new TariffValidationError("confirmedExclusions", "lista inválida")
  return value
}

export interface SimItemRequest {
  productId: number
  variantId: number | null
  quantity: number
  unitCostCents: number | null
}

export interface QuoteRequest {
  tariffId: string
  destination: SimDestination
  service: CorreoSimService
  deliveryMode: CorreoSimDeliveryMode
  items: SimItemRequest[]
  simulationMode: "automatic" | "manual"
  overrides: SimManualOverrides | null
  policy: CommercialPolicyInput
}

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value)

function int(value: unknown, path: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new TariffValidationError(path, `debe ser un entero entre ${min} y ${max}`)
  }
  return value
}
const optInt = (value: unknown, path: string, min: number, max: number) =>
  value === null || value === undefined ? null : int(value, path, min, max)

function optCm(value: unknown, path: string): number | null {
  if (value === null || value === undefined) return null
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 1_000) {
    throw new TariffValidationError(path, "debe ser una medida mayor a 0 y hasta 1000 cm")
  }
  return Math.round(value * 100) / 100
}

export function parseIdempotencyKey(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_.:-]{8,100}$/.test(value)) {
    throw new TariffValidationError("idempotencyKey", "clave de idempotencia inválida")
  }
  return value
}

export function parseUuid(value: unknown, path: string): string {
  if (!isUuid(value)) throw new TariffValidationError(path, "identificador inválido")
  return value.toLowerCase()
}

function parseDestination(value: unknown): SimDestination {
  if (!isObject(value)) throw new TariffValidationError("destination", "debe ser un objeto")
  const provinceCode = value.provinceCode
  if (typeof provinceCode !== "string" || !(provinceCode in CORREO_ARGENTINO_PROVINCE_CODES)) {
    throw new TariffValidationError("destination.provinceCode", "provincia inválida")
  }
  const postal = normalizePostalCode(typeof value.postalCode === "string" ? value.postalCode : null)
  if (!postal) throw new TariffValidationError("destination.postalCode", "debe tener 4 dígitos o formato CPA")
  return {
    provinceCode,
    postalCode: postal.postalCode,
    locality: cleanText(value.locality, "destination.locality", 120),
  }
}

function parseOverrides(value: unknown): SimManualOverrides | null {
  if (value === null || value === undefined) return null
  if (!isObject(value)) throw new TariffValidationError("overrides", "debe ser un objeto")
  return {
    lengthCm: optCm(value.lengthCm, "overrides.lengthCm"),
    widthCm: optCm(value.widthCm, "overrides.widthCm"),
    heightCm: optCm(value.heightCm, "overrides.heightCm"),
    weightG: optInt(value.weightG, "overrides.weightG", 1, 1_000_000),
    declaredValueCents: optInt(value.declaredValueCents, "overrides.declaredValueCents", 0, MAX_CENTS),
    parcels: optInt(value.parcels, "overrides.parcels", 1, 20),
  }
}

export function parsePolicy(value: unknown): CommercialPolicyInput {
  const source = value === undefined || value === null ? {} : value
  if (!isObject(source)) throw new TariffValidationError("policy", "debe ser un objeto")
  return {
    fixedBonusCents: int(source.fixedBonusCents ?? 0, "policy.fixedBonusCents", 0, MAX_CENTS),
    percentBonusBp: int(source.percentBonusBp ?? 0, "policy.percentBonusBp", 0, 10_000),
    maxBonusCents: optInt(source.maxBonusCents, "policy.maxBonusCents", 0, MAX_CENTS),
    freeShippingThresholdCents: optInt(source.freeShippingThresholdCents, "policy.freeShippingThresholdCents", 0, MAX_CENTS),
    safetyMarginBp: int(source.safetyMarginBp ?? 0, "policy.safetyMarginBp", 0, 10_000),
    minCustomerChargeCents: int(source.minCustomerChargeCents ?? 0, "policy.minCustomerChargeCents", 0, MAX_CENTS),
    maxProfitShareBp: optInt(source.maxProfitShareBp, "policy.maxProfitShareBp", 0, 10_000),
    knownCommissionsCents: optInt(source.knownCommissionsCents, "policy.knownCommissionsCents", 0, MAX_CENTS),
    packagingCostCents: optInt(source.packagingCostCents, "policy.packagingCostCents", 0, MAX_CENTS),
    discountsCents: int(source.discountsCents ?? 0, "policy.discountsCents", 0, MAX_CENTS),
  }
}

function oneOf<T extends string>(value: unknown, options: readonly T[], path: string): T {
  if (typeof value !== "string" || !(options as readonly string[]).includes(value)) {
    throw new TariffValidationError(path, `debe ser uno de: ${options.join(", ")}`)
  }
  return value as T
}

/**
 * Coherencia modalidad/datos (H-01), validada en el servidor aunque la
 * interfaz ya limpie los datos residuales al cambiar de modalidad:
 *   - automática: sólo productos del catálogo; correcciones manuales prohibidas.
 *   - manual sin productos (paquete físico medido): largo, ancho, alto y peso obligatorios.
 *   - manual con productos: correcciones opcionales sobre el contenido real.
 */
function assertModeCoherence(mode: "automatic" | "manual", itemCount: number, rawOverrides: unknown, overrides: SimManualOverrides | null) {
  if (mode === "automatic") {
    if (rawOverrides !== null && rawOverrides !== undefined) {
      throw new TariffValidationError("overrides", "la simulación automática no admite correcciones manuales")
    }
    if (itemCount === 0) throw new TariffValidationError("items", "la simulación automática necesita al menos un producto del catálogo")
    return
  }
  if (itemCount === 0 && (overrides?.lengthCm == null || overrides.widthCm == null || overrides.heightCm == null || overrides.weightG == null)) {
    throw new TariffValidationError("overrides", "un paquete físico medido necesita largo, ancho, alto y peso")
  }
}

export function parseQuoteRequest(value: unknown): QuoteRequest {
  if (!isObject(value)) throw new TariffValidationError("body", "debe ser un objeto")
  const items = value.items
  if (!Array.isArray(items) || items.length > MAX_SIM_ITEMS) {
    throw new TariffValidationError("items", `debe ser una lista de hasta ${MAX_SIM_ITEMS} productos`)
  }
  const seen = new Set<string>()
  const parsedItems = items.map((item, index): SimItemRequest => {
    if (!isObject(item)) throw new TariffValidationError(`items[${index}]`, "debe ser un objeto")
    const productId = int(item.productId, `items[${index}].productId`, 1, Number.MAX_SAFE_INTEGER)
    const variantId = optInt(item.variantId, `items[${index}].variantId`, 1, Number.MAX_SAFE_INTEGER)
    const key = `${productId}:${variantId ?? "-"}`
    if (seen.has(key)) throw new TariffValidationError(`items[${index}]`, "producto repetido: modificá la cantidad")
    seen.add(key)
    return {
      productId,
      variantId,
      quantity: int(item.quantity, `items[${index}].quantity`, 1, MAX_SIM_QUANTITY),
      unitCostCents: optInt(item.unitCostCents, `items[${index}].unitCostCents`, 0, MAX_CENTS),
    }
  })
  const simulationMode = oneOf(value.simulationMode, ["automatic", "manual"] as const, "simulationMode")
  const overrides = simulationMode === "manual" ? parseOverrides(value.overrides) : null
  assertModeCoherence(simulationMode, parsedItems.length, value.overrides, overrides)
  return {
    tariffId: parseUuid(value.tariffId, "tariffId"),
    destination: parseDestination(value.destination),
    service: oneOf(value.service, CORREO_SIM_SERVICES, "service"),
    deliveryMode: oneOf(value.deliveryMode, CORREO_SIM_DELIVERY_MODES, "deliveryMode"),
    items: parsedItems,
    simulationMode,
    overrides,
    policy: parsePolicy(value.policy),
  }
}

function optNumber(value: unknown, path: string): number | null {
  if (value === null || value === undefined) return null
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) throw new TariffValidationError(path, "debe ser un número positivo")
  return value
}

/**
 * Entrada guardada de una simulación histórica (snapshot del catálogo de ese
 * momento). Se revalida antes de re-ejecutarla con otra versión de tarifa.
 */
export interface StoredInputGap {
  field: string
  message: string
}

export interface StoredSimulationInput {
  input: QuoteInput
  /** Fecha original de cálculo; null si el snapshot no la conserva. */
  quoteDate: string | null
  engineVersion: number | null
  gaps: StoredInputGap[]
}

/**
 * Lee el snapshot de entrada guardado con una simulación. Los datos sin los
 * que no se puede recalcular (destino, servicio, productos con sus datos de
 * ese momento) se exigen y su falta es un error. Los que sólo impiden una
 * reproducción EXACTA (fecha, versión del motor, política) se informan como
 * faltantes: el llamador decide y nunca se presentan como exactos.
 */
export function parseStoredSimulationInput(value: unknown, fallbackQuoteDate: string): StoredSimulationInput {
  if (!isObject(value) || !Array.isArray(value.items)) throw new TariffValidationError("input", "snapshot inválido")
  const gaps: StoredInputGap[] = []
  const simulationMode = oneOf(value.simulationMode, ["automatic", "manual"] as const, "input.simulationMode")
  if (typeof value.originCode !== "string" || !value.originCode) throw new TariffValidationError("input.originCode", "inválido")
  let quoteDate: string | null = null
  try {
    quoteDate = parseDate(value.quoteDate, "input.quoteDate")
  } catch {
    gaps.push({ field: "quoteDate", message: "El snapshot no conserva la fecha original de cálculo: se usa la fecha de creación del registro." })
  }
  const engineVersion = typeof value.engineVersion === "number" && Number.isSafeInteger(value.engineVersion) && value.engineVersion > 0 ? value.engineVersion : null
  const compatibility = engineCompatibility(engineVersion)
  if (!compatibility.reproducible) gaps.push({ field: "engineVersion", message: compatibility.reason })
  let policy: CommercialPolicyInput
  if (value.policy === undefined) {
    gaps.push({ field: "policy", message: "El snapshot no conserva la política comercial experimental: se recalcula sin bonificaciones." })
    policy = parsePolicy(null)
  } else {
    policy = parsePolicy(value.policy)
  }
  if (value.items.length > MAX_SIM_ITEMS) throw new TariffValidationError("input.items", "demasiados productos")
  return {
    quoteDate,
    engineVersion,
    gaps,
    input: {
      originCode: value.originCode,
      destination: parseDestination(value.destination),
      service: oneOf(value.service, CORREO_SIM_SERVICES, "input.service"),
      deliveryMode: oneOf(value.deliveryMode, CORREO_SIM_DELIVERY_MODES, "input.deliveryMode"),
      simulationMode,
      overrides: simulationMode === "manual" ? parseOverrides(value.overrides) : null,
      policy,
      quoteDate: quoteDate ?? fallbackQuoteDate,
      items: value.items.map((item, index): SimItemInput => {
        if (!isObject(item)) throw new TariffValidationError(`input.items[${index}]`, "inválido")
        return {
          productId: int(item.productId, `input.items[${index}].productId`, 1, Number.MAX_SAFE_INTEGER),
          variantId: optInt(item.variantId, `input.items[${index}].variantId`, 1, Number.MAX_SAFE_INTEGER),
          name: cleanText(item.name, `input.items[${index}].name`, 300, { required: true }) as string,
          quantity: int(item.quantity, `input.items[${index}].quantity`, 1, MAX_SIM_QUANTITY),
          unitPriceCents: int(item.unitPriceCents, `input.items[${index}].unitPriceCents`, 0, MAX_CENTS),
          weightG: optNumber(item.weightG, `input.items[${index}].weightG`),
          lengthCm: optNumber(item.lengthCm, `input.items[${index}].lengthCm`),
          widthCm: optNumber(item.widthCm, `input.items[${index}].widthCm`),
          heightCm: optNumber(item.heightCm, `input.items[${index}].heightCm`),
          unitCostCents: optInt(item.unitCostCents, `input.items[${index}].unitCostCents`, 0, MAX_CENTS),
        }
      }),
    },
  }
}

export interface ObservationRequest {
  observedAmountCents: number
  observedOn: string
  source: string
  notes: string | null
  observedMinDays: number | null
  observedMaxDays: number | null
  /**
   * El administrador confirmó que es una nueva medición aunque exista una
   * observación equivalente (H-04): se guarda como repetición confirmada.
   */
  confirmRepeat: boolean
}

export function parseObservationRequest(value: unknown, today: string): ObservationRequest {
  if (!isObject(value)) throw new TariffValidationError("observation", "debe ser un objeto")
  const observedOn = parseDate(value.observedOn, "observation.observedOn")
  if (observedOn > today) throw new TariffValidationError("observation.observedOn", "no puede ser una fecha futura")
  const observedMinDays = optInt(value.observedMinDays, "observation.observedMinDays", 0, 365)
  const observedMaxDays = optInt(value.observedMaxDays, "observation.observedMaxDays", 0, 365)
  if (observedMinDays != null && observedMaxDays != null && observedMinDays > observedMaxDays) {
    throw new TariffValidationError("observation.observedMinDays", "no puede superar el plazo máximo")
  }
  return {
    observedAmountCents: int(value.observedAmountCents, "observation.observedAmountCents", 1, MAX_CENTS),
    observedOn,
    source: cleanText(value.source, "observation.source", 200, { required: true }) as string,
    notes: cleanText(value.notes, "observation.notes", 1_000),
    observedMinDays,
    observedMaxDays,
    confirmRepeat: parseConfirmRepeat(value.confirmRepeat),
  }
}

function parseConfirmRepeat(value: unknown): boolean {
  if (value === undefined || value === null) return false
  if (typeof value !== "boolean") throw new TariffValidationError("observation.confirmRepeat", "debe ser verdadero o falso")
  return value
}
