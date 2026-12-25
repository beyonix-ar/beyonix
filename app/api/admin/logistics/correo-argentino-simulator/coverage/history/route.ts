import { coverageHistory } from "@/lib/correo-argentino/simulator/coverage-server"
import { parseUuid } from "@/lib/correo-argentino/simulator/request"
import { authorizeCorreoSimulator, badRequest, NO_STORE } from "@/lib/correo-argentino/simulator/server"

export const runtime = "nodejs"

/** Cambios de zonas de una tarifa y sus versiones, leídos de la auditoría. */
export async function GET(request: Request) {
  const auth = await authorizeCorreoSimulator(request)
  if ("error" in auth) return auth.error
  try {
    const result = await coverageHistory(auth.admin, parseUuid(new URL(request.url).searchParams.get("tariffId"), "tariffId"))
    return result.ok ? Response.json(result.body, { headers: NO_STORE }) : result.response
  } catch (error) {
    const invalid = badRequest(error)
    if (invalid) return invalid
    console.error("CORREO_SIM_COVERAGE_FAILED", { action: "HISTORY", message: error instanceof Error ? error.message : "unknown" })
    return Response.json({ error: "No se pudo cargar el historial." }, { status: 500, headers: NO_STORE })
  }
}
