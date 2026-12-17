import {
  UUID_PATTERN,
  authorizeManualInvoicing,
  emitManualCreditNoteResponse,
  jsonError,
  loadManualInvoice,
  manualInvoiceErrorResponse,
} from "@/lib/admin/manual-invoices-api"
import type { ManualCreditNoteRow } from "@/lib/arca/manual-invoice"

export const runtime = "nodejs"

/** Reintento (o conciliación) de una NC C de factura manual. */
export async function POST(request: Request, { params }: { params: Promise<{ id: string; noteId: string }> }) {
  const auth = await authorizeManualInvoicing(request)
  if ("error" in auth) return auth.error
  const { id, noteId } = await params
  if (!UUID_PATTERN.test(id) || !UUID_PATTERN.test(noteId)) return jsonError("Comprobante inválido.")

  const { data, error } = await auth.admin.from("manual_credit_notes").select("*")
    .eq("id", noteId).eq("manual_invoice_id", id).maybeSingle()
  if (error) return manualInvoiceErrorResponse(error.message, "credit_note_load")
  if (!data) return jsonError("La nota de crédito no existe.", 404)
  let invoice
  try {
    invoice = await loadManualInvoice(auth.admin, id)
  } catch {
    return jsonError("No se pudo recuperar la factura.", 500)
  }
  if (!invoice) return jsonError("La factura no existe.", 404)
  return emitManualCreditNoteResponse(auth.admin, invoice, data as ManualCreditNoteRow)
}
