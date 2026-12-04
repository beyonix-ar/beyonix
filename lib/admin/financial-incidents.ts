import type { MercadoPagoPayment } from "../mercadopago/customer-credit-topups.ts"

/**
 * Gestión administrativa de incidencias financieras de Mercado Pago
 * (20261203140000). Dos niveles distintos:
 * - Revisión: constancia de quién miró el caso, cuándo y por qué. No cierra
 *   una obligación financiera.
 * - Resolución financiera: sólo para un pago cobrado y no acreditado, y sólo
 *   con evidencia verificable (movimiento de saldo real o estado del pago en
 *   Mercado Pago consultado por el servidor). Nunca acredita ni reintegra.
 */

export const FINANCIAL_INCIDENT_NOTE_MIN = 10
export const FINANCIAL_INCIDENT_NOTE_MAX = 1000

export type CreditTopupIncidentReason =
  | "additional_approved_payment"
  | "approved_payment_not_credited"
  | "verification_pending"

export const FINANCIAL_RESOLUTION_METHODS = [
  "credited_manually",
  "refunded_in_mercadopago",
  "test_payment_no_funds",
] as const
export type FinancialResolutionMethod = (typeof FINANCIAL_RESOLUTION_METHODS)[number]

export const CREDIT_TOPUP_INCIDENT_LABELS: Record<CreditTopupIncidentReason, string> = {
  additional_approved_payment: "Pago adicional sobre una carga ya acreditada",
  approved_payment_not_credited: "Pago aprobado que no pudo acreditarse",
  verification_pending: "Carga de saldo no verificable",
}

export const FINANCIAL_RESOLUTION_LABELS: Record<FinancialResolutionMethod, string> = {
  credited_manually: "Saldo acreditado manualmente",
  refunded_in_mercadopago: "Reintegrado en Mercado Pago",
  test_payment_no_funds: "Pago de prueba sin dinero real",
}

export const FINANCIAL_RESOLUTION_HINTS: Record<FinancialResolutionMethod, string> = {
  credited_manually:
    "Indicá el movimiento de crédito manual de este cliente (Clientes → saldo) por al menos el importe cobrado.",
  refunded_in_mercadopago:
    "BEYONIX consulta el pago en Mercado Pago y exige que figure reintegrado o contracargado en su totalidad.",
  test_payment_no_funds: "BEYONIX consulta el pago en Mercado Pago y exige que no sea un pago real.",
}

export function isCreditTopupIncidentReason(value: unknown): value is CreditTopupIncidentReason {
  return value === "additional_approved_payment" || value === "approved_payment_not_credited" || value === "verification_pending"
}

export function isFinancialResolutionMethod(value: unknown): value is FinancialResolutionMethod {
  return (FINANCIAL_RESOLUTION_METHODS as readonly unknown[]).includes(value)
}

/** Dinero cobrado por Mercado Pago que no se acreditó: obligación financiera. */
export function isFinancialObligation(reason: CreditTopupIncidentReason) {
  return reason !== "verification_pending"
}

export interface CreditTopupIncidentState {
  reason: CreditTopupIncidentReason
  reviewed_at?: string | null
  resolved_at?: string | null
  resolution?: string | null
}

export type FinancialIncidentStatus =
  | "pending"
  | "reviewed_obligation_open"
  | "reviewed"
  | "resolved_with_evidence"
  | "auto_reconciled"
  | "closed_legacy"

export function getCreditTopupIncidentStatus(incident: CreditTopupIncidentState): FinancialIncidentStatus {
  if (incident.resolved_at) {
    if (isFinancialResolutionMethod(incident.resolution)) return "resolved_with_evidence"
    if (incident.resolution === "auto_reconciled") return "auto_reconciled"
    return "closed_legacy"
  }
  if (!incident.reviewed_at) return "pending"
  return isFinancialObligation(incident.reason) ? "reviewed_obligation_open" : "reviewed"
}

export const FINANCIAL_INCIDENT_STATUS_LABELS: Record<FinancialIncidentStatus, string> = {
  pending: "Pendiente de revisión",
  reviewed_obligation_open: "Revisada · obligación financiera pendiente",
  reviewed: "Revisada",
  resolved_with_evidence: "Resuelta con evidencia",
  auto_reconciled: "Conciliada automáticamente",
  closed_legacy: "Cerrada (registro anterior)",
}

/** Sigue siendo alerta de la campana (misma regla que la consulta de la campana). */
export function isCreditTopupIncidentOpenAlert(incident: CreditTopupIncidentState) {
  const status = getCreditTopupIncidentStatus(incident)
  return status === "pending" || status === "reviewed_obligation_open"
}

export function normalizeFinancialIncidentNote(value: unknown) {
  if (typeof value !== "string") return null
  const note = value.trim()
  return note.length >= FINANCIAL_INCIDENT_NOTE_MIN && note.length <= FINANCIAL_INCIDENT_NOTE_MAX ? note : null
}

const ERRORS: Record<string, { status: number; message: string }> = {
  FINANCIAL_INCIDENT_FORBIDDEN: { status: 403, message: "No tenés permisos para gestionar incidencias financieras." },
  FINANCIAL_INCIDENT_NOTE_REQUIRED: { status: 400, message: `Explicá el motivo (al menos ${FINANCIAL_INCIDENT_NOTE_MIN} caracteres).` },
  FINANCIAL_INCIDENT_NOT_FOUND: { status: 404, message: "La incidencia ya no existe." },
  FINANCIAL_INCIDENT_NOT_PENDING: { status: 409, message: "El pedido ya no figura como no verificable." },
  FINANCIAL_INCIDENT_ALREADY_REVIEWED: { status: 409, message: "Otro administrador ya registró la revisión. Actualizá la vista." },
  FINANCIAL_INCIDENT_ALREADY_RESOLVED: { status: 409, message: "La incidencia ya fue resuelta. Actualizá la vista." },
  FINANCIAL_INCIDENT_NOT_AN_OBLIGATION: { status: 409, message: "Esta incidencia no es una obligación financiera: sólo admite revisión." },
  FINANCIAL_RESOLUTION_METHOD_INVALID: { status: 400, message: "Elegí cómo se resolvió la obligación." },
  FINANCIAL_EVIDENCE_REQUIRED: { status: 400, message: "Falta la evidencia que respalda la resolución." },
  FINANCIAL_EVIDENCE_AMOUNT_UNKNOWN: { status: 409, message: "No se conoce el importe cobrado: resolvé con la evidencia de Mercado Pago." },
  FINANCIAL_EVIDENCE_INVALID: { status: 409, message: "La evidencia no respalda la resolución de esta incidencia." },
  FINANCIAL_EVIDENCE_ALREADY_USED: { status: 409, message: "Ese movimiento ya respalda otra incidencia." },
  customer_credit_topup_payment_incidents_evidence_movement_key: { status: 409, message: "Ese movimiento ya respalda otra incidencia." },
  FINANCIAL_EVIDENCE_STALE: { status: 409, message: "La verificación en Mercado Pago venció. Probá de nuevo." },
}

/** Traduce el código de la base a un mensaje para el panel (nunca el error técnico). */
export function getFinancialIncidentError(message: string | null | undefined) {
  const known = Object.entries(ERRORS).find(([code]) => message?.includes(code))?.[1]
  return known ?? { status: 500, message: "No se pudo registrar la acción. Probá de nuevo." }
}

export type MercadoPagoEvidenceResult =
  | { ok: true; evidence: Record<string, unknown> }
  | { ok: false; message: string }

/**
 * Evidencia de Mercado Pago para cerrar una obligación: el pago consultado por
 * el servidor tiene que ser el de la incidencia y de esa carga, y figurar
 * reintegrado/contracargado en su totalidad o no ser un pago real. La base
 * vuelve a validar la evidencia (resolve_customer_credit_topup_incident).
 */
export function buildMercadoPagoResolutionEvidence(
  payment: MercadoPagoPayment,
  incident: { payment_id: string | null; topup_id: string },
  method: Exclude<FinancialResolutionMethod, "credited_manually">,
  now: Date = new Date(),
): MercadoPagoEvidenceResult {
  const externalReference = `credit-topup:${incident.topup_id}`
  if (!incident.payment_id || String(payment.id) !== incident.payment_id || payment.external_reference !== externalReference) {
    return { ok: false, message: "El pago de Mercado Pago no corresponde a esta carga." }
  }
  const transactionAmount = Number(payment.transaction_amount ?? 0)
  const refundedAmount = Number(payment.transaction_amount_refunded ?? 0)
  if (method === "refunded_in_mercadopago") {
    const fullyRefunded = payment.status === "refunded" || payment.status === "charged_back"
      || (transactionAmount > 0 && refundedAmount >= transactionAmount)
    if (!fullyRefunded) return { ok: false, message: "Mercado Pago no muestra el reintegro total de este pago." }
  } else if (payment.live_mode !== false) {
    return { ok: false, message: "Mercado Pago informa que este pago es real." }
  }
  return {
    ok: true,
    evidence: {
      source: "mercadopago_api",
      paymentId: String(payment.id),
      externalReference,
      status: payment.status,
      statusDetail: payment.status_detail ?? null,
      liveMode: payment.live_mode ?? null,
      transactionAmount: Number.isFinite(transactionAmount) ? transactionAmount : null,
      refundedAmount: Number.isFinite(refundedAmount) ? refundedAmount : null,
      currency: payment.currency_id ?? null,
      verifiedAt: now.toISOString(),
    },
  }
}
