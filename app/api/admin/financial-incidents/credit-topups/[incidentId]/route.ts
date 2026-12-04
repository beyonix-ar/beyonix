import { NextResponse } from "next/server"

import { requireAdmin } from "@/app/api/admin/clientes/_auth"
import {
  FINANCIAL_INCIDENT_NOTE_MIN,
  isFinancialResolutionMethod,
  normalizeFinancialIncidentNote,
} from "@/lib/admin/financial-incidents"
import { resolveCreditTopupIncident, reviewCreditTopupIncident } from "@/lib/admin/financial-incidents-server"

/**
 * Revisión (motivo obligatorio) o resolución con evidencia de una incidencia
 * de carga de saldo. Nunca acredita, restituye ni reintegra dinero.
 */
export async function POST(request: Request, { params }: { params: Promise<{ incidentId: string }> }) {
  const auth = await requireAdmin(request)
  if ("error" in auth) return auth.error

  const incidentId = Number((await params).incidentId)
  if (!Number.isInteger(incidentId) || incidentId <= 0) {
    return NextResponse.json({ error: "Incidencia inválida." }, { status: 400 })
  }

  let body: { action?: unknown; note?: unknown; method?: unknown; movementId?: unknown }
  try {
    body = (await request.json()) as typeof body
  } catch {
    return NextResponse.json({ error: "Solicitud inválida." }, { status: 400 })
  }
  const note = normalizeFinancialIncidentNote(body.note)
  if (!note) {
    return NextResponse.json({ error: `Explicá el motivo (al menos ${FINANCIAL_INCIDENT_NOTE_MIN} caracteres).` }, { status: 400 })
  }

  if (body.action === "review") {
    const result = await reviewCreditTopupIncident(auth.admin, incidentId, auth.user.id, note)
    return result.ok
      ? NextResponse.json({ incident: result.data })
      : NextResponse.json({ error: result.message }, { status: result.status })
  }

  if (body.action === "resolve") {
    if (!isFinancialResolutionMethod(body.method)) {
      return NextResponse.json({ error: "Elegí cómo se resolvió la obligación." }, { status: 400 })
    }
    const movementId = typeof body.movementId === "string" ? body.movementId.trim() : null
    if (body.method === "credited_manually" && !movementId) {
      return NextResponse.json({ error: "Indicá el movimiento de saldo que respalda la acreditación." }, { status: 400 })
    }
    const result = await resolveCreditTopupIncident(auth.admin, {
      incidentId, actorId: auth.user.id, note, method: body.method, movementId,
    })
    return result.ok
      ? NextResponse.json({ incident: result.data })
      : NextResponse.json({ error: result.message }, { status: result.status })
  }

  return NextResponse.json({ error: "Acción inválida." }, { status: 400 })
}
