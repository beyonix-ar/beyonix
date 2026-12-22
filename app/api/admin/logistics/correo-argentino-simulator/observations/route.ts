import type { ObservationsResponse } from "@/lib/correo-argentino/simulator/api-types"
import {
  mapObservationsQuery,
  observationFiltersPayload,
  parseObservationFilters,
  parseObservationsCursor,
  type ObservationsQueryRpc,
} from "@/lib/correo-argentino/simulator/history"
import { parseIdempotencyKey, parseObservationRequest, parseUuid } from "@/lib/correo-argentino/simulator/request"
import {
  argentinaToday,
  authorizeCorreoSimulator,
  badRequest,
  databaseErrorResponse,
  NO_STORE,
  readJsonBody,
} from "@/lib/correo-argentino/simulator/server"
import { TariffValidationError } from "@/lib/correo-argentino/simulator/validation"

export const runtime = "nodejs"

const PAGE_SIZE = 50

/**
 * Historial de calibración. Filtros, métricas y grupos para sugerencias se
 * calculan EN LA BASE sobre todo el conjunto filtrado; la respuesta trae una
 * página (cursor estable) y el total de coincidencias.
 */
export async function GET(request: Request) {
  const auth = await authorizeCorreoSimulator(request)
  if ("error" in auth) return auth.error
  const params = new URL(request.url).searchParams
  // Filtros y cursor se validan antes de la base: un valor inválido es 400, nunca un error de cast (500).
  let filters: ReturnType<typeof parseObservationFilters>
  let cursor: ReturnType<typeof parseObservationsCursor>
  try {
    filters = parseObservationFilters(params)
    cursor = parseObservationsCursor(params)
  } catch (error) {
    return badRequest(error) ?? Response.json({ error: "Solicitud inválida." }, { status: 400, headers: NO_STORE })
  }
  const { data, error } = await auth.admin.rpc("correo_sim_query_observations", {
    p_filters: observationFiltersPayload(filters),
    p_limit: PAGE_SIZE,
    p_cursor: cursor,
  })
  if (error) return databaseErrorResponse(error, "observations_list")
  const body: ObservationsResponse = mapObservationsQuery(data as ObservationsQueryRpc)
  return Response.json(body, { headers: NO_STORE })
}

/** Agrega una cotización observada a una simulación guardada. La diferencia la calcula la base. */
export async function POST(request: Request) {
  const auth = await authorizeCorreoSimulator(request)
  if ("error" in auth) return auth.error
  let simulationId: string
  let idempotencyKey: string
  let observation: ReturnType<typeof parseObservationRequest>
  try {
    const body = await readJsonBody(request)
    if (typeof body !== "object" || body === null || Array.isArray(body)) throw new TariffValidationError("body", "debe ser un objeto")
    const source = body as Record<string, unknown>
    simulationId = parseUuid(source.simulationId, "simulationId")
    idempotencyKey = parseIdempotencyKey(source.idempotencyKey)
    observation = parseObservationRequest(source.observation, argentinaToday())
  } catch (error) {
    return badRequest(error) ?? Response.json({ error: "Solicitud inválida." }, { status: 400, headers: NO_STORE })
  }
  const { data, error } = await auth.admin.rpc("correo_sim_record_observation", {
    p_actor_id: auth.user.id,
    p_idempotency_key: idempotencyKey,
    p_simulation_id: simulationId,
    p_observation: observation,
  })
  if (error) return databaseErrorResponse(error, "observation_save")
  const row = data as { id: string }
  return Response.json({ observationId: row.id }, { status: 201, headers: NO_STORE })
}
