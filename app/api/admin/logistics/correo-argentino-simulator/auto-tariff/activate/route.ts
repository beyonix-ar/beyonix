import { activateAutoTariff } from "@/lib/correo-argentino/simulator/evidence-server"
import { parseConfirmedExclusions } from "@/lib/correo-argentino/simulator/request"
import { authorizeCorreoSimulator, badRequest, NO_STORE, readJsonBody } from "@/lib/correo-argentino/simulator/server"
import { TariffValidationError } from "@/lib/correo-argentino/simulator/validation"

export const runtime = "nodejs"

/** Genera el tarifario automático y lo deja vigente en el simulador administrativo: ver activateAutoTariff. */
export async function POST(request: Request) {
  const auth = await authorizeCorreoSimulator(request)
  if ("error" in auth) return auth.error
  try {
    const body = await readJsonBody(request)
    const expected: unknown = typeof body === "object" && body !== null ? Reflect.get(body, "expectedSettingsRowVersion") : undefined
    if (typeof expected !== "number" || !Number.isSafeInteger(expected) || expected < 1) throw new TariffValidationError("expectedSettingsRowVersion", "versión inválida")
    const result = await activateAutoTariff(auth.admin, auth.user.id, expected, parseConfirmedExclusions(Reflect.get(Object(body), "confirmedExclusions")))
    return result.ok ? Response.json(result.body, { headers: NO_STORE }) : result.response
  } catch (error) {
    const invalid = badRequest(error)
    if (invalid) return invalid
    console.error("CORREO_SIM_AUTO_TARIFF_FAILED", { action: "ACTIVATE", message: error instanceof Error ? error.message : "unknown" })
    return Response.json({ error: "No se pudo activar el tarifario. La configuración del simulador sigue como estaba: probá de nuevo." }, { status: 500, headers: NO_STORE })
  }
}
