import {
  UUID_PATTERN,
  authorizeManualInvoicing,
  emitManualInvoiceResponse,
  jsonError,
  manualInvoiceErrorResponse,
  readJsonObject,
} from "@/lib/admin/manual-invoices-api"

export const runtime = "nodejs"

/**
 * Confirmación explícita: congela el detalle, registra la venta externa (con
 * o sin stock, o vincula la venta ya registrada) y emite la Factura C. La
 * confirmación es idempotente; si la emisión falla, la factura queda
 * confirmada y se reintenta desde "Emitir" sin volver a registrar la venta.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authorizeManualInvoicing(request)
  if ("error" in auth) return auth.error
  const { id } = await params
  if (!UUID_PATTERN.test(id)) return jsonError("Factura inválida.")

  const body = await readJsonObject(request)
  const version = Number(body?.expected_version)
  const total = Number(body?.expected_total)
  if (!Number.isInteger(version) || version < 1 || !Number.isFinite(total) || total <= 0) {
    return jsonError("Faltan la versión y el total vistos en la vista previa.")
  }

  const { error } = await auth.admin.rpc("confirm_manual_invoice", {
    p_id: id,
    p_actor_id: auth.user.id,
    p_expected_version: version,
    p_expected_total: total,
  })
  if (error) return manualInvoiceErrorResponse(error.message, "confirm")
  return emitManualInvoiceResponse(auth.admin, id)
}
