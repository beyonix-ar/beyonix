import { packingBadRequest, packingConfigFailure, recordMeasurement, StalePackageError } from "@/lib/correo-argentino/simulator/packing-server"
import { authorizeCorreoSimulator, badRequest, CatalogItemError, NO_STORE, readJsonBody } from "@/lib/correo-argentino/simulator/server"
import { parseMeasurementRequest } from "@/lib/packing/request"

export const runtime = "nodejs"

/** Registra el peso y las medidas reales de un paquete armado. La firma física se calcula acá. */
export async function POST(request: Request) {
  const auth = await authorizeCorreoSimulator(request)
  if ("error" in auth) return auth.error
  try {
    const body = parseMeasurementRequest(await readJsonBody(request))
    return Response.json(await recordMeasurement(auth.admin, auth.user, body, request.signal), { headers: NO_STORE })
  } catch (error) {
    const invalid = packingBadRequest(error) ?? badRequest(error)
    if (invalid) return invalid
    if (error instanceof CatalogItemError) return Response.json({ error: error.message }, { status: 422, headers: NO_STORE })
    if (error instanceof StalePackageError) return Response.json({ error: "El armado cambió desde que lo calculaste: no se guardó la medición. Recalculá y volvé a registrarla.", reason: "stale" }, { status: 422, headers: NO_STORE })
    return packingConfigFailure(error, "POST")
  }
}
