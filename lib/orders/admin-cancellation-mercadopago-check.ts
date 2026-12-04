import type { createAdminClient } from "../supabase/admin.ts"
import {
  classifyMercadoPagoOrderPaymentsForCancellation,
  findMercadoPagoPaymentsForOrder,
  type MercadoPagoOrderPaymentSearch,
  type MercadoPagoOrderPaymentSearchIncompleteReason,
} from "../mercadopago/customer-credit-topups.ts"
import {
  recordApprovedPaymentWithoutConfirmation,
  type UnconfirmedPaymentOrder,
} from "../mercadopago/unconfirmed-payment-alert.ts"

// P1 n.º 6: antes de que Admin o Super Admin cancelen o rechacen un pedido de
// Mercado Pago SIN pago confirmado, se consulta Mercado Pago (búsqueda
// paginada y validada + horizonte, la misma que el cron). Sólo una búsqueda
// completa sin pagos aprobados ni en curso deja una constancia que la RPC de
// cancelación exige y consume dentro de su transacción
// (assert_mercadopago_order_cancellation_verified): ningún consumidor puede
// saltearse esta verificación.

type AdminClient = ReturnType<typeof createAdminClient>

const ORDER_COLUMNS =
  "id, created_at, estado, total, external_amount_due, financial_status, payment_method_id, payment_status, payment_id, paid_at, payment_confirmed_amount, payment_confirmed_at, mercadopago_reference, mercadopago_reference_assigned_at, mercadopago_checkout_fingerprint"

type CheckOrder = UnconfirmedPaymentOrder & {
  payment_method_id?: string | null
  payment_status?: string | null
  paid_at?: string | null
  payment_confirmed_amount?: number | null
}

export type AdminCancellationMercadoPagoCheck =
  | { kind: "not_required" }
  | { kind: "verified"; checkId: string }
  | { kind: "approved_payment"; alertsRecorded: number }
  | { kind: "payment_in_process" }
  | { kind: "unverified"; reason: MercadoPagoOrderPaymentSearchIncompleteReason | "provider_error" }

/** Misma regla que isOrderPaymentConfirmed / la RPC: con pago confirmado rigen las reglas de reintegro. */
function isPaymentConfirmedLocally(order: CheckOrder) {
  return Boolean(order.paid_at)
    || Number(order.payment_confirmed_amount ?? 0) > 0
    || ["confirmado", "approved", "confirmed"].includes(order.payment_status ?? "")
    || ["payment_confirmed", "refund_pending", "refunded"].includes(order.financial_status ?? "")
}

export async function verifyMercadoPagoBeforeAdminCancellation(
  admin: AdminClient,
  orderId: number,
  actorId: string,
  options: {
    now?: Date
    searchPayments?: (order: CheckOrder, now: Date) => Promise<MercadoPagoOrderPaymentSearch>
  } = {},
): Promise<AdminCancellationMercadoPagoCheck> {
  const { data, error } = await admin.from("ordenes").select(ORDER_COLUMNS).eq("id", orderId).maybeSingle()
  if (error) throw error
  const order = data as CheckOrder | null
  // Sin pedido, otro medio, ya cancelado o ya pagado: decide la RPC con sus reglas.
  if (!order || order.payment_method_id !== "mercadopago" || order.estado === "cancelado" || isPaymentConfirmedLocally(order)) {
    return { kind: "not_required" }
  }

  const now = options.now ?? new Date()
  let search: MercadoPagoOrderPaymentSearch
  try {
    search = await (options.searchPayments ?? findMercadoPagoPaymentsForOrder)(order, now)
  } catch {
    return { kind: "unverified", reason: "provider_error" }
  }
  const evidence = classifyMercadoPagoOrderPaymentsForCancellation(search)
  if (evidence.kind === "approved") {
    // Evidencia positiva: alerta durable (la misma del cron y del webhook).
    let alertsRecorded = 0
    for (const payment of evidence.approved) {
      const status = await recordApprovedPaymentWithoutConfirmation(admin, order, payment, {
        reason: "approved_payment_without_confirmation",
        detectedBy: "mercadopago_admin_cancellation",
        now,
      })
      if (status === "recorded") alertsRecorded += 1
    }
    return { kind: "approved_payment", alertsRecorded }
  }
  if (evidence.kind === "in_process") return { kind: "payment_in_process" }
  if (evidence.kind === "incomplete") return { kind: "unverified", reason: evidence.reason }

  const { data: checkId, error: checkError } = await admin.rpc("record_mercadopago_order_cancellation_check", {
    p_order_id: orderId,
    p_actor_id: actorId,
    p_evidence: {
      checkedAt: now.toISOString(),
      paymentIds: evidence.payments.map((payment) => String(payment.id)),
      paymentStatuses: evidence.payments.map((payment) => payment.status),
    },
  })
  if (checkError || typeof checkId !== "string") throw checkError ?? new Error("La verificación no quedó registrada.")
  return { kind: "verified", checkId }
}
