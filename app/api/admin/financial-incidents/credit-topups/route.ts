import { NextResponse } from "next/server"

import { requireAdmin } from "@/app/api/admin/clientes/_auth"
import { listCreditTopupIncidents } from "@/lib/admin/financial-incidents-server"

/** Incidencias de cargas de saldo de Mercado Pago (Admin y Super Admin). */
export async function GET(request: Request) {
  const auth = await requireAdmin(request)
  if ("error" in auth) return auth.error

  const includeClosed = new URL(request.url).searchParams.get("include") === "closed"
  try {
    return NextResponse.json({ incidents: await listCreditTopupIncidents(auth.admin, { includeClosed }) })
  } catch (error) {
    console.error("FINANCIAL_INCIDENTS_LIST_ERROR", { message: error instanceof Error ? error.message : "unknown" })
    return NextResponse.json({ error: "No se pudieron cargar las incidencias de cargas de saldo." }, { status: 500 })
  }
}
