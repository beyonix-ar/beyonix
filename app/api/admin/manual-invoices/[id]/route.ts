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

type Context = { params: Promise<{ id: string }> }

/** Detalle completo: cabecera, ítems, notas de crédito, correos y trazabilidad. */
export async function GET(request: Request, { params }: Context) {
  const auth = await authorizeManualInvoicing(request)
  if ("error" in auth) return auth.error
  const { id } = await params
  if (!UUID_PATTERN.test(id)) return jsonError("Factura inválida.")

  const [invoice, items, notes, events, emails] = await Promise.all([
    auth.admin.from("manual_invoices").select("*").eq("id", id).maybeSingle(),
    auth.admin.from("manual_invoice_items").select("*").eq("manual_invoice_id", id).order("position"),
    auth.admin.from("manual_credit_notes").select("*").eq("manual_invoice_id", id).order("created_at"),
    auth.admin.from("manual_invoice_events").select("id, manual_credit_note_id, actor_type, action, metadata, created_at")
      .eq("manual_invoice_id", id).order("created_at", { ascending: false }).limit(100),
    auth.admin.from("arca_voucher_emails")
      .select("id, voucher_kind, manual_credit_note_id, recipient, status, attempts, last_error, review_reason, sent_at, updated_at")
      .eq("manual_invoice_id", id).order("created_at"),
  ])
  const failed = [invoice, items, notes, events, emails].find((result) => result.error)
  if (failed?.error) return manualInvoiceErrorResponse(failed.error.message, "detail")
  if (!invoice.data) return jsonError("La factura no existe.", 404)

  // Ventas externas vinculadas (número VE-… y estado actual) para trazabilidad.
  const saleIds = (items.data ?? []).map((item) => item.external_sale_id as string | null).filter((value): value is string => !!value)
  let sales: unknown[] = []
  if (saleIds.length) {
    const { data, error } = await auth.admin.from("external_sales")
      .select("id, sale_number, status, stock_effect, reversal_kind").in("id", saleIds)
    if (error) return manualInvoiceErrorResponse(error.message, "detail_sales")
    sales = data ?? []
  }

  return Response.json({
    invoice: invoice.data,
    items: items.data ?? [],
    creditNotes: notes.data ?? [],
    events: events.data ?? [],
    emails: emails.data ?? [],
    externalSales: sales,
  }, { headers: NO_STORE })
}

/** Reemplaza un borrador con control de versión (sin stock ni ARCA). */
export async function PATCH(request: Request, { params }: Context) {
  const auth = await authorizeManualInvoicing(request)
  if ("error" in auth) return auth.error
  const { id } = await params
  if (!UUID_PATTERN.test(id)) return jsonError("Factura inválida.")

  const body = await readJsonObject(request)
  const version = Number(body?.expected_version)
  if (!Number.isInteger(version) || version < 1) return jsonError("Falta la versión del borrador.")
  const parsed = parseManualInvoicePayload(body)
  if (!parsed.ok) return jsonError(parsed.error)

  const { data, error } = await auth.admin.rpc("save_manual_invoice_draft", {
    p_id: id,
    p_payload: parsed.payload,
    p_actor_id: auth.user.id,
    p_idempotency_key: null,
    p_expected_version: version,
  })
  if (error) return manualInvoiceErrorResponse(error.message, "update_draft")
  return Response.json({ invoice: data }, { headers: NO_STORE })
}
