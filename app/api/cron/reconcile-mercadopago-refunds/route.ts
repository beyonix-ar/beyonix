import { NextResponse } from "next/server"

import { isCronRequestAuthorized } from "@/lib/auth/cron-auth"
import {
  runMercadoPagoPaymentReversalReconciliation,
  type PaymentReversalReconciliationReport,
} from "@/lib/mercadopago/payment-reversal-reconciliation"
import { runMercadoPagoRefundReconciliationBatch } from "@/lib/mercadopago/reconciliation-batch"
import { createAdminClient } from "@/lib/supabase/admin"

/**
 * Reconciliación por lote de refunds 'needs_reconciliation' y de reversiones
 * (reintegros externos y contracargos) sobre pagos ya confirmados, sin
 * depender del webhook. Reutiliza el mismo mecanismo de autorización que el
 * resto de los crons (CRON_SECRET, lib/auth/cron-auth.ts) -- falla cerrado si
 * no está configurado, igual que /api/cron/expire-transfer-orders y
 * /api/cron/andreani-sync-tracking.
 *
 * La unidad deploy/systemd/beyonix-reconcile-mercadopago-refunds.timer
 * (cada 5 minutos, `curl --fail`) recupera intentos de resultado incierto sin
 * repetir un POST a ciegas y verifica los pagos confirmados por lotes acotados
 * (lib/mercadopago/payment-reversal-reconciliation.ts). Nunca crea reintegros.
 * - 200: todo verificado (status complete o partial: quedan pagos para la
 *   próxima corrida).
 * - 503: algún pago quedó sin verificar o Mercado Pago ya no permite
 *   consultarlo (status degraded).
 * - 502/500: un lote no pudo reservarse (refunds / reversiones).
 */
export async function GET(request: Request) {
  if (
    !isCronRequestAuthorized(
      request.headers.get("authorization"),
      process.env.CRON_SECRET,
    )
  ) {
    return NextResponse.json({ error: "No autorizado." }, { status: 401 })
  }

  const admin = createAdminClient()
  let refunds: Awaited<ReturnType<typeof runMercadoPagoRefundReconciliationBatch>> | null = null
  try {
    refunds = await runMercadoPagoRefundReconciliationBatch(admin)
  } catch (error) {
    console.error("MERCADOPAGO_REFUND_RECONCILIATION_BATCH_ERROR", {
      message: error instanceof Error ? error.message : String(error),
    })
  }

  let reversals: PaymentReversalReconciliationReport
  try {
    reversals = await runMercadoPagoPaymentReversalReconciliation(admin)
  } catch (error) {
    console.error("MERCADOPAGO_PAYMENT_REVERSAL_RECONCILIATION_FAILED", {
      message: error instanceof Error ? error.message : String(error),
    })
    reversals = {
      status: "failed", examined: 0, reversalsRecorded: 0, incidentsRecorded: 0, invalidEvidence: 0,
      unverifiable: 0, notQueryable: 0, errors: 1,
    }
  }

  if (!refunds) {
    return NextResponse.json({ ok: false, error: "No se pudo reconciliar el lote.", reversals }, { status: 502 })
  }
  if (reversals.status === "failed") {
    return NextResponse.json(
      { ok: false, error: "La conciliación de reversiones de Mercado Pago se interrumpió.", ...refunds, reversals },
      { status: 500 },
    )
  }
  if (reversals.status === "degraded") {
    return NextResponse.json(
      { ok: false, error: "Hay pagos confirmados de Mercado Pago sin verificar en esta corrida.", ...refunds, reversals },
      { status: 503 },
    )
  }
  return NextResponse.json({ ok: true, ...refunds, reversals })
}
