import { requireAdmin } from "@/app/api/admin/clientes/_auth"
import { FISCAL_RECEIVER_ERROR_MESSAGES, type FiscalReceiverError } from "@/lib/arca/fiscal-receiver"

export const runtime = "nodejs"

const RPC_ERRORS: Readonly<Record<string, { status: number; message: string }>> = {
  FISCAL_RECEIVER_ACTOR_FORBIDDEN: { status: 403, message: "Sólo Admin puede informar datos fiscales." },
  FISCAL_RECEIVER_REASON_REQUIRED: { status: 400, message: "Indicá el motivo o la fuente de los datos fiscales." },
  ORDER_NOT_FOUND: { status: 404, message: "Pedido no encontrado." },
  INVOICE_ALREADY_AUTHORIZED: { status: 409, message: "La factura ya está autorizada: su receptor no se puede cambiar." },
  INVOICE_REQUEST_PENDING_RECONCILIATION: {
    status: 409,
    message: "Hay un comprobante pedido a ARCA sin conciliar: el receptor quedó fijado con ese pedido.",
  },
  INVOICE_PROCESSING_IN_PROGRESS: { status: 409, message: "La factura se está emitiendo. Reintentá en unos segundos." },
}

function parseInteger(value: unknown) {
  const text = typeof value === "number" ? String(value) : typeof value === "string" ? value.replace(/[\s.-]/g, "") : ""
  return /^\d{1,15}$/.test(text) ? Number(text) : null
}

/**
 * Admin informa el receptor fiscal de una venta (CUIT/CUIL/CDI/DNI, nombre o
 * razón social y condición frente al IVA). La base valida y es la única que
 * decide (set_order_fiscal_receiver): sólo antes de pedir número a ARCA, y
 * una obligación bloqueada por datos fiscales vuelve a la cola.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin(request)
  if ("error" in auth) return auth.error

  const orderId = Number((await params).id)
  if (!Number.isSafeInteger(orderId) || orderId <= 0) {
    return Response.json({ error: "Orden inválida." }, { status: 400 })
  }

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
  const docType = parseInteger(body?.docType)
  const docNumber = parseInteger(body?.docNumber)
  const vatCondition = parseInteger(body?.vatCondition)
  const name = typeof body?.name === "string" ? body.name : ""
  const reason = typeof body?.reason === "string" ? body.reason : ""
  if (docType === null || docNumber === null || vatCondition === null) {
    return Response.json({ error: "Completá tipo y número de documento y la condición frente al IVA." }, { status: 400 })
  }

  const { error } = await auth.admin.rpc("set_order_fiscal_receiver", {
    p_order_id: orderId,
    p_doc_type: docType,
    p_doc_number: docNumber,
    p_name: name,
    p_vat_condition: vatCondition,
    p_reason: reason,
    p_actor_id: auth.user.id,
  })
  if (error) {
    const code = String(error.message ?? "").trim()
    const known = RPC_ERRORS[code]
    if (known) return Response.json({ error: known.message, code }, { status: known.status })
    if (code in FISCAL_RECEIVER_ERROR_MESSAGES) {
      return Response.json({ error: FISCAL_RECEIVER_ERROR_MESSAGES[code as FiscalReceiverError], code }, { status: 400 })
    }
    console.error("ADMIN_FISCAL_RECEIVER_ERROR", { orderId, code: error.code })
    return Response.json({ error: "No se pudieron guardar los datos fiscales." }, { status: 500 })
  }

  return Response.json({ ok: true })
}
