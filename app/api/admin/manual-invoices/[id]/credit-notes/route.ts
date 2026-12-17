import {
  UUID_PATTERN,
  authorizeManualInvoicing,
  emitManualCreditNoteResponse,
  idempotencyKeyFrom,
  jsonError,
  loadManualInvoice,
  manualInvoiceErrorResponse,
  readJsonObject,
} from "@/lib/admin/manual-invoices-api"
import type { ManualCreditNoteRow } from "@/lib/arca/manual-invoice"

export const runtime = "nodejs"

/**
 * Nota de Crédito C (total o parcial) sobre una factura manual autorizada.
 * Sólo es fiscal: no anula la venta externa ni devuelve stock (eso se hace en
 * Ventas externas). Idempotente por Idempotency-Key.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authorizeManualInvoicing(request)
  if ("error" in auth) return auth.error
  const { id } = await params
  if (!UUID_PATTERN.test(id)) return jsonError("Factura inválida.")

  const key = idempotencyKeyFrom(request)
  if (!key) return jsonError("No se pudo identificar la operación de forma segura.")
  const body = await readJsonObject(request)
  const amount = Number(body?.amount)
  const reason = typeof body?.reason === "string" ? body.reason.trim() : ""
  if (!Number.isFinite(amount) || amount <= 0) return jsonError("El importe debe ser mayor a cero.")
  if (reason.length < 5 || reason.length > 500) return jsonError("Indicá el motivo (al menos 5 caracteres).")

  const { data, error } = await auth.admin.rpc("create_manual_credit_note", {
    p_invoice_id: id,
    p_amount: Math.round(amount * 100) / 100,
    p_reason: reason,
    p_actor_id: auth.user.id,
    p_idempotency_key: key,
  })
  if (error) return manualInvoiceErrorResponse(error.message, "credit_note_create")
  const note = (Array.isArray(data) ? data[0] : data) as ManualCreditNoteRow

  let invoice
  try {
    invoice = await loadManualInvoice(auth.admin, id)
  } catch {
    return jsonError("La nota de crédito quedó creada pero no se pudo emitir. Reintentá desde el detalle.", 500)
  }
  if (!invoice) return jsonError("La factura no existe.", 404)
  if (note.status === "authorized") return Response.json({ status: "already_authorized" })
  return emitManualCreditNoteResponse(auth.admin, invoice, note)
}
