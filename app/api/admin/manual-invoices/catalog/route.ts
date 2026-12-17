import { NO_STORE, authorizeManualInvoicing, manualInvoiceErrorResponse } from "@/lib/admin/manual-invoices-api"

export const runtime = "nodejs"

/**
 * Catálogo para cargar una venta: precio de lista (editable sólo en esa
 * factura), SKU, estado y stock. La disponibilidad real (descontando reservas
 * web) la vuelve a validar la base al confirmar.
 */
export async function GET(request: Request) {
  const auth = await authorizeManualInvoicing(request)
  if ("error" in auth) return auth.error

  const { data, error } = await auth.admin
    .from("productos")
    .select("id, nombre, sku, precio, activo, stock, producto_variantes(id, nombre, sku, activo, stock)")
    .order("nombre", { ascending: true })
  if (error) return manualInvoiceErrorResponse(error.message, "catalog")
  return Response.json({ products: data ?? [] }, { headers: NO_STORE })
}
