import "server-only"

import { createHash, randomUUID } from "node:crypto"

import { parseArgentineStreetAddress } from "../andreani/address-parsing.ts"
import { CorreoArgentinoError, type CorreoArgentinoClient } from "./client.ts"
import { kilogramsToCorreoArgentinoGrams, toCorreoArgentinoCentimeters } from "./packaging.ts"
import { toCorreoArgentinoProvinceCode } from "./provinces.ts"
import type {
  CorreoArgentinoEnvironment,
  CorreoArgentinoImportShipmentInput,
  CorreoArgentinoProductType,
} from "./types.ts"

/**
 * Importación MiCorreo de un pedido pagado y facturado (POST /shipping/import).
 *
 * La API no devuelve número de envío y, ante un extOrderId repetido, sólo
 * responde "La orden ya fue importada con anterioridad". Por eso:
 * - el reclamo atómico (claim_correo_argentino_import) impide envíos
 *   concurrentes y guarda el hash del contenido enviado;
 * - un timeout, error de red o 5xx deja el resultado INCIERTO: sólo se puede
 *   repetir exactamente el mismo contenido con el mismo identificador;
 * - "ya fue importada" nunca se toma como éxito: queda en verificación (hubo
 *   un intento propio incierto) o en conflicto (no lo hubo), hasta que un
 *   Admin lo confirme en la plataforma MiCorreo.
 */

export const CORREO_ARGENTINO_SERVICE_PRODUCT: Record<"clasico" | "expreso", CorreoArgentinoProductType> = {
  clasico: "CP",
  expreso: "EP",
}

export interface CorreoArgentinoOrderForImport {
  id: number
  cliente_nombre: string | null
  cliente_email: string | null
  cliente_telefono: string | null
  cliente_direccion: string | null
  localidad: string | null
  provincia: string | null
  cp_destino: string | null
  shipping_type: string | null
  shipping_service: string | null
  shipping_branch: { code?: unknown } | null
  /** Snapshot de la cotización: un único bulto (ver packaging.ts). */
  shipping_estimate: { parcels?: Array<{ lengthCm: number; widthCm: number; heightCm: number; weightKg: number }> } | null
}

export class CorreoArgentinoImportPreparationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "CorreoArgentinoImportPreparationError"
  }
}

const fail = (message: string): never => {
  throw new CorreoArgentinoImportPreparationError(message)
}

/** Identificador externo estable por pedido: el mismo en cada intento. */
export function correoArgentinoExtOrderId(orderId: number) {
  if (!Number.isSafeInteger(orderId) || orderId <= 0) fail("El pedido no es válido.")
  return `BX-${orderId}`
}

export function buildCorreoArgentinoImportInput(
  order: CorreoArgentinoOrderForImport,
  declaredValue: number,
): CorreoArgentinoImportShipmentInput {
  const service = order.shipping_service === "clasico" || order.shipping_service === "expreso"
    ? order.shipping_service
    : fail("El pedido no tiene un servicio de Correo Argentino válido.")
  const parcels = order.shipping_estimate?.parcels ?? []
  // Un único bulto: MiCorreo importa un paquete por envío.
  if (parcels.length !== 1) fail("El pedido no tiene un único bulto cotizado para Correo Argentino.")
  const parcel = parcels[0]
  const name = order.cliente_nombre?.trim() ?? ""
  const email = order.cliente_email?.trim() ?? ""
  if (!name || !email) fail("Faltan el nombre o el email del destinatario.")
  if (!Number.isFinite(declaredValue) || declaredValue <= 0) fail("El valor declarado no es válido.")

  const deliveryType = order.shipping_type === "sucursal" ? "S" : order.shipping_type === "domicilio" ? "D" : fail("La modalidad de entrega no es válida.")
  const provinceCode = toCorreoArgentinoProvinceCode(order.provincia ?? "") ?? fail("La provincia del pedido no es válida.")
  const parsed = parseArgentineStreetAddress(order.cliente_direccion ?? "")
  const address = parsed.calle && parsed.numero && order.localidad && order.cp_destino
    ? {
        streetName: parsed.calle,
        streetNumber: parsed.numero,
        floor: parsed.piso ?? null,
        apartment: parsed.departamento ?? null,
        city: order.localidad,
        provinceCode,
        postalCode: order.cp_destino,
      }
    : null
  if (deliveryType === "D" && !address) fail("La dirección del pedido no tiene calle, altura, localidad y código postal.")
  const agency = deliveryType === "S" ? String(order.shipping_branch?.code ?? "").trim() : null
  if (deliveryType === "S" && !/^[A-Z][A-Z0-9]{1,15}$/.test(agency ?? "")) fail("El pedido no tiene una sucursal de Correo Argentino verificada.")

  return {
    extOrderId: correoArgentinoExtOrderId(order.id),
    orderNumber: String(order.id),
    sender: null,
    recipient: { name, email, phone: order.cliente_telefono?.trim() || null, cellPhone: order.cliente_telefono?.trim() || null },
    deliveryType,
    productType: CORREO_ARGENTINO_SERVICE_PRODUCT[service],
    agency,
    address,
    declaredValue: Math.round(declaredValue * 100) / 100,
    dimensions: {
      weightGrams: kilogramsToCorreoArgentinoGrams(parcel.weightKg),
      heightCm: toCorreoArgentinoCentimeters(parcel.heightCm),
      widthCm: toCorreoArgentinoCentimeters(parcel.widthCm),
      lengthCm: toCorreoArgentinoCentimeters(parcel.lengthCm),
    },
  }
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(",")}}`
  }
  return JSON.stringify(value ?? null)
}

/** Hash del contenido enviado (cuenta + envío): detecta un reintento con datos distintos. */
export function hashCorreoArgentinoImport(input: CorreoArgentinoImportShipmentInput, customerId: string) {
  return createHash("sha256").update(canonicalJson({ customerId, input })).digest("hex")
}

/**
 * createdAt de /shipping/import ("2022-06-07T16:15:04.996-03:00" en el
 * ejemplo oficial). Sin zona se interpreta en hora argentina; ilegible, se
 * registra el momento de la respuesta.
 */
export function normalizeCorreoArgentinoImportedAt(createdAt: string, now: Date = new Date()) {
  const text = createdAt.trim()
  const withZone = /(Z|[+-]\d{2}:?\d{2})$/.test(text)
    ? text
    : /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?$/.test(text)
      ? `${text.replace(" ", "T")}-03:00`
      : null
  const parsed = withZone ? new Date(withZone) : null
  return parsed && !Number.isNaN(parsed.getTime()) ? parsed.toISOString() : now.toISOString()
}

export type CorreoArgentinoImportCallResult = "imported" | "already_imported" | "uncertain" | "rejected"

/**
 * Sin respuesta concluyente (timeout, red, 5xx, 429, 2xx ilegible) el envío
 * pudo haberse importado: incierto. 429 no garantiza que la operación no se
 * haya procesado, así que nunca se trata como rechazo. Los demás 4xx y las
 * validaciones locales no importaron nada: rechazo.
 */
export function classifyCorreoArgentinoImportError(error: unknown): Exclude<CorreoArgentinoImportCallResult, "imported" | "already_imported"> {
  if (!(error instanceof CorreoArgentinoError)) return "uncertain"
  if (error.code === "INVALID_RESPONSE" || error.code === "TIMEOUT" || error.code === "SERVICE_UNAVAILABLE" || error.code === "RATE_LIMITED") return "uncertain"
  if (error.status === 429) return "uncertain"
  if (error.status === null) return error.code === "VALIDATION_ERROR" || error.code === "CONFIGURATION_ERROR" || error.code === "PRODUCTION_BLOCKED" ? "rejected" : "uncertain"
  return error.status >= 400 && error.status < 500 ? "rejected" : "uncertain"
}

export interface CorreoArgentinoImportStore {
  claim(input: {
    orderId: number
    claimToken: string
    environment: CorreoArgentinoEnvironment
    extOrderId: string
    payloadHash: string
  }): Promise<{ outcome: "claimed" | "already_imported" | "in_progress" | "blocked" | "not_eligible"; status: string | null }>
  record(input: {
    orderId: number
    claimToken: string
    result: CorreoArgentinoImportCallResult
    importedAt: string | null
    error: string | null
  }): Promise<string>
}

export type CorreoArgentinoImportOutcome =
  | { outcome: "imported"; importedAt: string }
  | { outcome: "already_imported" }
  | { outcome: "in_progress" | "blocked" | "not_eligible"; status: string | null }
  | { outcome: "verification_required" | "conflict" | "uncertain" | "rejected"; message: string }

export async function importCorreoArgentinoOrder({
  order,
  declaredValue,
  client,
  store,
  claimToken = randomUUID(),
}: {
  order: CorreoArgentinoOrderForImport
  declaredValue: number
  client: Pick<CorreoArgentinoClient, "environment" | "customerId" | "importShipment">
  store: CorreoArgentinoImportStore
  claimToken?: string
}): Promise<CorreoArgentinoImportOutcome> {
  // Se arma y valida ANTES de reclamar: un pedido incompleto no consume intentos.
  const input = buildCorreoArgentinoImportInput(order, declaredValue)
  const claimed = await store.claim({
    orderId: order.id,
    claimToken,
    environment: client.environment,
    extOrderId: input.extOrderId,
    payloadHash: hashCorreoArgentinoImport(input, client.customerId),
  })
  if (claimed.outcome === "already_imported") return { outcome: "already_imported" }
  if (claimed.outcome !== "claimed") return { outcome: claimed.outcome, status: claimed.status }

  let result: CorreoArgentinoImportCallResult
  let importedAt: string | null = null
  let message = ""
  try {
    const response = await client.importShipment(input)
    if (response.status === "imported") {
      result = "imported"
      importedAt = normalizeCorreoArgentinoImportedAt(response.createdAt)
    } else {
      result = "already_imported"
    }
  } catch (error) {
    result = classifyCorreoArgentinoImportError(error)
    message = error instanceof CorreoArgentinoError ? error.message : "Error inesperado al importar en Correo Argentino."
  }

  const status = await store.record({ orderId: order.id, claimToken, result, importedAt, error: message || null })
  if (status === "imported" && importedAt) return { outcome: "imported", importedAt }
  if (status === "verification_required" || status === "conflict" || status === "uncertain" || status === "rejected") {
    return {
      outcome: status,
      message: status === "verification_required"
        ? "MiCorreo informó que la orden ya existe después de un intento incierto: confirmá en MiCorreo que coincide."
        : status === "conflict"
          ? "MiCorreo informó que la orden ya existe sin un intento previo de BEYONIX: revisala en MiCorreo."
          : message,
    }
  }
  return { outcome: "blocked", status }
}
