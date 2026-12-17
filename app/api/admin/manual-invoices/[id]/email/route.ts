import {
  NO_STORE,
  UUID_PATTERN,
  authorizeManualInvoicing,
  jsonError,
  manualInvoiceErrorResponse,
  readJsonObject,
  runVoucherEmailQueueOnce,
  voucherEmailEnabled,
} from "@/lib/admin/manual-invoices-api"

export const runtime = "nodejs"

/**
 * Envía o reenvía por correo la factura manual autorizada (o una NC). Usa la
 * cola de comprobantes (idempotencia por generación y huella del contenido):
 * un error de correo nunca vuelve a emitir el comprobante.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authorizeManualInvoicing(request)
  if ("error" in auth) return auth.error
  const { id } = await params
  if (!UUID_PATTERN.test(id)) return jsonError("Factura inválida.")
  if (!voucherEmailEnabled()) {
    return jsonError("El envío de comprobantes por correo está desactivado (ARCA_VOUCHER_EMAIL_ENABLED). Descargá el PDF y envialo manualmente.", 503)
  }

  const body = await readJsonObject(request)
  const noteId = typeof body?.note_id === "string" && body.note_id ? body.note_id : null
  if (noteId && !UUID_PATTERN.test(noteId)) return jsonError("Nota de crédito inválida.")
  const recipient = typeof body?.recipient === "string" ? body.recipient.trim() : ""
  const reason = typeof body?.reason === "string" ? body.reason.trim() : ""
  if (recipient.length > 254 || reason.length > 500) return jsonError("Revisá el email y el motivo.")

  const { data, error } = await auth.admin.rpc("request_manual_voucher_email", {
    p_invoice_id: id,
    p_note_id: noteId,
    p_actor_id: auth.user.id,
    p_recipient: recipient || null,
    p_reason: reason || null,
  })
  if (error) return manualInvoiceErrorResponse(error.message, "email")
  const delivery = (Array.isArray(data) ? data[0] : data) as { id: string } | null

  await runVoucherEmailQueueOnce(auth.admin)
  const { data: current } = delivery
    ? await auth.admin.from("arca_voucher_emails")
      .select("id, status, recipient, last_error, review_reason, sent_at").eq("id", delivery.id).maybeSingle()
    : { data: null }
  return Response.json({ delivery: current ?? delivery }, { headers: NO_STORE })
}
