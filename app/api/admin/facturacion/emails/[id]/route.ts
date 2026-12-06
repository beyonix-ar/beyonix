import { requireAdmin } from "@/app/api/admin/clientes/_auth"

export const runtime = "nodejs"

const RPC_ERRORS: Readonly<Record<string, { status: number; message: string }>> = {
  EMAIL_RETRY_ACTOR_FORBIDDEN: { status: 403, message: "Sólo Admin puede gestionar envíos." },
  EMAIL_RECIPIENT_INVALID: { status: 400, message: "El email indicado no es válido." },
  EMAIL_DELIVERY_NOT_FOUND: { status: 404, message: "Envío no encontrado." },
  EMAIL_ALREADY_SENT: { status: 409, message: "El comprobante ya se envió." },
  EMAIL_DELIVERY_IN_PROGRESS: { status: 409, message: "El envío está en curso. Reintentá en unos minutos." },
  EMAIL_RECIPIENT_REQUIRED: { status: 400, message: "Indicá el email del comprador." },
  EMAIL_RETRY_REASON_REQUIRED: {
    status: 400,
    message: "Indicá el motivo: el correo pudo haber llegado y el cliente podría recibirlo dos veces.",
  },
  EMAIL_RESOLUTION_REASON_REQUIRED: { status: 400, message: "Indicá cómo verificaste que el correo llegó." },
  EMAIL_NOT_IN_REVIEW: { status: 409, message: "El envío ya no está en revisión." },
}

function text(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : null
}

/**
 * Acciones de Admin sobre un correo de comprobante. Nunca tocan el
 * comprobante ni piden un CAE.
 *   * retry: reencola (opcionalmente con otro email) con una clave de
 *     idempotencia nueva. Desde "revisión" exige motivo (posible duplicado).
 *   * resolve_sent: un envío en revisión se verificó como entregado.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin(request)
  if ("error" in auth) return auth.error

  const { id } = await params
  if (!/^[0-9a-f-]{36}$/i.test(id)) return Response.json({ error: "Envío inválido." }, { status: 400 })
  const body = (await request.json().catch(() => null)) as { action?: unknown; recipient?: unknown; reason?: unknown } | null
  const action = body?.action === "resolve_sent" ? "resolve_sent" : "retry"

  const { error } = action === "resolve_sent"
    ? await auth.admin.rpc("resolve_arca_voucher_email_as_sent", {
        p_id: id,
        p_actor_id: auth.user.id,
        p_reason: text(body?.reason),
      })
    : await auth.admin.rpc("retry_arca_voucher_email", {
        p_id: id,
        p_actor_id: auth.user.id,
        p_recipient: text(body?.recipient),
        p_reason: text(body?.reason),
      })
  if (error) {
    const code = String(error.message ?? "").trim()
    const known = RPC_ERRORS[code]
    if (known) return Response.json({ error: known.message, code }, { status: known.status })
    console.error("ADMIN_VOUCHER_EMAIL_ACTION_ERROR", { action, code: error.code })
    return Response.json({ error: "No se pudo actualizar el envío." }, { status: 500 })
  }
  return Response.json({ ok: true })
}
