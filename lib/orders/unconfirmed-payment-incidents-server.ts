import "server-only"

import { safeErrorMetadata } from "../security/safe-error.ts"
import type { createAdminClient } from "../supabase/admin.ts"

type AdminClient = ReturnType<typeof createAdminClient>

export const OPEN_UNCONFIRMED_PAYMENT_INCIDENTS_RPC = "open_unconfirmed_payment_incidents"

/**
 * Resultado explícito: `orderIds: []` con status "ok" significa "sin alertas
 * abiertas"; "unavailable" significa que el estado es DESCONOCIDO (la consulta
 * falló o devolvió algo inválido) y nunca debe mostrarse como cero.
 */
export type OpenUnconfirmedPaymentIncidentsResult =
  | { status: "ok"; orderIds: number[] }
  | { status: "unavailable"; reason: "query_failed" | "invalid_response" }

/**
 * Pedidos con una alerta "Pago aprobado pendiente de confirmación" ABIERTA
 * (sin resolución y sin confirmarse con ese mismo pago), según
 * public.open_unconfirmed_payment_incidents: la misma definición que bloquea
 * el archivo. Sólo devuelve alertas abiertas, nunca el historial completo.
 * Con `orderId`, sólo las de ese pedido.
 *
 * Nunca lanza: el error queda registrado y se informa como "unavailable".
 */
export async function loadOpenUnconfirmedPaymentOrderIds(
  admin: AdminClient,
  { orderId = null }: { orderId?: number | null } = {},
): Promise<OpenUnconfirmedPaymentIncidentsResult> {
  let data: unknown
  try {
    const result = await admin.rpc(OPEN_UNCONFIRMED_PAYMENT_INCIDENTS_RPC, { p_order_id: orderId })
    if (result.error) throw result.error
    data = result.data
  } catch (error) {
    console.error("ADMIN_UNCONFIRMED_PAYMENT_INCIDENTS_ERROR", { error: safeErrorMetadata(error) })
    return { status: "unavailable", reason: "query_failed" }
  }
  if (!Array.isArray(data)) {
    console.error("ADMIN_UNCONFIRMED_PAYMENT_INCIDENTS_INVALID_RESPONSE", { kind: typeof data })
    return { status: "unavailable", reason: "invalid_response" }
  }
  const ids = new Set<number>()
  for (const row of data as unknown[]) {
    const orderId = row && typeof row === "object" && "order_id" in row ? Number(row.order_id) : Number.NaN
    // Una fila ilegible podría ser justamente una alerta: no se descarta en
    // silencio, todo el resultado pasa a desconocido.
    if (!Number.isSafeInteger(orderId) || orderId <= 0) {
      console.error("ADMIN_UNCONFIRMED_PAYMENT_INCIDENTS_INVALID_RESPONSE", { kind: "row" })
      return { status: "unavailable", reason: "invalid_response" }
    }
    ids.add(orderId)
  }
  return { status: "ok", orderIds: [...ids] }
}

/**
 * Evidencia financiera LOCAL de que un pedido pendiente pudo haberse cobrado,
 * independiente de lo que responda hoy Mercado Pago:
 * - confirmed_payment: el pedido tiene una confirmación de pago registrada o
 *   un pago aprobado guardado (contradice su estado pendiente).
 * - open_incident: tiene una alerta "Pago aprobado pendiente de confirmación"
 *   ABIERTA (misma definición que la campana y el archivo). Una alerta ya
 *   resuelta o cerrada por la confirmación de ese mismo pago no cuenta.
 * - unavailable: no se pudo consultar; nunca equivale a "sin evidencia".
 *
 * Una cancelación automática sólo procede con `none`.
 */
export type MercadoPagoOrderLocalPaymentEvidence =
  | { kind: "none" }
  | { kind: "confirmed_payment" }
  | { kind: "open_incident" }
  | { kind: "unavailable"; reason: "query_failed" | "invalid_response" }

export async function loadMercadoPagoOrderLocalPaymentEvidence(
  admin: AdminClient,
  order: { id: number; payment_status?: string | null; payment_confirmed_at?: string | null },
): Promise<MercadoPagoOrderLocalPaymentEvidence> {
  if ((order.payment_confirmed_at ?? "").trim() || order.payment_status === "approved") {
    return { kind: "confirmed_payment" }
  }
  const incidents = await loadOpenUnconfirmedPaymentOrderIds(admin, { orderId: order.id })
  if (incidents.status === "unavailable") return { kind: "unavailable", reason: incidents.reason }
  return incidents.orderIds.includes(order.id) ? { kind: "open_incident" } : { kind: "none" }
}
