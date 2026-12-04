/**
 * Lógica pura de notificaciones del admin: tipo/forma de una notificación,
 * construcción de las de cancelación/claim, y las reglas de dedupe/
 * prioridad que deciden cuál queda visible por pedido.
 *
 * Vive separada de lib/admin/admin-notifications.ts (que sí importa el
 * cliente de Supabase y hace fetch de datos) exclusivamente para poder
 * testear esta lógica con `node --test` sin necesitar resolución de alias
 * "@/" ni mocks de Supabase -- sólo importa módulos relativos, sin efectos
 * secundarios. admin-notifications.ts importa todo lo de acá y re-exporta
 * los tipos que ya consumían otros archivos del admin.
 */

import { ADMIN_ROUTES } from "./admin-routes.ts"
import { claimNeedsAdminAttention } from "../orders/claim-attention.ts"

export { claimNeedsAdminAttention }
import { isClaimVisibleForMode } from "../orders/claim-visibility.ts"
import {
  getOpenPaymentIncidents,
  isUnconfirmedPaymentIncident,
  isUnconfirmedPaymentMismatch,
} from "../orders/payment-incidents.ts"
import {
  getAdminPendingOrderActions,
  type AdminPendingActionsOrder,
  type AdminPendingOrderAction,
  type AdminPendingOrderActionKind,
} from "../orders/admin-pending-actions.ts"

export type AdminNotificationType =
  | "order"
  | "message"
  | "payment"
  | "invoice"
  | "shipping"
  | "cancellation"
  | "claim"
  | "mercadolibre_return"
  | "inventory"

export interface AdminNotification {
  id: string
  type: AdminNotificationType
  eventKey: string
  eventAt: string
  title: string
  body: string
  actionLabel?: string
  actionUrl: string
  orderId?: number
  isRead: boolean
  priority?: "attention"
  /**
   * action: requiere intervención humana y suma al contador rojo.
   * info: evento para leer (pedido nuevo, mensaje); nunca suma al contador.
   */
  kind?: "action" | "info"
  /**
   * true cuando una acción financiera de cancelación lleva pendiente más del
   * umbral esperado para su estado (ver STALE_THRESHOLD_MS_BY_STATE). Sólo
   * afecta el ORDEN en que se muestra (keepLatestNotificationByOrder empuja
   * lo vencido arriba, ver sortByEventDate) -- nunca dispara ninguna acción
   * ni mueve dinero por sí sola.
   */
  stale?: boolean
}

function getTime(value?: string | null) {
  if (!value) return 0
  const time = new Date(value).getTime()
  return Number.isFinite(time) ? time : 0
}

export function formatOrderId(orderId: number) {
  return `#BX-${1000 + orderId}`
}


export interface CancellationNotificationOrder extends AdminPendingActionsOrder {
  id: number
  created_at?: string | null
  cancelled_at?: string | null
  cancellation_requested_at?: string | null
  refund_pending_at?: string | null
  paid_at?: string | null
  invoice_created_at?: string | null
  usuario_id?: string | null
  cancellation_requested_by?: string | null
}

/**
 * "Pedido cancelado por el cliente": aviso inmediato e informativo (se lee y
 * desaparece). La mercadería pickeada tiene su propia tarea en tiempo real
 * ("Pedido cancelado en Bulto 0008", hooks/use-dispatch-alerts) y el dinero la
 * suya (buildCancellationNotification): éste no repite ninguna de las dos.
 */
export function buildCustomerCancellationNotification(order: CancellationNotificationOrder): AdminNotification | null {
  const cancelledAt = order.cancellation_requested_at || order.cancelled_at
  if (!cancelledAt || order.estado !== "cancelado") return null
  if (order.admin_pending_facts?.dispatch?.physicalHold) return null
  if (!order.usuario_id || order.cancellation_requested_by !== order.usuario_id) return null
  const eventKey = `cancellation:customer:${order.id}`
  return {
    id: eventKey,
    type: "cancellation",
    eventKey,
    eventAt: String(cancelledAt),
    title: "Pedido cancelado",
    body: `${formatOrderId(order.id)} fue cancelado por el cliente.`,
    actionUrl: `${ADMIN_ROUTES.pedidos}/${order.id}?tab=cancelacion`,
    orderId: order.id,
    isRead: false,
    kind: "info",
  }
}

/** Acciones de dinero de una cancelación (misma fuente que el contador del pedido). */
const CANCELLATION_ACTION_COPY: Partial<Record<AdminPendingOrderActionKind, string>> = {
  cancellation_request: "El cliente pidió cancelar la compra.",
  refund: "Elegí cómo devolver el dinero.",
  refund_manual_required: "Cancelado con el pickeo iniciado: el reintegro lo autoriza administración desde BEYONIX.",
  refund_manual: "Registrá el reintegro realizado por fuera del sistema.",
  refund_retry: "BEYONIX no pudo completar una actualización interna.",
  advanced_case: "El reintegro necesita la gestión completa.",
  return_inspection: "Registrá cómo volvió la mercadería y decidí la devolución del dinero.",
}

/**
 * Umbral a partir del cual una acción pendiente se marca `stale` (ver
 * AdminNotification.stale): un reintento pendiente se vuelve crítico mucho
 * antes que el resto.
 */
const STALE_THRESHOLD_MS_BY_KIND: Partial<Record<AdminPendingOrderActionKind, number>> = {
  refund_retry: 6 * 60 * 60 * 1000,
  advanced_case: 24 * 60 * 60 * 1000,
  refund: 48 * 60 * 60 * 1000,
  return_inspection: 48 * 60 * 60 * 1000,
  refund_manual_required: 48 * 60 * 60 * 1000,
  refund_manual: 48 * 60 * 60 * 1000,
}

/** Acciones que conviven con otra alerta del mismo tipo y pedido: clave propia. */
const KIND_KEYED_ACTIONS = new Set<AdminPendingOrderActionKind>(["payment_incident", "payment_unconfirmed", "legacy_credit_note"])

function actionNotification(
  order: CancellationNotificationOrder,
  action: AdminPendingOrderAction,
  type: AdminNotificationType,
  eventAt: string,
  body: string,
  now: number,
): AdminNotification {
  const eventKey = type === "cancellation" || KIND_KEYED_ACTIONS.has(action.kind)
    ? `${type}:${action.kind}:${order.id}`
    : `${type}:${order.id}`
  const threshold = STALE_THRESHOLD_MS_BY_KIND[action.kind]
  return {
    id: eventKey,
    type,
    eventKey,
    eventAt,
    title: action.label,
    body: `${formatOrderId(order.id)} — ${body}`,
    actionLabel: action.label,
    actionUrl: action.href,
    orderId: order.id,
    isRead: false,
    priority: action.urgent ? "attention" : undefined,
    stale: Boolean(threshold && now - getTime(eventAt) > threshold),
    kind: "action",
  }
}

/**
 * Tarea de dinero de una cancelación, derivada de getAdminPendingOrderActions
 * (única fuente del contador). `null` cuando no hay intervención humana: sin
 * pago confirmado, ya resuelto, o un paso automático (NC en ARCA, reintegro
 * en proceso) -- así la alerta desaparece sola al resolverse.
 */
export function buildCancellationNotification(
  order: CancellationNotificationOrder,
  now: number = Date.now(),
): AdminNotification | null {
  const cancelledAt =
    order.refund_pending_at || order.cancellation_requested_at || order.cancelled_at
  if (!cancelledAt) return null
  const action = getAdminPendingOrderActions(order).find((item) => CANCELLATION_ACTION_COPY[item.kind])
  if (!action) return null
  return actionNotification(order, action, "cancellation", String(cancelledAt), CANCELLATION_ACTION_COPY[action.kind]!, now)
}

/**
 * Tareas humanas del flujo normal (factura que la cola automática no cubre,
 * preparar o entregar el despacho). La facturación en cola y los reintentos
 * automáticos no generan tarea.
 */
export function buildOrderWorkNotifications(
  order: CancellationNotificationOrder,
  now: number = Date.now(),
): AdminNotification[] {
  const notifications: AdminNotification[] = []
  for (const action of getAdminPendingOrderActions(order)) {
    if (action.kind === "invoice") {
      notifications.push(actionNotification(order, action, "invoice", String(order.paid_at || order.created_at),
        "La factura no se emite automáticamente.", now))
    } else if (action.kind === "payment_incident" || action.kind === "payment_unconfirmed") {
      // Sólo incidentes ABIERTOS: resolver, marcar falso positivo o (pago sin
      // confirmar) confirmarse el pago lo baja. El momento es el del último
      // incidente de su tipo: uno nuevo vuelve a avisar.
      const unconfirmed = action.kind === "payment_unconfirmed"
      const open = getOpenPaymentIncidents(order.order_audit_events, order)
        .filter((event) => isUnconfirmedPaymentIncident(event) === unconfirmed)
      const latest = open
        .map((event) => String(event.created_at ?? ""))
        .sort()
        .at(-1)
      const body = !unconfirmed
        ? "Mercado Pago informó un reintegro o contracargo que BEYONIX no registró."
        : open.some(isUnconfirmedPaymentMismatch)
          ? "Mercado Pago informa un pago aprobado que no coincide con el importe del pedido."
          : "Mercado Pago informa un pago aprobado que BEYONIX todavía no confirmó."
      notifications.push(actionNotification(order, action, "payment", latest || String(order.paid_at || order.created_at),
        body, now))
    } else if (action.kind === "legacy_credit_note") {
      notifications.push(actionNotification(order, action, "invoice",
        String(order.refunded_at || order.invoice_created_at || order.created_at),
        "El dinero ya se reintegró y falta la nota de crédito que anula la factura.", now))
    } else if (action.kind === "dispatch_prepare" || action.kind === "shipping") {
      notifications.push(actionNotification(order, action, "shipping",
        String(order.invoice_created_at || order.paid_at || order.created_at),
        "Pedido facturado y listo para preparar.", now))
    }
  }
  return notifications
}

export interface ClaimAttentionInput {
  id: number
  order_id: number
  failure_type?: string | null
  admin_needs_action?: boolean | null
  first_reviewed_at?: string | null
  last_customer_message_at?: string | null
  last_admin_response_at?: string | null
  status?: string | null
  created_at?: string | null
}

/**
 * `null` cuando el claim no necesita una notificación tipo "claim": ya
 * resuelto, o `cancelar_compra` (tiene su propio flujo, ver
 * buildCancellationNotification -- generar acá una notificación hacia
 * ?tab=reclamos para esos casos era exactamente el bug reportado: competía
 * por prioridad con la notificación de cancelación real y la tapaba,
 * mandando al admin a "Atención al cliente" en vez de a la gestión
 * concreta).
 */
export function buildClaimNotification(
  claim: ClaimAttentionInput,
): AdminNotification | null {
  if (!claimNeedsAdminAttention(claim)) return null
  if (!isClaimVisibleForMode(claim.failure_type, "all")) return null

  const orderId = Number(claim.order_id)
  const helpMessage = claim.failure_type === "consulta_pedido"

  return {
    id: `claim:${claim.id}`,
    type: "claim",
    eventKey: `claim:${claim.id}`,
    eventAt: String(claim.last_customer_message_at || claim.created_at),
    title: helpMessage ? "Mensaje de ayuda por responder" : "Reclamo por responder",
    body: helpMessage
      ? `El mensaje de ayuda del pedido ${formatOrderId(orderId)} requiere atención.`
      : `El reclamo del pedido ${formatOrderId(orderId)} requiere atención.`,
    actionLabel: helpMessage ? "Responder mensaje" : "Resolver reclamo",
    actionUrl: `${ADMIN_ROUTES.pedidos}/${orderId}?tab=reclamos`,
    orderId,
    isRead: false,
    kind: "action",
  }
}

/** Acción vs información: sólo lo primero suma al contador rojo. */
export function isAdminActionNotification(notification: Pick<AdminNotification, "kind" | "type">) {
  return notification.kind ? notification.kind === "action" : !["order", "message"].includes(notification.type)
}

export function dedupeNotifications(notifications: AdminNotification[]) {
  const seen = new Set<string>()
  return notifications.filter((notification) => {
    const key =
      notification.type === "claim" && notification.orderId
        ? `${notification.type}:${notification.eventKey}:${notification.orderId}`
        : `${notification.type}:${notification.eventKey}`

    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

export function getOperationalPriority(notification: AdminNotification) {
  // Una cancelación con una acción financiera concreta pendiente (emitir
  // NC, registrar reintegro, revisar un refund de Mercado Pago) nunca debe
  // quedar tapada por un claim genérico -- ver
  // lib/orders/cancellation-next-action.ts. Con el fix de arriba (que ya
  // excluye cancelar_compra de generar notificaciones tipo "claim"), esto
  // sólo importa para el caso de dos eventos con el MISMO eventAt exacto en
  // el mismo pedido (p.ej. otro claim real creado en la misma transacción
  // que la cancelación), pero es la regla correcta de todos modos: nunca
  // ocultar dinero pendiente detrás de un reclamo genérico.
  if (notification.type === "cancellation" && notification.priority === "attention") {
    return 6
  }
  if (notification.type === "claim") return 5
  if (notification.type === "mercadolibre_return") return 5
  if (notification.type === "inventory") return 5
  if (notification.type === "payment") return 4
  if (notification.type === "shipping") return 3
  if (notification.type === "message") return 2
  if (notification.type === "invoice") return 1
  if (notification.type === "cancellation") return 1
  return 0
}

function sortByEventDate(a: { eventAt: string; stale?: boolean }, b: { eventAt: string; stale?: boolean }) {
  // Lo vencido (stale) siempre arriba, sin importar antigüedad -- si no, un
  // reintegro pendiente hace una semana queda enterrado debajo de una
  // cancelación recién creada y el admin nunca la vuelve a ver en la lista.
  const staleDiff = Number(Boolean(b.stale)) - Number(Boolean(a.stale))
  if (staleDiff !== 0) return staleDiff
  return getTime(b.eventAt) - getTime(a.eventAt)
}

export function keepLatestNotificationByOrder(notifications: AdminNotification[]) {
  const byOrder = new Map<number, AdminNotification>()
  const withoutOrder: AdminNotification[] = []

  for (const notification of notifications) {
    if (!notification.orderId) {
      withoutOrder.push(notification)
      continue
    }

    const current = byOrder.get(notification.orderId)
    const notificationTime = getTime(notification.eventAt)
    const currentTime = getTime(current?.eventAt)
    if (
      !current ||
      notificationTime > currentTime ||
      (notificationTime === currentTime &&
        getOperationalPriority(notification) > getOperationalPriority(current))
    ) {
      byOrder.set(notification.orderId, notification)
    }
  }

  return [...withoutOrder, ...byOrder.values()].sort(sortByEventDate)
}

export const PAYMENT_INCIDENTS_UNAVAILABLE_EVENT_KEY = "payment:payment_incidents_unavailable"
export const PAYMENT_INCIDENTS_UNAVAILABLE_MESSAGE =
  "No pudimos verificar las incidencias de Mercado Pago. Actualizá la información para volver a consultar."

/**
 * La consulta de alertas "Pago aprobado pendiente de confirmación" falló: el
 * estado es desconocido. Es una acción (suma al contador) para que la campana
 * nunca muestre cero como si estuviera confirmado; desaparece sola cuando una
 * consulta posterior responde bien.
 */
export function buildPaymentIncidentsUnavailableNotification(eventAt: string): AdminNotification {
  return {
    id: PAYMENT_INCIDENTS_UNAVAILABLE_EVENT_KEY,
    type: "payment",
    eventKey: PAYMENT_INCIDENTS_UNAVAILABLE_EVENT_KEY,
    eventAt,
    title: "Incidencias de Mercado Pago sin verificar",
    body: PAYMENT_INCIDENTS_UNAVAILABLE_MESSAGE,
    actionLabel: "Actualizar",
    actionUrl: ADMIN_ROUTES.pedidos,
    isRead: false,
    priority: "attention",
    kind: "action",
  }
}

export function keepDistinctOperationalTasks(notifications: AdminNotification[]) {
  return dedupeNotifications(notifications).sort((a, b) =>
    Number(Boolean(b.stale)) - Number(Boolean(a.stale)) ||
    getOperationalPriority(b) - getOperationalPriority(a) || sortByEventDate(a, b),
  )
}
