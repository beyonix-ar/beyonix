import { NextResponse } from "next/server"

import { requireAdmin } from "@/app/api/admin/clientes/_auth"
import { FINANCIAL_INCIDENT_NOTE_MIN, normalizeFinancialIncidentNote } from "@/lib/admin/financial-incidents"
import { getCancelledOrderReconciliation, reviewCancelledOrderReconciliation } from "@/lib/admin/financial-incidents-server"

function parseOrderId(value: string) {
  const orderId = Number(value)
  return Number.isInteger(orderId) && orderId > 0 ? orderId : null
}

/** Conciliación posterior con Mercado Pago de un pedido cancelado (Admin y Super Admin). */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin(request)
  if ("error" in auth) return auth.error
  const orderId = parseOrderId((await params).id)
  if (!orderId) return NextResponse.json({ error: "Pedido inválido." }, { status: 400 })
  try {
    return NextResponse.json({ reconciliation: await getCancelledOrderReconciliation(auth.admin, orderId) })
  } catch (error) {
    console.error("CANCELLED_ORDER_RECONCILIATION_LOAD_ERROR", { orderId, message: error instanceof Error ? error.message : "unknown" })
    return NextResponse.json({ error: "No se pudo cargar la conciliación con Mercado Pago." }, { status: 500 })
  }
}

/** Revisión administrativa (motivo obligatorio) de un pedido cancelado no verificable. */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin(request)
  if ("error" in auth) return auth.error
  const orderId = parseOrderId((await params).id)
  if (!orderId) return NextResponse.json({ error: "Pedido inválido." }, { status: 400 })

  let body: { note?: unknown }
  try {
    body = (await request.json()) as typeof body
  } catch {
    return NextResponse.json({ error: "Solicitud inválida." }, { status: 400 })
  }
  const note = normalizeFinancialIncidentNote(body.note)
  if (!note) {
    return NextResponse.json({ error: `Explicá el motivo (al menos ${FINANCIAL_INCIDENT_NOTE_MIN} caracteres).` }, { status: 400 })
  }
  const result = await reviewCancelledOrderReconciliation(auth.admin, orderId, auth.user.id, note)
  if (!result.ok) return NextResponse.json({ error: result.message }, { status: result.status })
  try {
    return NextResponse.json({ reconciliation: await getCancelledOrderReconciliation(auth.admin, orderId) })
  } catch {
    return NextResponse.json({ reconciliation: null })
  }
}
