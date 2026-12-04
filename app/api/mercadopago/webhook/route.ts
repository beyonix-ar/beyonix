import { randomUUID } from "node:crypto"

import { NextResponse } from "next/server"
import { safeErrorMetadata } from "@/lib/security/safe-error"

import { reverseCustomerCreditForOrder } from "@/lib/customer-credit/server"
import { sendOrderStatusEmail } from "@/lib/email/send-order-status-email"
import { getOrderPreparationFollowUp } from "@/lib/orders/shipping-email-copy"
import {
  getMercadoPagoPayment,
  processCustomerCreditTopupPayment,
} from "@/lib/mercadopago/customer-credit-topups"
import {
  isInventoryConfirmationConflict,
  isMercadoPagoOrderAlreadyConfirmed,
  isMercadoPagoOrderCancelled,
  isMercadoPagoPaymentForOrder,
  MERCADOPAGO_APPROVED_AFTER_CANCELLATION_STATUS,
  MERCADOPAGO_STOCK_CONFLICT_PAYMENT_STATUS,
  MercadoPagoInventoryConflictError,
  processApprovedMercadoPagoOrderPayment,
} from "@/lib/mercadopago/order-payment"
import { parseMercadoPagoExternalReference } from "@/lib/mercadopago/order-reference"
import {
  recordApprovedPaymentWithoutConfirmation,
  type UnconfirmedPaymentReason,
} from "@/lib/mercadopago/unconfirmed-payment-alert"
import { processMercadoPagoPostConfirmationReversal } from "@/lib/mercadopago/post-confirmation-reversal"
import {
  claimMercadoPagoWebhookDelivery,
  releaseMercadoPagoWebhookDelivery,
} from "@/lib/mercadopago/webhook-replay"
import {
  getPaymentIdTail,
  logMercadoPagoWebhookError,
  logMercadoPagoWebhookRejection,
  MercadoPagoWebhookStageError,
  type MercadoPagoWebhookReferenceKind,
  type MercadoPagoWebhookStage,
} from "@/lib/mercadopago/webhook-log"
import { validateMercadoPagoWebhookSignature } from "@/lib/mercadopago/webhook-signature"
import { getMercadoPagoPaymentMedium } from "@/lib/mercadopago/payment-medium"
import { appendOrderAuditEvent } from "@/lib/orders/order-audit"
import { createAdminClient } from "@/lib/supabase/admin"
import { invalidateSiteSettingsCache } from "@/lib/site-settings"

interface OrderRow {
  id: number
  created_at?: string | null
  mercadopago_checkout_fingerprint?: string | null
  mercadopago_reference?: string | null
  mercadopago_reference_assigned_at?: string | null
  estado: string
  total?: number | null
  external_amount_due?: number | null
  credit_balance_used?: number | null
  cliente_email: string | null
  cliente_nombre: string | null
  financial_status?: string | null
  payment_method_id?: string | null
  payment_id?: string | null
  payment_status?: string | null
  payment_confirmed_amount?: number | null
  pricing_snapshot?: { mercadoPagoModality?: string | null } | null
  shipping_provider?: string | null
  envio_proveedor?: string | null
}

const WEBHOOK_ORDER_COLUMNS =
  "id, created_at, estado, total, external_amount_due, credit_balance_used, cliente_email, cliente_nombre, financial_status, payment_method_id, payment_id, payment_status, payment_confirmed_amount, mercadopago_checkout_fingerprint, mercadopago_reference, mercadopago_reference_assigned_at, shipping_provider, envio_proveedor, pricing_snapshot"

/** La transición condicional no aplicó: el pedido cambió entre la lectura y el UPDATE. */
const ORDER_STATE_CHANGED = Symbol("order_state_changed")

/**
 * Relecturas por entrega: cubren una carrera (cron, reemplazo u otro webhook)
 * y su consecuencia inmediata; si el pedido sigue cambiando, queda como
 * incidencia y Mercado Pago reintenta más tarde.
 */
const MAX_ORDER_SETTLEMENT_ATTEMPTS = 3

function getPaymentId(url: URL, body: unknown) {
  const topic = url.searchParams.get("topic") || url.searchParams.get("type")
  const queryId = url.searchParams.get("id") || url.searchParams.get("data.id")

  if (topic === "payment" && queryId) {
    return queryId
  }

  if (body && typeof body === "object") {
    const record = body as {
      type?: string
      topic?: string
      data?: { id?: string | number }
      resource?: string
    }

    if ((record.type === "payment" || record.topic === "payment") && record.data?.id) {
      return String(record.data.id)
    }

    if (record.resource?.includes("/payments/")) {
      return record.resource.split("/").pop() || null
    }
  }

  return null
}

async function handleWebhook(request: Request) {
  let replayClaim: string | null = null
  // Sólo para el registro estructurado (lib/mercadopago/webhook-log.ts):
  // la etapa avanza junto al procesamiento y nunca cambia una respuesta.
  const correlationId = randomUUID()
  let stage: MercadoPagoWebhookStage = "configuration"
  let loggedPaymentId: string | null = null
  let referenceKind: MercadoPagoWebhookReferenceKind = "unknown"

  try {
    const webhookSecret = process.env.MERCADOPAGO_WEBHOOK_SECRET
    if (!webhookSecret?.trim()) {
      logMercadoPagoWebhookRejection(
        { category: "webhook_not_configured", recoverability: "recoverable" },
        { correlationId, stage, httpStatus: 503 },
      )
      return NextResponse.json(
        { error: "Webhook de Mercado Pago no configurado." },
        { status: 503 },
      )
    }

    const url = new URL(request.url)
    let body: unknown = null

    try {
      body = await request.json()
    } catch {
      body = null
    }

    const paymentId = getPaymentId(url, body)

    if (!paymentId) {
      return NextResponse.json({ ok: true })
    }

    loggedPaymentId = paymentId
    stage = "signature"
    const signatureValidation = validateMercadoPagoWebhookSignature(
      request,
      paymentId,
      webhookSecret,
    )

    if (!signatureValidation.valid || !signatureValidation.requestId) {
      // Firma alterada o secreto desactualizado: sin revisar no se distingue.
      logMercadoPagoWebhookRejection(
        { category: "invalid_signature", recoverability: "indeterminate" },
        { correlationId, stage, httpStatus: 401, paymentId },
      )
      return NextResponse.json(
        { error: "Firma de webhook inválida." },
        { status: 401 },
      )
    }

    replayClaim = claimMercadoPagoWebhookDelivery(
      paymentId,
      signatureValidation.requestId,
    )
    if (!replayClaim) {
      return NextResponse.json({ ok: true, duplicated: true })
    }

    stage = "fetch_payment"
    const payment = await getMercadoPagoPayment(paymentId)

    // A) credit-topup:<uuid> -> carga de saldo.
    // B) order:<uuid>        -> orden por mercadopago_reference (órdenes nuevas).
    // C) numérica            -> camino legado por id; isMercadoPagoPaymentForOrder
    //    la rechaza si la orden nació con UUID.
    const externalReference = parseMercadoPagoExternalReference(payment.external_reference)
    referenceKind = externalReference.kind
    if (externalReference.kind === "credit_topup") stage = "credit_topup"

    if (externalReference.kind === "credit_topup") {
      const result = await processCustomerCreditTopupPayment(payment)
      return NextResponse.json({ ok: true, ...result })
    }

    if (externalReference.kind === "invalid") {
      console.log("Webhook sin external_reference válido", { paymentIdTail: getPaymentIdTail(String(payment.id)) })
      return NextResponse.json({ ok: true })
    }

    stage = "order_lookup"
    const supabase = createAdminClient()

    const orderQuery = supabase
      .from("ordenes")
      .select(WEBHOOK_ORDER_COLUMNS)
    const { data: order, error: orderError } = await (
      externalReference.kind === "order"
        ? orderQuery.eq("mercadopago_reference", externalReference.reference)
        : orderQuery.eq("id", externalReference.orderId)
    ).single()

    // PGRST116 = .single() sin fila: la referencia no corresponde a ningún
    // pedido actual. Cualquier otro error es de la base. Ambos siguen
    // respondiendo 500 (Mercado Pago reintenta); sólo se distinguen en el log.
    if (orderError && orderError.code !== "PGRST116") {
      throw orderError
    }
    if (!order) {
      throw new MercadoPagoWebhookStageError({
        category: "order_not_found",
        recoverability: "indeterminate",
      })
    }

    const orderRow = order as OrderRow
    const orderId = orderRow.id

    if (orderRow.payment_method_id !== "mercadopago") {
      console.warn("Webhook de Mercado Pago para una orden de otro medio", {
        orderId,
        paymentIdTail: getPaymentIdTail(String(payment.id)),
        paymentMethodId: orderRow.payment_method_id,
      })
      return NextResponse.json({ ok: true, ignored: true })
    }

    // Una referencia numérica es el id de la orden y los ids pueden
    // reutilizarse (reinicio de numeración): un pago de una orden anterior con
    // el mismo número nunca puede confirmar, marcar en conflicto ni reintegrar
    // la orden actual. 200 a propósito: reintentar no lo cambia.
    if (!isMercadoPagoPaymentForOrder(payment, orderRow)) {
      console.warn("MERCADOPAGO_WEBHOOK_PAYMENT_NOT_FOR_ORDER", {
        orderId,
        paymentIdTail: getPaymentIdTail(String(payment.id)),
        paymentStatus: payment.status,
      })
      return NextResponse.json({ ok: true, ignored: true, reason: "payment_not_for_order" })
    }

    // Cada transición local es un compare-and-set (UPDATE condicional sobre el
    // estado leído). Si afecta cero filas, otro proceso (cron de vencimiento,
    // reemplazo de checkout, cancelación, otro webhook) cambió el pedido en
    // el medio: NUNCA se asume un duplicado. Se relee el pedido y se decide
    // con su estado efectivo (confirmado con este pago = duplicado real; con
    // otro pago o cancelado = incidencia durable). No hay atomicidad posible
    // entre Mercado Pago y la base: lo que no se resuelve en el momento queda
    // como incidencia o como 500 para que Mercado Pago reintente.
    const recordUnconfirmedApproval = async (row: OrderRow, reason: UnconfirmedPaymentReason) => {
      stage = "incident"
      await recordApprovedPaymentWithoutConfirmation(supabase, row, payment, { reason })
    }

    const settleOrderPayment = async (orderRow: OrderRow): Promise<Response | typeof ORDER_STATE_CHANGED> => {
      if (isMercadoPagoOrderAlreadyConfirmed(orderRow)) {
        stage = "refund_audit"
        // La orden ya se confirmó -- pero un reintegro/contracargo NOTIFICADO
        // por Mercado Pago sobre ESE MISMO pago tiene que quedar registrado
        // igual: el dinero ya salió de la cuenta de BEYONIX aunque el pedido
        // siga marcado como pagado. Procesamiento común con la conciliación
        // periódica (lib/mercadopago/post-confirmation-reversal.ts): valida
        // identidad, referencia, importe y moneda; registra payment_status y
        // auditoría de forma atómica e idempotente; contracargo = incidencia
        // única; reintegros total/parcial = auditoría de refunds. Nunca toca
        // stock/saldo/envío ni hace un POST de reintegro. Una falla de
        // persistencia (p. ej. mantenimiento) lanza: 500 y Mercado Pago
        // reintenta; si no reintenta, la conciliación lo recupera.
        const samePayment = orderRow.payment_id === String(payment.id)
        const reversal = await processMercadoPagoPostConfirmationReversal(supabase, orderRow, payment, {
          detectedBy: "mercadopago_webhook",
        })
        if (reversal.kind === "evidence_invalid") {
          console.error("MERCADOPAGO_POST_CONFIRMATION_REVERSAL_EVIDENCE_INVALID", {
            orderId,
            paymentIdTail: getPaymentIdTail(String(payment.id)),
            paymentStatus: payment.status,
            problem: reversal.problem,
            incidentRecorded: reversal.incidentRecorded,
          })
        } else if (reversal.kind === "processed" && reversal.unknownRefunds > 0) {
          console.error("MERCADOPAGO_EXTERNAL_REFUND_DETECTED", {
            orderId,
            paymentIdTail: getPaymentIdTail(String(payment.id)),
            unknownRefunds: reversal.unknownRefunds,
          })
        }

        // Pedido ya confirmado con OTRO pago aprobado: posible doble cobro.
        // Antes se respondía "duplicated" y el segundo pago desaparecía del
        // seguimiento; ahora queda una incidencia durable e idempotente por pago.
        if (!samePayment && payment.status === "approved") {
          await recordUnconfirmedApproval(orderRow, "order_confirmed_with_other_payment")
          return NextResponse.json({
            ok: true,
            paymentConfirmed: false,
            reason: "order_confirmed_with_other_payment",
          })
        }

        return NextResponse.json({ ok: true, duplicated: true })
      }

      // Medio REAL del pago (tipo, marca y cuotas) frente a la modalidad que
      // eligió el cliente. Sólo trazabilidad: nunca rechaza un pago aprobado.
      const paymentMedium = getMercadoPagoPaymentMedium(
        payment,
        orderRow.pricing_snapshot?.mercadoPagoModality,
      )
      const paymentPayload = {
        payment_id: String(payment.id),
        payment_status: payment.status,
        // Medio a nivel BEYONIX (transferencia / mercadopago): no cambia.
        payment_method_id: "mercadopago",
        // Tipo real de Mercado Pago (credit_card, debit_card, account_money…).
        // La marca (visa, master…) queda en mercadopago_payment_snapshot.
        payment_type_id: paymentMedium.payment_type_id,
      }

      // P1: una orden cancelada (checkout expirado, cancelación de cliente o de
      // admin) es un estado terminal -- un pago aprobado tardío sobre la MISMA
      // preferencia (reintento con otra tarjeta en Checkout Pro, o simple
      // latencia del webhook) NUNCA la resucita a pagada. El dinero es real: se
      // registra en auditoría para reconciliación manual, sin tocar
      // estado/financial_status/stock. isMercadoPagoOrderAlreadyConfirmed() no
      // cubre este caso porque la orden nunca llegó a confirmarse.
      if (payment.status === "approved" && isMercadoPagoOrderCancelled(orderRow)) {
        stage = "payment_update"
        // El PRIMER aprobado queda en el pedido (payment_status
        // approved_after_cancellation); cada aprobado, incluido un segundo
        // pago sobre el mismo pedido cancelado, deja además su incidencia.
        if (orderRow.payment_status !== MERCADOPAGO_APPROVED_AFTER_CANCELLATION_STATUS) {
          const { data: lateUpdatedOrder, error: lateUpdateError } = await supabase
            .from("ordenes")
            .update({
              ...paymentPayload,
              payment_status: MERCADOPAGO_APPROVED_AFTER_CANCELLATION_STATUS,
            } as never)
            .eq("id", orderId)
            .eq("estado", "cancelado")
            // neq nunca matchea NULL en SQL: sin el is.null, un pedido
            // cancelado sin payment_status quedaría sin marcar para siempre.
            .or(`payment_status.is.null,payment_status.neq.${MERCADOPAGO_APPROVED_AFTER_CANCELLATION_STATUS}`)
            .select("id")
            .maybeSingle()

          if (lateUpdateError) {
            console.error("MERCADOPAGO_APPROVED_AFTER_CANCELLATION_PERSIST_ERROR", {
              orderId,
              paymentIdTail: getPaymentIdTail(String(payment.id)),
              error: safeErrorMetadata(lateUpdateError),
            })
            throw lateUpdateError
          }

          // Otro proceso lo marcó (otro aprobado) o lo cambió: se relee.
          if (!lateUpdatedOrder) return ORDER_STATE_CHANGED

          stage = "audit"
          await appendOrderAuditEvent(supabase, {
            orderId,
            actorType: "system",
            action: "payment_approved_after_cancellation",
            previousStatus: orderRow.financial_status ?? "cancelled",
            newStatus: orderRow.financial_status ?? "cancelled",
            metadata: {
              provider: "mercadopago",
              paymentId: payment.id,
              paymentStatus: payment.status,
              transactionAmount: payment.transaction_amount ?? null,
              reason: "order_already_cancelled_requires_manual_reconciliation",
            },
          })
          console.error("MERCADOPAGO_APPROVED_PAYMENT_AFTER_CANCELLATION", {
            orderId,
            paymentIdTail: getPaymentIdTail(String(payment.id)),
          })
        }

        // Incidencia durable: visible en "Incidentes de pago", bloquea el
        // archivo del pedido y no se pierde si el webhook se repite (lanza si
        // no se pudo registrar -> 500 y Mercado Pago reintenta).
        await recordUnconfirmedApproval(orderRow, "order_cancelled_before_confirmation")

        // 200 a propósito, igual que approved_stock_conflict: reintentar el
        // mismo webhook no lo va a resolver, necesita criterio humano.
        return NextResponse.json({
          ok: true,
          paymentConfirmed: false,
          reason: "order_already_cancelled",
        })
      }

      if (payment.status !== "approved") {
        stage = "payment_update"
        await supabase
          .from("ordenes")
          .update(paymentPayload as never)
          .eq("id", orderId)
          .eq("estado", orderRow.estado)
          .eq(
            "financial_status",
            orderRow.financial_status ?? "pending_payment",
          )

        if (
          ["cancelled", "rejected"].includes(payment.status) &&
          Number(orderRow.credit_balance_used ?? 0) > 0
        ) {
          await reverseCustomerCreditForOrder(supabase, {
            orderId,
            description: "Reintegro de saldo por pago rechazado",
          })
        }

        return NextResponse.json({ ok: true })
      }

      stage = "confirmation"
      let paymentResult
      try {
        paymentResult = await processApprovedMercadoPagoOrderPayment(
        orderRow,
        payment,
        async (confirmedAmount) => {
          const confirmedAt =
            payment.date_approved ?? new Date().toISOString()
          const { data: updatedOrders, error: updateError } = await supabase
            .from("ordenes")
            .update({
              ...paymentPayload,
              paid_at: confirmedAt,
              estado: "pagado",
              cancelled_at: null,
              financial_status: "payment_confirmed",
              payment_confirmed_at: confirmedAt,
              payment_confirmed_amount: confirmedAmount,
              admin_visible_at: confirmedAt,
              // Costo REAL informado por Mercado Pago (distinto del % configurado
              // usado para armar el precio financiado): se persiste tal cual para
              // poder mostrar a futuro en Admin cliente pagó / costos MP / neto.
              mercadopago_payment_snapshot: {
                installments: paymentMedium.installments,
                transaction_amount: payment.transaction_amount ?? null,
                fee_details: payment.fee_details ?? null,
                transaction_details: payment.transaction_details ?? null,
                // Cargos reales discriminados (tasa exacta cobrada) y
                // liberación del dinero: histórico congelado de ESTE pago.
                charges_details: payment.charges_details ?? null,
                money_release_date: payment.money_release_date ?? null,
                money_release_status: payment.money_release_status ?? null,
                payment_type_id: paymentMedium.payment_type_id,
                payment_method_id: paymentMedium.payment_method_id,
                checkout_modality: paymentMedium.checkout_modality,
                matches_checkout_modality: paymentMedium.matches_checkout_modality,
              },
            } as never)
            .eq("id", orderId)
            .eq("estado", orderRow.estado)
            .eq(
              "financial_status",
              orderRow.financial_status ?? "pending_payment",
            )
            .select("id")

          if (updateError) {
            // El pago YA ocurrió: si el guardián de inventario rechaza la
            // confirmación (la reserva venció y otro checkout se llevó las
            // unidades), reintentar no lo arregla. Se distingue del resto de
            // los errores de base para marcarlo y frenar los reintentos de MP.
            if (isInventoryConfirmationConflict(updateError)) {
              throw new MercadoPagoInventoryConflictError(updateError)
            }
            throw updateError
          }
          return updatedOrders?.length === 1
        },
        )
      } catch (confirmationError) {
        if (!(confirmationError instanceof MercadoPagoInventoryConflictError)) {
          throw confirmationError
        }

        // El dinero YA está aprobado: si esta escritura falla (por ejemplo, un
        // constraint de la base que rechace el nuevo payment_status), no puede
        // quedar en silencio -- perderíamos la única evidencia persistida de
        // que hay un pago aprobado sin poder cumplirse.
        const { data: conflictMarkedRows, error: stockConflictUpdateError } = await supabase
          .from("ordenes")
          .update({
            ...paymentPayload,
            payment_status: MERCADOPAGO_STOCK_CONFLICT_PAYMENT_STATUS,
          } as never)
          .eq("id", orderId)
          .eq("estado", orderRow.estado)
          .eq("financial_status", orderRow.financial_status ?? "pending_payment")
          .select("id")

        if (stockConflictUpdateError) {
          console.error("MERCADOPAGO_APPROVED_PAYMENT_STOCK_CONFLICT_PERSIST_ERROR", {
            orderId,
            paymentIdTail: getPaymentIdTail(String(payment.id)),
            error: safeErrorMetadata(stockConflictUpdateError),
          })
          throw stockConflictUpdateError
        }
        // Cero filas: el pedido cambió en el medio; nunca se da por marcado.
        if (conflictMarkedRows?.length !== 1) return ORDER_STATE_CHANGED

        stage = "audit"
        await appendOrderAuditEvent(supabase, {
          orderId,
          actorType: "system",
          action: "payment_approved_stock_conflict",
          previousStatus: orderRow.financial_status ?? "pending_payment",
          newStatus: MERCADOPAGO_STOCK_CONFLICT_PAYMENT_STATUS,
          metadata: {
            provider: "mercadopago",
            paymentId: payment.id,
            paymentStatus: payment.status,
            reason: "inventory_unavailable_at_confirmation",
          },
        })

        console.error("MERCADOPAGO_APPROVED_PAYMENT_STOCK_CONFLICT", {
          orderId,
          paymentIdTail: getPaymentIdTail(String(payment.id)),
        })

        // 200 a propósito: el pago se registró y quedó marcado para resolución
        // manual. Devolver 500 sólo haría que Mercado Pago reintente un webhook
        // que nunca va a poder confirmarse.
        return NextResponse.json({
          ok: true,
          paymentConfirmed: false,
          reason: "stock_conflict",
        })
      }

      // La confirmación condicional afectó cero filas: NO es un duplicado.
      if (paymentResult.kind === "state_changed") return ORDER_STATE_CHANGED

      if (paymentResult.kind === "duplicate") {
        return NextResponse.json({ ok: true, duplicated: true })
      }

      if (
        paymentResult.kind === "amount_mismatch" ||
        paymentResult.kind === "currency_mismatch"
      ) {
        const mismatchStatus =
          paymentResult.kind === "amount_mismatch"
            ? "approved_amount_mismatch"
            : "approved_currency_mismatch"
        stage = "payment_update"
        const { data: mismatchUpdated, error: mismatchUpdateError } = await supabase
          .from("ordenes")
          .update({
            ...paymentPayload,
            payment_status: mismatchStatus,
          } as never)
          .eq("id", orderId)
          .eq("estado", orderRow.estado)
          .eq(
            "financial_status",
            orderRow.financial_status ?? "pending_payment",
          )
          .select("id")

        if (mismatchUpdateError) throw mismatchUpdateError
        if (mismatchUpdated?.length !== 1) return ORDER_STATE_CHANGED

        console.warn("Pago de Mercado Pago no confirmado por discrepancia", {
          orderId,
          paymentIdTail: getPaymentIdTail(String(payment.id)),
          result: paymentResult,
        })
        return NextResponse.json({
          ok: true,
          paymentConfirmed: false,
          reason: paymentResult.kind,
        })
      }

      // El costo real de este pago ya quedó en mercadopago_payment_snapshot: en
      // modo Automático la próxima venta lo usa (checkout lee siempre fresco;
      // esto sólo acorta la caché corta de lectura de esta instancia).
      invalidateSiteSettingsCache()

      stage = "audit"
      await appendOrderAuditEvent(supabase, {
        orderId,
        actorType: "system",
        action: "payment_confirmed",
        previousStatus: orderRow.financial_status ?? "pending_payment",
        newStatus: "payment_confirmed",
        metadata: {
          provider: "mercadopago",
          paymentId: payment.id,
          paymentStatus: payment.status,
          confirmedAmount: paymentResult.confirmedAmount,
          paymentTypeId: paymentMedium.payment_type_id,
          paymentMethodId: paymentMedium.payment_method_id,
          installments: paymentMedium.installments,
          checkoutModality: paymentMedium.checkout_modality,
        },
      })

      // Pagó con un tipo que no corresponde a la modalidad elegida (el caso
      // esperable: "Crédito" con Dinero en cuenta, que Checkout Pro no permite
      // excluir). El pago ya está aprobado y confirmado por el monto exacto: no
      // se rechaza, sólo queda marcado para revisión en la auditoría del pedido.
      if (paymentMedium.matches_checkout_modality === false) {
        await appendOrderAuditEvent(supabase, {
          orderId,
          actorType: "system",
          action: "payment_medium_outside_modality",
          previousStatus: "payment_confirmed",
          newStatus: "payment_confirmed",
          metadata: {
            provider: "mercadopago",
            paymentId: payment.id,
            checkoutModality: paymentMedium.checkout_modality,
            paymentTypeId: paymentMedium.payment_type_id,
            paymentMethodId: paymentMedium.payment_method_id,
            installments: paymentMedium.installments,
            reason: "review_payment_medium",
          },
        })
      }

      stage = "notification"
      await sendOrderStatusEmail({
        to: orderRow.cliente_email,
        subject: "Recibimos tu pedido en Beyonix",
        html: `
          <h1>Recibimos tu pedido</h1>
          <p>Hola ${orderRow.cliente_nombre ?? ""}, tu pedido fue recibido y está en preparación.</p>
          <p>${getOrderPreparationFollowUp(orderRow)}</p>
        `,
      })

      return NextResponse.json({ ok: true })
    }

    let currentOrder = orderRow
    for (let attempt = 1; ; attempt += 1) {
      const outcome = await settleOrderPayment(currentOrder)
      if (outcome !== ORDER_STATE_CHANGED) return outcome

      // Relectura del estado efectivo: un error o un pedido inexistente
      // lanzan (500, Mercado Pago reintenta); nunca se responde "duplicated".
      stage = "order_reload"
      const { data: reloaded, error: reloadError } = await supabase
        .from("ordenes")
        .select(WEBHOOK_ORDER_COLUMNS)
        .eq("id", orderId)
        .maybeSingle()
      if (reloadError) throw reloadError
      if (!reloaded) {
        throw new MercadoPagoWebhookStageError({
          category: "order_not_found",
          recoverability: "indeterminate",
        })
      }
      currentOrder = reloaded as OrderRow

      if (attempt >= MAX_ORDER_SETTLEMENT_ATTEMPTS) {
        // El pedido sigue cambiando: el aprobado queda como incidencia
        // durable (visible y recuperable) y se responde 500 para reintentar.
        if (payment.status === "approved") {
          await recordUnconfirmedApproval(currentOrder, "concurrent_state_change")
        }
        throw new MercadoPagoWebhookStageError({
          category: "concurrent_state_change",
          recoverability: "recoverable",
        })
      }
    }
  } catch (error) {
    if (replayClaim) releaseMercadoPagoWebhookDelivery(replayClaim)
    logMercadoPagoWebhookError(error, {
      correlationId,
      stage,
      httpStatus: 500,
      paymentId: loggedPaymentId,
      referenceKind,
    })
    return NextResponse.json({ error: "Webhook error" }, { status: 500 })
  }
}

export async function POST(request: Request) {
  return handleWebhook(request)
}

export async function GET(request: Request) {
  void request
  return NextResponse.json(
    { error: "Método no permitido. Use Webhooks POST firmados." },
    { status: 405, headers: { Allow: "POST" } },
  )
}
