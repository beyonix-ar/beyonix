import type { ReproductionResponse } from "@/lib/correo-argentino/simulator/api-types"
import { reproduceSimulation } from "@/lib/correo-argentino/simulator/reproduction"
import { parseUuid } from "@/lib/correo-argentino/simulator/request"
import {
  authorizeCorreoSimulator,
  badRequest,
  loadSettings,
  loadStoredSimulation,
  loadTariff,
  NO_STORE,
} from "@/lib/correo-argentino/simulator/server"
import { TariffValidationError } from "@/lib/correo-argentino/simulator/validation"

export const runtime = "nodejs"

type Context = { params: Promise<{ id: string }> }

/**
 * A. Reproduce una simulación guardada con TODOS sus datos originales: fecha de
 * cálculo, origen, productos con precios y medidas de ese momento,
 * correcciones, política y la misma versión (inmutable) de la tarifa. Sólo
 * lectura: no se guarda y no habilita cotizaciones con tarifas vencidas. Si
 * faltan datos para una reproducción exacta se informa como incompleta.
 */
export async function POST(request: Request, { params }: Context) {
  const auth = await authorizeCorreoSimulator(request)
  if ("error" in auth) return auth.error

  let simulationId: string
  try {
    simulationId = parseUuid((await params).id, "id")
  } catch (error) {
    return badRequest(error) ?? Response.json({ error: "Solicitud inválida." }, { status: 400, headers: NO_STORE })
  }

  try {
    const settings = await loadSettings(auth.admin)
    if (settings.mode !== "simulation") return Response.json({ error: "El simulador está desactivado. Activalo en Configuración." }, { status: 409, headers: NO_STORE })
    const stored = await loadStoredSimulation(auth.admin, simulationId)
    if (!stored) return Response.json({ error: "No se encontró la simulación." }, { status: 404, headers: NO_STORE })
    const tariff = await loadTariff(auth.admin, stored.tariffVersionId)
    if (!tariff) return Response.json({ error: "La versión original de la tarifa no está disponible: no se puede reproducir." }, { status: 422, headers: NO_STORE })

    let reproduction
    try {
      reproduction = reproduceSimulation(stored, tariff)
    } catch (cause) {
      if (cause instanceof TariffValidationError) {
        return Response.json({ error: "Datos históricos insuficientes: el snapshot guardado no permite recalcular esta simulación." }, { status: 422, headers: NO_STORE })
      }
      throw cause
    }
    const { result, ...summary } = reproduction
    const body: ReproductionResponse = {
      simulationId,
      tariff: { id: tariff.id, name: tariff.name, versionNumber: tariff.versionNumber, status: tariff.status },
      reproduction: summary,
      result,
    }
    return Response.json(body, { headers: NO_STORE })
  } catch (error) {
    console.error("CORREO_SIM_REPRODUCE_FAILED", { message: error instanceof Error ? error.message : "unknown" })
    return Response.json({ error: "No se pudo reproducir la simulación." }, { status: 500, headers: NO_STORE })
  }
}
