import "server-only"

import type { createAdminClient } from "@/lib/supabase/admin"

import type { MercadoPagoPayment } from "./customer-credit-topups.ts"
import {
  isMercadoPagoPaymentForOrder,
  moneyToCents,
  type MercadoPagoPaymentOwnershipOrder,
} from "./order-payment.ts"
import {
  auditMercadoPagoRefundsForOrder,
  recordMercadoPagoChargebackIncident,
} from "./refund-incidents.ts"
import { hasMercadoPagoRefundSignal, moneyCents } from "./refund-origin.ts"

/**
 * Reintegros y contracargos sobre un pago de Mercado Pago YA CONFIRMADO.
 * Procesamiento ÚNICO para el webhook y para la conciliación periódica
 * (lib/mercadopago/payment-reversal-reconciliation.ts): misma validación de
 * evidencia, mismo registro y mismas alertas, venga de donde venga.
 *
 * - Contracargo (charged_back): payment_status + auditoría (atómico) y una
 *   incidencia única por pago.
 * - Reintegro total (refunded): payment_status + auditoría (atómico) y
 *   auditoría de refunds (sólo lo que BEYONIX no registró se alerta).
 * - Reintegro parcial (approved con refunds): auditoría de refunds.
 *
 * Nunca toca financial_status, estado, stock, saldo, facturas, notas de
 * crédito ni envíos, y nunca hace un POST de reintegro: requiere criterio
 * humano. Toda falla de persistencia lanza (webhook 500 / conciliación
 * reintenta); todo registro es idempotente, así que webhook y conciliación
 * pueden procesar el mismo pago a la vez sin duplicar efectos.
 */

type AdminClient = ReturnType<typeof createAdminClient>

/**
 * Estados que Mercado Pago informa DESPUÉS de que un pago ya fue aprobado y
 * confirmado -- nunca en la aprobación original. Sin esto, una reversión
 * posterior a la confirmación caía en el "ya confirmado -> duplicado" y se
 * descartaba en silencio.
 */
export const POST_CONFIRMATION_REVERSAL_STATUSES = new Set(["refunded", "charged_back"])

export type PostConfirmationReversalPayment = Pick<
  MercadoPagoPayment,
  | "id"
  | "status"
  | "external_reference"
  | "metadata"
  | "date_created"
  | "transaction_amount"
  | "transaction_amount_refunded"
  | "refunds"
  | "currency_id"
>

export type PostConfirmationReversalOrder = MercadoPagoPaymentOwnershipOrder & {
  id: number
  payment_id?: string | null
  payment_status?: string | null
  payment_confirmed_amount?: number | string | null
  external_amount_due?: number | string | null
  total?: number | string | null
}

export type ReversalKind = "chargeback" | "total_refund" | "partial_refund"

export type ReversalEvidenceProblem =
  | "payment_not_for_order"
  | "currency_mismatch"
  | "amount_mismatch"
  | "refunded_amount_exceeds_payment"
  | "order_payment_changed"

export type PostConfirmationReversalResult =
  /** Pago de otro id: no es una reversión de ESTE pedido (el webhook lo trata aparte). */
  | { kind: "other_payment" }
  /** Pago sin reintegros ni contracargo. */
  | { kind: "no_reversal" }
  | {
      kind: "processed"
      reversal: ReversalKind
      statusRecorded: boolean
      unknownRefunds: number
      incidentsRecorded: number
    }
  /** Evidencia que no corresponde al pedido: sin cambios en el pedido; alerta si había reversión. */
  | { kind: "evidence_invalid"; problem: ReversalEvidenceProblem; reversal: ReversalKind | null; incidentRecorded: boolean }

export type ReversalDetector = "mercadopago_webhook" | "mercadopago_payment_reversal_reconciliation"

export function classifyMercadoPagoReversal(payment: Pick<PostConfirmationReversalPayment, "status" | "refunds" | "transaction_amount_refunded">): ReversalKind | null {
  if (payment.status === "charged_back") return "chargeback"
  if (payment.status === "refunded") return "total_refund"
  return hasMercadoPagoRefundSignal(payment) ? "partial_refund" : null
}

/** Importe con el que se confirmó el pedido (el mismo criterio que la confirmación). */
function confirmedAmountCents(order: PostConfirmationReversalOrder) {
  const value = Number(order.payment_confirmed_amount ?? order.external_amount_due ?? order.total ?? Number.NaN)
  return moneyToCents(value)
}

/** Identidad, referencia, importe y moneda del pago frente al pedido confirmado. */
export function getReversalEvidenceProblem(
  order: PostConfirmationReversalOrder,
  payment: PostConfirmationReversalPayment,
): ReversalEvidenceProblem | null {
  if (!isMercadoPagoPaymentForOrder(payment, order)) return "payment_not_for_order"
  if (payment.currency_id !== "ARS") return "currency_mismatch"
  const expected = confirmedAmountCents(order)
  const received = moneyToCents(payment.transaction_amount ?? Number.NaN)
  if (expected === null || expected <= 0 || received === null || received !== expected) return "amount_mismatch"
  if (moneyCents(payment.transaction_amount_refunded) > received) return "refunded_amount_exceeds_payment"
  return null
}

async function recordInvalidEvidenceIncident(
  admin: AdminClient,
  order: PostConfirmationReversalOrder,
  payment: PostConfirmationReversalPayment,
  reversal: ReversalKind,
  problem: ReversalEvidenceProblem,
  detectedBy: ReversalDetector,
) {
  const paymentId = String(payment.id)
  const chargeback = reversal === "chargeback"
  const { data, error } = await admin.rpc("record_mercadopago_payment_incident", {
    p_order_id: order.id,
    p_action: chargeback ? "mp_chargeback_detected" : "mp_external_refund_detected",
    // El contracargo comparte la clave del incidente normal: nunca dos alertas por el mismo pago.
    p_incident_key: chargeback ? `mp_chargeback:${paymentId}` : `mp_reversal_unverified:${order.id}:${paymentId}`,
    p_metadata: {
      paymentId,
      paymentStatus: payment.status,
      amount: chargeback ? payment.transaction_amount ?? null : Number(payment.transaction_amount_refunded ?? 0) || null,
      reason: "reversal_evidence_mismatch",
      evidenceProblem: problem,
      detectedBy,
    },
  })
  if (error) throw new Error(`MERCADOPAGO_REVERSAL_INCIDENT_PERSIST_FAILED: ${error.message}`)
  return data === true
}

export async function processMercadoPagoPostConfirmationReversal(
  admin: AdminClient,
  order: PostConfirmationReversalOrder,
  payment: PostConfirmationReversalPayment,
  options: {
    detectedBy: ReversalDetector
    auditRefunds?: typeof auditMercadoPagoRefundsForOrder
  },
): Promise<PostConfirmationReversalResult> {
  const paymentId = String(payment.id)
  if (order.payment_id !== paymentId) return { kind: "other_payment" }

  const reversal = classifyMercadoPagoReversal(payment)
  const problem = getReversalEvidenceProblem(order, payment)
  if (problem) {
    return {
      kind: "evidence_invalid",
      problem,
      reversal,
      incidentRecorded: reversal ? await recordInvalidEvidenceIncident(admin, order, payment, reversal, problem, options.detectedBy) : false,
    }
  }
  if (!reversal) return { kind: "no_reversal" }

  let statusRecorded = false
  if (POST_CONFIRMATION_REVERSAL_STATUSES.has(payment.status) && order.payment_status !== payment.status) {
    // payment_status + evento de auditoría en una transacción, con la fila
    // del pedido bloqueada (20261203155000): nunca una sin la otra.
    const { data, error } = await admin.rpc("record_mercadopago_payment_reversal", {
      p_order_id: order.id,
      p_payment_id: paymentId,
      p_payment_status: payment.status,
      p_metadata: {
        paymentId: payment.id,
        reason: "post_confirmation_reversal_notified_by_provider",
        detectedBy: options.detectedBy,
      },
    })
    if (error) throw new Error(`MERCADOPAGO_REVERSAL_PERSIST_FAILED: ${error.message}`)
    if (data === "payment_mismatch") {
      // El pedido cambió de pago entre la lectura y el registro.
      return {
        kind: "evidence_invalid",
        problem: "order_payment_changed",
        reversal,
        incidentRecorded: await recordInvalidEvidenceIncident(admin, order, payment, reversal, "order_payment_changed", options.detectedBy),
      }
    }
    if (data !== "recorded" && data !== "already_recorded") {
      throw new Error(`MERCADOPAGO_REVERSAL_PERSIST_FAILED: ${String(data)}`)
    }
    statusRecorded = data === "recorded"
  }

  let unknownRefunds = 0
  let incidentsRecorded = 0
  if (reversal === "chargeback") {
    // Siempre incidente adversarial, nunca conciliado como refund propio.
    if (await recordMercadoPagoChargebackIncident(admin, order.id, paymentId)) incidentsRecorded += 1
  } else {
    // Total o parcial: sólo lo que BEYONIX no registró se alerta, por su
    // importe y una sola vez. Un intento propio en curso se concilia (GET).
    const audit = await (options.auditRefunds ?? auditMercadoPagoRefundsForOrder)(admin, { orderId: order.id, payment })
    unknownRefunds = audit.unknown.length
    incidentsRecorded += audit.recorded
  }

  return { kind: "processed", reversal, statusRecorded, unknownRefunds, incidentsRecorded }
}
