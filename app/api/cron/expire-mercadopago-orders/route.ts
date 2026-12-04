import { NextResponse } from "next/server"

import {
  runCustomerCreditTopupReconciliation,
  type CustomerCreditTopupReconciliationReport,
} from "@/lib/mercadopago/customer-credit-topup-reconciliation"
import {
  runCancelledMercadoPagoOrderReconciliation,
  type CancelledOrderReconciliationReport,
} from "@/lib/orders/mercadopago-cancelled-order-reconciliation"
import { runMercadoPagoExpirationScan } from "@/lib/orders/mercadopago-expiration"
import { createAdminClient } from "@/lib/supabase/admin"

export async function GET(request: Request) {
  const cronSecret = process.env.CRON_SECRET
  const authorization = request.headers.get("authorization")

  if (!cronSecret) {
    return NextResponse.json(
      { error: "La tarea programada no está configurada." },
      { status: 503 },
    )
  }

  if (authorization !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: "No autorizado." }, { status: 401 })
  }

  const admin = createAdminClient()
  const scan = await runMercadoPagoExpirationScan(admin)

  // Cargas de saldo: conciliación con Mercado Pago (nunca un vencimiento
  // ciego). El historial público de cargas sigue siendo de sólo lectura.
  let topups: CustomerCreditTopupReconciliationReport
  try {
    topups = await runCustomerCreditTopupReconciliation(admin)
  } catch (error) {
    console.error("CUSTOMER_CREDIT_TOPUP_RECONCILIATION_FAILED", {
      name: error instanceof Error ? error.name : "unknown",
    })
    topups = {
      status: "failed", examined: 0, credited: 0, expired: 0, reconciled: 0, protectedTopups: 0,
      incompletePaymentSearches: 0, unverifiableTopups: 0, incidentsRecorded: 0, errors: 1,
    }
  }

  // Pedidos cancelados sin pago confirmado: verificación posterior contra
  // Mercado Pago (aprobaciones tardías sin webhook). Nunca reactiva ni reintegra.
  let cancelledOrders: CancelledOrderReconciliationReport
  try {
    cancelledOrders = await runCancelledMercadoPagoOrderReconciliation(admin)
  } catch (error) {
    console.error("MERCADOPAGO_CANCELLED_ORDER_RECONCILIATION_FAILED", {
      name: error instanceof Error ? error.name : "unknown",
    })
    cancelledOrders = {
      status: "failed", examined: 0, approvedPaymentAlerts: 0, reconciled: 0, unverifiable: 0,
      protectedOrders: 0, incompletePaymentSearches: 0, errors: 1,
    }
  }

  // Contrato de la respuesta (lo consume el timer de systemd con
  // `curl --fail`: sólo distingue 2xx de error; el cuerpo queda para
  // diagnóstico manual). Ver MercadoPagoExpirationRunStatus.
  // - 200 status=complete: recorrido completo, todo verificado.
  // - 200 status=partial: todo lo examinado se verificó; quedan pedidos para
  //   la próxima corrida (tope de pedidos o de tiempo). pendingProcessing=true.
  // - 503 status=degraded: algún pedido quedó sin verificar (búsqueda de
  //   pagos incompleta), una alerta de pago aprobado no se registró o quedó
  //   un reintegro de saldo/beneficio pendiente (restitutionsPending != 0, se
  //   reintenta en la próxima corrida). Nada se canceló sin evidencia; la
  //   conciliación NO está completa.
  // - 500 status=failed: corrida interrumpida por la base o avance del
  //   cursor sin confirmar.
  // `status` describe los pedidos; `topups` la conciliación de cargas de saldo
  // (mismos estados). El código HTTP refleja el peor de los dos.
  const result = {
    status: scan.status,
    stopReason: scan.stopReason,
    pendingProcessing: scan.pendingProcessing,
    expired: scan.expired,
    examined: scan.examined,
    protectedOrders: scan.protectedOrders,
    incompletePaymentSearches: scan.incompletePaymentSearches,
    incidentsRecorded: scan.incidentsRecorded,
    incidentFailures: scan.incidentFailures,
    orderErrors: scan.orderErrors,
    restitutionsRecovered: scan.restitutionsRecovered,
    restitutionsPending: scan.restitutionsPending,
    progressPersisted: scan.progressPersisted,
    topups,
    cancelledOrders,
  }
  if (cancelledOrders.status === "failed" && scan.status !== "failed" && topups.status !== "failed") {
    return NextResponse.json(
      { ok: false, error: "La conciliación de pedidos cancelados de Mercado Pago se interrumpió.", ...result },
      { status: 500 },
    )
  }
  if (topups.status === "failed" && scan.status !== "failed") {
    return NextResponse.json(
      { ok: false, error: "La conciliación de cargas de saldo de Mercado Pago se interrumpió.", ...result },
      { status: 500 },
    )
  }
  if (scan.status === "failed") {
    return NextResponse.json(
      {
        ok: false,
        error: scan.progressPersisted
          ? "La corrida de vencimientos de Mercado Pago se interrumpió."
          : "El avance del recorrido de Mercado Pago no pudo guardarse.",
        ...result,
      },
      { status: 500 },
    )
  }
  if (scan.status === "degraded") {
    return NextResponse.json(
      { ok: false, error: "Hay pedidos de Mercado Pago sin verificar en esta corrida.", ...result },
      { status: 503 },
    )
  }
  if (topups.status === "degraded") {
    return NextResponse.json(
      { ok: false, error: "Hay cargas de saldo de Mercado Pago sin verificar en esta corrida.", ...result },
      { status: 503 },
    )
  }
  if (cancelledOrders.status === "degraded") {
    return NextResponse.json(
      { ok: false, error: "Hay pedidos cancelados de Mercado Pago sin verificar en esta corrida.", ...result },
      { status: 503 },
    )
  }

  return NextResponse.json({ ok: true, ...result })
}
