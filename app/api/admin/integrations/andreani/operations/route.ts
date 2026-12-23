import { requireInternalUser } from "@/lib/auth/admin-api"
import { getAndreaniOperationsSettings } from "@/lib/site-settings"
import type { createAdminClient } from "@/lib/supabase/admin"

export const runtime = "nodejs"

const ROLES = ["admin", "super_admin"] as const
const HEADERS = { "Cache-Control": "private, no-store" }

/** Pedidos Andreani ya vendidos que todavía no tienen envío: los que afecta una suspensión. */
async function pendingOrders(admin: ReturnType<typeof createAdminClient>): Promise<number | null> {
  const { count, error } = await admin.from("ordenes").select("id", { count: "exact", head: true })
    .is("andreani_envio_id", null)
    .in("estado", ["pendiente", "pagado"])
    .or("shipping_provider.ilike.andreani,and(shipping_provider.is.null,envio_proveedor.ilike.andreani)")
  return error ? null : count ?? 0
}

export async function GET(request: Request) {
  const auth = await requireInternalUser(request, [...ROLES])
  if ("error" in auth) return auth.error
  const [settings, pending] = await Promise.all([getAndreaniOperationsSettings(auth.admin), pendingOrders(auth.admin)])
  return Response.json({ suspended: settings.suspended, legacy: settings.legacy === true, pendingOrders: pending }, { headers: HEADERS })
}

/** Suspender o reanudar la creación de envíos. No toca la venta ni los envíos ya creados. */
export async function PATCH(request: Request) {
  const auth = await requireInternalUser(request, [...ROLES])
  if ("error" in auth) return auth.error
  const body: unknown = await request.json().catch(() => null)
  if (!body || typeof body !== "object" || Object.keys(body).length !== 1 || !("suspended" in body) || typeof body.suspended !== "boolean") {
    return Response.json({ error: "Solicitud inválida." }, { status: 400, headers: HEADERS })
  }
  const { error } = await auth.admin.rpc("andreani_operations_set", { p_actor_id: auth.user.id, p_suspended: body.suspended })
  if (error) {
    const missing = error.code === "PGRST202" || error.code === "42883"
    return Response.json(
      { error: missing ? "Falta aplicar la migración de Transportistas para suspender la operación." : "No se pudo guardar el cambio." },
      { status: missing ? 503 : error.code === "42501" ? 403 : 500, headers: HEADERS },
    )
  }
  return Response.json({ suspended: body.suspended, legacy: false, pendingOrders: await pendingOrders(auth.admin) }, { headers: HEADERS })
}
