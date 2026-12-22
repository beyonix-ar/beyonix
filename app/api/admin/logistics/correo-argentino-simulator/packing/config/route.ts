import { loadPackingConfig, packingBadRequest, packingConfigFailure, savePackingConfig } from "@/lib/correo-argentino/simulator/packing-server"
import { authorizeCorreoSimulator, badRequest, NO_STORE, readJsonBody } from "@/lib/correo-argentino/simulator/server"
import { integerIn, isObject, PackingValidationError, parsePackingConfig } from "@/lib/packing/config"

export const runtime = "nodejs"

export async function GET(request: Request) {
  const auth = await authorizeCorreoSimulator(request)
  if ("error" in auth) return auth.error
  try {
    return Response.json(await loadPackingConfig(auth.admin, auth.user.id), { headers: NO_STORE })
  } catch (error) {
    return packingConfigFailure(error, "GET")
  }
}

/** Guarda cajas, reglas, correcciones, perfiles, mediciones y parámetros. No toca productos ni tarifas. */
export async function PUT(request: Request) {
  const auth = await authorizeCorreoSimulator(request)
  if ("error" in auth) return auth.error
  try {
    const body = await readJsonBody(request)
    if (!isObject(body)) throw new PackingValidationError("body", "debe ser un objeto")
    const config = parsePackingConfig(body.config)
    const rowVersion = integerIn(body.rowVersion, "rowVersion", 1, 2_147_483_647)
    return Response.json(await savePackingConfig(auth.admin, auth.user, rowVersion, config), { headers: NO_STORE })
  } catch (error) {
    return packingBadRequest(error) ?? badRequest(error) ?? packingConfigFailure(error, "PUT")
  }
}
