import { safeErrorMetadata } from "../security/safe-error.ts"

/**
 * Registro estructurado del webhook de Mercado Pago. Antes todos los errores
 * terminaban como `MERCADOPAGO_WEBHOOK_ERROR { name: 'Error' }`: imposible
 * distinguir un pedido inexistente de un timeout del proveedor o de un error
 * de base. Acá sólo viajan campos acotados -- nunca mensajes, payloads,
 * cabeceras, firmas, tokens ni datos del pagador. El id del pago se reduce a
 * sus últimos 4 dígitos.
 */

/** Etapas reales de `app/api/mercadopago/webhook/route.ts`, en orden. */
export type MercadoPagoWebhookStage =
  | "configuration"
  | "signature"
  | "fetch_payment"
  | "credit_topup"
  | "order_lookup"
  | "refund_audit"
  | "payment_update"
  | "confirmation"
  | "order_reload"
  | "incident"
  | "audit"
  | "notification"

export type MercadoPagoWebhookErrorCategory =
  | "webhook_not_configured"
  | "invalid_signature"
  | "invalid_payment_id"
  | "provider_network"
  | "provider_timeout"
  | "provider_http"
  | "order_not_found"
  | "database"
  | "credit_topup"
  | "refund_audit"
  | "confirmation"
  | "concurrent_state_change"
  | "incident"
  | "audit"
  | "notification"
  | "unexpected"

/**
 * - recoverable: un reintento de Mercado Pago puede resolverlo.
 * - definitive: reintentar no cambia el resultado.
 * - indeterminate: no se puede saber sin revisar el caso.
 */
export type MercadoPagoWebhookRecoverability = "recoverable" | "definitive" | "indeterminate"

export type MercadoPagoWebhookReferenceKind =
  | "order"
  | "legacy_order"
  | "credit_topup"
  | "invalid"
  | "unknown"

export interface MercadoPagoWebhookErrorClassification {
  category: MercadoPagoWebhookErrorCategory
  recoverability: MercadoPagoWebhookRecoverability
  /** Código estricto de base/PostgREST (p. ej. 23505, PGRST116). */
  code?: string
  /** Código HTTP que devolvió la API de Mercado Pago, si fue la causa. */
  providerStatus?: number
}

export interface MercadoPagoWebhookLogContext {
  correlationId: string
  stage: MercadoPagoWebhookStage
  /** Código HTTP con el que respondió BEYONIX a esta entrega. */
  httpStatus: number
  paymentId?: string | null
  referenceKind?: MercadoPagoWebhookReferenceKind
}

export interface MercadoPagoWebhookLogEntry extends MercadoPagoWebhookErrorClassification {
  at: string
  correlationId: string
  stage: MercadoPagoWebhookStage
  httpStatus: number
  paymentIdTail: string | null
  referenceKind: MercadoPagoWebhookReferenceKind
}

/**
 * Error con su clasificación ya decidida en el punto donde ocurre (por
 * ejemplo, pedido no encontrado). Su `message` nunca se registra.
 */
export class MercadoPagoWebhookStageError extends Error {
  readonly classification: MercadoPagoWebhookErrorClassification

  constructor(classification: MercadoPagoWebhookErrorClassification) {
    super(`MERCADOPAGO_WEBHOOK_${classification.category.toUpperCase()}`)
    this.name = "MercadoPagoWebhookStageError"
    this.classification = classification
  }
}

// Mensajes propios de getMercadoPagoPayment (lib/mercadopago/customer-credit-topups.ts).
const PROVIDER_HTTP_MESSAGE = /^Mercado Pago respondió (\d{3})$/
const INVALID_PAYMENT_ID_MESSAGE = "El identificador del pago no es válido"

// Clases SQLSTATE: conexión/recursos/serialización se arreglan reintentando;
// datos, constraints o SQL inválido no.
const RECOVERABLE_SQLSTATE_CLASSES = ["08", "40", "53", "57"]
const DEFINITIVE_SQLSTATE_CLASSES = ["22", "23", "42"]

function errorName(error: unknown) {
  return error && typeof error === "object" && "name" in error ? String(error.name) : ""
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : ""
}

function safeCode(error: unknown) {
  return safeErrorMetadata(error).code as string | undefined
}

function databaseRecoverability(code: string | undefined): MercadoPagoWebhookRecoverability {
  if (!code) return "indeterminate"
  if (RECOVERABLE_SQLSTATE_CLASSES.some((prefix) => code.startsWith(prefix))) return "recoverable"
  if (DEFINITIVE_SQLSTATE_CLASSES.some((prefix) => code.startsWith(prefix))) return "definitive"
  return "indeterminate"
}

function providerHttpRecoverability(status: number): MercadoPagoWebhookRecoverability {
  if (status === 429 || status >= 500) return "recoverable"
  if (status === 404) return "definitive"
  return "indeterminate"
}

function withCode(
  classification: MercadoPagoWebhookErrorClassification,
  code: string | undefined,
): MercadoPagoWebhookErrorClassification {
  return code ? { ...classification, code } : classification
}

const STAGE_CATEGORY: Partial<Record<MercadoPagoWebhookStage, MercadoPagoWebhookErrorCategory>> = {
  credit_topup: "credit_topup",
  refund_audit: "refund_audit",
  confirmation: "confirmation",
  incident: "incident",
  audit: "audit",
  notification: "notification",
}

export function classifyMercadoPagoWebhookError(
  error: unknown,
  stage: MercadoPagoWebhookStage,
): MercadoPagoWebhookErrorClassification {
  if (error instanceof MercadoPagoWebhookStageError) return error.classification

  const name = errorName(error)
  const code = safeCode(error)

  if (stage === "fetch_payment") {
    if (name === "TimeoutError" || name === "AbortError") {
      return { category: "provider_timeout", recoverability: "recoverable" }
    }
    const httpMatch = PROVIDER_HTTP_MESSAGE.exec(errorMessage(error))
    if (httpMatch) {
      const providerStatus = Number(httpMatch[1])
      return { category: "provider_http", recoverability: providerHttpRecoverability(providerStatus), providerStatus }
    }
    if (errorMessage(error) === INVALID_PAYMENT_ID_MESSAGE) {
      return { category: "invalid_payment_id", recoverability: "definitive" }
    }
    if (name === "TypeError") {
      // fetch() rechaza con TypeError ante DNS, TLS o conexión cortada.
      return { category: "provider_network", recoverability: "recoverable" }
    }
    return { category: "unexpected", recoverability: "indeterminate" }
  }

  const stageCategory = STAGE_CATEGORY[stage]
  if (stageCategory) {
    return withCode({ category: stageCategory, recoverability: databaseRecoverability(code) }, code)
  }

  if (code) {
    return { category: "database", recoverability: databaseRecoverability(code), code }
  }

  return { category: "unexpected", recoverability: "indeterminate" }
}

export function getPaymentIdTail(paymentId: string | null | undefined) {
  const digits = typeof paymentId === "string" ? paymentId.replace(/\D/g, "") : ""
  return digits.length >= 4 ? digits.slice(-4) : null
}

export function buildMercadoPagoWebhookLogEntry(
  classification: MercadoPagoWebhookErrorClassification,
  context: MercadoPagoWebhookLogContext,
  now: Date = new Date(),
): MercadoPagoWebhookLogEntry {
  return {
    at: now.toISOString(),
    correlationId: context.correlationId,
    stage: context.stage,
    category: classification.category,
    recoverability: classification.recoverability,
    ...(classification.code ? { code: classification.code } : {}),
    ...(classification.providerStatus ? { providerStatus: classification.providerStatus } : {}),
    httpStatus: context.httpStatus,
    paymentIdTail: getPaymentIdTail(context.paymentId),
    referenceKind: context.referenceKind ?? "unknown",
  }
}

type LogSink = (event: string, entry: MercadoPagoWebhookLogEntry) => void

/** Aviso mínimo si el sink falla: texto fijo, sin datos del pago ni del error. */
export const MERCADOPAGO_WEBHOOK_LOG_SINK_FAILED = "MERCADOPAGO_WEBHOOK_LOG_SINK_FAILED"

/**
 * El registro nunca altera el webhook: si armar la entrada o el sink lanza,
 * la excepción no se propaga. Se intenta UN aviso fijo por console.error (sin
 * la entrada ni el error, que podrían arrastrar datos) y, si también falla,
 * se descarta. Nunca reintenta ni recursa.
 */
function emitSafely(event: string, sink: LogSink, buildEntry: () => MercadoPagoWebhookLogEntry) {
  let entry: MercadoPagoWebhookLogEntry | null = null
  try {
    entry = buildEntry()
    sink(event, entry)
    return entry
  } catch {
    try {
      console.error(MERCADOPAGO_WEBHOOK_LOG_SINK_FAILED, { event, correlationId: entry?.correlationId ?? null })
    } catch {
      // Sin más intentos: el registro es secundario al procesamiento.
    }
    return entry
  }
}

/** Error que hizo responder 5xx: Mercado Pago va a reintentar la entrega. */
export function logMercadoPagoWebhookError(
  error: unknown,
  context: MercadoPagoWebhookLogContext,
  sink: LogSink = (event, entry) => console.error(event, entry),
) {
  return emitSafely("MERCADOPAGO_WEBHOOK_ERROR", sink, () =>
    buildMercadoPagoWebhookLogEntry(classifyMercadoPagoWebhookError(error, context.stage), context))
}

/** Entrega rechazada sin excepción (firma inválida, webhook sin configurar). */
export function logMercadoPagoWebhookRejection(
  classification: MercadoPagoWebhookErrorClassification,
  context: MercadoPagoWebhookLogContext,
  sink: LogSink = (event, entry) => console.warn(event, entry),
) {
  return emitSafely("MERCADOPAGO_WEBHOOK_REJECTED", sink, () => buildMercadoPagoWebhookLogEntry(classification, context))
}
