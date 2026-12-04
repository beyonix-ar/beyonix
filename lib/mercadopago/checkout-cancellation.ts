import "server-only"

import { safeErrorMetadata } from "../security/safe-error.ts"
import type { createAdminClient } from "../supabase/admin.ts"

type AdminClient = ReturnType<typeof createAdminClient>

export const CANCEL_MERCADOPAGO_CHECKOUT_RPC = "cancel_mercadopago_checkout_with_restitution"
export const RECOVER_MERCADOPAGO_CHECKOUT_RESTITUTIONS_RPC = "recover_mercadopago_checkout_restitutions"
export const MERCADOPAGO_RESTITUTION_RECOVERY_BATCH = 20

/**
 * Condiciones que el pedido debe seguir cumpliendo al cancelarse (las mismas
 * que antes iban en el UPDATE condicional de cada camino). Si otro proceso lo
 * cambió, la base no toca nada y devuelve `cancelled: false`.
 */
export type MercadoPagoCheckoutCancellation =
  | {
      kind: "expired"
      orderId: number
      cancelledAt: string
      /** Sólo se cancela si la preferencia venció antes de este instante. */
      preferenceExpiredBefore: string
      auditMetadata: Record<string, unknown>
    }
  | {
      kind: "superseded"
      orderId: number
      cancelledAt: string
      supersedablePaymentStatuses: readonly string[]
      /** Un claim de preferencia más nuevo que esto sigue vigente: no se cancela. */
      claimCutoff: string
      auditMetadata: Record<string, unknown>
    }

export interface MercadoPagoCheckoutCancellationResult {
  cancelled: boolean
  creditRestored: number
  creditMovementId: string | null
  /** Saldo retenido por la regla fiscal existente (Factura C + NC). */
  creditDeferred: boolean
  benefitRestored: boolean
}

const CANCELLATION_SETTINGS = {
  expired: {
    paymentStatus: "checkout_expired",
    auditAction: "mercadopago_checkout_auto_expired",
    creditDescription: "Reintegro de saldo por checkout de Mercado Pago vencido",
  },
  superseded: {
    paymentStatus: "checkout_superseded",
    auditAction: "mercadopago_checkout_superseded",
    creditDescription: "Reintegro de saldo: la compra se actualizó con nuevos precios o condiciones",
  },
} as const

function readCancellationRow(data: unknown): MercadoPagoCheckoutCancellationResult {
  const row: unknown = Array.isArray(data) ? data[0] : data
  if (!row || typeof row !== "object") throw new Error("Respuesta inválida al cancelar el checkout de Mercado Pago.")
  const { cancelled, credit_restored, credit_movement_id, credit_deferred, benefit_restored } = row as Record<string, unknown>
  const creditRestored = Number(credit_restored ?? 0)
  if (
    typeof cancelled !== "boolean" ||
    typeof credit_deferred !== "boolean" ||
    typeof benefit_restored !== "boolean" ||
    !Number.isFinite(creditRestored) ||
    (credit_movement_id !== null && credit_movement_id !== undefined && typeof credit_movement_id !== "string")
  ) {
    throw new Error("Respuesta inválida al cancelar el checkout de Mercado Pago.")
  }
  return {
    cancelled,
    creditRestored,
    creditMovementId: typeof credit_movement_id === "string" ? credit_movement_id : null,
    creditDeferred: credit_deferred,
    benefitRestored: benefit_restored,
  }
}

/**
 * Cancela el checkout y restituye saldo y beneficio en UNA transacción de la
 * base (cancel_mercadopago_checkout_with_restitution), con la auditoría
 * incluida. Si la restitución falla o no se puede verificar, nada se aplica:
 * el pedido sigue pendiente y el error se propaga (el llamador reintenta).
 */
export async function cancelMercadoPagoCheckoutWithRestitution(
  admin: AdminClient,
  cancellation: MercadoPagoCheckoutCancellation,
): Promise<MercadoPagoCheckoutCancellationResult> {
  const settings = CANCELLATION_SETTINGS[cancellation.kind]
  const { data, error } = await admin.rpc(CANCEL_MERCADOPAGO_CHECKOUT_RPC, {
    p_order_id: cancellation.orderId,
    p_payment_status: settings.paymentStatus,
    p_cancelled_at: cancellation.cancelledAt,
    p_credit_description: settings.creditDescription,
    p_audit_action: settings.auditAction,
    p_audit_metadata: cancellation.auditMetadata,
    p_preference_expired_before: cancellation.kind === "expired" ? cancellation.preferenceExpiredBefore : null,
    p_supersedable_payment_statuses:
      cancellation.kind === "superseded" ? [...cancellation.supersedablePaymentStatuses] : null,
    p_claim_cutoff: cancellation.kind === "superseded" ? cancellation.claimCutoff : null,
  } as never)
  if (error) throw new Error(error.message || "No se pudo cancelar el checkout de Mercado Pago.")
  return readCancellationRow(data)
}

export type MercadoPagoRestitutionRecovery =
  | { status: "ok"; recovered: number[]; failed: Array<{ orderId: number; errorCode: string }> }
  | { status: "unavailable" }

/**
 * Recupera saldo y beneficio de pedidos YA cancelados por vencimiento o
 * reemplazo de checkout que quedaron con la restitución pendiente (versiones
 * anteriores o un corte entre pasos). Idempotente; nunca lanza. Un pedido que
 * no se pudo recuperar sigue pendiente y vuelve a intentarse en la próxima
 * corrida.
 */
export async function recoverMercadoPagoCheckoutRestitutions(
  admin: AdminClient,
  limit = MERCADOPAGO_RESTITUTION_RECOVERY_BATCH,
): Promise<MercadoPagoRestitutionRecovery> {
  let data: unknown
  try {
    const result = await admin.rpc(RECOVER_MERCADOPAGO_CHECKOUT_RESTITUTIONS_RPC, { p_limit: limit } as never)
    if (result.error) throw result.error
    data = result.data
  } catch (error) {
    console.error("MERCADOPAGO_CHECKOUT_RESTITUTION_RECOVERY_FAILED", { error: safeErrorMetadata(error) })
    return { status: "unavailable" }
  }
  if (!Array.isArray(data)) {
    console.error("MERCADOPAGO_CHECKOUT_RESTITUTION_RECOVERY_INVALID_RESPONSE", { kind: typeof data })
    return { status: "unavailable" }
  }
  const recovered: number[] = []
  const failed: Array<{ orderId: number; errorCode: string }> = []
  for (const row of data as unknown[]) {
    const record = row && typeof row === "object" ? (row as Record<string, unknown>) : {}
    const orderId = Number(record.order_id)
    if (!Number.isSafeInteger(orderId) || orderId <= 0 || typeof record.recovered !== "boolean") {
      console.error("MERCADOPAGO_CHECKOUT_RESTITUTION_RECOVERY_INVALID_RESPONSE", { kind: "row" })
      return { status: "unavailable" }
    }
    if (record.recovered) recovered.push(orderId)
    else failed.push({ orderId, errorCode: typeof record.error_code === "string" ? record.error_code : "unknown" })
  }
  if (recovered.length > 0) console.warn("MERCADOPAGO_CHECKOUT_RESTITUTION_RECOVERED", { orderIds: recovered })
  if (failed.length > 0) console.error("MERCADOPAGO_CHECKOUT_RESTITUTION_PENDING", { failed })
  return { status: "ok", recovered, failed }
}
