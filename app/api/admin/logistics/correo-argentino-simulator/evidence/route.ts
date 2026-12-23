import { recordEvidence } from "@/lib/correo-argentino/simulator/evidence-server"
import { parseUuid } from "@/lib/correo-argentino/simulator/request"
import { argentinaToday, authorizeCorreoSimulator, badRequest, NO_STORE, readJsonBody } from "@/lib/correo-argentino/simulator/server"
import { parseEvidenceCase, TariffValidationError } from "@/lib/correo-argentino/simulator/validation"

export const runtime = "nodejs"

/** Compara una cotización leída en MiCorreo con la tarifa y, con `save`, la registra. No consulta a Correo Argentino. */
export async function POST(request: Request) {
  const auth = await authorizeCorreoSimulator(request)
  if ("error" in auth) return auth.error
  try {
    const body = await readJsonBody(request)
    if (typeof body !== "object" || body === null || !("observation" in body) || typeof body.observation !== "object" || body.observation === null) throw new TariffValidationError("observation", "es obligatoria")
    const tariffId = parseUuid(Reflect.get(body, "tariffId"), "tariffId")
    // Rol, estimación, fecha de alta y autor los pone el servidor.
    const parsed = parseEvidenceCase({ ...body.observation, role: "validation", estimatedCents: null, recordedAt: null, recordedBy: null }, "observation")
    parseUuid(parsed.id, "observation.id")
    if (parsed.observedOn > argentinaToday()) throw new TariffValidationError("observation.observedOn", "no puede ser una fecha futura")
    const result = await recordEvidence(auth.admin, auth.user, tariffId, parsed, Reflect.get(body, "save") === true)
    return result.ok ? Response.json(result.body, { headers: NO_STORE }) : result.response
  } catch (error) {
    const invalid = badRequest(error)
    if (invalid) return invalid
    console.error("CORREO_SIM_EVIDENCE_FAILED", { message: error instanceof Error ? error.message : "unknown" })
    return Response.json({ error: "No se pudo procesar la cotización." }, { status: 500, headers: NO_STORE })
  }
}
