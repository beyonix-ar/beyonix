import { extendCoverage, previewCoverage } from "@/lib/correo-argentino/simulator/coverage-server"
import { parseUuid } from "@/lib/correo-argentino/simulator/request"
import { authorizeCorreoSimulator, badRequest, NO_STORE, readJsonBody } from "@/lib/correo-argentino/simulator/server"
import { parseRowVersion } from "@/lib/correo-argentino/simulator/validation"

export const runtime = "nodejs"

/** Vista previa de «Ampliar cobertura nacional». No escribe nada. */
export async function GET(request: Request) {
  const auth = await authorizeCorreoSimulator(request)
  if ("error" in auth) return auth.error
  try {
    const source = new URL(request.url).searchParams.get("tariffId")
    const result = await previewCoverage(auth.admin, source ? parseUuid(source, "tariffId") : null)
    return result.ok ? Response.json(result.body, { headers: NO_STORE }) : result.response
  } catch (error) {
    const invalid = badRequest(error)
    if (invalid) return invalid
    console.error("CORREO_SIM_COVERAGE_FAILED", { action: "GET", message: error instanceof Error ? error.message : "unknown" })
    return Response.json({ error: "No se pudo preparar la ampliación." }, { status: 500, headers: NO_STORE })
  }
}

/** Crea la versión nacional como borrador. Repetirlo no duplica: ver extendCoverage. */
export async function POST(request: Request) {
  const auth = await authorizeCorreoSimulator(request)
  if ("error" in auth) return auth.error
  try {
    const body = Object(await readJsonBody(request))
    const result = await extendCoverage(auth.admin, auth.user.id, parseUuid(Reflect.get(body, "tariffId"), "tariffId"), parseRowVersion(Reflect.get(body, "expectedRowVersion"), "expectedRowVersion"))
    return result.ok ? Response.json(result.body, { status: result.body.created ? 201 : 200, headers: NO_STORE }) : result.response
  } catch (error) {
    const invalid = badRequest(error)
    if (invalid) return invalid
    console.error("CORREO_SIM_COVERAGE_FAILED", { action: "POST", message: error instanceof Error ? error.message : "unknown" })
    return Response.json({ error: "No se pudo ampliar la cobertura. La tarifa original no cambió." }, { status: 500, headers: NO_STORE })
  }
}
