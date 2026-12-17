import {
  NO_STORE,
  UUID_PATTERN,
  authorizeManualInvoicing,
  jsonError,
  manualInvoiceErrorResponse,
  readJsonObject,
} from "@/lib/admin/manual-invoices-api"

export const runtime = "nodejs"

/**
 * Descarta un borrador o una factura confirmada que nunca llegó a ARCA. La
 * venta externa registrada (si la hubo) se conserva y puede facturarse luego
 * o anularse desde Ventas externas.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authorizeManualInvoicing(request)
  if ("error" in auth) return auth.error
  const { id } = await params
  if (!UUID_PATTERN.test(id)) return jsonError("Factura inválida.")

  const body = await readJsonObject(request)
  const reason = typeof body?.reason === "string" ? body.reason.trim() : ""
  if (reason.length < 5 || reason.length > 500) return jsonError("Indicá el motivo (al menos 5 caracteres).")

  const { data, error } = await auth.admin.rpc("discard_manual_invoice", {
    p_id: id,
    p_actor_id: auth.user.id,
    p_reason: reason,
  })
  if (error) return manualInvoiceErrorResponse(error.message, "discard")
  return Response.json({ invoice: data }, { headers: NO_STORE })
}
