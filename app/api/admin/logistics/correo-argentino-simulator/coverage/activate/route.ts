import { activateCoverage } from "@/lib/correo-argentino/simulator/coverage-server"
import { parseConfirmedExclusions, parseUuid } from "@/lib/correo-argentino/simulator/request"
import { authorizeCorreoSimulator, badRequest, NO_STORE, readJsonBody } from "@/lib/correo-argentino/simulator/server"
import { parseRowVersion } from "@/lib/correo-argentino/simulator/validation"

export const runtime = "nodejs"

/** Amplía la cobertura y la deja vigente sólo en el simulador administrativo: ver activateCoverage. */
export async function POST(request: Request) {
  const auth = await authorizeCorreoSimulator(request)
  if ("error" in auth) return auth.error
  try {
    const body = Object(await readJsonBody(request))
    const seen: unknown = Reflect.get(body, "seenDraftRowVersion") ?? null
    const result = await activateCoverage(auth.admin, auth.user.id, {
      sourceId: parseUuid(Reflect.get(body, "tariffId"), "tariffId"),
      expectedRowVersion: parseRowVersion(Reflect.get(body, "expectedRowVersion"), "expectedRowVersion"),
      expectedSettingsRowVersion: parseRowVersion(Reflect.get(body, "expectedSettingsRowVersion"), "expectedSettingsRowVersion"),
      seenDraftRowVersion: seen === null ? null : parseRowVersion(seen, "seenDraftRowVersion"),
      confirmedExclusions: parseConfirmedExclusions(Reflect.get(body, "confirmedExclusions")),
    })
    return result.ok ? Response.json(result.body, { headers: NO_STORE }) : result.response
  } catch (error) {
    const invalid = badRequest(error)
    if (invalid) return invalid
    console.error("CORREO_SIM_COVERAGE_FAILED", { action: "ACTIVATE", message: error instanceof Error ? error.message : "unknown" })
    return Response.json({ error: "No se pudo activar la cobertura nacional. La configuración del simulador sigue como estaba: probá de nuevo." }, { status: 500, headers: NO_STORE })
  }
}
