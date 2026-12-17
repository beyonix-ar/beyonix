import {
  NO_STORE,
  UUID_PATTERN,
  authorizeManualInvoicing,
  jsonError,
  manualInvoiceErrorResponse,
  readJsonObject,
} from "@/lib/admin/manual-invoices-api"

export const runtime = "nodejs"

/** Cancela una NC que ARCA nunca recibió (libera el importe acreditable). */
export async function POST(request: Request, { params }: { params: Promise<{ id: string; noteId: string }> }) {
  const auth = await authorizeManualInvoicing(request)
  if ("error" in auth) return auth.error
  const { id, noteId } = await params
  if (!UUID_PATTERN.test(id) || !UUID_PATTERN.test(noteId)) return jsonError("Comprobante inválido.")

  const body = await readJsonObject(request)
  const reason = typeof body?.reason === "string" ? body.reason.trim() : ""
  if (reason.length < 5 || reason.length > 500) return jsonError("Indicá el motivo (al menos 5 caracteres).")

  const { data: note, error: loadError } = await auth.admin.from("manual_credit_notes").select("id")
    .eq("id", noteId).eq("manual_invoice_id", id).maybeSingle()
  if (loadError) return manualInvoiceErrorResponse(loadError.message, "credit_note_cancel_load")
  if (!note) return jsonError("La nota de crédito no existe.", 404)

  const { data, error } = await auth.admin.rpc("cancel_manual_credit_note", {
    p_id: noteId,
    p_actor_id: auth.user.id,
    p_reason: reason,
  })
  if (error) return manualInvoiceErrorResponse(error.message, "credit_note_cancel")
  return Response.json({ creditNote: data }, { headers: NO_STORE })
}
