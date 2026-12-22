import type { ComparisonResponse } from "@/lib/correo-argentino/simulator/api-types"
import { compareSimulation } from "@/lib/correo-argentino/simulator/reproduction"
import { parseIdempotencyKey, parseUuid } from "@/lib/correo-argentino/simulator/request"
import {
  argentinaToday,
  authorizeCorreoSimulator,
  badRequest,
  loadSettings,
  loadStoredSimulation,
  loadTariff,
  NO_STORE,
  readJsonBody,
  saveSimulation,
} from "@/lib/correo-argentino/simulator/server"
import { parseDate, TariffValidationError } from "@/lib/correo-argentino/simulator/validation"

export const runtime = "nodejs"

type Context = { params: Promise<{ id: string }> }

const ORIGIN_CODE = /^[A-Za-z0-9_.-]{1,40}$/

/**
 * B. Compara una simulación guardada con otra versión de tarifa, en otra
 * fecha y, si corresponde, con otro origen. Con save=true guarda la
 * comparación como registro NUEVO enlazado a la original (kind=comparison);
 * la original nunca cambia.
 */
export async function POST(request: Request, { params }: Context) {
  const auth = await authorizeCorreoSimulator(request)
  if ("error" in auth) return auth.error

  let simulationId: string
  let tariffId: string
  let comparisonDate: string
  let originCode: string | null
  let save: boolean
  let idempotencyKey = ""
  try {
    simulationId = parseUuid((await params).id, "id")
    const body = await readJsonBody(request)
    if (typeof body !== "object" || body === null || Array.isArray(body)) throw new TariffValidationError("body", "debe ser un objeto")
    const source = body as Record<string, unknown>
    tariffId = parseUuid(source.tariffId, "tariffId")
    const today = argentinaToday()
    comparisonDate = source.comparisonDate == null || source.comparisonDate === "" ? today : parseDate(source.comparisonDate, "comparisonDate")
    if (comparisonDate > today) throw new TariffValidationError("comparisonDate", "no puede ser una fecha futura")
    if (source.originCode == null || source.originCode === "") originCode = null
    else if (typeof source.originCode === "string" && ORIGIN_CODE.test(source.originCode)) originCode = source.originCode
    else throw new TariffValidationError("originCode", "código de origen inválido")
    save = source.save === true
    if (save) idempotencyKey = parseIdempotencyKey(source.idempotencyKey)
  } catch (error) {
    return badRequest(error) ?? Response.json({ error: "Solicitud inválida." }, { status: 400, headers: NO_STORE })
  }

  try {
    const settings = await loadSettings(auth.admin)
    if (settings.mode !== "simulation") return Response.json({ error: "El simulador está desactivado. Activalo en Configuración." }, { status: 409, headers: NO_STORE })
    const stored = await loadStoredSimulation(auth.admin, simulationId)
    if (!stored) return Response.json({ error: "No se encontró la simulación." }, { status: 404, headers: NO_STORE })
    const [originalTariff, newTariff] = await Promise.all([loadTariff(auth.admin, stored.tariffVersionId), loadTariff(auth.admin, tariffId)])
    if (!newTariff) return Response.json({ error: "No se encontró la tarifa." }, { status: 404, headers: NO_STORE })

    let comparison
    try {
      comparison = compareSimulation(stored, originalTariff, newTariff, { comparisonDate, originCode })
    } catch (cause) {
      if (cause instanceof TariffValidationError) {
        return Response.json({ error: "Datos históricos insuficientes: el snapshot guardado no permite recalcular esta simulación." }, { status: 422, headers: NO_STORE })
      }
      throw cause
    }
    let saved: ComparisonResponse["saved"] = null
    if (save) {
      const outcome = await saveSimulation(auth.admin, auth.user.id, idempotencyKey, newTariff, comparison.input, comparison.result, simulationId, null, comparison.snapshot)
      if (!outcome.ok) return outcome.response
      saved = outcome.body
    }
    const ref = (tariff: NonNullable<typeof newTariff>) => ({ id: tariff.id, name: tariff.name, versionNumber: tariff.versionNumber, status: tariff.status })
    const body: ComparisonResponse = {
      simulationId,
      originalTariff: originalTariff ? ref(originalTariff) : null,
      newTariff: ref(newTariff),
      comparison: {
        gaps: comparison.gaps,
        original: comparison.original,
        recalculated: comparison.recalculated,
        differenceCents: comparison.differenceCents,
        differenceBp: comparison.differenceBp,
        originChanged: comparison.originChanged,
        dateChanged: comparison.dateChanged,
        versionChanged: comparison.versionChanged,
        engine: comparison.engine,
        parameterChanges: comparison.parameterChanges,
      },
      result: comparison.result,
      saved,
    }
    return Response.json(body, { status: saved && !saved.replayed ? 201 : 200, headers: NO_STORE })
  } catch (error) {
    console.error("CORREO_SIM_COMPARE_FAILED", { message: error instanceof Error ? error.message : "unknown" })
    return Response.json({ error: "No se pudo comparar la simulación." }, { status: 500, headers: NO_STORE })
  }
}
