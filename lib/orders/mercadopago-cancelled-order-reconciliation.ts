import type { createAdminClient } from "../supabase/admin.ts"
import {
  findMercadoPagoPaymentsForOrder,
  isMercadoPagoOrderWithinPaymentSearchHorizon,
  MERCADOPAGO_PAYMENT_SEARCH_HORIZON_SAFETY_DAYS,
  MERCADOPAGO_TERMINAL_UNPAID_STATUSES,
  type MercadoPagoOrderPaymentSearch,
} from "../mercadopago/customer-credit-topups.ts"
import {
  recordApprovedPaymentWithoutConfirmation,
  type UnconfirmedPaymentOrder,
} from "../mercadopago/unconfirmed-payment-alert.ts"

// Conciliación periódica (cron /api/cron/expire-mercadopago-orders) de pedidos
// de Mercado Pago cancelados sin pago confirmado, con la misma política
// temporal y residual que las cargas de saldo
// (lib/mercadopago/customer-credit-topup-reconciliation.ts). Detecta una
// aprobación tardía aunque el webhook nunca llegue y la registra con la alerta
// durable existente ("pago aprobado pendiente de confirmación"): visible en
// Incidentes de pago, idempotente por pedido y pago. Nunca reactiva el pedido
// ni reintegra dinero.
//
// Ciclo de un pedido (ver 20261203120000):
// 1. Ventana de aprobación: verificación con backoff (15 min ... 6 h).
// 2. Residual: pasada la ventana, una verificación cada 7 días mientras
//    /v1/payments/search pueda ver los pagos del pedido.
// 3. Cierre: sólo en la última verificación completa posible dentro de ese
//    horizonte. Un pedido que ya está fuera del horizonte sin haberse
//    conciliado queda como alerta permanente para revisión manual.
// Sin verificación concluyente (excepción del proveedor, búsqueda incompleta,
// error al registrar la alerta, pago en curso pasada la ventana) después del
// umbral de alerta, el pedido queda marcado 'unverifiable' (campana de Admin)
// y se sigue reintentando; la marca se resuelve sola con la siguiente
// verificación completa.

type AdminClient = ReturnType<typeof createAdminClient>

const DAY_MS = 24 * 60 * 60 * 1000
/**
 * Margen de acreditación sumado al vencimiento del cobro: mismo criterio que
 * las cargas de saldo (3 días, mínimo que Mercado Pago recomienda para medios
 * en efectivo; además cubre un fin de semana largo).
 */
export const CANCELLED_ORDER_PAYMENT_ACCREDITATION_MARGIN_MS = 3 * DAY_MS
/**
 * Vigencia del cobro cuando el pedido no guarda el vencimiento de su
 * preferencia: un pago en efectivo puede acreditarse hasta 30 días después.
 * Con vencimiento guardado rige ese (`date_of_expiration` de la preferencia).
 * Las preferencias de agosto/septiembre de 2026 guardaban el vencimiento sin
 * enviar `date_of_expiration`: para ellas la etapa residual (semanal, hasta
 * el final del horizonte de búsqueda) sigue detectando un aprobado tardío.
 */
export const CANCELLED_ORDER_UNKNOWN_PREFERENCE_VALIDITY_MS = 30 * DAY_MS
/** Igual que las cargas: el margen del horizonte garantiza una última verificación dentro de él. */
export const CANCELLED_ORDER_RESIDUAL_RECONCILIATION_INTERVAL_MS = MERCADOPAGO_PAYMENT_SEARCH_HORIZON_SAFETY_DAYS * DAY_MS
/** Sin verificación concluyente pasado esto desde la cancelación: alerta visible (mismo umbral que las cargas). */
export const CANCELLED_ORDER_VERIFICATION_ALERT_MS = 72 * 60 * 60 * 1000
export const CANCELLED_ORDER_RECONCILIATION_BATCH_SIZE = 20
export const CANCELLED_ORDER_RECONCILIATION_MAX_PER_RUN = 60
export const CANCELLED_ORDER_RECONCILIATION_TIME_BUDGET_MS = 30_000
export const CANCELLED_ORDER_RECONCILIATION_LEASE_SECONDS = 600
const RETRY_AFTER_ERROR_SECONDS = 900
const MAX_BACKOFF_SECONDS = 6 * 60 * 60

export type CancelledOrderForReconciliation = UnconfirmedPaymentOrder & {
  cancelled_at?: string | null
  mercadopago_preference_expires_at?: string | null
}

export type CancelledOrderReconciliationStatus = "complete" | "partial" | "degraded" | "failed"

export interface CancelledOrderReconciliationReport {
  status: CancelledOrderReconciliationStatus
  examined: number
  approvedPaymentAlerts: number
  reconciled: number
  unverifiable: number
  protectedOrders: number
  incompletePaymentSearches: number
  errors: number
}

export interface CancelledOrderReconciliationOptions {
  now?: () => Date
  clock?: () => number
  searchPayments?: (order: CancelledOrderForReconciliation, now: Date) => Promise<MercadoPagoOrderPaymentSearch>
  batchSize?: number
  maxOrders?: number
  timeBudgetMs?: number
}

export function getCancelledOrderReconciliationRetrySeconds(attempts: number) {
  const exponent = Math.max(0, Math.min(attempts - 1, 10))
  return Math.min(RETRY_AFTER_ERROR_SECONDS * 2 ** exponent, MAX_BACKOFF_SECONDS)
}

function time(value: string | null | undefined) {
  const parsed = Date.parse(value ?? "")
  return Number.isFinite(parsed) ? parsed : null
}

/** Último momento en que un pago del pedido todavía puede aprobarse (con margen de acreditación). */
export function getCancelledOrderPaymentApprovalWindowEnd(order: CancelledOrderForReconciliation, now: Date) {
  const cancelledAt = time(order.cancelled_at) ?? time(order.created_at) ?? now.getTime()
  const paymentDeadline = time(order.mercadopago_preference_expires_at)
    ?? (time(order.created_at) ?? cancelledAt) + CANCELLED_ORDER_UNKNOWN_PREFERENCE_VALIDITY_MS
  return Math.max(cancelledAt, paymentDeadline) + CANCELLED_ORDER_PAYMENT_ACCREDITATION_MARGIN_MS
}

type Outcome = "reconciled" | "retry" | "unverifiable" | "unverifiable_final"

async function reconcileOrder(
  admin: AdminClient,
  order: CancelledOrderForReconciliation,
  attempts: number,
  options: Required<Pick<CancelledOrderReconciliationOptions, "now" | "searchPayments">>,
  report: CancelledOrderReconciliationReport,
) {
  const now = options.now()
  const nowMs = now.getTime()
  const cancelledAt = time(order.cancelled_at) ?? time(order.created_at) ?? nowMs
  const approvalWindowEnd = getCancelledOrderPaymentApprovalWindowEnd(order, now)
  let error = false
  let verified = false
  let residual = false
  let outsideHorizon = false
  let onlyPaymentInProcess = false
  let result = "error"

  let search: MercadoPagoOrderPaymentSearch | null = null
  try {
    search = await options.searchPayments(order, now)
  } catch {
    error = true
  }

  if (search) {
    for (const payment of search.payments.filter((item) => item.status === "approved")) {
      try {
        const status = await recordApprovedPaymentWithoutConfirmation(admin, order, payment, {
          reason: "order_cancelled_before_confirmation",
          detectedBy: "mercadopago_cancelled_order_reconciliation",
          now,
        })
        if (status === "recorded") report.approvedPaymentAlerts += 1
      } catch {
        error = true
      }
    }
    const unresolved = search.payments.some(
      (payment) => payment.status !== "approved" && !MERCADOPAGO_TERMINAL_UNPAID_STATUSES.has(payment.status),
    )
    outsideHorizon = !search.complete && search.reason === "outside_search_horizon"
    if (unresolved || !search.complete) report.protectedOrders += 1
    if (!search.complete && !outsideHorizon) report.incompletePaymentSearches += 1

    verified = !error && search.complete && !unresolved
    residual = verified && nowMs >= approvalWindowEnd
    onlyPaymentInProcess = !error && search.complete && unresolved
    result = error
      ? "error"
      : !search.complete
        ? `incomplete:${search.reason}`
        : unresolved
          ? "protected:payment_in_process"
          : residual
            ? "residual"
            : "waiting:payment_window"
  }

  // Cierre sólo en la última verificación posible dentro del horizonte de
  // búsqueda: la siguiente residual ya no podría ver los pagos del pedido.
  const closes = residual && !isMercadoPagoOrderWithinPaymentSearchHorizon(
    order,
    new Date(nowMs + CANCELLED_ORDER_RESIDUAL_RECONCILIATION_INTERVAL_MS),
  )
  // Un pago en curso es normal dentro de la ventana de aprobación; cualquier
  // otra falta de verificación alerta pasado el umbral desde la cancelación.
  const alertAt = onlyPaymentInProcess ? approvalWindowEnd : cancelledAt + CANCELLED_ORDER_VERIFICATION_ALERT_MS
  let outcome: Outcome = "retry"
  if (outsideHorizon && !error) outcome = "unverifiable_final"
  else if (closes) outcome = "reconciled"
  else if (!verified && (outsideHorizon || nowMs >= alertAt)) outcome = "unverifiable"
  if (outcome === "reconciled") result = "reconciled"
  else if (outcome !== "retry") result = `unverifiable:${result}`

  const { error: finishError } = await admin.rpc("finish_mercadopago_cancelled_order_reconciliation", {
    p_order_id: order.id,
    p_result: result,
    p_outcome: outcome,
    p_retry_seconds: error
      ? RETRY_AFTER_ERROR_SECONDS
      : residual
        ? CANCELLED_ORDER_RESIDUAL_RECONCILIATION_INTERVAL_MS / 1000
        : getCancelledOrderReconciliationRetrySeconds(attempts),
    // Verificada: resuelve una alerta anterior aunque la conciliación siga abierta.
    p_verified: verified,
  })
  // Sin guardar el resultado, el lease vence y el pedido se reintenta.
  if (finishError) error = true
  if (error) report.errors += 1
  if (!finishError) {
    if (outcome === "reconciled") report.reconciled += 1
    else if (outcome === "unverifiable" || outcome === "unverifiable_final") report.unverifiable += 1
  }
}

/** Corrida acotada; el progreso vive en mercadopago_cancelled_order_reconciliation. */
export async function runCancelledMercadoPagoOrderReconciliation(
  admin: AdminClient,
  options: CancelledOrderReconciliationOptions = {},
): Promise<CancelledOrderReconciliationReport> {
  const now = options.now ?? (() => new Date())
  const clock = options.clock ?? Date.now
  const searchPayments = options.searchPayments ?? findMercadoPagoPaymentsForOrder
  const batchSize = options.batchSize ?? CANCELLED_ORDER_RECONCILIATION_BATCH_SIZE
  const maxOrders = options.maxOrders ?? CANCELLED_ORDER_RECONCILIATION_MAX_PER_RUN
  const timeBudgetMs = options.timeBudgetMs ?? CANCELLED_ORDER_RECONCILIATION_TIME_BUDGET_MS
  const startedAt = clock()
  const report: CancelledOrderReconciliationReport = {
    status: "complete", examined: 0, approvedPaymentAlerts: 0, reconciled: 0, unverifiable: 0,
    protectedOrders: 0, incompletePaymentSearches: 0, errors: 0,
  }
  let queueDrained = false

  while (report.examined < maxOrders && clock() - startedAt < timeBudgetMs) {
    const limit = Math.min(batchSize, maxOrders - report.examined)
    const { data, error } = await admin.rpc("claim_mercadopago_cancelled_order_reconciliation", {
      p_limit: limit,
      p_lease_seconds: CANCELLED_ORDER_RECONCILIATION_LEASE_SECONDS,
    })
    if (error) {
      console.error("MERCADOPAGO_CANCELLED_ORDER_RECONCILIATION_CLAIM_FAILED", { code: error.code })
      return { ...report, status: "failed" }
    }
    const rows = (Array.isArray(data) ? data : []) as Array<{ order_row: CancelledOrderForReconciliation; attempts: number }>
    for (const row of rows) {
      await reconcileOrder(admin, row.order_row, row.attempts, { now, searchPayments }, report)
      report.examined += 1
    }
    if (rows.length < limit) {
      queueDrained = true
      break
    }
  }

  if (report.errors > 0 || report.incompletePaymentSearches > 0) report.status = "degraded"
  else if (!queueDrained) report.status = "partial"
  if (report.errors > 0) {
    console.error("MERCADOPAGO_CANCELLED_ORDER_RECONCILIATION_ERRORS", { errors: report.errors, examined: report.examined })
  }
  return report
}
