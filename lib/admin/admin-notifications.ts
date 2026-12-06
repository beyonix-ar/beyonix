import {
  clearSupabaseBrowserSession,
  getSafeSupabaseSession,
  isInvalidRefreshTokenError,
  isMissingAuthSessionError,
  supabase,
} from "@/lib/supabase/client"
import {
  isAdminCancellationSensitiveNotification,
  isAdminClaimSensitiveNotification,
  isAdminSensitiveNotification,
} from "@/lib/admin/admin-sensitive-visuals"
import { ADMIN_ROUTES } from "@/lib/admin/admin-routes"
import {
  ARCA_FISCAL_ALERTS_UNAVAILABLE,
  buildArcaFiscalNotifications,
  type ArcaFiscalAlertSummary,
} from "@/lib/arca/fiscal-alerts"
import { getPedidos } from "@/lib/supabase/queries/pedidos"
import type { SupabasePedido } from "@/lib/supabase/types"
import {
  getMercadoLibrePendingReturnUnits,
  isMercadoLibreReturn,
} from "@/lib/mercadolibre/returns"
import {
  getAdminNewOrderEventAt,
  getAdminNewOrderEventKey,
  isAdminOrderVisible,
} from "@/lib/orders/admin-order-visibility"
import { isClaimVisibleForMode } from "@/lib/orders/claim-visibility"
import {
  getOpenPaymentIncidents,
  isUnconfirmedPaymentIncident,
} from "@/lib/orders/payment-incidents"
import {
  buildCancellationNotification,
  buildClaimNotification,
  buildCustomerCancellationNotification,
  buildOrderWorkNotifications,
  buildPaymentIncidentsUnavailableNotification,
  claimNeedsAdminAttention,
  dedupeNotifications,
  formatOrderId,
  isAdminActionNotification,
  keepDistinctOperationalTasks,
  type AdminNotification,
  type AdminNotificationType,
} from "@/lib/admin/admin-notification-rules"

export type {
  AdminNotification,
  AdminNotificationType,
} from "@/lib/admin/admin-notification-rules"
export {
  buildCancellationNotification,
  buildClaimNotification,
  dedupeNotifications,
  getOperationalPriority,
  isAdminActionNotification,
  keepLatestNotificationByOrder,
} from "@/lib/admin/admin-notification-rules"
export type {
  CancellationNotificationOrder,
  ClaimAttentionInput,
} from "@/lib/admin/admin-notification-rules"

export const ADMIN_NOTIFICATIONS_CHANGED_EVENT =
  "beyonix:admin-notifications-changed"

export type AdminNotificationTone = AdminNotificationType

export type AdminNotificationGroups = Record<AdminNotificationType, number>

export interface AdminNotificationSummary {
  /** Sólo acciones humanas: es el número del badge rojo. */
  count: number
  infoCount: number
  tone: AdminNotificationTone
  groups: AdminNotificationGroups
  notifications: AdminNotification[]
}

type AdminNotificationRead = {
  type: string
  event_key: string
  event_at: string
}

type CreditAdminProfile = {
  id: string
  email?: string | null
  username?: string | null
  nombre?: string | null
  dni?: string | null
  telefono?: string | null
}

type CustomerCreditTopupNotificationRow = {
  id: string
  user_id: string
  amount?: number | string | null
  customer_name?: string | null
  customer_dni?: string | null
  proof_file_name?: string | null
  status: string
  created_at: string
}

const EMPTY_GROUPS: AdminNotificationGroups = {
  order: 0,
  message: 0,
  payment: 0,
  invoice: 0,
  shipping: 0,
  cancellation: 0,
  claim: 0,
  mercadolibre_return: 0,
  inventory: 0,
}

const LOCAL_READ_PREFIX = "beyonix-admin-notification-read"

function getTime(value?: string | null) {
  if (!value) return 0
  const time = new Date(value).getTime()
  return Number.isFinite(time) ? time : 0
}

function sortByEventDate(
  a: { eventAt: string },
  b: { eventAt: string },
) {
  return getTime(b.eventAt) - getTime(a.eventAt)
}

function createGroups(): AdminNotificationGroups {
  return { ...EMPTY_GROUPS }
}

function getLocalReadKey(
  adminId: string,
  type: AdminNotificationType,
  eventKey: string,
) {
  return `${LOCAL_READ_PREFIX}:${adminId}:${type}:${eventKey}`
}

function readLocalEventAt(
  adminId: string,
  type: AdminNotificationType,
  eventKey: string,
) {
  if (typeof window === "undefined") return null
  return window.localStorage.getItem(getLocalReadKey(adminId, type, eventKey))
}

function writeLocalEventAt(
  adminId: string,
  type: AdminNotificationType,
  eventKey: string,
  eventAt: string,
) {
  if (typeof window === "undefined") return
  window.localStorage.setItem(getLocalReadKey(adminId, type, eventKey), eventAt)
}

export function getSupabaseErrorDetails(error: unknown) {
  const candidate =
    typeof error === "object" && error !== null
      ? (error as {
          message?: unknown
          details?: unknown
          hint?: unknown
          code?: unknown
        })
      : null

  return {
    message:
      typeof candidate?.message === "string"
        ? candidate.message
        : error instanceof Error
          ? error.message
          : String(error),
    details: candidate?.details,
    hint: candidate?.hint,
    code: candidate?.code,
    error,
  }
}

async function getCurrentAdminId() {
  const session = await getSafeSupabaseSession()
  if (!session) return null

  const {
    data: { user },
    error,
  } = await supabase.auth.getUser()

  if (error) {
    if (
      isMissingAuthSessionError(error) ||
      isInvalidRefreshTokenError(error)
    ) {
      clearSupabaseBrowserSession()
      return null
    }

    console.error(
      "ADMIN_NOTIFICATIONS_AUTH_ERROR",
      getSupabaseErrorDetails(error),
    )
    return null
  }

  return user?.id ?? null
}

async function getOrderLastSeenAt(adminId: string) {
  const { data, error } = await supabase
    .from("admin_order_views")
    .select("last_seen_at")
    .eq("admin_id", adminId)
    .maybeSingle()

  if (error) return null

  return typeof data?.last_seen_at === "string" ? data.last_seen_at : null
}

/**
 * Un pedido de Mercado Pago con pago aprobado sin confirmar sigue fuera del
 * circuito operativo (admin_visible_at null), pero su alerta tiene que llegar
 * a la campana de Admin y Super Admin.
 */
function isOrderVisible(order: SupabasePedido, financialAlerts: boolean) {
  return (
    isAdminOrderVisible(order) ||
    (financialAlerts && hasOpenUnconfirmedPaymentIncident(order))
  )
}

function hasOpenUnconfirmedPaymentIncident(order: SupabasePedido) {
  return getOpenPaymentIncidents(order.order_audit_events, order).some(isUnconfirmedPaymentIncident)
}

function isPaymentReceived(order: {
  payment_status?: string | null
  paid_at?: string | null
}) {
  return Boolean(order.paid_at) ||
    ["confirmado", "approved", "confirmed"].includes(
      order.payment_status ?? "",
    )
}

function isRefundPaymentAttentionOrder(order: {
  estado?: string | null
  financial_status?: string | null
  payment_status?: string | null
  paid_at?: string | null
  payment_confirmed_amount?: number | string | null
}) {
  if (order.financial_status === "refunded" || order.financial_status === "refund_rejected") return false
  if (order.financial_status === "refund_pending") return true

  if (order.financial_status === "cancellation_requested") {
    return isPaymentReceived(order) || Number(order.payment_confirmed_amount ?? 0) > 0
  }

  return (
    order.estado === "cancelado" &&
    (isPaymentReceived(order) || Number(order.payment_confirmed_amount ?? 0) > 0)
  )
}

function isAdminCancelledOrder(order: {
  estado?: string | null
  financial_status?: string | null
}) {
  return (
    order.estado === "cancelado" ||
    ["cancelled", "cancellation_requested", "refund_pending", "refunded"].includes(
      order.financial_status ?? "",
    )
  )
}

function formatProfileDetails(profile?: CreditAdminProfile | null) {
  if (!profile) return "Cliente sin perfil"

  return [
    profile.nombre || "Sin nombre",
    profile.email ? `Email: ${profile.email}` : "Sin email",
    profile.username ? `Usuario: ${profile.username}` : null,
    profile.dni ? `DNI: ${profile.dni}` : null,
    profile.telefono ? `Tel: ${profile.telefono}` : null,
  ]
    .filter(Boolean)
    .join(" · ")
}

async function loadCreditProfiles(userIds: string[]) {
  const uniqueUserIds = [...new Set(userIds.filter(Boolean))]
  const profiles = new Map<string, CreditAdminProfile>()

  if (uniqueUserIds.length === 0) return profiles

  const { data, error } = await supabase
    .from("profiles")
    .select("id, email, username, nombre, dni, telefono")
    .in("id", uniqueUserIds)

  if (error) {
    console.warn(
      "ADMIN_CREDIT_PROFILES_LOAD_ERROR",
      getSupabaseErrorDetails(error),
    )
    return profiles
  }

  for (const profile of (data ?? []) as CreditAdminProfile[]) {
    profiles.set(profile.id, profile)
  }

  return profiles
}

async function getCreditAdminNotifications() {
  const notifications: AdminNotification[] = []
  const { data: topups, error: topupsError } = await supabase
    .from("customer_credit_topups")
    .select("id, user_id, amount, customer_name, customer_dni, proof_file_name, status, created_at")
    .eq("status", "en_revision")
    .order("created_at", { ascending: false })
    .limit(60)

  if (topupsError) {
    console.warn(
      "ADMIN_CREDIT_TOPUPS_LOAD_ERROR",
      getSupabaseErrorDetails(topupsError),
    )
    throw new Error("No se pudieron cargar las alertas de pagos.")
  }

  const topupRows = (topups ?? []) as CustomerCreditTopupNotificationRow[]
  const profiles = await loadCreditProfiles(
    topupRows.map((topup) => topup.user_id),
  )

  for (const topup of topupRows) {
    const profile = profiles.get(topup.user_id)
    notifications.push({
      id: `balance-topup:${topup.id}`,
      type: "payment",
      eventKey: `balance-topup:${topup.id}`,
      eventAt: String(topup.created_at),
      title: "Nuevo comprobante para cargar saldo",
      body: `${formatProfileDetails(profile)} · Revisá la transferencia e ingresá el monto recibido${topup.proof_file_name ? ` · Archivo: ${topup.proof_file_name}` : ""}`,
      actionLabel: "Revisar en Clientes",
      actionUrl: `${ADMIN_ROUTES.clientes}#topup-${encodeURIComponent(topup.id)}`,
      isRead: false,
      kind: "action",
    })
  }

  notifications.push(...(await getCreditTopupIncidentNotifications()))
  notifications.push(...(await getUnverifiableCancelledOrderNotifications()))

  return notifications
}

/**
 * Pedidos de Mercado Pago cancelados que la conciliación posterior no pudo
 * verificar (fuera de la ventana de búsqueda o sin resultado concluyente
 * dentro del horizonte): un aviso agrupado para revisión manual.
 */
async function getUnverifiableCancelledOrderNotifications(): Promise<AdminNotification[]> {
  const { data, error, count } = await supabase
    .from("mercadopago_cancelled_order_reconciliation")
    .select("order_id, unverifiable_at", { count: "exact" })
    // Revisado por Admin (en este episodio): deja de ser alerta.
    .eq("review_pending", true)
    .order("unverifiable_at", { ascending: false })
    .limit(10)

  if (error) {
    console.warn("ADMIN_CANCELLED_ORDER_RECONCILIATION_LOAD_ERROR", getSupabaseErrorDetails(error))
    return [{
      id: "mp-cancelled-orders-reconciliation:unavailable",
      type: "payment",
      eventKey: "mp-cancelled-orders-reconciliation:unavailable",
      eventAt: new Date().toISOString(),
      title: "No se pudo verificar la conciliación de pedidos cancelados",
      body: "Revisá los pedidos cancelados de Mercado Pago antes de darlos por conciliados.",
      actionLabel: "Revisar pedidos",
      actionUrl: ADMIN_ROUTES.pedidos,
      isRead: false,
      kind: "action",
    }]
  }

  const rows = (data ?? []) as Array<{ order_id: number; unverifiable_at: string }>
  if (rows.length === 0) return []
  const total = count ?? rows.length
  return [{
    id: "mp-cancelled-orders-reconciliation:unverifiable",
    type: "payment",
    eventKey: `mp-cancelled-orders-reconciliation:unverifiable:${rows[0].order_id}:${total}`,
    eventAt: String(rows[0].unverifiable_at),
    title: total === 1
      ? "1 pedido cancelado sin conciliar con Mercado Pago"
      : `${total} pedidos cancelados sin conciliar con Mercado Pago`,
    body: `Revisá en Mercado Pago si hubo pagos aprobados: ${rows.map((row) => formatOrderId(row.order_id)).join(", ")}${total > rows.length ? "…" : ""}`,
    actionLabel: total === 1 ? "Revisar pedido" : "Revisar pedidos",
    actionUrl: total === 1 ? `${ADMIN_ROUTES.pedidos}/${rows[0].order_id}?tab=pago` : ADMIN_ROUTES.pedidos,
    isRead: false,
    kind: "action",
  }]
}

type CustomerCreditTopupIncidentRow = {
  id: number
  topup_id: string
  user_id: string
  reason: "additional_approved_payment" | "approved_payment_not_credited" | "verification_pending"
  payment_id: string | null
  detected_at: string
  reviewed_at: string | null
  reopened_at?: string | null
}

const CREDIT_TOPUP_INCIDENT_TITLES: Record<CustomerCreditTopupIncidentRow["reason"], string> = {
  additional_approved_payment: "Pago adicional aprobado en una carga de saldo",
  approved_payment_not_credited: "Pago aprobado de carga de saldo sin acreditar",
  verification_pending: "Carga de saldo sin conciliar con Mercado Pago",
}

/**
 * Incidencias abiertas de cargas de saldo de Mercado Pago (conciliación del
 * cron y webhook). Si no pueden leerse, se avisa en lugar de mostrar un cero
 * que parezca verificado.
 */
async function getCreditTopupIncidentNotifications(): Promise<AdminNotification[]> {
  const { data, error } = await supabase
    .from("customer_credit_topup_payment_incidents")
    .select("id, topup_id, user_id, reason, payment_id, detected_at, reviewed_at, reopened_at")
    .is("resolved_at", null)
    // Una verificación revisada deja de ser alerta; una obligación (pago
    // cobrado sin acreditar) sigue hasta resolverse con evidencia.
    .or("reviewed_at.is.null,reason.neq.verification_pending")
    .order("detected_at", { ascending: false })
    .limit(60)

  if (error) {
    console.warn("ADMIN_CREDIT_TOPUP_INCIDENTS_LOAD_ERROR", getSupabaseErrorDetails(error))
    const now = new Date().toISOString()
    return [{
      id: "balance-topup-incidents:unavailable",
      type: "payment",
      eventKey: "balance-topup-incidents:unavailable",
      eventAt: now,
      title: "No se pudieron verificar las incidencias de cargas de saldo",
      body: "Revisá las cargas de saldo de Mercado Pago antes de darlas por conciliadas.",
      actionLabel: "Revisar en Clientes",
      actionUrl: ADMIN_ROUTES.clientes,
      isRead: false,
      kind: "action",
    }]
  }

  const rows = (data ?? []) as CustomerCreditTopupIncidentRow[]
  const profiles = await loadCreditProfiles(rows.map((row) => row.user_id))
  return rows.map((row) => ({
    id: `balance-topup-incident:${row.id}`,
    type: "payment",
    // Reabierta (se anuló el crédito que la resolvía): episodio nuevo, vuelve como no leída.
    eventKey: `balance-topup-incident:${row.id}${row.reopened_at ? `:reopened:${row.reopened_at}` : ""}`,
    eventAt: String(row.reopened_at ?? row.detected_at),
    title: CREDIT_TOPUP_INCIDENT_TITLES[row.reason],
    body: `${formatProfileDetails(profiles.get(row.user_id))}${row.payment_id ? ` · Pago ${row.payment_id}` : ""} · ${row.reopened_at
      ? "Reabierta: se anuló el crédito de saldo que la resolvía; falta resolverla con evidencia vigente"
      : row.reviewed_at
        ? "Revisada: falta resolverla con evidencia (acreditación o reintegro)"
        : "Revisá el pago en Mercado Pago antes de acreditar o reintegrar manualmente"}`,
    actionLabel: "Revisar en Clientes",
    actionUrl: `${ADMIN_ROUTES.clientes}#topup-incident-${row.id}`,
    isRead: false,
    kind: "action",
  }))
}

type MercadoLibreReturnNotificationRow = {
  id: string
  operation_id?: string | null
  product_id?: number | null
  product_name: string
  quantity: number | string
  imported_at: string
  raw_data?: Record<string, unknown> | null
}

type MercadoLibreReturnReviewNotificationRow = {
  mercadolibre_sale_id: string
  received_quantity: number | string
  sellable_quantity: number | string
  discounted_quantity: number | string
  non_sellable_quantity: number | string
}

async function getMercadoLibreReturnNotifications() {
  const sales: MercadoLibreReturnNotificationRow[] = []

  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from("mercadolibre_sales")
      .select(
        "id, operation_id, product_id, product_name, quantity, imported_at, raw_data",
      )
      .order("imported_at", { ascending: false })
      .range(from, from + 999)

    if (error) {
      console.warn(
      "ADMIN_MERCADOLIBRE_RETURNS_LOAD_ERROR",
        getSupabaseErrorDetails(error),
      )
      throw new Error("No se pudieron cargar las alertas de Mercado Libre.")
    }

    sales.push(
      ...((data ?? []) as unknown as MercadoLibreReturnNotificationRow[]),
    )
    if (!data || data.length < 1000) break
  }

  const returnedSales = sales.filter(isMercadoLibreReturn)
  if (returnedSales.length === 0) return []

  const reviews: MercadoLibreReturnReviewNotificationRow[] = []
  const saleIds = returnedSales.map((sale) => sale.id)

  for (let index = 0; index < saleIds.length; index += 400) {
    const { data, error } = await supabase
      .from("inventory_return_movements")
      .select(
        "mercadolibre_sale_id, received_quantity, sellable_quantity, discounted_quantity, non_sellable_quantity",
      )
      .in("mercadolibre_sale_id", saleIds.slice(index, index + 400))

    if (error) {
      console.warn(
      "ADMIN_MERCADOLIBRE_RETURN_REVIEWS_LOAD_ERROR",
        getSupabaseErrorDetails(error),
      )
      throw new Error("No se pudieron cargar las revisiones de Mercado Libre.")
    }

    reviews.push(
      ...((data ?? []) as unknown as MercadoLibreReturnReviewNotificationRow[]),
    )
  }

  const reviewBySale = new Map(
    reviews.map((review) => [String(review.mercadolibre_sale_id), review]),
  )

  return returnedSales.flatMap<AdminNotification>((sale) => {
    const review = reviewBySale.get(sale.id)
    const pendingQuantity = getMercadoLibrePendingReturnUnits({
      quantity: sale.quantity,
      return_review: review,
    })

    if (pendingQuantity === 0 && sale.product_id) return []

    const operation = sale.operation_id
      ? `#${sale.operation_id}`
      : sale.id.slice(0, 8)
    const unitsLabel =
      pendingQuantity === 1 ? "1 unidad" : `${pendingQuantity} unidades`
    const body = !sale.product_id
      ? `Venta ML ${operation} · ${sale.product_name}. Vinculá el producto y revisá el ajuste de inventario.`
      : review
        ? `Venta ML ${operation} · ${sale.product_name}. Quedan ${unitsLabel} sin clasificar para completar el ajuste.`
        : `Venta ML ${operation} · ${sale.product_name} · ${unitsLabel}. Revisá cuántas vuelven al stock y corregí la diferencia.`

    return [
      {
        id: `mercadolibre-return:${sale.id}`,
        type: "mercadolibre_return",
        eventKey: `mercadolibre-return:${sale.id}`,
        eventAt: sale.imported_at,
        title: "Devolución de Mercado Libre pendiente",
        body,
        actionLabel: "Revisar en Ventas ML",
        actionUrl: `${ADMIN_ROUTES.dashboard}?tab=ml&mlSale=${encodeURIComponent(sale.id)}`,
        isRead: false,
        priority: "attention",
        kind: "action",
      },
    ]
  })
}

type InventoryIntegrityNotificationRow = {
  product_id: number | string
  product_name: string
  stored_normal_stock: number | string
  calculated_normal_stock: number | string
  stored_variant_stock: number | string
  calculated_variant_stock: number | string
  generic_balance: number | string
  allocation_overflow: number | string
  pending_review_stock: number | string
  issues?: string[] | null
}

type InventoryVariantDiagnosticNotificationRow = {
  product_id: number | string
  variant_id: number | string
  variant_name: string
  actual_stock: number | string
  expected_stock: number | string
  difference: number | string
  duplicated_allocation: number | string
  possible_cause_movement_id?: string | null
}

/**
 * Configuración y certificado ARCA, correos de comprobantes fallidos y
 * obligaciones fiscales pendientes (misma fuente que Facturación). null si no
 * se pudo consultar: se avisa en lugar de mostrar un cero que parezca verificado.
 */
async function getArcaFiscalAlerts(): Promise<ArcaFiscalAlertSummary | null> {
  try {
    const session = await getSafeSupabaseSession()
    if (!session?.access_token) throw new Error("La sesión administrativa venció.")
    const response = await fetch("/api/admin/arca/alerts", {
      signal: AbortSignal.timeout(20_000),
      headers: { Authorization: `Bearer ${session.access_token}` },
      cache: "no-store",
    })
    const result = (await response.json().catch(() => null)) as { alerts?: ArcaFiscalAlertSummary } | null
    if (!response.ok || !result?.alerts) throw new Error(`HTTP ${response.status}`)
    return result.alerts
  } catch (error) {
    console.warn("ADMIN_ARCA_ALERTS_LOAD_ERROR", { message: error instanceof Error ? error.message : "unknown" })
    return null
  }
}

async function getInventoryIntegrityNotifications() {
  const session = await getSafeSupabaseSession()
  if (!session?.access_token) throw new Error("La sesión administrativa venció.")

  const response = await fetch("/api/admin/inventory/notification-diagnostics", {
    signal: AbortSignal.timeout(25_000),
    headers: { Authorization: `Bearer ${session.access_token}` },
    cache: "no-store",
  })

  if (!response.ok) {
    console.warn(
      "ADMIN_INVENTORY_INTEGRITY_LOAD_ERROR",
      { status: response.status },
    )
    throw new Error("No se pudieron cargar las alertas de inventario.")
  }

  const result = (await response.json()) as {
    integrity?: InventoryIntegrityNotificationRow[]
    diagnostics?: InventoryVariantDiagnosticNotificationRow[]
  }
  const data = result.integrity ?? []

  const diagnosticByProduct = new Map<number, InventoryVariantDiagnosticNotificationRow>()
  for (const diagnostic of result.diagnostics ?? []) {
    if (
      Number(diagnostic.difference) !== 0 ||
      Number(diagnostic.duplicated_allocation) > 0
    ) {
      diagnosticByProduct.set(Number(diagnostic.product_id), diagnostic)
    }
  }

  const eventAt = new Date().toISOString()
  return (
    (data ?? []) as unknown as InventoryIntegrityNotificationRow[]
  ).flatMap<AdminNotification>((row) => {
    const issues = Array.isArray(row.issues) ? row.issues : []
    const hasNegativeStock =
      Number(row.stored_normal_stock) < 0 ||
      Number(row.stored_variant_stock) < 0 ||
      Number(row.generic_balance) < 0
    const overflow = Math.max(0, Number(row.allocation_overflow ?? 0))
    const pendingReview = Math.max(0, Number(row.pending_review_stock ?? 0))
    const diagnostic = diagnosticByProduct.get(Number(row.product_id))
    if (
      issues.length === 0 &&
      !hasNegativeStock &&
      overflow === 0 &&
      pendingReview === 0 &&
      !diagnostic
    ) {
      return []
    }

    const details = [
      diagnostic
        ? `variante ${diagnostic.variant_name}: diferencia ${Number(diagnostic.difference) >= 0 ? "+" : ""}${Number(diagnostic.difference)}`
        : null,
      diagnostic
        ? `esperado ${diagnostic.expected_stock}, actual ${diagnostic.actual_stock}`
        : null,
      hasNegativeStock ? "stock negativo" : null,
      overflow > 0 ? `${overflow} unidades distribuidas de más` : null,
      pendingReview > 0 ? `${pendingReview} unidades sin clasificar` : null,
      issues.includes("PRODUCT_STOCK_MISMATCH")
        ? "el producto no coincide con el libro"
        : null,
      issues.includes("VARIANT_STOCK_MISMATCH")
        ? "las variantes no coinciden con el libro"
        : null,
      issues.includes("PRODUCT_AND_VARIANT_SKU")
        ? "SKU duplicado entre producto y variante"
        : null,
      diagnostic?.possible_cause_movement_id
        ? `posible movimiento ${diagnostic.possible_cause_movement_id}`
        : null,
    ].filter(Boolean)

    return [{
      id: `inventory-integrity:${row.product_id}`,
      type: "inventory",
      eventKey: `inventory-integrity:${row.product_id}`,
      eventAt,
      title: "Revisar inventario",
      body: `${row.product_name}: ${details.join(" · ")}.`,
      actionLabel: "Revisar inventario",
      actionUrl: `/admin/inventario?productId=${encodeURIComponent(String(row.product_id))}`,
      isRead: false,
      priority: "attention",
      kind: "action",
    }]
  })
}

async function loadReads(
  adminId: string,
  notifications: AdminNotification[],
) {
  const reads = new Map<string, string>()
  if (notifications.length === 0) return reads

  const eventKeys = notifications.map((notification) => notification.eventKey)

  const { data, error } = await supabase
    .from("admin_notification_reads")
    .select("type, event_key, event_at")
    .eq("admin_id", adminId)
    .in("event_key", eventKeys)

  if (!error) {
    for (const row of (data ?? []) as AdminNotificationRead[]) {
      reads.set(`${row.type}:${row.event_key}`, row.event_at)
    }
    return reads
  }

  console.warn(
    "ADMIN_NOTIFICATION_READS_LOAD_ERROR",
    getSupabaseErrorDetails(error),
  )

  for (const notification of notifications) {
    const localEventAt = readLocalEventAt(
      adminId,
      notification.type,
      notification.eventKey,
    )
    if (localEventAt) {
      reads.set(`${notification.type}:${notification.eventKey}`, localEventAt)
    }
  }

  return reads
}

function applyReads(
  notifications: AdminNotification[],
  reads: Map<string, string>,
) {
  return notifications
    .map((notification) => {
      if (isPendingAdminTask(notification)) {
        return {
          ...notification,
          isRead: false,
        }
      }

      const readEventAt = reads.get(
        `${notification.type}:${notification.eventKey}`,
      )

      return {
        ...notification,
        isRead: getTime(readEventAt) >= getTime(notification.eventAt),
      }
    })
    .filter((notification) => !notification.isRead)
    .sort(sortByEventDate)
}

/** Una tarea humana sigue visible hasta resolverse; leerla no la descarta. */
function isPendingAdminTask(notification: AdminNotification) {
  return isAdminActionNotification(notification)
}

function getTone(
  groups: AdminNotificationGroups,
  notifications: AdminNotification[],
): AdminNotificationTone {
  if (groups.claim > 0 || notifications.some(isAdminClaimSensitiveNotification)) {
    return "claim"
  }
  const nonMercadoLibreNotifications = notifications.filter(
    (notification) => notification.type !== "mercadolibre_return",
  )
  if (
    groups.cancellation > 0 ||
    nonMercadoLibreNotifications.some(
      (notification) =>
        notification.priority === "attention" ||
        isAdminCancellationSensitiveNotification(notification) ||
        isAdminSensitiveNotification(notification),
    )
  ) {
    return "cancellation"
  }
  if (groups.mercadolibre_return > 0) return "mercadolibre_return"
  if (groups.payment > 0) return "payment"
  if (groups.shipping > 0) return "shipping"
  if (groups.message > 0) return "message"
  if (groups.invoice > 0) return "invoice"
  return "order"
}

/** El contador y el tono sólo consideran acciones humanas; la información se lista aparte. */
function buildSummary(notifications: AdminNotification[]): AdminNotificationSummary {
  const groups = createGroups()
  const actions = notifications.filter(isAdminActionNotification)

  for (const notification of actions) {
    groups[notification.type] += 1
  }

  return {
    count: actions.length,
    infoCount: notifications.length - actions.length,
    tone: getTone(groups, actions),
    groups,
    notifications,
  }
}

export async function getAdminNotifications(): Promise<AdminNotificationSummary> {
  try {
    const adminId = await getCurrentAdminId()
    if (!adminId) throw new Error("La sesión administrativa venció.")
    const { data: profile, error: profileError } = await supabase.from("profiles").select("rol").eq("id", adminId).single()
    if (profileError || !profile) throw new Error("No se pudieron comprobar los permisos de alertas.")
    const financialAlerts = profile.rol === "admin" || profile.rol === "super_admin"

    const [
      pedidos,
      orderLastSeenAt,
      creditNotifications,
      mercadoLibreReturnNotifications,
      inventoryIntegrityNotifications,
      arcaFiscalAlerts,
    ] = await Promise.all([
      getPedidos({ notificationView: true }),
      getOrderLastSeenAt(adminId),
      financialAlerts ? getCreditAdminNotifications() : Promise.resolve([]),
      financialAlerts ? getMercadoLibreReturnNotifications() : Promise.resolve([]),
      financialAlerts ? getInventoryIntegrityNotifications() : Promise.resolve([]),
      financialAlerts ? getArcaFiscalAlerts() : Promise.resolve(undefined),
    ])

    const orders = pedidos.pedidos.filter((order) => isOrderVisible(order, financialAlerts))
    const orderIds = new Set(orders.map((order) => Number(order.id)))
    const rawClaims = orders.flatMap((order) =>
      (order.order_claims ?? []).map((claim) => ({
        ...claim,
        order_id: claim.order_id ?? order.id,
      })),
    )
    const claims = [...new Map(rawClaims.map((claim) => [claim.id, claim])).values()]
    const claimsById = new Map(
      claims.map((claim) => [Number(claim.id), claim]),
    )
    const customerMessages = claims
      .flatMap((claim) =>
        (claim.order_claim_messages ?? []).map((message) => ({
          ...message,
          claim_id: message.claim_id ?? claim.id,
        })),
      )
      .filter((message) => message.author_role === "cliente")
      .sort((a, b) => getTime(b.created_at) - getTime(a.created_at))
      .slice(0, 200)
    const notifications: AdminNotification[] = []

    notifications.push(...creditNotifications)
    notifications.push(...mercadoLibreReturnNotifications)
    notifications.push(...inventoryIntegrityNotifications)
    if (arcaFiscalAlerts) {
      // Las obligaciones de pedidos cargados ya tienen su tarea por pedido: no se duplican.
      notifications.push(...buildArcaFiscalNotifications(arcaFiscalAlerts, { coveredOrderIds: orderIds }))
    } else if (arcaFiscalAlerts === null) {
      notifications.push({ ...ARCA_FISCAL_ALERTS_UNAVAILABLE, eventAt: new Date().toISOString() })
    }
    // Estado de las alertas de pago sin confirmar DESCONOCIDO: aviso visible
    // en lugar de un cero que parezca confirmado (sólo Admin/Super Admin).
    if (financialAlerts && pedidos.paymentIncidentsStatus === "unavailable") {
      notifications.push(buildPaymentIncidentsUnavailableNotification(new Date().toISOString()))
    }

    for (const order of orders) {
      const orderId = Number(order.id)
      const newOrderEventAt = getAdminNewOrderEventAt(order)

      if (
        newOrderEventAt &&
        (!orderLastSeenAt ||
          getTime(newOrderEventAt) > getTime(orderLastSeenAt))
      ) {
        const eventKey = getAdminNewOrderEventKey(orderId)
        notifications.push({
          id: eventKey,
          type: "order",
          eventKey,
          eventAt: newOrderEventAt,
          title: "Pedido nuevo",
          body: `Ingresó el pedido ${formatOrderId(orderId)}.`,
          actionUrl: `${ADMIN_ROUTES.pedidos}/${orderId}`,
          orderId,
          isRead: false,
          kind: "info",
        })
      }

      if (
        order.payment_proof_url &&
        order.payment_status === "en_revision" &&
        order.payment_proof_uploaded_at &&
        !isAdminCancelledOrder(order) &&
        !isRefundPaymentAttentionOrder(order)
      ) {
        notifications.push({
          id: `payment:${orderId}`,
          type: "payment",
          eventKey: `payment:${orderId}`,
          eventAt: String(order.payment_proof_uploaded_at),
          title: "Revisar pago",
          body: `Pedido ${formatOrderId(orderId)} · Nuevo comprobante recibido`,
          actionLabel: "Revisar pago",
          actionUrl: `${ADMIN_ROUTES.pedidos}/${orderId}?tab=pago`,
          orderId,
          isRead: false,
          kind: "action",
        })
      }

      // Factura y despacho: sólo cuando requieren a una persona (misma fuente
      // que el contador del pedido). La facturación automática no avisa.
      // El pago aprobado sin confirmar es una alerta financiera: sólo Admin y
      // Super Admin (igual que el panel de incidentes del pedido).
      notifications.push(
        ...buildOrderWorkNotifications(order).filter(
          (notification) => financialAlerts || notification.eventKey !== `payment:payment_unconfirmed:${orderId}`,
        ),
      )

      const cancellationNotification = buildCancellationNotification(order)
      if (cancellationNotification) notifications.push(cancellationNotification)
      const customerCancellation = buildCustomerCancellationNotification(order)
      if (customerCancellation) notifications.push(customerCancellation)
    }

    for (const claim of claims) {
      const claimNotification = buildClaimNotification(claim)
      if (claimNotification) notifications.push(claimNotification)
    }

    for (const message of customerMessages) {
      const claim = claimsById.get(Number(message.claim_id))
      if (!claim?.first_reviewed_at) continue
      if (!claimNeedsAdminAttention(claim)) continue
      if (!orderIds.has(Number(claim.order_id))) continue
      // Mismo motivo que en el loop de claims de arriba: un mensaje del
      // cliente en el claim de cancelar_compra (la RPC de cancelación
      // siempre inserta uno con el motivo) no debe generar una notificación
      // hacia "Atención al cliente".
      if (!isClaimVisibleForMode(claim.failure_type, "all")) continue

      const orderId = Number(claim.order_id)
      const body =
        typeof message.message === "string" && message.message.trim()
          ? message.message.trim()
          : `Nuevo mensaje en el pedido ${formatOrderId(orderId)}.`

      notifications.push({
        id: `message:${message.id}`,
        type: "message",
        eventKey: `message:${message.id}`,
        eventAt: String(message.created_at),
        title: "Mensaje nuevo",
        body: body.length > 110 ? `${body.slice(0, 107)}...` : body,
        actionUrl: `${ADMIN_ROUTES.pedidos}/${orderId}?tab=reclamos`,
        orderId,
        isRead: false,
        // El reclamo ya cuenta como acción: el mensaje sólo informa.
        kind: "info",
      })
    }

    const dedupedNotifications = dedupeNotifications(notifications.filter((notification) => financialAlerts || !["payment", "invoice", "cancellation"].includes(notification.type)))
    const latestNotifications = keepDistinctOperationalTasks(dedupedNotifications)
    const reads = await loadReads(adminId, latestNotifications)
    const unreadNotifications = applyReads(latestNotifications, reads)
    return buildSummary(
      unreadNotifications.filter(
        (notification) =>
          isPendingAdminTask(notification) ||
          notification.type === "order" ||
          // "Pedido cancelado por el cliente": se lee una vez y desaparece.
          (notification.type === "cancellation" && notification.kind === "info"),
      ),
    )
  } catch (error) {
    console.error(
      "ADMIN_NOTIFICATIONS_UNEXPECTED_ERROR",
      getSupabaseErrorDetails(error),
    )
    throw new Error("No se pudieron cargar las alertas. Reintentá la consulta.")
  }
}

async function markNotificationsRead(
  notifications: AdminNotification[],
) {
  if (notifications.length === 0) return

  const adminId = await getCurrentAdminId()
  if (!adminId) return

  const now = new Date().toISOString()
  const rows = notifications.map((notification) => {
    writeLocalEventAt(
      adminId,
      notification.type,
      notification.eventKey,
      notification.eventAt,
    )

    return {
      admin_id: adminId,
      type: notification.type,
      event_key: notification.eventKey,
      event_at: notification.eventAt,
      read_at: now,
      updated_at: now,
    }
  })

  const { error } = await supabase
    .from("admin_notification_reads")
    .upsert(rows, { onConflict: "admin_id,type,event_key" })

  if (error) {
    console.warn(
      "ADMIN_NOTIFICATION_READS_UPSERT_ERROR",
      getSupabaseErrorDetails(error),
    )
  }

  notifyAdminNotificationsChanged()
}

export async function markAdminNotificationRead(
  notification: AdminNotification,
) {
  await markNotificationsRead([notification])
}

export async function markAdminOrderNewNotificationRead(orderId: number) {
  const summary = await getAdminNotifications()
  const notification = summary.notifications.find(
    (item) => item.type === "order" && item.orderId === orderId,
  )

  if (!notification) return

  await markNotificationsRead([notification])
}

export async function markAdminShippingNotificationRead(orderId: number) {
  const summary = await getAdminNotifications()
  const notification = summary.notifications.find(
    (item) => item.type === "shipping" && item.orderId === orderId,
  )

  if (!notification) return

  await markNotificationsRead([notification])
}

export async function markAdminClaimNotificationsRead(orderId: number) {
  const summary = await getAdminNotifications()
  const notifications = summary.notifications.filter(
    (item) => item.type === "claim" && item.orderId === orderId,
  )

  if (notifications.length === 0) return

  await markNotificationsRead(notifications)
}

export function notifyAdminNotificationsChanged() {
  if (typeof window === "undefined") return
  window.dispatchEvent(new Event(ADMIN_NOTIFICATIONS_CHANGED_EVENT))
}
