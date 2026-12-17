import { NO_STORE, UUID_PATTERN, authorizeManualInvoicing, jsonError, manualInvoiceErrorResponse } from "@/lib/admin/manual-invoices-api"

export const runtime = "nodejs"

/**
 * Ventas externas ya registradas que todavía pueden facturarse: no anuladas,
 * con importe y sin una factura manual vigente. Facturarlas nunca vuelve a
 * mover stock.
 */
export async function GET(request: Request) {
  const auth = await authorizeManualInvoicing(request)
  if ("error" in auth) return auth.error

  const params = new URL(request.url).searchParams
  const search = params.get("q")?.trim() ?? ""
  // Al editar un borrador, sus propias ventas siguen disponibles.
  const exclude = params.get("exclude")
  if (search.length > 80) return jsonError("La búsqueda es demasiado larga.")
  if (exclude && !UUID_PATTERN.test(exclude)) return jsonError("Factura inválida.")

  let query = auth.admin
    .from("external_sales")
    .select("id, sale_number, sale_date, product_name, sku, quantity, gross_amount, customer_name, channel, channel_label, payment_method, stock_effect, status")
    .neq("status", "reversed")
    .gt("gross_amount", 0)
    .order("sale_date", { ascending: false })
    .order("sale_number", { ascending: false })
    .limit(100)
  if (search) {
    const safe = search.replace(/[%,()*]/g, " ")
    const number = search.replace(/^VE-?/i, "")
    const filters = [`product_name.ilike.%${safe}%`, `customer_name.ilike.%${safe}%`, `sku.ilike.%${safe}%`]
    if (/^\d{1,12}$/.test(number)) filters.push(`sale_number.eq.${Number(number)}`)
    query = query.or(filters.join(","))
  }
  const { data: sales, error } = await query
  if (error) return manualInvoiceErrorResponse(error.message, "external_sales")

  const ids = (sales ?? []).map((sale) => sale.id as string)
  let invoiced = new Set<string>()
  if (ids.length) {
    const { data: links, error: linkError } = await auth.admin
      .from("manual_invoice_items")
      .select("external_sale_id, manual_invoice_id, manual_invoices!inner(status)")
      .in("external_sale_id", ids)
      .neq("manual_invoices.status", "discarded")
    if (linkError) return manualInvoiceErrorResponse(linkError.message, "external_sales_links")
    invoiced = new Set((links ?? [])
      .filter((link) => link.manual_invoice_id !== exclude)
      .map((link) => link.external_sale_id as string))
  }
  return Response.json({ sales: (sales ?? []).filter((sale) => !invoiced.has(sale.id as string)) }, { headers: NO_STORE })
}
