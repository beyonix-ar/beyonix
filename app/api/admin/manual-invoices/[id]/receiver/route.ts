import {
  NO_STORE,
  UUID_PATTERN,
  authorizeManualInvoicing,
  jsonError,
  manualInvoiceErrorResponse,
  parseManualInvoicePayload,
  readJsonObject,
} from "@/lib/admin/manual-invoices-api"

export const runtime = "nodejs"

/**
 * Corrige el receptor de una factura confirmada que ARCA todavía no recibió
 * (por ejemplo, documento rechazado). El detalle y los importes no cambian.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authorizeManualInvoicing(request)
  if ("error" in auth) return auth.error
  const { id } = await params
  if (!UUID_PATTERN.test(id)) return jsonError("Factura inválida.")

  const body = await readJsonObject(request)
  const reason = typeof body?.reason === "string" ? body.reason.trim() : ""
  if (reason.length < 5 || reason.length > 500) return jsonError("Indicá el motivo de la corrección (al menos 5 caracteres).")
  // Reutiliza la validación de forma del borrador para receptor y domicilio.
  const parsed = parseManualInvoicePayload({
    sale_mode: "new_sale",
    channel: "other",
    payment_method: "other",
    sale_date: "2000-01-01",
    receiver: body?.receiver,
    include_address: body?.include_address,
    address: body?.address,
    items: [{ kind: "custom", description: "-", quantity: 1, unit_price: 0 }],
  })
  if (!parsed.ok) return jsonError(parsed.error)

  const { data, error } = await auth.admin.rpc("update_manual_invoice_receiver", {
    p_id: id,
    p_actor_id: auth.user.id,
    p_receiver: parsed.payload.receiver,
    p_include_address: parsed.payload.include_address,
    p_address: parsed.payload.address,
    p_reason: reason,
  })
  if (error) return manualInvoiceErrorResponse(error.message, "receiver")
  return Response.json({ invoice: data }, { headers: NO_STORE })
}
