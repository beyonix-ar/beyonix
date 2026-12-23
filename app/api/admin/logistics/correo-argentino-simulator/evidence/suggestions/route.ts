import { acceptSuggestions } from "@/lib/correo-argentino/simulator/evidence-server"
import { parseUuid } from "@/lib/correo-argentino/simulator/request"
import { authorizeCorreoSimulator, badRequest, NO_STORE, readJsonBody } from "@/lib/correo-argentino/simulator/server"
import { TariffValidationError } from "@/lib/correo-argentino/simulator/validation"

export const runtime = "nodejs"

/** Aplica en un borrador las sugerencias que el administrador aceptó. Nunca publica. */
export async function POST(request: Request) {
  const auth = await authorizeCorreoSimulator(request)
  if ("error" in auth) return auth.error
  try {
    const body = await readJsonBody(request)
    if (typeof body !== "object" || body === null) throw new TariffValidationError("body", "debe ser un objeto")
    const tariffId = parseUuid(Reflect.get(body, "tariffId"), "tariffId")
    const rowVersion: unknown = Reflect.get(body, "expectedRowVersion")
    if (typeof rowVersion !== "number" || !Number.isSafeInteger(rowVersion) || rowVersion < 1) throw new TariffValidationError("expectedRowVersion", "versión inválida")
    const ids: unknown = Reflect.get(body, "ids")
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 500 || !ids.every((id): id is string => typeof id === "string" && id.length <= 120)) throw new TariffValidationError("ids", "elegí al menos una sugerencia")
    const result = await acceptSuggestions(auth.admin, auth.user.id, tariffId, rowVersion, ids)
    return result.ok ? Response.json(result.body, { headers: NO_STORE }) : result.response
  } catch (error) {
    const invalid = badRequest(error)
    if (invalid) return invalid
    console.error("CORREO_SIM_SUGGESTIONS_FAILED", { message: error instanceof Error ? error.message : "unknown" })
    return Response.json({ error: "No se pudieron aplicar las sugerencias." }, { status: 500, headers: NO_STORE })
  }
}
