import { requireAdmin } from "@/app/api/admin/clientes/_auth"
import { arcaCertificateStatus } from "@/lib/arca/certificate-status"
import { getArcaConfigurationStatus } from "@/lib/arca/configuration"
import { isArcaOperationallyExpected, type ArcaFiscalAlertSummary } from "@/lib/arca/fiscal-alerts"

export const runtime = "nodejs"

const NO_STORE = { "Cache-Control": "no-store" }

/**
 * Resumen de alertas fiscales para la campana de Admin: configuración ARCA,
 * vencimiento del certificado, correos de comprobantes fallidos y pedidos con
 * obligación fiscal pendiente (misma RPC que el listado y el contador de
 * Facturación). No contacta a ARCA ni expone secretos ni datos de clientes:
 * sólo estados, cantidades e ids de pedido.
 */
export async function GET(request: Request) {
  const auth = await requireAdmin(request)
  if ("error" in auth) return auth.error

  const [emails, obligations, control] = await Promise.all([
    auth.admin
      .from("arca_voucher_emails")
      .select("id", { count: "exact", head: true })
      .in("status", ["failed", "skipped", "review"]),
    auth.admin.rpc("admin_pending_fiscal_obligations").select("id, invoice_status, is_test_order"),
    auth.admin.from("arca_auto_invoicing_control").select("enabled").eq("id", true).maybeSingle(),
  ])
  if (emails.error || obligations.error || control.error) {
    console.error("ADMIN_ARCA_ALERTS_ERROR", {
      code: emails.error?.code ?? obligations.error?.code ?? control.error?.code ?? null,
    })
    return Response.json({ error: "No se pudo verificar el estado fiscal." }, { status: 503, headers: NO_STORE })
  }

  const configuration = getArcaConfigurationStatus()
  const certificate = arcaCertificateStatus(configuration)
  const rows = (obligations.data ?? []) as Array<{ id: number | string; invoice_status: string | null; is_test_order: boolean | null }>
  const summary: ArcaFiscalAlertSummary = {
    certificate: {
      state: certificate.state,
      threshold: certificate.threshold,
      expiresAt: certificate.expiresAt,
      label: certificate.label,
      message: certificate.message,
    },
    configuration: {
      expected: isArcaOperationallyExpected(process.env, {
        autoInvoicingEnabled: configuration.autoInvoicingEnabled,
        controlEnabled: control.data?.enabled === true,
      }),
      valid: configuration.configured,
    },
    failedEmails: emails.count ?? 0,
    // "Procesando" ya está en manos del worker; los pedidos de prueba no generan alertas.
    pendingObligationOrderIds: rows
      .filter((row) => row.invoice_status !== "processing" && row.is_test_order !== true)
      .map((row) => Number(row.id))
      .filter((id) => Number.isSafeInteger(id) && id > 0),
  }
  return Response.json({ alerts: summary }, { headers: NO_STORE })
}
