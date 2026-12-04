import type { createAdminClient } from "../supabase/admin.ts"
import { safeErrorMetadata } from "../security/safe-error.ts"
import type { MercadoPagoPayment } from "./customer-credit-topups.ts"
import {
  isMercadoPagoPaymentForOrder,
  processApprovedMercadoPagoOrderPayment,
  type MercadoPagoOrderPaymentRow,
  type MercadoPagoPaymentOwnershipOrder,
} from "./order-payment.ts"
import { getPaymentIdTail } from "./webhook-log.ts"

/**
 * Alerta "Pago aprobado pendiente de confirmación".
 *
 * El cron de vencimiento (lib/orders/mercadopago-expiration.ts) consulta
 * Mercado Pago antes de cancelar un checkout vencido. Si encuentra un pago
 * aprobado, el pedido NO se cancela -- y hasta ahora tampoco avisaba a nadie:
 * si el webhook fallaba de forma persistente, el pedido quedaba pendiente en
 * silencio. Esta función sólo deja una alerta auditada e idempotente. Nunca
 * confirma el pago, ni cambia estados, stock, saldo, facturas, envíos o
 * reintegros, ni le escribe al cliente: eso sigue siendo del webhook o de una
 * decisión humana.
 */

type AdminClient = ReturnType<typeof createAdminClient>

export const RECORD_UNCONFIRMED_PAYMENT_INCIDENT_RPC = "record_mercadopago_unconfirmed_payment_incident"

export type UnconfirmedPaymentOrder = MercadoPagoPaymentOwnershipOrder &
  MercadoPagoOrderPaymentRow & { id: number }

export type UnconfirmedPaymentAlertPayment = Pick<
  MercadoPagoPayment,
  | "id"
  | "status"
  | "external_reference"
  | "metadata"
  | "transaction_amount"
  | "currency_id"
  | "payment_type_id"
>

/** valid: coincide en referencia, importe y moneda (la misma regla del webhook). */
export type UnconfirmedPaymentMatch = "valid" | "amount_mismatch" | "currency_mismatch"

export type UnconfirmedPaymentEvaluation =
  | { kind: "skip"; reason: "payment_not_approved" | "payment_not_for_order" | "order_not_pending" }
  | { kind: "alert"; paymentMatch: UnconfirmedPaymentMatch; expectedAmount: number | null }

/** Resultado de la RPC (ver la migración 20261127120000). */
/**
 * already_confirmed: el pedido ya quedó confirmado con ESE mismo pago (el
 * webhook ganó la carrera). Confirmado con otro pago se alerta igual.
 */
export type UnconfirmedPaymentRecordStatus = "recorded" | "duplicate" | "already_confirmed" | "order_not_found"

export type UnconfirmedPaymentAlertResult =
  | UnconfirmedPaymentRecordStatus
  | "skipped"
  | "failed"

export function getUnconfirmedPaymentIncidentKey(orderId: number, paymentId: string) {
  return `mp_approved_unconfirmed:${orderId}:${paymentId}`
}

/**
 * Decide si corresponde alertar, reutilizando las validaciones existentes:
 * pertenencia del pago al pedido (isMercadoPagoPaymentForOrder) y la misma
 * comparación de importe/moneda que usa el webhook
 * (processApprovedMercadoPagoOrderPayment). La confirmación que esa función
 * recibe se reemplaza por una que nunca escribe: sólo registra que el pago
 * habría sido válido.
 */
export async function evaluateUnconfirmedApprovedPayment(
  order: UnconfirmedPaymentOrder,
  payment: UnconfirmedPaymentAlertPayment,
): Promise<UnconfirmedPaymentEvaluation> {
  if (payment.status !== "approved") return { kind: "skip", reason: "payment_not_approved" }
  if (!isMercadoPagoPaymentForOrder(payment, order)) return { kind: "skip", reason: "payment_not_for_order" }
  if (order.estado !== "pendiente" || (order.financial_status ?? "pending_payment") !== "pending_payment") {
    return { kind: "skip", reason: "order_not_pending" }
  }
  return { kind: "alert", ...(await matchApprovedPaymentToOrder(order, payment)) }
}

/**
 * Importe y moneda del pago frente al pedido con la MISMA regla del webhook
 * (processApprovedMercadoPagoOrderPayment), independientemente del estado
 * actual del pedido: la confirmación se reemplaza por una que nunca escribe.
 */
async function matchApprovedPaymentToOrder(
  order: UnconfirmedPaymentOrder,
  payment: UnconfirmedPaymentAlertPayment,
): Promise<{ paymentMatch: UnconfirmedPaymentMatch; expectedAmount: number | null }> {
  let validAmount: number | null = null
  const result = await processApprovedMercadoPagoOrderPayment(
    { ...order, estado: "pendiente", financial_status: "pending_payment" },
    payment,
    async (confirmedAmount) => {
      validAmount = confirmedAmount
      return false
    },
  )

  if (result.kind === "amount_mismatch") {
    return { paymentMatch: "amount_mismatch", expectedAmount: Number.isFinite(result.expectedAmount) ? result.expectedAmount : null }
  }
  if (result.kind === "currency_mismatch") {
    return { paymentMatch: "currency_mismatch", expectedAmount: getExpectedAmount(order) }
  }
  return { paymentMatch: "valid", expectedAmount: validAmount ?? getExpectedAmount(order) }
}

function getExpectedAmount(order: MercadoPagoOrderPaymentRow) {
  const expected = Number(order.external_amount_due ?? order.total ?? Number.NaN)
  return Number.isFinite(expected) ? expected : null
}

function isRecordStatus(value: unknown): value is UnconfirmedPaymentRecordStatus {
  return value === "recorded" || value === "duplicate" || value === "already_confirmed" || value === "order_not_found"
}

interface AlertLogger {
  error: (event: string, data: Record<string, unknown>) => void
  warn: (event: string, data: Record<string, unknown>) => void
}

const consoleLogger: AlertLogger = {
  error: (event, data) => console.error(event, data),
  warn: (event, data) => console.warn(event, data),
}

/** Quién detectó el pago aprobado sin confirmar (queda en la alerta). */
export type UnconfirmedPaymentDetector =
  | "mercadopago_expiration_cron"
  | "mercadopago_checkout_supersede"
  | "mercadopago_webhook"
  | "mercadopago_admin_cancellation"
  | "mercadopago_cancelled_order_reconciliation"

/**
 * Por qué el aprobado no pudo confirmar el pedido:
 * - approved_payment_without_confirmation: pedido pendiente (cron/reemplazo).
 * - order_cancelled_before_confirmation: el pedido ya estaba (o quedó, por una
 *   carrera con el cron, el reemplazo o una cancelación) cancelado.
 * - order_confirmed_with_other_payment: el pedido ya se confirmó con OTRO
 *   pago (posible doble cobro).
 * - concurrent_state_change: el pedido cambió de estado varias veces mientras
 *   el webhook intentaba confirmarlo y no pudo resolverse en el momento.
 */
export type UnconfirmedPaymentReason =
  | "approved_payment_without_confirmation"
  | "order_cancelled_before_confirmation"
  | "order_confirmed_with_other_payment"
  | "concurrent_state_change"

class UnconfirmedPaymentRecordError extends Error {
  readonly rpcError: unknown

  constructor(cause: unknown) {
    super("No se pudo registrar la alerta de pago aprobado sin confirmar.")
    this.name = "UnconfirmedPaymentRecordError"
    this.rpcError = cause
  }
}

/** Llama a la RPC idempotente; lanza si la base no confirma un resultado válido. */
async function recordUnconfirmedPaymentIncident(
  admin: AdminClient,
  order: UnconfirmedPaymentOrder,
  payment: UnconfirmedPaymentAlertPayment,
  match: { paymentMatch: UnconfirmedPaymentMatch; expectedAmount: number | null },
  context: { detectedAt: string; detectedBy: UnconfirmedPaymentDetector; reason: UnconfirmedPaymentReason },
): Promise<UnconfirmedPaymentRecordStatus> {
  const paymentId = String(payment.id)
  const { data, error } = await admin.rpc(RECORD_UNCONFIRMED_PAYMENT_INCIDENT_RPC, {
    p_order_id: order.id,
    p_incident_key: getUnconfirmedPaymentIncidentKey(order.id, paymentId),
    p_metadata: {
      paymentId,
      amount: typeof payment.transaction_amount === "number" ? payment.transaction_amount : null,
      currency: payment.currency_id ?? null,
      expectedAmount: match.expectedAmount,
      paymentMatch: match.paymentMatch,
      paymentTypeId: payment.payment_type_id ?? null,
      detectedAt: context.detectedAt,
      detectedBy: context.detectedBy,
      reason: context.reason,
    },
  })
  if (error || !isRecordStatus(data)) throw new UnconfirmedPaymentRecordError(error)
  return data
}

/**
 * Variante ESTRICTA para el webhook: un pago aprobado, propio del pedido, que
 * no pudo confirmarlo (pedido cancelado, confirmado con otro pago o con un
 * estado que cambió en medio). No exige que el pedido siga pendiente y LANZA
 * si la alerta no quedó registrada: el webhook responde 500 y Mercado Pago
 * reintenta, en lugar de un 200 silencioso. Idempotente por pedido y pago.
 */
export async function recordApprovedPaymentWithoutConfirmation(
  admin: AdminClient,
  order: UnconfirmedPaymentOrder,
  payment: UnconfirmedPaymentAlertPayment,
  options: {
    reason: UnconfirmedPaymentReason
    now?: Date
    logger?: AlertLogger
    /** Por defecto el webhook; también la verificación previa a cancelar y la conciliación posterior. */
    detectedBy?: UnconfirmedPaymentDetector
  },
): Promise<UnconfirmedPaymentRecordStatus> {
  const logger = options.logger ?? consoleLogger
  if (payment.status !== "approved") throw new Error("El pago no está aprobado.")
  if (!isMercadoPagoPaymentForOrder(payment, order)) throw new Error("El pago no pertenece al pedido.")
  const detectedAt = (options.now ?? new Date()).toISOString()
  const logContext = { orderId: order.id, paymentIdTail: getPaymentIdTail(String(payment.id)) }
  const match = await matchApprovedPaymentToOrder(order, payment)
  let status: UnconfirmedPaymentRecordStatus
  try {
    status = await recordUnconfirmedPaymentIncident(admin, order, payment, match, {
      detectedAt,
      detectedBy: options.detectedBy ?? "mercadopago_webhook",
      reason: options.reason,
    })
  } catch (error) {
    logger.error("MERCADOPAGO_UNCONFIRMED_PAYMENT_ALERT_FAILED", {
      at: detectedAt,
      ...logContext,
      reason: options.reason,
      error: safeErrorMetadata(error instanceof UnconfirmedPaymentRecordError ? error.rpcError : error),
    })
    throw error
  }
  if (status === "order_not_found") throw new Error("El pedido de la alerta no existe.")
  if (status === "recorded") {
    logger.error("MERCADOPAGO_APPROVED_PAYMENT_UNCONFIRMED", {
      at: detectedAt,
      ...logContext,
      reason: options.reason,
      paymentMatch: match.paymentMatch,
    })
  }
  return status
}

/**
 * Nunca lanza: una alerta que no se pudo registrar se loguea y el cron sigue
 * con el resto de los pedidos, exactamente como antes (el pedido sigue
 * protegido contra la cancelación); el resultado "failed" deja la corrida
 * como degradada. La próxima corrida lo vuelve a intentar.
 */
export async function alertApprovedPaymentPendingConfirmation(
  admin: AdminClient,
  order: UnconfirmedPaymentOrder,
  payment: UnconfirmedPaymentAlertPayment,
  options: { now?: Date; logger?: AlertLogger; detectedBy?: UnconfirmedPaymentDetector } = {},
): Promise<UnconfirmedPaymentAlertResult> {
  const logger = options.logger ?? consoleLogger
  const paymentId = String(payment.id)
  const logContext = { orderId: order.id, paymentIdTail: getPaymentIdTail(paymentId) }

  try {
    const evaluation = await evaluateUnconfirmedApprovedPayment(order, payment)
    if (evaluation.kind === "skip") {
      if (evaluation.reason === "payment_not_for_order") {
        logger.warn("MERCADOPAGO_UNCONFIRMED_PAYMENT_NOT_FOR_ORDER", logContext)
      }
      return "skipped"
    }

    const detectedAt = (options.now ?? new Date()).toISOString()
    let data: UnconfirmedPaymentRecordStatus
    try {
      data = await recordUnconfirmedPaymentIncident(admin, order, payment, evaluation, {
        detectedAt,
        detectedBy: options.detectedBy ?? "mercadopago_expiration_cron",
        reason: "approved_payment_without_confirmation",
      })
    } catch (error) {
      logger.error("MERCADOPAGO_UNCONFIRMED_PAYMENT_ALERT_FAILED", {
        at: detectedAt,
        ...logContext,
        error: safeErrorMetadata(error instanceof UnconfirmedPaymentRecordError ? error.rpcError : error),
      })
      return "failed"
    }

    if (data === "recorded") {
      logger.error("MERCADOPAGO_APPROVED_PAYMENT_UNCONFIRMED", {
        at: detectedAt,
        ...logContext,
        paymentMatch: evaluation.paymentMatch,
      })
    }
    return data
  } catch (error) {
    logger.error("MERCADOPAGO_UNCONFIRMED_PAYMENT_ALERT_FAILED", {
      at: (options.now ?? new Date()).toISOString(),
      ...logContext,
      error: safeErrorMetadata(error),
    })
    return "failed"
  }
}
