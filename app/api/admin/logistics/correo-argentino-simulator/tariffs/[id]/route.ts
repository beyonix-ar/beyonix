import type { TariffDetailResponse } from "@/lib/correo-argentino/simulator/api-types"
import { parseConfirmedExclusions, parseUuid } from "@/lib/correo-argentino/simulator/request"
import {
  argentinaToday,
  authorizeCorreoSimulator,
  badRequest,
  databaseErrorResponse,
  exclusionGuard,
  loadTariff,
  mapTariffRow,
  NO_STORE,
  readJsonBody,
  type TariffDbRow,
} from "@/lib/correo-argentino/simulator/server"
import {
  analyzeTariffDocument,
  parseTariffDocument,
  parseTariffMetadata,
  TariffValidationError,
} from "@/lib/correo-argentino/simulator/validation"

export const runtime = "nodejs"

type Context = { params: Promise<{ id: string }> }

export async function GET(request: Request, { params }: Context) {
  const auth = await authorizeCorreoSimulator(request)
  if ("error" in auth) return auth.error
  let id: string
  try {
    id = parseUuid((await params).id, "id")
  } catch (error) {
    return badRequest(error) ?? Response.json({ error: "Solicitud inválida." }, { status: 400, headers: NO_STORE })
  }
  try {
    const tariff = await loadTariff(auth.admin, id)
    if (!tariff) return Response.json({ error: "No se encontró la tarifa." }, { status: 404, headers: NO_STORE })
    const body: TariffDetailResponse = { tariff, issues: analyzeTariffDocument(tariff.document, tariff, argentinaToday()) }
    return Response.json(body, { headers: NO_STORE })
  } catch {
    return Response.json({ error: "No se pudo cargar la tarifa." }, { status: 500, headers: NO_STORE })
  }
}

/** Guarda un borrador completo con control de versión (409 si otra persona lo cambió). */
export async function PATCH(request: Request, { params }: Context) {
  const auth = await authorizeCorreoSimulator(request)
  if ("error" in auth) return auth.error

  let id: string
  let expectedRowVersion: number
  let metadata: ReturnType<typeof parseTariffMetadata>
  let document: ReturnType<typeof parseTariffDocument>
  let confirmedExclusions: string[]
  try {
    id = parseUuid((await params).id, "id")
    const body = await readJsonBody(request)
    if (typeof body !== "object" || body === null || Array.isArray(body)) throw new TariffValidationError("body", "debe ser un objeto")
    const source = body as Record<string, unknown>
    if (!Number.isSafeInteger(source.expectedRowVersion) || (source.expectedRowVersion as number) < 1) {
      throw new TariffValidationError("expectedRowVersion", "versión inválida")
    }
    expectedRowVersion = source.expectedRowVersion as number
    metadata = parseTariffMetadata(source.metadata)
    document = parseTariffDocument(source.document)
    confirmedExclusions = parseConfirmedExclusions(source.confirmedExclusions)
  } catch (error) {
    return badRequest(error) ?? Response.json({ error: "Solicitud inválida." }, { status: 400, headers: NO_STORE })
  }

  // Las cotizaciones registradas no se editan desde acá: valen las guardadas. Si alguien agregó
  // una mientras tanto, cambió la versión y la base rechaza este guardado (409).
  try {
    const stored = await loadTariff(auth.admin, id)
    if (!stored) return Response.json({ error: "No se encontró la tarifa." }, { status: 404, headers: NO_STORE })
    // La zonificación documentada se puede quitar, pero no agregar ni alterar desde acá.
    const coverage = document.coverage && stored.document.coverage
    delete document.coverage
    document = { ...document, evidence: stored.document.evidence, ...(coverage ? { coverage } : {}) }
    // Con otra versión decide la base (409): no hay nada que confirmar sobre un borrador viejo.
    const lifted = stored.rowVersion === expectedRowVersion ? exclusionGuard(stored.document, document, confirmedExclusions) : null
    if (lifted) return lifted
  } catch {
    return Response.json({ error: "No se pudo cargar la tarifa." }, { status: 500, headers: NO_STORE })
  }

  const { data, error } = await auth.admin.rpc("correo_sim_update_tariff_draft", {
    p_actor_id: auth.user.id,
    p_id: id,
    p_expected_row_version: expectedRowVersion,
    p_metadata: metadata,
    p_document: document,
  })
  if (error) return databaseErrorResponse(error, "tariff_update")
  const tariff = mapTariffRow(data as TariffDbRow)
  const body: TariffDetailResponse = { tariff, issues: analyzeTariffDocument(tariff.document, tariff, argentinaToday()) }
  return Response.json(body, { headers: NO_STORE })
}
