import { NextResponse } from "next/server"

import { isCronRequestAuthorized } from "@/lib/auth/cron-auth"
import { buildFiscalVoucherPdf } from "@/lib/arca/admin-invoice-pdf"
import { buildManualVoucherPdf } from "@/lib/arca/manual-invoice-pdf"
import { arcaAutoInvoicingView, type ArcaAutoInvoicingControl } from "@/lib/arca/auto-invoicing-control"
import { getArcaConfigurationStatus, requireArcaConfiguration, type ArcaConfiguration } from "@/lib/arca/configuration"
import { ArcaConfigurationError } from "@/lib/arca/environment"
import { processArcaInvoiceQueue } from "@/lib/arca/invoice-automation"
import { processVoucherEmailQueue } from "@/lib/arca/voucher-email-delivery"
import { createWsfeInvoiceGateway } from "@/lib/arca/wsfe-invoice-gateway"
import { runAutomaticCancellationBatch, type AutomaticCancellationArca } from "@/lib/orders/automatic-cancellation"
import { sendEmailWithAttachment } from "@/lib/email/send-email-with-attachment"
import { resolveConfiguredSiteUrl } from "@/lib/site-url"
import { createAdminClient } from "@/lib/supabase/admin"

export const runtime = "nodejs"

/**
 * Worker de facturación automática: emite Factura C para las ventas que la
 * base encoló como facturables (pago confirmado + stock consumido). Idempotente
 * y serializado: correrlo dos veces a la vez nunca duplica un comprobante.
 * Después procesa las cancelaciones facturadas (NC C y reintegro); las que ya
 * tienen la NC C autorizada avanzan aunque ARCA o el control estén apagados.
 *
 * Kill switch: sólo emite con ARCA_AUTO_INVOICING_ENABLED=true. Mientras esté
 * apagado, las ventas quedan en "Facturación pendiente" (nada se pierde) y
 * Admin puede emitirlas a mano con el mismo servicio.
 *
 * Antes, e independiente del kill switch de emisión, envía por correo los
 * comprobantes ya autorizados (ARCA_VOUCHER_EMAIL_ENABLED=true). Un error de
 * correo nunca corta la facturación ni dispara otra emisión.
 */
async function deliverVoucherEmails() {
  if (process.env.ARCA_VOUCHER_EMAIL_ENABLED?.trim().toLowerCase() !== "true") return
  try {
    const admin = createAdminClient()
    const result = await processVoucherEmailQueue({
      rpc: async (fn, args) => {
        const { data, error } = await admin.rpc(fn, args)
        return { data, error }
      },
      buildPdf: (orderId, kind, creditNoteId) => buildFiscalVoucherPdf(admin, orderId, kind, creditNoteId),
      buildManualPdf: (invoiceId, creditNoteId) =>
        buildManualVoucherPdf(admin, invoiceId, creditNoteId ? "credit_note" : "invoice", creditNoteId),
      send: (payload) => sendEmailWithAttachment(payload),
      siteUrl: resolveConfiguredSiteUrl(),
    })
    if (result.claimed > 0 || result.enqueued > 0) console.info("ARCA_VOUCHER_EMAILS", result)
  } catch (cause) {
    console.error("ARCA_VOUCHER_EMAILS_ERROR", { message: cause instanceof Error ? cause.message : "UNEXPECTED_ERROR" })
  }
}

type CronArca =
  | { available: true; configuration: ArcaConfiguration }
  | { available: false; skipped?: string; error?: string; errors?: string[]; pendingInvoices?: number | null }

/**
 * ¿Puede esta corrida hablar con ARCA? Kill switch, configuración válida y
 * control automático activo en Admin. Si no, no se emite nada (ni Factura C
 * ni NC C), pero las cancelaciones con NC C ya autorizada siguen igual.
 */
async function resolveCronArca(admin: ReturnType<typeof createAdminClient>): Promise<CronArca> {
  if (process.env.ARCA_AUTO_INVOICING_ENABLED?.trim().toLowerCase() !== "true") {
    return { available: false, skipped: "ARCA_AUTO_INVOICING_ENABLED no está habilitado." }
  }
  // Mismo guard central que la emisión manual: sin configuración válida no
  // se toma ningún pedido de la cola ni se contacta a ARCA.
  let configuration: ArcaConfiguration
  try {
    configuration = requireArcaConfiguration()
  } catch (error) {
    if (!(error instanceof ArcaConfigurationError)) throw error
    console.error("ARCA_INVOICE_CRON_CONFIG_ERROR", { errors: error.errors })
    return { available: false, error: "Configuración ARCA inválida.", errors: error.errors }
  }
  const { data: control, error: controlError } = await admin
    .from("arca_auto_invoicing_control")
    .select("enabled, cutoff_at, updated_at")
    .eq("id", true)
    .single()
  if (controlError || !control) {
    return { available: false, error: "Control automático ARCA no disponible." }
  }
  if (!arcaAutoInvoicingView(control as ArcaAutoInvoicingControl, getArcaConfigurationStatus()).enabled) {
    // Nunca en silencio: ventas pagadas esperando Factura C con el automático
    // apagado quedan pendientes hasta que Admin las emita o active el control.
    const { count: pendingInvoices, error: pendingError } = await admin
      .from("ordenes")
      .select("id", { count: "exact", head: true })
      .in("invoice_status", ["pending", "error"])
      .is("invoice_cae", null)
    if (!pendingError && pendingInvoices) {
      console.warn("ARCA_AUTO_INVOICING_DISABLED_WITH_PENDING", { pendingInvoices })
    }
    return {
      available: false,
      skipped: "Facturación automática no activada en Admin.",
      pendingInvoices: pendingError ? null : pendingInvoices ?? 0,
    }
  }
  return { available: true, configuration }
}

export async function GET(request: Request) {
  if (!isCronRequestAuthorized(request.headers.get("authorization"), process.env.CRON_SECRET)) {
    return NextResponse.json({ error: "No autorizado." }, { status: 401 })
  }

  await deliverVoucherEmails()

  const admin = createAdminClient()
  const arca = await resolveCronArca(admin)

  let invoices: { authorized: number; failed: number } | null = null
  let cancellationArca: AutomaticCancellationArca = null
  if (arca.available) {
    const { configuration } = arca
    const gateway = createWsfeInvoiceGateway(configuration)
    const summary = await processArcaInvoiceQueue(admin, {
      gateway,
      pointOfSale: configuration.pointOfSale,
      limit: 50,
      deadlineMs: 45_000,
    })
    invoices = { authorized: summary.authorized, failed: summary.failed }
    cancellationArca = { gateway, pointOfSale: configuration.pointOfSale }
  }

  // Cancelaciones facturadas, en la misma corrida y después de facturar (una
  // cancelación previa a la factura sigue sola apenas llega el CAE). BX-1005:
  // el timer de cancelaciones nunca se instaló; éste es el único runner
  // (claim con lease + SKIP LOCKED, nunca dos workers sobre el mismo pedido).
  // Sin ARCA (cancellationArca = null) sólo avanzan las que ya tienen la NC C
  // autorizada; las que necesitan emitirla quedan bloqueadas y visibles.
  let cancellations: Awaited<ReturnType<typeof runAutomaticCancellationBatch>> | null = null
  let cancellationError = false
  try {
    cancellations = await runAutomaticCancellationBatch(admin, cancellationArca)
  } catch (cause) {
    cancellationError = true
    console.error("AUTO_CANCELLATION_BATCH_ERROR", { message: cause instanceof Error ? cause.message : "UNEXPECTED_ERROR" })
  }

  const body = arca.available
    ? { ...invoices, cancellations }
    : { skipped: arca.skipped, errors: arca.errors, pendingInvoices: arca.pendingInvoices, cancellations }
  // 503: el timer queda en "failed" y se ve en journalctl; lo ya emitido queda firme.
  if (cancellationError) {
    return NextResponse.json({ ok: false, ...body, error: "No se pudo procesar la cola de cancelaciones." }, { status: 503 })
  }
  if (!arca.available && arca.error) {
    return NextResponse.json({ ok: false, ...body, error: arca.error }, { status: 503 })
  }
  return NextResponse.json({ ok: true, ...body })
}
