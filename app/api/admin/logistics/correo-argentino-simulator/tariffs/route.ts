import type { TariffDetailResponse } from "@/lib/correo-argentino/simulator/api-types"
import { parseIdempotencyKey, parseUuid } from "@/lib/correo-argentino/simulator/request"
import {
  argentinaToday,
  authorizeCorreoSimulator,
  badRequest,
  databaseErrorResponse,
  mapTariffRow,
  NO_STORE,
  readJsonBody,
  type TariffDbRow,
} from "@/lib/correo-argentino/simulator/server"
import {
  analyzeTariffDocument,
  createEmptyTariffDocument,
  parseTariffDocument,
  parseTariffMetadata,
  TariffValidationError,
} from "@/lib/correo-argentino/simulator/validation"

export const runtime = "nodejs"

const KINDS = ["new", "duplicate", "new_version", "restore"] as const
type CreateKind = (typeof KINDS)[number]

/**
 * Crea un borrador: tarifa nueva (documento vacío o el enviado, validado),
 * duplicado, nueva versión o restauración. En las copias el documento lo toma
 * la base de la versión de origen: nunca se reescribe una versión existente.
 */
export async function POST(request: Request) {
  const auth = await authorizeCorreoSimulator(request)
  if ("error" in auth) return auth.error

  let kind: CreateKind
  let sourceId: string | null
  let idempotencyKey: string
  let metadata: ReturnType<typeof parseTariffMetadata>
  let document: ReturnType<typeof parseTariffDocument> | null
  try {
    const body = await readJsonBody(request)
    if (typeof body !== "object" || body === null || Array.isArray(body)) throw new TariffValidationError("body", "debe ser un objeto")
    const source = body as Record<string, unknown>
    if (typeof source.kind !== "string" || !(KINDS as readonly string[]).includes(source.kind)) throw new TariffValidationError("kind", "tipo de creación inválido")
    kind = source.kind as CreateKind
    sourceId = kind === "new" ? null : parseUuid(source.sourceId, "sourceId")
    idempotencyKey = parseIdempotencyKey(source.idempotencyKey)
    metadata = parseTariffMetadata(source.metadata)
    document = kind === "new" ? (source.document == null ? createEmptyTariffDocument() : parseTariffDocument(source.document)) : null
    // Las cotizaciones registradas sólo las escribe el servidor.
    delete document?.evidence
    delete document?.coverage
  } catch (error) {
    return badRequest(error) ?? Response.json({ error: "Solicitud inválida." }, { status: 400, headers: NO_STORE })
  }

  const { data, error } = await auth.admin.rpc("correo_sim_create_tariff_version", {
    p_actor_id: auth.user.id,
    p_kind: kind,
    p_source_id: sourceId,
    p_metadata: metadata,
    p_document: document,
    p_idempotency_key: idempotencyKey,
  })
  if (error) return databaseErrorResponse(error, "tariff_create")
  const tariff = mapTariffRow(data as TariffDbRow)
  const body: TariffDetailResponse = { tariff, issues: analyzeTariffDocument(tariff.document, tariff, argentinaToday()) }
  return Response.json(body, { status: 201, headers: NO_STORE })
}
