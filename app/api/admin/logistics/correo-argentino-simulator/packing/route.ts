import { loadPackingPricing, packingBadRequest, runPacking } from "@/lib/correo-argentino/simulator/packing-server"
import { authorizeCorreoSimulator, badRequest, CatalogItemError, NO_STORE, readJsonBody } from "@/lib/correo-argentino/simulator/server"
import { parsePackingRequest } from "@/lib/packing/request"

export const runtime = "nodejs"

/**
 * Armado 3D efímero: no guarda nada ni consulta transportistas. Funciona sin
 * tarifas y con el simulador de costos desactivado.
 */
export async function POST(request: Request) {
  const auth = await authorizeCorreoSimulator(request)
  if ("error" in auth) return auth.error
  try {
    const parsed = parsePackingRequest(await readJsonBody(request))
    return Response.json(await runPacking(auth.admin, parsed, request.signal, parsed.quote ? loadPackingPricing : null), { headers: NO_STORE })
  } catch (error) {
    const invalid = packingBadRequest(error) ?? badRequest(error)
    if (invalid) return invalid
    if (error instanceof CatalogItemError) return Response.json({ error: error.message }, { status: 422, headers: NO_STORE })
    // El navegador canceló (cambió el pedido): no es un error del servidor.
    if (request.signal.aborted) return new Response(null, { status: 499 })
    console.error("PACKING_SIM_FAILED", { message: error instanceof Error ? error.message : "unknown" })
    return Response.json({ error: "No se pudo calcular el armado." }, { status: 500, headers: NO_STORE })
  }
}
