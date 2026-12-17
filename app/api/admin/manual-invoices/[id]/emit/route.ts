import { UUID_PATTERN, authorizeManualInvoicing, emitManualInvoiceResponse, jsonError } from "@/lib/admin/manual-invoices-api"

export const runtime = "nodejs"

/**
 * Reintento de emisión de una factura confirmada. Si ya hay un número pedido
 * a ARCA, primero se concilia: nunca se pide otro número sin verificarlo.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authorizeManualInvoicing(request)
  if ("error" in auth) return auth.error
  const { id } = await params
  if (!UUID_PATTERN.test(id)) return jsonError("Factura inválida.")
  return emitManualInvoiceResponse(auth.admin, id)
}
