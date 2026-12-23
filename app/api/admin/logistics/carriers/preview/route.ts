import { AndreaniError } from "@/lib/andreani/client"
import { requireInternalUser } from "@/lib/auth/admin-api"
import { LogisticsConfigError } from "@/lib/shipping/multicarrier/parse"
import { parsePreviewRequest, previewCheckout } from "@/lib/shipping/multicarrier/preview-server"

export const runtime = "nodejs"

const HEADERS = { "Cache-Control": "private, no-store" }

/** Vista previa administrativa: sólo lee y cotiza. */
export async function POST(request: Request) {
  const auth = await requireInternalUser(request, ["admin", "super_admin"])
  if ("error" in auth) return auth.error
  try {
    const preview = parsePreviewRequest(await request.json().catch(() => null))
    return Response.json(await previewCheckout(auth.admin, auth.user.id, preview, request.signal), { headers: HEADERS })
  } catch (error) {
    if (error instanceof LogisticsConfigError) return Response.json({ error: error.message }, { status: 400, headers: HEADERS })
    // Productos inexistentes, inactivos o sin medidas.
    if (error instanceof AndreaniError && error.code === "VALIDATION_ERROR") return Response.json({ error: error.message }, { status: 422, headers: HEADERS })
    if (request.signal.aborted) return new Response(null, { status: 499 })
    console.error("CHECKOUT_PREVIEW_FAILED", { message: error instanceof Error ? error.message : "unknown" })
    return Response.json({ error: "No se pudo armar la vista previa." }, { status: 500, headers: HEADERS })
  }
}
