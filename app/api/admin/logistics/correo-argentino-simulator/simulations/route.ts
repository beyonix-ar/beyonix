import type { SimulationsResponse } from "@/lib/correo-argentino/simulator/api-types"
import { mapSimulation, SIMULATION_COLUMNS, type SimulationDbRow } from "@/lib/correo-argentino/simulator/history"
import { parseIdempotencyKey, parseObservationRequest, parseQuoteRequest } from "@/lib/correo-argentino/simulator/request"
import {
  argentinaToday,
  authorizeCorreoSimulator,
  badRequest,
  databaseErrorResponse,
  NO_STORE,
  readJsonBody,
  runServerQuote,
  saveSimulation,
} from "@/lib/correo-argentino/simulator/server"
import { TariffValidationError } from "@/lib/correo-argentino/simulator/validation"

export const runtime = "nodejs"

export async function GET(request: Request) {
  const auth = await authorizeCorreoSimulator(request)
  if ("error" in auth) return auth.error
  const { data, error } = await auth.admin
    .from("correo_sim_simulations")
    .select(SIMULATION_COLUMNS)
    .order("created_at", { ascending: false })
    .limit(200)
  if (error) return databaseErrorResponse(error, "simulations_list")
  const body: SimulationsResponse = { simulations: (data as unknown as SimulationDbRow[]).map(mapSimulation) }
  return Response.json(body, { headers: NO_STORE })
}

/**
 * Guarda una simulación: el servidor vuelve a cotizar con la tarifa y el
 * catálogo de la base (el resultado que mostró la pantalla no se acepta) y,
 * si viene, registra la cotización observada en MiCorreo en la misma transacción.
 */
export async function POST(request: Request) {
  const auth = await authorizeCorreoSimulator(request)
  if ("error" in auth) return auth.error

  let parsed: ReturnType<typeof parseQuoteRequest>
  let idempotencyKey: string
  let observation: ReturnType<typeof parseObservationRequest> | null
  try {
    const body = await readJsonBody(request)
    if (typeof body !== "object" || body === null || Array.isArray(body)) throw new TariffValidationError("body", "debe ser un objeto")
    const source = body as Record<string, unknown>
    parsed = parseQuoteRequest(source.quote)
    idempotencyKey = parseIdempotencyKey(source.idempotencyKey)
    observation = source.observation == null ? null : parseObservationRequest(source.observation, argentinaToday())
  } catch (error) {
    return badRequest(error) ?? Response.json({ error: "Solicitud inválida." }, { status: 400, headers: NO_STORE })
  }

  try {
    const quote = await runServerQuote(auth.admin, parsed)
    if (!quote.ok) return quote.response
    const saved = await saveSimulation(auth.admin, auth.user.id, idempotencyKey, quote.tariff, quote.input, quote.result, null, observation)
    if (!saved.ok) return saved.response
    return Response.json(saved.body, { status: saved.body.replayed ? 200 : 201, headers: NO_STORE })
  } catch (error) {
    console.error("CORREO_SIM_SAVE_FAILED", { message: error instanceof Error ? error.message : "unknown" })
    return Response.json({ error: "No se pudo guardar la simulación." }, { status: 500, headers: NO_STORE })
  }
}
