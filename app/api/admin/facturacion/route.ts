import { requireAdmin } from "@/app/api/admin/clientes/_auth"

export async function GET(request: Request) {
  const auth = await requireAdmin(request)
  if ("error" in auth) return auth.error

  const summaryOnly = new URL(request.url).searchParams.get("summary") === "1"
  // Única fuente para listado, contador y alertas: incluye ventas canceladas
  // o en reintegro cuya obligación fiscal sigue vigente (20261205122000).
  if (summaryOnly) {
    const { count, error } = await auth.admin.rpc("admin_pending_fiscal_obligations", {}, { count: "exact", head: true })

    if (error) {
      console.error("ADMIN_FISCAL_OBLIGATIONS_COUNT_ERROR", { code: error.code })
      return Response.json(
        { error: "No se pudo calcular la facturación pendiente." },
        { status: 500 },
      )
    }

    return Response.json({ count: count ?? 0 })
  }

  const { data, error } = await auth.admin.rpc("admin_pending_fiscal_obligations")

  if (error) {
    console.error("ADMIN_FISCAL_OBLIGATIONS_LIST_ERROR", { code: error.code })
    return Response.json(
      { error: "No se pudieron cargar las facturas pendientes." },
      { status: 500 },
    )
  }

  return Response.json({ orders: data ?? [] })
}
