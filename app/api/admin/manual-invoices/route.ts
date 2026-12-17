import {
  NO_STORE,
  authorizeManualInvoicing,
  idempotencyKeyFrom,
  jsonError,
  manualInvoiceErrorResponse,
  parseManualInvoicePayload,
  readJsonObject,
} from "@/lib/admin/manual-invoices-api"

export const runtime = "nodejs"

const PAGE_SIZE = 25
const STATUSES = new Set(["draft", "pending", "processing", "error", "authorized", "discarded"])

/** Listado de facturas manuales (borradores, pendientes, autorizadas, descartadas). */
export async function GET(request: Request) {
  const auth = await authorizeManualInvoicing(request)
  if ("error" in auth) return auth.error

  const url = new URL(request.url)
  const status = url.searchParams.get("status")
  const search = url.searchParams.get("q")?.trim() ?? ""
  const page = Math.max(1, Math.min(10_000, Number(url.searchParams.get("page")) || 1))
  if (status && !STATUSES.has(status)) return jsonError("Estado inválido.")
  if (search.length > 80) return jsonError("La búsqueda es demasiado larga.")

  let query = auth.admin
    .from("manual_invoices")
    .select(
      "id, invoice_code, status, sale_mode, stock_effect, sale_date, channel, payment_method, receiver_doc_type, receiver_doc_number, receiver_name, total, voucher_point, voucher_number, cae, arca_environment, invoice_error, block_reason, requested_number, authorized_at, created_at, updated_at",
      { count: "exact" },
    )
    .order("created_at", { ascending: false })
    .range((page - 1) * PAGE_SIZE, page * PAGE_SIZE - 1)
  if (status) query = query.eq("status", status)
  if (search) {
    const code = search.replace(/^FM-?/i, "")
    const digits = search.replace(/\D/g, "")
    const filters = [`receiver_name.ilike.%${search.replace(/[%,()*]/g, " ")}%`]
    if (/^\d{1,12}$/.test(code)) filters.push(`invoice_code.eq.${Number(code)}`, `voucher_number.eq.${Number(code)}`)
    if (digits.length >= 6 && digits.length <= 11) filters.push(`receiver_doc_number.eq.${digits}`)
    query = query.or(filters.join(","))
  }
  const { data, error, count } = await query
  if (error) return manualInvoiceErrorResponse(error.message, "list")
  return Response.json({ invoices: data ?? [], total: count ?? 0, pageSize: PAGE_SIZE }, { headers: NO_STORE })
}

/** Crea un borrador (idempotente por Idempotency-Key). No toca stock ni ARCA. */
export async function POST(request: Request) {
  const auth = await authorizeManualInvoicing(request)
  if ("error" in auth) return auth.error

  const key = idempotencyKeyFrom(request)
  if (!key) return jsonError("No se pudo identificar la operación de forma segura.")
  const parsed = parseManualInvoicePayload(await readJsonObject(request))
  if (!parsed.ok) return jsonError(parsed.error)

  const { data, error } = await auth.admin.rpc("save_manual_invoice_draft", {
    p_id: null,
    p_payload: parsed.payload,
    p_actor_id: auth.user.id,
    p_idempotency_key: key,
    p_expected_version: null,
  })
  if (error) return manualInvoiceErrorResponse(error.message, "create_draft")
  return Response.json({ invoice: data }, { status: 201, headers: NO_STORE })
}
