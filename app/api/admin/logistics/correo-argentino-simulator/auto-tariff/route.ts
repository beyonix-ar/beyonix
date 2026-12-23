import { generateAutoTariff, previewAutoTariff } from "@/lib/correo-argentino/simulator/evidence-server"
import { authorizeCorreoSimulator, badRequest, NO_STORE, readJsonBody } from "@/lib/correo-argentino/simulator/server"
import { TariffValidationError } from "@/lib/correo-argentino/simulator/validation"

export const runtime = "nodejs"

/** Vista previa del tarifario automático. No escribe nada. */
export async function GET(request: Request) {
  const auth = await authorizeCorreoSimulator(request)
  if ("error" in auth) return auth.error
  try {
    return Response.json(await previewAutoTariff(auth.admin), { headers: NO_STORE })
  } catch (error) {
    console.error("CORREO_SIM_AUTO_TARIFF_FAILED", { action: "GET", message: error instanceof Error ? error.message : "unknown" })
    return Response.json({ error: "No se pudo preparar el tarifario automático." }, { status: 500, headers: NO_STORE })
  }
}

/** Crea el borrador. Repetirlo no duplica: ver generateAutoTariff. */
export async function POST(request: Request) {
  const auth = await authorizeCorreoSimulator(request)
  if ("error" in auth) return auth.error
  try {
    const body = await readJsonBody(request)
    const newVersion: unknown = typeof body === "object" && body !== null ? Reflect.get(body, "newVersion") : undefined
    if (typeof newVersion !== "boolean") throw new TariffValidationError("newVersion", "debe ser verdadero o falso")
    const result = await generateAutoTariff(auth.admin, auth.user.id, newVersion)
    return result.ok ? Response.json(result.body, { status: result.body.created ? 201 : 200, headers: NO_STORE }) : result.response
  } catch (error) {
    const invalid = badRequest(error)
    if (invalid) return invalid
    console.error("CORREO_SIM_AUTO_TARIFF_FAILED", { action: "POST", message: error instanceof Error ? error.message : "unknown" })
    return Response.json({ error: "No se pudo generar el tarifario." }, { status: 500, headers: NO_STORE })
  }
}
