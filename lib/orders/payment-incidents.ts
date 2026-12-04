/**
 * Incidentes de pago auditados (reintegro hecho fuera de BEYONIX, contracargo
 * o pago aprobado que BEYONIX todavía no confirmó). El evento original nunca
 * se modifica ni se borra: su resolución vive aparte
 * (order_audit_incident_resolutions). Un incidente resuelto sigue en el
 * historial pero deja de ser una alerta activa.
 */

/**
 * Pago aprobado en Mercado Pago sobre un pedido que sigue pendiente después
 * del vencimiento de su checkout (lo detecta el cron de vencimiento, ver
 * lib/mercadopago/unconfirmed-payment-alert.ts). Es sólo una alerta: nunca
 * confirma, cancela ni reintegra nada.
 */
export const MP_APPROVED_PAYMENT_UNCONFIRMED_ACTION = "mp_approved_payment_unconfirmed"

export const PAYMENT_INCIDENT_ACTIONS = [
  "mp_external_refund_detected",
  "mp_chargeback_detected",
  MP_APPROVED_PAYMENT_UNCONFIRMED_ACTION,
] as const
export type PaymentIncidentAction = (typeof PAYMENT_INCIDENT_ACTIONS)[number]

export const PAYMENT_INCIDENT_RESOLUTIONS = ["false_positive", "resolved"] as const
export type PaymentIncidentResolution = (typeof PAYMENT_INCIDENT_RESOLUTIONS)[number]

export interface PaymentIncidentAuditEvent {
  id?: number | string | null
  action: string
  created_at?: string | null
  metadata?: Record<string, unknown> | null
  audit_resolution?: {
    resolution: string
    note?: string | null
    resolved_at?: string | null
    resolved_by_email?: string | null
  } | null
}

/** Lo mínimo del pedido para saber si un pago alertado ya quedó confirmado. */
export interface PaymentIncidentOrderState {
  payment_id?: string | number | null
  payment_confirmed_at?: string | null
}

export const PAYMENT_INCIDENT_LABELS: Record<PaymentIncidentAction, string> = {
  mp_external_refund_detected: "Reintegro externo detectado en Mercado Pago",
  mp_chargeback_detected: "Contracargo detectado en Mercado Pago",
  mp_approved_payment_unconfirmed: "Pago aprobado pendiente de confirmación",
}

export const PAYMENT_INCIDENT_RESOLUTION_LABELS: Record<PaymentIncidentResolution, string> = {
  false_positive: "Falso positivo",
  resolved: "Resuelto",
}

export const UNCONFIRMED_PAYMENT_ALERT_MESSAGE =
  "Mercado Pago informa que el pago de este pedido fue aprobado, pero BEYONIX todavía no registró su confirmación. Revisá el estado del pago antes de realizar otras operaciones."

export const UNCONFIRMED_PAYMENT_MISMATCH_MESSAGE =
  "Mercado Pago informa un pago aprobado con un importe o una moneda que no coinciden con este pedido. No es un pago válido del pedido: revisalo en Mercado Pago antes de realizar otras operaciones."

export function isPaymentIncidentAction(action: string): action is PaymentIncidentAction {
  return (PAYMENT_INCIDENT_ACTIONS as readonly string[]).includes(action)
}

export function isUnconfirmedPaymentIncident(event: Pick<PaymentIncidentAuditEvent, "action">) {
  return event.action === MP_APPROVED_PAYMENT_UNCONFIRMED_ACTION
}

/**
 * La alerta de pago sin confirmar lleva datos financieros del pago (id,
 * importe, medio): sólo Admin y Super Admin, igual que la RLS de
 * order_audit_events. El operador conserva el resto del historial.
 */
export function canViewUnconfirmedPaymentIncidents(role: string | null | undefined) {
  return role === "admin" || role === "super_admin"
}

/**
 * Quita del historial la alerta de pago sin confirmar y el evento que registra
 * su resolución (lleva la nota del Admin) para quien no puede verlos. Es el
 * filtro de la API: el panel oculto no alcanza.
 */
export function filterAuditEventsForRole<T extends Pick<PaymentIncidentAuditEvent, "action" | "metadata">>(
  events: T[],
  role: string | null | undefined,
) {
  if (canViewUnconfirmedPaymentIncidents(role)) return events
  return events.filter(
    (event) =>
      !isUnconfirmedPaymentIncident(event) &&
      !(event.action === "audit_incident_resolved" && event.metadata?.incidentAction === MP_APPROVED_PAYMENT_UNCONFIRMED_ACTION),
  )
}

/** Acciones de incidente que puede recibir cada rol (consulta de la campana). */
export function getPaymentIncidentActionsForRole(role: string | null | undefined): PaymentIncidentAction[] {
  return canViewUnconfirmedPaymentIncidents(role)
    ? [...PAYMENT_INCIDENT_ACTIONS]
    : PAYMENT_INCIDENT_ACTIONS.filter((action) => action !== MP_APPROVED_PAYMENT_UNCONFIRMED_ACTION)
}

/** El pago alertado no coincidía en importe o moneda con el pedido. */
export function isUnconfirmedPaymentMismatch(event: Pick<PaymentIncidentAuditEvent, "action" | "metadata">) {
  return isUnconfirmedPaymentIncident(event) && event.metadata?.paymentMatch !== "valid"
}

/**
 * La alerta de pago sin confirmar se cierra sola cuando el pedido quedó
 * confirmado con ESE mismo pago (el webhook llegó o se reprocesó). Si el
 * pedido se confirmó con otro pago, el alertado sigue sin explicación y la
 * alerta sigue abierta. No escribe nada: se deriva del pedido. Misma regla
 * que public.open_unconfirmed_payment_incidents (campana y archivo).
 */
export function isUnconfirmedPaymentIncidentSettled(
  event: Pick<PaymentIncidentAuditEvent, "action" | "metadata">,
  order: PaymentIncidentOrderState | null | undefined,
) {
  if (!isUnconfirmedPaymentIncident(event) || !order) return false
  const alertedPaymentId = event.metadata?.paymentId
  return (
    typeof alertedPaymentId === "string" &&
    alertedPaymentId.length > 0 &&
    String(order.payment_id ?? "") === alertedPaymentId &&
    typeof order.payment_confirmed_at === "string" &&
    order.payment_confirmed_at.length > 0
  )
}

export function getPaymentIncidents<T extends PaymentIncidentAuditEvent>(events: T[] | null | undefined) {
  return (events ?? []).filter((event) => isPaymentIncidentAction(event.action) && event.id != null)
}

/**
 * Incidentes que siguen siendo alerta: sin resolución registrada y, para un
 * pago sin confirmar, mientras el pedido no lo haya confirmado.
 */
export function getOpenPaymentIncidents<T extends PaymentIncidentAuditEvent>(
  events: T[] | null | undefined,
  order?: PaymentIncidentOrderState | null,
) {
  return getPaymentIncidents(events).filter(
    (event) => !event.audit_resolution && !isUnconfirmedPaymentIncidentSettled(event, order),
  )
}
