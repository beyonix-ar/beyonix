import type { TariffDetailResponse } from "@/lib/correo-argentino/simulator/api-types"
import { parseUuid } from "@/lib/correo-argentino/simulator/request"
import {
  argentinaToday,
  authorizeCorreoSimulator,
  badRequest,
  databaseErrorResponse,
  loadTariff,
  mapTariffRow,
  NO_STORE,
  readJsonBody,
  type TariffDbRow,
} from "@/lib/correo-argentino/simulator/server"
import { analyzeTariffDocument, hasBlockingIssues, TariffValidationError } from "@/lib/correo-argentino/simulator/validation"

export const runtime = "nodejs"

type Context = { params: Promise<{ id: string }> }

/**
 * Publica o archiva. Publicar exige un análisis sin errores (servidor) y la
 * base vuelve a validar el documento con su restricción estricta. Una versión
 * publicada queda inmutable.
 */
export async function POST(request: Request, { params }: Context) {
  const auth = await authorizeCorreoSimulator(request)
  if ("error" in auth) return auth.error

  let id: string
  let status: "published" | "archived"
  let expectedRowVersion: number
  try {
    id = parseUuid((await params).id, "id")
    const body = await readJsonBody(request)
    if (typeof body !== "object" || body === null || Array.isArray(body)) throw new TariffValidationError("body", "debe ser un objeto")
    const source = body as Record<string, unknown>
    if (source.status !== "published" && source.status !== "archived") throw new TariffValidationError("status", "estado inválido")
    status = source.status
    if (!Number.isSafeInteger(source.expectedRowVersion) || (source.expectedRowVersion as number) < 1) {
      throw new TariffValidationError("expectedRowVersion", "versión inválida")
    }
    expectedRowVersion = source.expectedRowVersion as number
  } catch (error) {
    return badRequest(error) ?? Response.json({ error: "Solicitud inválida." }, { status: 400, headers: NO_STORE })
  }

  const today = argentinaToday()
  if (status === "published") {
    let current
    try {
      current = await loadTariff(auth.admin, id)
    } catch {
      return Response.json({ error: "No se pudo cargar la tarifa." }, { status: 500, headers: NO_STORE })
    }
    if (!current) return Response.json({ error: "No se encontró la tarifa." }, { status: 404, headers: NO_STORE })
    const issues = analyzeTariffDocument(current.document, current, today)
    if (hasBlockingIssues(issues)) {
      return Response.json({ error: "La tarifa tiene errores de configuración y no puede publicarse.", issues }, { status: 422, headers: NO_STORE })
    }
  }

  const { data, error } = await auth.admin.rpc("correo_sim_set_tariff_status", {
    p_actor_id: auth.user.id,
    p_id: id,
    p_expected_row_version: expectedRowVersion,
    p_status: status,
  })
  if (error) return databaseErrorResponse(error, "tariff_status")
  const tariff = mapTariffRow(data as TariffDbRow)
  const body: TariffDetailResponse = { tariff, issues: analyzeTariffDocument(tariff.document, tariff, today) }
  return Response.json(body, { headers: NO_STORE })
}
