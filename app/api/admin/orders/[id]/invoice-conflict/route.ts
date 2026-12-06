import { requireAdmin } from "@/app/api/admin/clientes/_auth"
import {
  arcaConfigurationErrorResponse,
  requireArcaConfiguration,
  type ArcaConfiguration,
} from "@/lib/arca/configuration"
import { ArcaConfigurationError } from "@/lib/arca/environment"
import {
  evaluateInvoiceConflict,
  gatherConflictEvidence,
  resolveInvoiceConflict,
  type ConflictOrder,
} from "@/lib/arca/invoice-conflict-resolution"
import { createWsfeInvoiceGateway } from "@/lib/arca/wsfe-invoice-gateway"

export const runtime = "nodejs"

const NO_STORE = { "Cache-Control": "no-store" }

const ORDER_COLUMNS = [
  "id", "invoice_cae", "invoice_status", "invoice_block_reason", "invoice_arca_environment",
  "invoice_requested_point", "invoice_requested_type", "invoice_requested_number",
  "invoice_requested_total", "invoice_requested_date",
  "invoice_receiver_doc_type", "invoice_receiver_doc_number", "invoice_receiver_vat_condition",
].join(", ")

const ERRORS: Readonly<Record<string, { status: number; message: string }>> = {
  INVOICE_CONFLICT_ACTOR_FORBIDDEN: { status: 403, message: "Sólo Admin puede resolver conflictos fiscales." },
  INVOICE_CONFLICT_REASON_REQUIRED: { status: 400, message: "Indicá el motivo (al menos 10 caracteres) y qué verificaste en ARCA." },
  INVOICE_CONFLICT_EVIDENCE_INSUFFICIENT: {
    status: 409,
    message: "La consulta actual a ARCA no alcanza para esa acción. Se conserva el bloqueo.",
  },
  INVOICE_CONFLICT_STALE: { status: 409, message: "El pedido cambió mientras lo revisabas. Volvé a cargar la evidencia." },
  INVOICE_CONFLICT_NOT_FOUND: { status: 409, message: "La venta ya no tiene un conflicto de conciliación pendiente." },
  INVOICE_PROCESSING_IN_PROGRESS: { status: 409, message: "Hay una facturación en curso para esta venta. Esperá a que termine." },
  INVOICE_ALREADY_AUTHORIZED: { status: 409, message: "La venta ya está facturada." },
}

async function context(request: Request, params: Promise<{ id: string }>) {
  const auth = await requireAdmin(request)
  if ("error" in auth) return { response: auth.error }
  const orderId = Number((await params).id)
  if (!Number.isSafeInteger(orderId) || orderId <= 0) {
    return { response: Response.json({ error: "Orden inválida." }, { status: 400 }) }
  }
  let configuration: ArcaConfiguration
  try {
    configuration = requireArcaConfiguration()
  } catch (error) {
    if (error instanceof ArcaConfigurationError) return { response: arcaConfigurationErrorResponse(error) }
    throw error
  }
  const { data, error } = await auth.admin.from("ordenes").select(ORDER_COLUMNS).eq("id", orderId).maybeSingle()
  if (error) {
    console.error("ADMIN_INVOICE_CONFLICT_LOAD_ERROR", { code: error.code ?? null })
    return { response: Response.json({ error: "No se pudo cargar la venta." }, { status: 500 }) }
  }
  if (!data) return { response: Response.json({ error: "Venta no encontrada." }, { status: 404 }) }
  return { auth, order: data as unknown as ConflictOrder, gateway: createWsfeInvoiceGateway(configuration) }
}

/**
 * Evidencia actual de ARCA sobre el número reservado y las acciones que esa
 * evidencia permite. Sólo lectura: nunca pide un CAE.
 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await context(request, params)
  if ("response" in ctx) return ctx.response
  try {
    const evidence = await gatherConflictEvidence(ctx.gateway, ctx.order)
    return Response.json({
      requestedNumber: Number(ctx.order.invoice_requested_number) || null,
      evidence,
      evaluation: evaluateInvoiceConflict(ctx.order, evidence),
    }, { headers: NO_STORE })
  } catch {
    console.error("ADMIN_INVOICE_CONFLICT_ARCA_ERROR", { orderId: ctx.order.id })
    return Response.json({ error: "No se pudo consultar ARCA. El bloqueo se conserva; reintentá más tarde." }, { status: 502 })
  }
}

/**
 * Resuelve el conflicto con evidencia que el servidor vuelve a consultar en
 * ARCA en este momento (nunca la del navegador): adopt guarda el CAE de ese
 * número; release libera la reserva para pedir un número nuevo.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await context(request, params)
  if ("response" in ctx) return ctx.response
  const body = (await request.json().catch(() => null)) as { action?: unknown; reason?: unknown; expectedNumber?: unknown } | null
  const action = body?.action === "adopt" || body?.action === "release" ? body.action : null
  const expectedNumber = Number(body?.expectedNumber)
  if (!action || !Number.isSafeInteger(expectedNumber) || expectedNumber <= 0) {
    return Response.json({ error: "Acción inválida." }, { status: 400 })
  }
  const reason = typeof body?.reason === "string" ? body.reason.trim() : ""

  try {
    const result = await resolveInvoiceConflict(
      { gateway: ctx.gateway, rpc: async (fn, args) => await ctx.auth.admin.rpc(fn, args) },
      ctx.order,
      { actorId: ctx.auth.user.id, action, reason, expectedNumber },
    )
    if (result.ok) return Response.json({ ok: true, action: result.action })
    const known = ERRORS[result.code]
    if (known) return Response.json({ error: known.message, code: result.code, evaluation: result.evaluation }, { status: known.status })
    console.error("ADMIN_INVOICE_CONFLICT_RESOLVE_ERROR", { orderId: ctx.order.id, code: result.code })
    return Response.json({ error: "No se pudo resolver el conflicto. El bloqueo se conserva." }, { status: 500 })
  } catch {
    console.error("ADMIN_INVOICE_CONFLICT_ARCA_ERROR", { orderId: ctx.order.id })
    return Response.json({ error: "No se pudo consultar ARCA. El bloqueo se conserva; reintentá más tarde." }, { status: 502 })
  }
}
