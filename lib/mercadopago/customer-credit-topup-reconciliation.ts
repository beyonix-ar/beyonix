import type { createAdminClient } from "../supabase/admin.ts"
import {
  classifyMercadoPagoOrderPaymentsForCancellation,
  creditApprovedCustomerCreditTopupPayment,
  findMercadoPagoPaymentsForTopup,
  isMercadoPagoOrderWithinPaymentSearchHorizon,
  MERCADOPAGO_PAYMENT_SEARCH_HORIZON_SAFETY_DAYS,
  MERCADOPAGO_TERMINAL_UNPAID_STATUSES,
  recordCustomerCreditTopupIncident,
  type MercadoPagoOrderPaymentSearch,
  type MercadoPagoPayment,
} from "./customer-credit-topups.ts"

// Conciliación periódica de cargas de saldo de Mercado Pago (cron
// /api/cron/expire-mercadopago-orders). Reemplaza al vencimiento ciego: una
// carga sólo se cancela con una búsqueda completa y válida sin pagos aprobados
// ni en curso, y toda carga no terminal (pendiente, cancelada, rechazada o
// acreditada) se sigue verificando hasta quedar conciliada. Así se recupera un
// pago aprobado aunque el webhook nunca llegue o la carga ya esté cancelada, y
// un segundo pago aprobado queda registrado como incidencia durable. Nunca
// reintegra dinero.

type AdminClient = ReturnType<typeof createAdminClient>

/** Mismo umbral que el vencimiento anterior (la preferencia vencía a los 30 minutos). */
export const TOPUP_CHECKOUT_EXPIRATION_MS = 45 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000

/**
 * Período en el que un pago de la carga todavía puede aprobarse. La
 * preferencia de carga vencía a los 30 minutos (`expiration_date_to`), pero no
 * fijaba `date_of_expiration`: un pago en efectivo (Rapipago/Pago Fácil)
 * generado dentro de esos 30 minutos puede acreditarse hasta su vencimiento,
 * que Mercado Pago admite entre 1 y 30 días desde la creación de la
 * preferencia. Se suman 3 días, el margen mínimo que Mercado Pago recomienda
 * por el plazo de acreditación (horas hábiles) de esos medios, que además
 * cubre un fin de semana largo. Mientras dura, una búsqueda vacía nunca
 * concilia: la carga se reverifica con el backoff normal.
 */
export const TOPUP_PAYMENT_APPROVAL_WINDOW_MS = 30 * 60 * 1000 + 30 * DAY_MS + 3 * DAY_MS
/**
 * Conciliación residual: pasada la ventana de aprobación, la carga se sigue
 * verificando cada 7 días mientras /v1/payments/search pueda ver sus pagos
 * (horizonte de 12 meses menos MERCADOPAGO_PAYMENT_SEARCH_HORIZON_SAFETY_DAYS).
 * Usar el mismo margen garantiza una última verificación dentro del
 * horizonte; recién ahí se cierra. Un aprobado tardío (indexación demorada,
 * webhook perdido) se recupera con una demora máxima de una semana.
 */
export const TOPUP_RESIDUAL_RECONCILIATION_INTERVAL_MS = MERCADOPAGO_PAYMENT_SEARCH_HORIZON_SAFETY_DAYS * DAY_MS
/** Sin conciliar después de esto: alerta visible para Admin. */
export const TOPUP_VERIFICATION_ALERT_MS = 72 * 60 * 60 * 1000
export const TOPUP_RECONCILIATION_BATCH_SIZE = 20
export const TOPUP_RECONCILIATION_MAX_PER_RUN = 60
export const TOPUP_RECONCILIATION_TIME_BUDGET_MS = 30_000
export const TOPUP_RECONCILIATION_LEASE_SECONDS = 600
const RETRY_AFTER_ERROR_SECONDS = 900
const MAX_BACKOFF_SECONDS = 6 * 60 * 60

export interface ClaimedCustomerCreditTopup {
  id: string
  user_id: string
  status: string
  external_reference: string
  mercadopago_payment_id: string | null
  created_at: string
  attempts: number
}

export type CustomerCreditTopupReconciliationStatus = "complete" | "partial" | "degraded" | "failed"

export interface CustomerCreditTopupReconciliationReport {
  status: CustomerCreditTopupReconciliationStatus
  examined: number
  credited: number
  expired: number
  reconciled: number
  protectedTopups: number
  incompletePaymentSearches: number
  unverifiableTopups: number
  incidentsRecorded: number
  errors: number
}

export interface CustomerCreditTopupReconciliationOptions {
  now?: () => Date
  clock?: () => number
  searchPayments?: (
    topup: { external_reference: string; created_at: string | null },
    now: Date,
  ) => Promise<MercadoPagoOrderPaymentSearch>
  batchSize?: number
  maxTopups?: number
  timeBudgetMs?: number
}

/** Backoff por intentos: 15 min, 30 min, 1 h ... hasta 6 h. */
export function getTopupReconciliationRetrySeconds(attempts: number) {
  const exponent = Math.max(0, Math.min(attempts - 1, 10))
  return Math.min(RETRY_AFTER_ERROR_SECONDS * 2 ** exponent, MAX_BACKOFF_SECONDS)
}

interface TopupOutcome {
  credited: number
  expired: boolean
  reconciled: boolean
  protectedTopup: boolean
  incompleteSearch: boolean
  unverifiable: boolean
  incidentsRecorded: number
  error: boolean
}

function paymentCreatedAt(payment: MercadoPagoPayment) {
  const value = Date.parse(payment.date_created ?? "")
  return Number.isFinite(value) ? value : 0
}

async function reconcileTopup(
  admin: AdminClient,
  topup: ClaimedCustomerCreditTopup,
  options: Required<Pick<CustomerCreditTopupReconciliationOptions, "now" | "searchPayments">>,
): Promise<TopupOutcome> {
  const outcome: TopupOutcome = {
    credited: 0, expired: false, reconciled: false, protectedTopup: false,
    incompleteSearch: false, unverifiable: false, incidentsRecorded: 0, error: false,
  }
  const now = options.now()
  const createdAt = Date.parse(topup.created_at)
  const age = Number.isFinite(createdAt) ? now.getTime() - createdAt : 0
  let result = "error"

  let search: MercadoPagoOrderPaymentSearch | null = null
  let verified = false
  let residual = false
  try {
    search = await options.searchPayments(topup, now)
  } catch {
    outcome.error = true
  }

  let status = topup.status
  let creditedPaymentId = topup.mercadopago_payment_id
  if (search) {
    // Del más viejo al más nuevo: el primer aprobado válido acredita; cualquier
    // otro aprobado queda como incidencia (TOPUP_ALREADY_CREDITED_BY_DIFFERENT_PAYMENT).
    const approved = search.payments
      .filter((payment) => payment.status === "approved")
      .sort((left, right) => paymentCreatedAt(left) - paymentCreatedAt(right))
    for (const payment of approved) {
      try {
        const credit = await creditApprovedCustomerCreditTopupPayment(
          admin,
          { id: topup.id, user_id: topup.user_id, status, mercadopago_payment_id: creditedPaymentId },
          payment,
        )
        if (credit.kind === "credited") {
          outcome.credited += 1
          status = "acreditado"
          creditedPaymentId = String(payment.id)
        } else if (credit.kind === "incident" && credit.recorded === "recorded") {
          outcome.incidentsRecorded += 1
        }
      } catch {
        outcome.error = true
      }
    }

    const evidence = classifyMercadoPagoOrderPaymentsForCancellation(search)
    const unresolvedPayment = search.payments.some(
      (payment) => payment.status !== "approved" && !MERCADOPAGO_TERMINAL_UNPAID_STATUSES.has(payment.status),
    )
    outcome.protectedTopup = unresolvedPayment || !search.complete
    if (!search.complete) {
      if (search.reason === "outside_search_horizon") outcome.unverifiable = true
      else outcome.incompleteSearch = true
    }

    if (
      !outcome.error &&
      status === "pendiente_pago" &&
      evidence.kind === "cancellable" &&
      age >= TOPUP_CHECKOUT_EXPIRATION_MS
    ) {
      const { data, error } = await admin.rpc("expire_customer_credit_topup_checkout", { p_topup_id: topup.id })
      if (error) outcome.error = true
      else if (data === true) {
        outcome.expired = true
        status = "cancelado"
      }
    }

    // Verificada en esta pasada: búsqueda completa, sin dinero en curso y con
    // estado final. No cierra la conciliación por sí sola (ver ventanas arriba).
    verified =
      !outcome.error &&
      search.complete &&
      !unresolvedPayment &&
      status !== "pendiente_pago"
    residual = verified && age >= TOPUP_PAYMENT_APPROVAL_WINDOW_MS
    // Se cierra sólo en la última verificación posible dentro del horizonte
    // de búsqueda: la siguiente ya no podría ver los pagos de la carga.
    outcome.reconciled =
      residual &&
      !isMercadoPagoOrderWithinPaymentSearchHorizon(
        topup,
        new Date(now.getTime() + TOPUP_RESIDUAL_RECONCILIATION_INTERVAL_MS),
      )

    result = outcome.error
      ? "error"
      : outcome.reconciled
        ? `reconciled:${status}`
        : !search.complete
          ? `incomplete:${search.reason}`
          : unresolvedPayment
            ? "protected:payment_in_process"
            : residual
              ? `residual:${status}`
              : `waiting:${status}`
  }

  // Alerta sólo si la situación financiera NO pudo verificarse en esta pasada.
  if (!verified && (outcome.unverifiable || age >= TOPUP_VERIFICATION_ALERT_MS)) {
    try {
      const recorded = await recordCustomerCreditTopupIncident(admin, topup.id, "verification_pending", null, {
        lastResult: result,
        status,
      })
      if (recorded === "recorded") outcome.incidentsRecorded += 1
    } catch {
      outcome.error = true
    }
  }

  const { error: finishError } = await admin.rpc("finish_customer_credit_topup_reconciliation", {
    p_topup_id: topup.id,
    p_result: result,
    p_reconciled: outcome.reconciled,
    p_retry_seconds: outcome.error
      ? RETRY_AFTER_ERROR_SECONDS
      : residual
        ? TOPUP_RESIDUAL_RECONCILIATION_INTERVAL_MS / 1000
        : getTopupReconciliationRetrySeconds(topup.attempts),
    // Verificada: cierra la alerta de verificación pendiente aunque la
    // conciliación siga abierta (ver 20261202160000).
    p_verified: verified,
  })
  // Sin guardar el resultado, el lease vence y la carga se reintenta: nunca se pierde.
  if (finishError) {
    outcome.error = true
    outcome.reconciled = false
  }
  return outcome
}

/**
 * Una corrida acotada (tope de cargas y de tiempo). El progreso vive en cada
 * carga (próximo intento + lease), así que la siguiente corrida retoma las
 * pendientes sin abandonar las antiguas ni repetir las recién verificadas.
 */
export async function runCustomerCreditTopupReconciliation(
  admin: AdminClient,
  options: CustomerCreditTopupReconciliationOptions = {},
): Promise<CustomerCreditTopupReconciliationReport> {
  const now = options.now ?? (() => new Date())
  const clock = options.clock ?? Date.now
  const searchPayments = options.searchPayments ?? findMercadoPagoPaymentsForTopup
  const batchSize = options.batchSize ?? TOPUP_RECONCILIATION_BATCH_SIZE
  const maxTopups = options.maxTopups ?? TOPUP_RECONCILIATION_MAX_PER_RUN
  const timeBudgetMs = options.timeBudgetMs ?? TOPUP_RECONCILIATION_TIME_BUDGET_MS
  const startedAt = clock()
  const report: CustomerCreditTopupReconciliationReport = {
    status: "complete", examined: 0, credited: 0, expired: 0, reconciled: 0, protectedTopups: 0,
    incompletePaymentSearches: 0, unverifiableTopups: 0, incidentsRecorded: 0, errors: 0,
  }
  let queueDrained = false

  while (report.examined < maxTopups && clock() - startedAt < timeBudgetMs) {
    const limit = Math.min(batchSize, maxTopups - report.examined)
    const { data, error } = await admin.rpc("claim_customer_credit_topup_reconciliation", {
      p_limit: limit,
      p_lease_seconds: TOPUP_RECONCILIATION_LEASE_SECONDS,
      p_min_age_seconds: Math.floor(TOPUP_CHECKOUT_EXPIRATION_MS / 1000),
    })
    if (error) {
      console.error("CUSTOMER_CREDIT_TOPUP_RECONCILIATION_CLAIM_FAILED", { code: error.code })
      return { ...report, status: "failed" }
    }
    const topups = (Array.isArray(data) ? data : []) as ClaimedCustomerCreditTopup[]
    for (const topup of topups) {
      const outcome = await reconcileTopup(admin, topup, { now, searchPayments })
      report.examined += 1
      report.credited += outcome.credited
      if (outcome.expired) report.expired += 1
      if (outcome.reconciled) report.reconciled += 1
      if (outcome.protectedTopup) report.protectedTopups += 1
      if (outcome.incompleteSearch) report.incompletePaymentSearches += 1
      if (outcome.unverifiable) report.unverifiableTopups += 1
      report.incidentsRecorded += outcome.incidentsRecorded
      if (outcome.error) report.errors += 1
    }
    if (topups.length < limit) {
      queueDrained = true
      break
    }
  }

  if (report.errors > 0 || report.incompletePaymentSearches > 0) report.status = "degraded"
  else if (!queueDrained) report.status = "partial"
  if (report.errors > 0) {
    console.error("CUSTOMER_CREDIT_TOPUP_RECONCILIATION_ERRORS", { errors: report.errors, examined: report.examined })
  }
  return report
}
