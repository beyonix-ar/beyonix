import "server-only"

import type { createAdminClient } from "@/lib/supabase/admin"

import { getMercadoPagoPayment, type MercadoPagoPayment } from "./customer-credit-topups.ts"
import {
  processMercadoPagoPostConfirmationReversal,
  type PostConfirmationReversalOrder,
} from "./post-confirmation-reversal.ts"
import type { auditMercadoPagoRefundsForOrder } from "./refund-incidents.ts"

// Conciliación periódica de pagos de Mercado Pago YA CONFIRMADOS: detecta
// reintegros externos (totales o parciales) y contracargos aunque el webhook
// nunca llegue o falle (p. ej. durante el mantenimiento) y Mercado Pago no lo
// reenvíe. Corre en el cron existente /api/cron/reconcile-mercadopago-refunds
// (timer de systemd cada 5 minutos). Consulta cada pago por su payment_id
// (GET /v1/payments/{id}, sin límite de antigüedad) y lo procesa con la MISMA
// función que el webhook (post-confirmation-reversal.ts). Nunca genera
// reintegros.
//
// Política temporal (la antigüedad sólo cambia la FRECUENCIA; ningún pago
// confirmado sale de la conciliación por antigüedad):
// - Reintegros: Mercado Pago permite reintegrar un pago hasta 180 días después
//   de su aprobación (documentación de cancelaciones y reembolsos). Ventana
//   activa de reintegros: 195 días desde la confirmación (15 de margen por la
//   demora en reflejarse y la diferencia entre aprobación y confirmación).
// - Contracargos: no hay un plazo máximo verificable (dependen de la marca,
//   del motivo y de los ciclos de disputa), así que nunca se cierran por edad.
// Frecuencia: cada 24 h durante los primeros 30 días (donde se concentran los
// reintegros y la mayoría de los contracargos), cada 7 días hasta el final de
// la ventana de reintegros y, después, conciliación residual cada 30 días sin
// límite. Si Mercado Pago responde 404 a un pago confirmado (ya no deja
// consultarlo), queda not_queryable_at: revisión manual pendiente, visible en
// mercadopago_payment_reversal_recovery_status() y reintentada cada 7 días.
// Después de un mantenimiento, la base reencola toda la cola (20261203155000)
// y se reverifica de lo más reciente a lo más antiguo.

type AdminClient = ReturnType<typeof createAdminClient>

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS

export const PAYMENT_REVERSAL_RECENT_DAYS = 30
/** Ventana activa de reintegros: 180 días documentados por Mercado Pago + 15 de margen. */
export const PAYMENT_REVERSAL_REFUND_WINDOW_DAYS = 195
export const PAYMENT_REVERSAL_RECENT_INTERVAL_SECONDS = 24 * 60 * 60
export const PAYMENT_REVERSAL_REFUND_WINDOW_INTERVAL_SECONDS = 7 * 24 * 60 * 60
/** Contracargos sin plazo máximo verificable: residual, sin fin. */
export const PAYMENT_REVERSAL_CHARGEBACK_RESIDUAL_INTERVAL_SECONDS = 30 * 24 * 60 * 60
/** Sin verificación concluyente pasado esto: alerta (unverifiable) y cron degradado. */
export const PAYMENT_REVERSAL_VERIFICATION_ALERT_MS = 72 * HOUR_MS
export const PAYMENT_REVERSAL_RETRY_AFTER_ERROR_SECONDS = 15 * 60
export const PAYMENT_REVERSAL_RETRY_WHILE_UNVERIFIABLE_SECONDS = 60 * 60
export const PAYMENT_REVERSAL_RETRY_WHILE_NOT_QUERYABLE_SECONDS = 7 * 24 * 60 * 60
export const PAYMENT_REVERSAL_BATCH_SIZE = 20
export const PAYMENT_REVERSAL_MAX_PER_RUN = 60
export const PAYMENT_REVERSAL_TIME_BUDGET_MS = 45_000
export const PAYMENT_REVERSAL_LEASE_SECONDS = 600

export type ConfirmedPaymentForReconciliation = PostConfirmationReversalOrder & {
  payment_id: string
  payment_confirmed_at?: string | null
  paid_at?: string | null
}

export type PaymentReversalReconciliationStatus = "complete" | "partial" | "degraded" | "failed"

export interface PaymentReversalReconciliationReport {
  status: PaymentReversalReconciliationStatus
  examined: number
  /** payment_status de reintegro total o contracargo registrado en esta corrida. */
  reversalsRecorded: number
  /** Incidencias nuevas (contracargos, reintegros externos, evidencia inválida). */
  incidentsRecorded: number
  invalidEvidence: number
  unverifiable: number
  /** Mercado Pago ya no permite consultar el pago (404): revisión manual pendiente. */
  notQueryable: number
  errors: number
}

export interface PaymentReversalReconciliationOptions {
  now?: () => Date
  clock?: () => number
  getPayment?: (paymentId: string) => Promise<MercadoPagoPayment>
  auditRefunds?: typeof auditMercadoPagoRefundsForOrder
  batchSize?: number
  maxPayments?: number
  timeBudgetMs?: number
}

interface ClaimedRow {
  order_row: ConfirmedPaymentForReconciliation
  attempts: number
  queued_at: string
  last_verified_at: string | null
}

function time(value: string | null | undefined) {
  const parsed = Date.parse(value ?? "")
  return Number.isFinite(parsed) ? parsed : null
}

/** Próxima verificación después de una concluyente. Siempre hay una: nunca se cierra por antigüedad. */
export function getNextPaymentReversalCheckSeconds(confirmedAtMs: number, nowMs: number) {
  const ageMs = nowMs - confirmedAtMs
  if (ageMs < PAYMENT_REVERSAL_RECENT_DAYS * DAY_MS) return PAYMENT_REVERSAL_RECENT_INTERVAL_SECONDS
  if (ageMs < PAYMENT_REVERSAL_REFUND_WINDOW_DAYS * DAY_MS) return PAYMENT_REVERSAL_REFUND_WINDOW_INTERVAL_SECONDS
  return PAYMENT_REVERSAL_CHARGEBACK_RESIDUAL_INTERVAL_SECONDS
}

/** 404 de GET /v1/payments/{id} (getMercadoPagoPayment): el pago ya no se puede consultar. */
export function isMercadoPagoPaymentNotQueryable(error: unknown) {
  return error instanceof Error && /^Mercado Pago respondió 404$/.test(error.message)
}

async function reconcilePayment(
  admin: AdminClient,
  row: ClaimedRow,
  options: Required<Pick<PaymentReversalReconciliationOptions, "now" | "getPayment">> & Pick<PaymentReversalReconciliationOptions, "auditRefunds">,
  report: PaymentReversalReconciliationReport,
) {
  const order = row.order_row
  const nowMs = options.now().getTime()
  let verified = false
  let notQueryable = false
  let result = "error"

  try {
    const payment = await options.getPayment(order.payment_id)
    if (String(payment.id) !== order.payment_id) {
      // Mercado Pago devolvió otro pago: no es evidencia de este pedido.
      result = "error:payment_id_mismatch"
    } else {
      const outcome = await processMercadoPagoPostConfirmationReversal(admin, order, payment, {
        detectedBy: "mercadopago_payment_reversal_reconciliation",
        auditRefunds: options.auditRefunds,
      })
      verified = true
      if (outcome.kind === "processed") {
        if (outcome.statusRecorded) report.reversalsRecorded += 1
        report.incidentsRecorded += outcome.incidentsRecorded
        result = `${outcome.reversal}${outcome.unknownRefunds ? ":unknown_refunds" : ""}`
      } else if (outcome.kind === "evidence_invalid") {
        report.invalidEvidence += 1
        if (outcome.incidentRecorded) report.incidentsRecorded += 1
        result = `evidence_invalid:${outcome.problem}${outcome.reversal ? ":alerted" : ""}`
        console.warn("MERCADOPAGO_PAYMENT_REVERSAL_EVIDENCE_INVALID", {
          orderId: order.id,
          problem: outcome.problem,
          reversal: outcome.reversal,
        })
      } else {
        result = outcome.kind
      }
    }
  } catch (error) {
    verified = false
    // Sólo un 404 de la consulta del pago significa "ya no se puede consultar";
    // cualquier otra falla es transitoria (reintento y, pasado el umbral, unverifiable).
    notQueryable = isMercadoPagoPaymentNotQueryable(error)
    result = notQueryable ? "not_queryable" : "error"
    console.error("MERCADOPAGO_PAYMENT_REVERSAL_RECONCILIATION_ITEM_ERROR", {
      orderId: order.id,
      notQueryable,
      message: error instanceof Error ? error.message : String(error),
    })
  }

  const confirmedAtMs = time(order.payment_confirmed_at) ?? time(order.paid_at) ?? nowMs
  const lastConclusiveMs = verified ? nowMs : time(row.last_verified_at) ?? time(row.queued_at) ?? nowMs
  let outcome: "retry" | "unverifiable" | "not_queryable" = "retry"
  let retrySeconds = PAYMENT_REVERSAL_RETRY_AFTER_ERROR_SECONDS
  if (verified) {
    retrySeconds = getNextPaymentReversalCheckSeconds(confirmedAtMs, nowMs)
  } else if (notQueryable) {
    outcome = "not_queryable"
    retrySeconds = PAYMENT_REVERSAL_RETRY_WHILE_NOT_QUERYABLE_SECONDS
  } else if (nowMs - lastConclusiveMs >= PAYMENT_REVERSAL_VERIFICATION_ALERT_MS) {
    outcome = "unverifiable"
    retrySeconds = PAYMENT_REVERSAL_RETRY_WHILE_UNVERIFIABLE_SECONDS
  }

  const { error: finishError } = await admin.rpc("finish_mercadopago_payment_reversal_reconciliation", {
    p_order_id: order.id,
    p_payment_id: order.payment_id,
    p_result: result,
    p_outcome: outcome,
    p_retry_seconds: retrySeconds,
    p_verified: verified,
  })
  // Sin guardar el resultado, el lease vence y el pago se reintenta.
  if (finishError || (!verified && !notQueryable)) report.errors += 1
  if (!finishError) {
    if (outcome === "not_queryable") report.notQueryable += 1
    else if (outcome === "unverifiable") report.unverifiable += 1
  }
}

/** Corrida acotada; el progreso vive en mercadopago_payment_reversal_reconciliation. */
export async function runMercadoPagoPaymentReversalReconciliation(
  admin: AdminClient,
  options: PaymentReversalReconciliationOptions = {},
): Promise<PaymentReversalReconciliationReport> {
  const now = options.now ?? (() => new Date())
  const clock = options.clock ?? Date.now
  const getPayment = options.getPayment ?? getMercadoPagoPayment
  const batchSize = options.batchSize ?? PAYMENT_REVERSAL_BATCH_SIZE
  const maxPayments = options.maxPayments ?? PAYMENT_REVERSAL_MAX_PER_RUN
  const timeBudgetMs = options.timeBudgetMs ?? PAYMENT_REVERSAL_TIME_BUDGET_MS
  const startedAt = clock()
  const report: PaymentReversalReconciliationReport = {
    status: "complete", examined: 0, reversalsRecorded: 0, incidentsRecorded: 0, invalidEvidence: 0,
    unverifiable: 0, notQueryable: 0, errors: 0,
  }
  let queueDrained = false

  while (report.examined < maxPayments && clock() - startedAt < timeBudgetMs) {
    const limit = Math.min(batchSize, maxPayments - report.examined)
    const { data, error } = await admin.rpc("claim_mercadopago_payment_reversal_reconciliation", {
      p_limit: limit,
      p_lease_seconds: PAYMENT_REVERSAL_LEASE_SECONDS,
    })
    if (error) {
      console.error("MERCADOPAGO_PAYMENT_REVERSAL_RECONCILIATION_CLAIM_FAILED", { code: error.code })
      return { ...report, status: "failed" }
    }
    const rows = (Array.isArray(data) ? data : []) as ClaimedRow[]
    for (const row of rows) {
      await reconcilePayment(admin, row, { now, getPayment, auditRefunds: options.auditRefunds }, report)
      report.examined += 1
    }
    if (rows.length < limit) {
      queueDrained = true
      break
    }
  }

  if (report.errors > 0 || report.unverifiable > 0 || report.notQueryable > 0) report.status = "degraded"
  else if (!queueDrained) report.status = "partial"
  return report
}
