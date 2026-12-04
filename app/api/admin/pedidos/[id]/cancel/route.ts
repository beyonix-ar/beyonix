import { NextResponse } from "next/server"

import { requireOperator } from "@/app/api/admin/clientes/_auth"
import { sendOrderStateEmail } from "@/lib/orders/order-status-notifications"
import {
  ADMIN_ORDER_CANCELLATION_OTHER_REASON,
  ADMIN_ORDER_CANCELLATION_REASONS,
  type AdminOrderCancellationAction,
} from "@/lib/orders/admin-order-cancellation-reasons"
import type { SupabasePedido } from "@/lib/supabase/types"
import {
  verifyMercadoPagoBeforeAdminCancellation,
  type AdminCancellationMercadoPagoCheck,
} from "@/lib/orders/admin-cancellation-mercadopago-check"
import { safeErrorMetadata } from "@/lib/security/safe-error"

const VALID_ACTIONS: AdminOrderCancellationAction[] = ["reject", "cancel"]
const VALID_REASON_CODES = new Set(ADMIN_ORDER_CANCELLATION_REASONS.map((r) => r.value))

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireOperator(request)

  if ("error" in auth) return auth.error

  const { id } = await params
  const orderId = Number(id)

  if (!Number.isFinite(orderId) || orderId <= 0) {
    return NextResponse.json({ error: "Pedido inválido." }, { status: 400 })
  }

  const body = (await request.json().catch(() => null)) as {
    action?: unknown
    reasonCode?: unknown
    reasonText?: unknown
  } | null

  const action = body?.action
  if (typeof action !== "string" || !VALID_ACTIONS.includes(action as AdminOrderCancellationAction)) {
    return NextResponse.json({ error: "Acción inválida." }, { status: 400 })
  }

  const reasonCode = typeof body?.reasonCode === "string" ? body.reasonCode.trim() : ""
  if (!VALID_REASON_CODES.has(reasonCode)) {
    return NextResponse.json({ error: "Seleccioná un motivo." }, { status: 400 })
  }

  const reasonText = typeof body?.reasonText === "string" ? body.reasonText.trim() : ""
  if (reasonCode === ADMIN_ORDER_CANCELLATION_OTHER_REASON && reasonText.length < 3) {
    return NextResponse.json(
      { error: "Contanos el motivo con al menos 3 caracteres." },
      { status: 400 },
    )
  }

  if (reasonText.length > 600) {
    return NextResponse.json(
      { error: "El motivo no puede superar los 600 caracteres." },
      { status: 400 },
    )
  }

  const forceCancel = action === "cancel" && auth.profile.rol === "super_admin"
  if (forceCancel && reasonText.length < 10) {
    return NextResponse.json({ error: "Describí el motivo de la intervención con al menos 10 caracteres." }, { status: 400 })
  }

  // P1 n.º 6: pedido de Mercado Pago sin pago confirmado -> se consulta
  // Mercado Pago antes de cancelar (Admin y Super Admin). La RPC exige la
  // constancia de esta verificación dentro de su transacción.
  let mercadoPagoCheck: AdminCancellationMercadoPagoCheck
  try {
    mercadoPagoCheck = await verifyMercadoPagoBeforeAdminCancellation(auth.admin, orderId, auth.user.id)
  } catch (error) {
    console.error("ADMIN_CANCELLATION_MERCADOPAGO_CHECK_FAILED", safeErrorMetadata(error))
    mercadoPagoCheck = { kind: "unverified", reason: "provider_error" }
  }
  if (mercadoPagoCheck.kind === "approved_payment") {
    return NextResponse.json(
      {
        error:
          "Mercado Pago informa un pago aprobado para este pedido. No se canceló: quedó registrado en Incidentes de pago para revisarlo.",
      },
      { status: 409 },
    )
  }
  if (mercadoPagoCheck.kind === "payment_in_process") {
    return NextResponse.json(
      { error: "El pedido tiene un pago en proceso en Mercado Pago. No se puede cancelar hasta que se resuelva." },
      { status: 409 },
    )
  }
  if (mercadoPagoCheck.kind === "unverified") {
    return NextResponse.json(
      { error: "No pudimos verificar los pagos del pedido con Mercado Pago. No se canceló; reintentá en unos minutos." },
      { status: 503 },
    )
  }

  const cancellation = forceCancel
    ? await auth.admin.rpc("super_admin_cancel_order", {
      p_order_id: orderId,
      p_actor_id: auth.user.id,
      p_reason_code: reasonCode,
      p_reason_text: reasonText,
    })
    : await auth.admin.rpc("admin_cancel_order", {
      p_order_id: orderId,
      p_admin_id: auth.user.id,
      p_admin_role: auth.profile.rol,
      p_action: action,
      p_reason_code: reasonCode,
      p_reason_text: reasonText,
    })
  const { data: order, error: cancellationError } = cancellation

  if (cancellationError || !order) {
    const message = cancellationError?.message ?? ""

    if (message.includes("ORDER_NOT_FOUND")) {
      return NextResponse.json({ error: "No encontramos el pedido." }, { status: 404 })
    }
    if (message.includes("ORDER_ALREADY_CANCELLED")) {
      return NextResponse.json({ error: "El pedido ya está cancelado." }, { status: 409 })
    }
    if (message.includes("ORDER_ALREADY_INVOICED")) {
      return NextResponse.json(
        {
          error:
            "El pedido ya fue facturado: no se puede cancelar desde acá. Usá el flujo de Nota de Crédito.",
        },
        { status: 409 },
      )
    }
    if (message.includes("ORDER_ALREADY_DISPATCHED")) {
      return NextResponse.json(
        { error: "El pedido ya se entregó al transportista: no se puede cancelar como una compra estándar." },
        { status: 409 },
      )
    }
    if (
      message.includes("ANDREANI_CREATION_IN_PROGRESS") ||
      message.includes("ANDREANI_RECONCILIATION_REQUIRED")
    ) {
      return NextResponse.json(
        {
          error:
            "El pedido tiene una creación de envío en curso o pendiente de conciliación. Resolvé primero el estado de Andreani antes de cancelar.",
        },
        { status: 409 },
      )
    }
    if (message.includes("ORDER_ALREADY_PAID_USE_CANCEL")) {
      return NextResponse.json(
        { error: "Este pedido ya tiene pago confirmado: usá \"Cancelar pedido\"." },
        { status: 409 },
      )
    }
    if (message.includes("ORDER_NOT_PAID_USE_REJECT")) {
      return NextResponse.json(
        { error: "Este pedido no tiene pago confirmado: usá \"Rechazar pedido\"." },
        { status: 409 },
      )
    }
    if (message.includes("INVALID_REASON")) {
      return NextResponse.json({ error: "Indicá un motivo válido." }, { status: 400 })
    }
    if (message.includes("SUPER_ADMIN_REQUIRED")) {
      return NextResponse.json({ error: "Sólo Super Admin puede forzar la cancelación." }, { status: 403 })
    }
    if (message.includes("MERCADOPAGO_PAYMENT_EVIDENCE_PRESENT")) {
      return NextResponse.json(
        { error: "Hay un pago de Mercado Pago aprobado o en proceso para este pedido. No se canceló: revisá Incidentes de pago." },
        { status: 409 },
      )
    }
    if (message.includes("MERCADOPAGO_VERIFICATION_REQUIRED")) {
      return NextResponse.json(
        { error: "La verificación con Mercado Pago venció antes de cancelar. Reintentá la acción." },
        { status: 409 },
      )
    }
    if (message.includes("CREDIT_RESTITUTION_NOT_VERIFIED")) {
      return NextResponse.json(
        { error: "No se pudo restituir el saldo a favor del cliente. El pedido no se canceló; reintentá en unos minutos." },
        { status: 409 },
      )
    }
    if (message.includes("CANCELLATION_REASON_REQUIRED")) {
      return NextResponse.json({ error: "Indicá un motivo de al menos 10 caracteres." }, { status: 400 })
    }

    return NextResponse.json(
      { error: "No se pudo procesar la acción de forma segura." },
      { status: 500 },
    )
  }

  const updatedOrder = order as SupabasePedido

  // La campana del cliente la escribe la base (notify_customer_order_cancelled).
  await sendOrderStateEmail(updatedOrder)

  return NextResponse.json({
    order: updatedOrder,
    message: action === "reject" ? "Pedido rechazado." : "Pedido cancelado.",
  })
}
