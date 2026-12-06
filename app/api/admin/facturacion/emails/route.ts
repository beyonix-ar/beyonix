import { requireAdmin } from "@/app/api/admin/clientes/_auth"

export const runtime = "nodejs"

/**
 * Correos de comprobantes que requieren atención (fallidos, sin
 * destinatario o en revisión por un envío sin confirmar) y los que siguen en
 * la cola. Los enviados no se listan.
 */
export async function GET(request: Request) {
  const auth = await requireAdmin(request)
  if ("error" in auth) return auth.error

  const { data, error } = await auth.admin
    .from("arca_voucher_emails")
    .select("id, voucher_key, order_id, voucher_kind, recipient, status, attempts, next_attempt_at, last_error, review_reason, delivery_uncertain, updated_at")
    .in("status", ["review", "failed", "skipped", "pending", "sending"])
    .order("updated_at", { ascending: false })
    .limit(100)
  if (error) {
    console.error("ADMIN_VOUCHER_EMAILS_LIST_ERROR", { code: error.code })
    return Response.json({ error: "No se pudieron cargar los envíos de comprobantes." }, { status: 500 })
  }
  return Response.json({ emails: data ?? [] }, { headers: { "Cache-Control": "no-store" } })
}
