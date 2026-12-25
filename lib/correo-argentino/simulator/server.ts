import "server-only"

import { requireInternalUser, type AdminApiAuth } from "@/lib/auth/admin-api"
import {
  parseOptionalLogisticsValue,
  type ProductLogisticsField,
} from "@/lib/shipping/logistics-validation"
import type { SaveSimulationResponse } from "./api-types"
import { reviewDestination } from "./destination-review"
import { quoteCorreoSimulation } from "./engine"
import { EXCLUSION_CONFIRMATION, liftedExclusions } from "./exclusions"
import { mapSimulation, simulationSnapshot, type SimulationDbRow } from "./history"
import { parseTariffDocument, TariffValidationError } from "./validation"
import type { ObservationRequest, QuoteRequest, SimItemRequest } from "./request"
import type { ComparisonSnapshot, StoredSimulationRecord } from "./reproduction"
import { argentinaDate } from "./dates"
import type {
  CorreoSimEnabledMode,
  CorreoSimTariffStatus,
  QuoteInput,
  QuoteResult,
  SimItemInput,
  TariffDocument,
  TariffVersionRow,
} from "./types"

/**
 * Servidor del simulador de Correo Argentino. Sólo Admin y Super Admin (el
 * operador no ve costos logísticos, igual que /api/admin/logistics).
 */
export const CORREO_SIM_ROLES = ["admin", "super_admin"] as const
export const NO_STORE = { "Cache-Control": "no-store" } as const

export async function authorizeCorreoSimulator(request: Request): Promise<AdminApiAuth | { error: Response }> {
  return requireInternalUser(request, [...CORREO_SIM_ROLES])
}

export type SupabaseAdmin = AdminApiAuth["admin"]

/** Fecha de hoy en Argentina (AAAA-MM-DD). */
export function argentinaToday(now = new Date()) {
  return argentinaDate(now)
}

export async function readJsonBody(request: Request): Promise<unknown> {
  const length = Number(request.headers.get("content-length") ?? "0")
  if (length > 2_000_000) throw new TariffValidationError("body", "el contenido es demasiado grande")
  try {
    return await request.json()
  } catch {
    throw new TariffValidationError("body", "JSON inválido")
  }
}

export function badRequest(error: unknown) {
  if (error instanceof TariffValidationError) {
    return Response.json({ error: `Datos inválidos — ${error.message}`, field: error.path }, { status: 400, headers: NO_STORE })
  }
  return null
}

interface DatabaseError {
  message?: string
  code?: string
  details?: string | null
}

const DB_ERRORS: Array<{ match: RegExp; status: number; message: string }> = [
  { match: /FORBIDDEN/, status: 403, message: "Acceso denegado." },
  { match: /CORREO_SIM_MODE_LOCKED/, status: 403, message: "Los modos Manual y API están bloqueados en esta etapa." },
  { match: /CORREO_SIM_VERSION_CONFLICT/, status: 409, message: "Otra persona modificó estos datos. Recargá antes de guardar." },
  { match: /IDEMPOTENCY_PAYLOAD_MISMATCH/, status: 409, message: "La solicitud repetida no coincide con la original." },
  { match: /CORREO_SIM_DISABLED/, status: 409, message: "El simulador está desactivado. Activalo en Resumen." },
  { match: /CORREO_SIM_TARIFF_NOT_FOUND|CORREO_SIM_SIMULATION_NOT_FOUND/, status: 404, message: "No se encontró el registro." },
  { match: /CORREO_SIM_TARIFF_NOT_DRAFT|CORREO_SIM_TARIFF_IMMUTABLE/, status: 409, message: "Una versión publicada o archivada no se puede modificar. Creá una nueva versión." },
  { match: /CORREO_SIM_TARIFF_NOT_PUBLISHED/, status: 409, message: "Sólo se guardan simulaciones con tarifas publicadas." },
  { match: /CORREO_SIM_ACTIVE_TARIFF_NOT_PUBLISHED/, status: 409, message: "La tarifa vigente del simulador debe estar publicada." },
  { match: /CORREO_SIM_TARIFF_ACTIVE/, status: 409, message: "Es la tarifa vigente del simulador: elegí otra antes de archivarla." },
  { match: /CORREO_SIM_INVALID_TRANSITION/, status: 409, message: "Ese cambio de estado no está permitido." },
  { match: /CORREO_SIM_RESTORE_REQUIRES_PUBLISHED/, status: 409, message: "Sólo se pueden restaurar versiones publicadas o archivadas." },
  { match: /correo_sim_tariff_versions_document_check/, status: 422, message: "La tarifa está incompleta o tiene importes inválidos para publicarse." },
  { match: /CORREO_SIM_INVALID_FILTERS|CORREO_SIM_INVALID_CURSOR|CORREO_SIM_INVALID_DATE/, status: 400, message: "Los filtros o la paginación son inválidos." },
  { match: /CORREO_SIM_INVALID_OBSERVATION_DATE/, status: 422, message: "La fecha de la cotización observada es inválida." },
  { match: /CORREO_SIM_ONLY_QUOTED|correo_sim_.*_check|CORREO_SIM_INVALID/, status: 422, message: "Los datos no cumplen las restricciones del simulador." },
]

/**
 * Levantar una exclusión se confirma por nombre: `confirmed` trae los ids que el
 * administrador vio en el resumen. Si falta alguno no se guarda nada y se
 * devuelve la lista. No es 409: el borrador no está desactualizado.
 */
export function exclusionGuard(before: TariffDocument, after: TariffDocument, confirmed: readonly string[]): Response | null {
  const exclusions = liftedExclusions(before, after)
  if (exclusions.every(({ id }) => confirmed.includes(id))) return null
  return Response.json({
    error: `No se aplicó el cambio: vuelve a habilitar destinos excluidos (${exclusions.map(({ label }) => label).join(", ")}). Hay que confirmarlo.`,
    code: EXCLUSION_CONFIRMATION, exclusions,
  }, { status: 422, headers: NO_STORE })
}

export function databaseErrorResponse(error: DatabaseError | null | undefined, context: string) {
  const message = error?.message ?? ""
  if (/CORREO_SIM_OBSERVATION_POSSIBLE_DUPLICATE/.test(message)) return possibleDuplicateResponse(error?.details ?? null)
  const known = DB_ERRORS.find((entry) => entry.match.test(message))
  if (known) return Response.json({ error: known.message }, { status: known.status, headers: NO_STORE })
  console.error("CORREO_SIM_DB_ERROR", { context, code: error?.code ?? null })
  return Response.json({ error: "No se pudo completar la operación del simulador." }, { status: 500, headers: NO_STORE })
}

/**
 * Observación equivalente ya registrada (H-04): 409 informativo con la
 * observación existente. La interfaz ofrece no guardar o registrar una
 * repetición confirmada; nunca se sobrescribe ni se borra el historial.
 */
function possibleDuplicateResponse(details: string | null) {
  let duplicate: { observationId: string; simulationId: string; observedOn: string; createdAt: string } | null = null
  try {
    const parsed: unknown = details ? JSON.parse(details) : null
    if (typeof parsed === "object" && parsed !== null && "observationId" in parsed && "simulationId" in parsed && "observedOn" in parsed && "createdAt" in parsed &&
      typeof parsed.observationId === "string" && typeof parsed.simulationId === "string" && typeof parsed.observedOn === "string" && typeof parsed.createdAt === "string") {
      duplicate = { observationId: parsed.observationId, simulationId: parsed.simulationId, observedOn: parsed.observedOn, createdAt: parsed.createdAt }
    }
  } catch {
    duplicate = null
  }
  const when = duplicate ? ` del ${duplicate.observedOn.split("-").reverse().join("/")}` : ""
  return Response.json({
    code: "OBSERVATION_POSSIBLE_DUPLICATE",
    error: `Ya hay una cotización observada equivalente${when} para este mismo escenario (tarifa, destino, servicio, paquete, fuente e importe). No se guardó nada.`,
    duplicate,
  }, { status: 409, headers: NO_STORE })
}

// ---------------------------------------------------------------------------
// Lecturas
// ---------------------------------------------------------------------------

export interface CorreoSimSettingsRow {
  mode: CorreoSimEnabledMode
  activeTariffVersionId: string | null
  rowVersion: number
  updatedAt: string
}

export interface TariffDbRow {
  id: string
  family_id: string
  version_number: number
  name: string
  status: CorreoSimTariffStatus
  valid_from: string
  valid_until: string | null
  source: string | null
  verified_on: string | null
  notes: string | null
  document: unknown
  based_on_version_id: string | null
  restored_from_version_id: string | null
  row_version: number
  created_at: string
  updated_at: string
  published_at: string | null
}

export const TARIFF_COLUMNS =
  "id, family_id, version_number, name, status, valid_from, valid_until, source, verified_on, notes, document, based_on_version_id, restored_from_version_id, row_version, created_at, updated_at, published_at"

/** Lee el documento guardado con el mismo parser estricto que la escritura. */
export function mapTariffRow(row: TariffDbRow): TariffVersionRow {
  return {
    id: row.id,
    familyId: row.family_id,
    versionNumber: row.version_number,
    name: row.name,
    status: row.status,
    validFrom: row.valid_from,
    validUntil: row.valid_until,
    source: row.source,
    verifiedOn: row.verified_on,
    notes: row.notes,
    document: parseTariffDocument(row.document),
    basedOnVersionId: row.based_on_version_id,
    restoredFromVersionId: row.restored_from_version_id,
    rowVersion: row.row_version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    publishedAt: row.published_at,
  }
}

export async function loadSettings(admin: SupabaseAdmin): Promise<CorreoSimSettingsRow> {
  const { data, error } = await admin
    .from("correo_sim_settings")
    .select("mode, active_tariff_version_id, row_version, updated_at")
    .eq("id", 1)
    .single()
  if (error || !data) throw new Error("CORREO_SIM_SETTINGS_UNAVAILABLE")
  const mode = data.mode === "simulation" ? "simulation" : "disabled"
  return { mode, activeTariffVersionId: data.active_tariff_version_id, rowVersion: data.row_version, updatedAt: data.updated_at }
}

export async function loadTariff(admin: SupabaseAdmin, id: string): Promise<TariffVersionRow | null> {
  const { data, error } = await admin.from("correo_sim_tariff_versions").select(TARIFF_COLUMNS).eq("id", id).maybeSingle()
  if (error) throw new Error("CORREO_SIM_TARIFF_UNAVAILABLE")
  return data ? mapTariffRow(data as TariffDbRow) : null
}

/**
 * La tarifa cuyas exclusiones hay que respetar al elegir otra: la vigente o, si
 * no hay, la última que lo fue. Quedarse «Sin tarifa vigente» no las levanta.
 * Sale de la auditoría, que la base escribe en la misma transacción que cada
 * cambio: vale para cualquier sesión o administrador. Si no se puede leer, o le
 * faltan cambios, falla: nunca se supone que no había nada excluido.
 */
export async function loadProtectedTariff(admin: SupabaseAdmin, { activeTariffVersionId, rowVersion }: Pick<CorreoSimSettingsRow, "activeTariffVersionId" | "rowVersion">): Promise<TariffVersionRow | null> {
  let id: unknown = activeTariffVersionId
  if (!id) {
    const [{ data, error }, changes] = await Promise.all([
      admin.from("audit_logs").select("last:before_data->>active_tariff_version_id")
        .eq("table_name", "correo_sim_settings").eq("record_id", "1").not("before_data->>active_tariff_version_id", "is", null)
        .order("id", { ascending: false }).limit(1),
      admin.from("audit_logs").select("id", { count: "exact", head: true }).eq("table_name", "correo_sim_settings").eq("record_id", "1"),
    ])
    if (error || changes.error || changes.count === null) throw new Error("CORREO_SIM_LAST_TARIFF_UNAVAILABLE")
    // La configuración nace en la versión 1 y cada cambio suma una versión y una fila: si hay menos, se perdió historial.
    if (changes.count < rowVersion - 1) {
      console.error("CORREO_SIM_HISTORY_INCOMPLETE", { changes: changes.count, rowVersion })
      throw new Error("CORREO_SIM_HISTORY_INCOMPLETE")
    }
    if (data.length === 0) return null
    id = data[0].last
  }
  const tariff = typeof id === "string" ? await loadTariff(admin, id) : null
  if (!tariff) throw new Error("CORREO_SIM_LAST_TARIFF_UNAVAILABLE")
  return tariff
}

export async function loadTariffs(admin: SupabaseAdmin): Promise<TariffVersionRow[]> {
  const { data, error } = await admin
    .from("correo_sim_tariff_versions")
    .select(TARIFF_COLUMNS)
    .order("updated_at", { ascending: false })
    .limit(200)
  if (error) throw new Error("CORREO_SIM_TARIFF_UNAVAILABLE")
  return (data as TariffDbRow[]).map(mapTariffRow)
}

// ---------------------------------------------------------------------------
// Catálogo (sólo lectura: nunca modifica productos)
// ---------------------------------------------------------------------------

type LogisticsSource = Partial<Record<ProductLogisticsField, number | string | null>>

/** Valor logístico de la variante o, si falta, del producto. Inválido → null (dato incompleto). */
function logisticsValue(field: ProductLogisticsField, product: LogisticsSource, variant: LogisticsSource | null) {
  const read = (source: LogisticsSource | null) => {
    if (!source) return null
    try {
      return parseOptionalLogisticsValue(source[field], field)
    } catch {
      return null
    }
  }
  return read(variant) ?? read(product)
}

export interface CatalogVariantView {
  id: number
  name: string
  sku: string | null
  active: boolean
  weightG: number | null
  lengthCm: number | null
  widthCm: number | null
  heightCm: number | null
  imageUrl: string | null
}

export interface CatalogProductView {
  id: number
  name: string
  sku: string | null
  active: boolean
  priceCents: number
  weightG: number | null
  lengthCm: number | null
  widthCm: number | null
  heightCm: number | null
  imageUrl: string | null
  categoryId: number | null
  variants: CatalogVariantView[]
}

interface CatalogDbProduct extends LogisticsSource {
  id: number
  nombre: string
  sku: string | null
  activo: boolean
  precio: number | string
  imagen_principal?: string | null
  categoria_id?: number | null
  producto_variantes?: Array<LogisticsSource & { id: number; nombre: string; sku: string | null; activo: boolean; imagenes?: unknown }> | null
}

const CATALOG_COLUMNS =
  "id, nombre, sku, activo, precio, imagen_principal, categoria_id, peso_empaquetado_kg, alto_paquete_cm, ancho_paquete_cm, largo_paquete_cm, producto_variantes(id, nombre, sku, activo, imagenes, peso_empaquetado_kg, alto_paquete_cm, ancho_paquete_cm, largo_paquete_cm)"

const firstImage = (value: unknown) => {
  const image: unknown = Array.isArray(value) ? value[0] : value
  return typeof image === "string" && image ? image : null
}

function toView(product: CatalogDbProduct): CatalogProductView {
  const dims = (variant: LogisticsSource | null) => {
    const weightKg = logisticsValue("peso_empaquetado_kg", product, variant)
    return {
      weightG: weightKg == null ? null : Math.round(weightKg * 1000),
      lengthCm: logisticsValue("largo_paquete_cm", product, variant),
      widthCm: logisticsValue("ancho_paquete_cm", product, variant),
      heightCm: logisticsValue("alto_paquete_cm", product, variant),
    }
  }
  const price = Number(product.precio)
  return {
    id: Number(product.id),
    name: product.nombre,
    sku: product.sku,
    active: product.activo,
    priceCents: Number.isFinite(price) && price >= 0 ? Math.round(price * 100) : 0,
    ...dims(null),
    imageUrl: firstImage(product.imagen_principal),
    categoryId: product.categoria_id == null ? null : Number(product.categoria_id),
    variants: (product.producto_variantes ?? []).map((variant) => ({
      id: Number(variant.id),
      name: variant.nombre,
      sku: variant.sku,
      active: variant.activo,
      ...dims(variant),
      imageUrl: firstImage(variant.imagenes) ?? firstImage(product.imagen_principal),
    })),
  }
}

const escapeLike = (value: string) => value.replace(/[\\%_]/g, (match) => `\\${match}`)

export async function searchCatalog(admin: SupabaseAdmin, query: string, limit = 20): Promise<CatalogProductView[]> {
  const text = query.normalize("NFC").replace(/[,()]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80)
  let request = admin.from("productos").select(CATALOG_COLUMNS).order("nombre", { ascending: true }).limit(limit)
  if (text) {
    const pattern = `%${escapeLike(text)}%`
    request = request.or(`nombre.ilike.${pattern},sku.ilike.${pattern}`)
  }
  const { data, error } = await request
  if (error) throw new Error("CORREO_SIM_CATALOG_UNAVAILABLE")
  return (data as unknown as CatalogDbProduct[]).map(toView)
}

export class CatalogItemError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "CatalogItemError"
  }
}

/**
 * Productos del simulador con precio y datos logísticos LEÍDOS DEL CATÁLOGO.
 * El navegador sólo aporta ids, cantidades y (opcional) costo unitario para
 * la sección experimental de rentabilidad.
 */
export async function loadSimItems(admin: SupabaseAdmin, requests: readonly SimItemRequest[]): Promise<SimItemInput[]> {
  return (await loadCatalogLines(admin, requests)).map(({ request, product, source, variant }) => ({
    productId: product.id,
    variantId: variant?.id ?? null,
    name: lineName(product, variant),
    quantity: request.quantity,
    unitPriceCents: product.priceCents,
    weightG: source.weightG,
    lengthCm: source.lengthCm,
    widthCm: source.widthCm,
    heightCm: source.heightCm,
    unitCostCents: request.unitCostCents,
  }))
}

export const lineName = (product: CatalogProductView, variant: CatalogVariantView | null) => (variant ? `${product.name} — ${variant.name}` : product.name)

/** Producto y variante reales de cada línea pedida; falla si alguno no existe. */
export async function loadCatalogLines<T extends { productId: number; variantId: number | null }>(admin: SupabaseAdmin, requests: readonly T[]) {
  if (requests.length === 0) return []
  const ids = [...new Set(requests.map((item) => item.productId))]
  const { data, error } = await admin.from("productos").select(CATALOG_COLUMNS).in("id", ids)
  if (error) throw new Error("CORREO_SIM_CATALOG_UNAVAILABLE")
  const products = new Map((data as unknown as CatalogDbProduct[]).map((product) => [Number(product.id), toView(product)]))
  return requests.map((request) => {
    const product = products.get(request.productId)
    if (!product) throw new CatalogItemError(`El producto ${request.productId} no existe.`)
    const variant = request.variantId == null ? null : product.variants.find((item) => item.id === request.variantId)
    if (request.variantId != null && !variant) throw new CatalogItemError(`La variante ${request.variantId} no pertenece al producto “${product.name}”.`)
    return { request, product, variant: variant ?? null, source: variant ?? product }
  })
}


// ---------------------------------------------------------------------------
// Cotización en el servidor
// ---------------------------------------------------------------------------

export type ServerQuote =
  | { ok: true; tariff: TariffVersionRow; input: QuoteInput; result: QuoteResult; quoteDate: string }
  | { ok: false; response: Response }

/**
 * Ejecuta el motor con la tarifa y los productos leídos de la base. Exige el
 * modo 'simulation': con el simulador desactivado no se cotiza.
 */
export async function runServerQuote(admin: SupabaseAdmin, request: QuoteRequest): Promise<ServerQuote> {
  const settings = await loadSettings(admin)
  if (settings.mode !== "simulation") {
    return { ok: false, response: Response.json({ error: "El simulador está desactivado. Activalo en Resumen." }, { status: 409, headers: NO_STORE }) }
  }
  const tariff = await loadTariff(admin, request.tariffId)
  if (!tariff) return { ok: false, response: Response.json({ error: "No se encontró la tarifa." }, { status: 404, headers: NO_STORE }) }
  let items: SimItemInput[]
  try {
    items = await loadSimItems(admin, request.items)
  } catch (error) {
    if (error instanceof CatalogItemError) return { ok: false, response: Response.json({ error: error.message }, { status: 422, headers: NO_STORE }) }
    throw error
  }
  const quoteDate = argentinaToday()
  const input: QuoteInput = {
    originCode: tariff.document.origin.code,
    destination: request.destination,
    service: request.service,
    deliveryMode: request.deliveryMode,
    items,
    simulationMode: request.simulationMode,
    overrides: request.overrides,
    policy: request.policy,
    quoteDate,
  }
  const review = await reviewDestination(tariff.document, request.destination)
  const result = quoteCorreoSimulation(tariff, input)
  if (review.blocked) return { ok: true, tariff, input, quoteDate, result: { ...result, status: "invalid_input", price: null, profitability: null, eta: null, rateRuleId: null, errors: [{ code: "PROVINCE_POSTAL_MISMATCH", message: review.blocked }] } }
  return { ok: true, tariff, input, quoteDate, result: review.warning ? { ...result, warnings: [...result.warnings, { code: "DESTINATION_UNCHECKED", message: review.warning }] } : result }
}

/** Simulación guardada con su snapshot completo (para reproducir o comparar). */
export async function loadStoredSimulation(admin: SupabaseAdmin, id: string): Promise<StoredSimulationRecord | null> {
  const { data, error } = await admin
    .from("correo_sim_simulations")
    .select("id, tariff_version_id, input, result, created_at")
    .eq("id", id)
    .maybeSingle()
  if (error) throw new Error("CORREO_SIM_SIMULATION_UNAVAILABLE")
  if (!data) return null
  return { id: data.id, tariffVersionId: data.tariff_version_id, input: data.input, result: data.result, createdAt: data.created_at }
}

interface RecordSimulationResult {
  simulation: SimulationDbRow
  observation: { id: string; repeat_of_observation_id?: string | null } | null
  replayed: boolean
}

/** Guarda una simulación cotizada (y opcionalmente su observación) en una sola transacción. */
export async function saveSimulation(
  admin: SupabaseAdmin,
  actorId: string,
  idempotencyKey: string,
  tariff: TariffVersionRow,
  input: QuoteInput,
  result: QuoteResult,
  rerunOf: string | null,
  observation: ObservationRequest | null,
  comparison: ComparisonSnapshot | null = null,
): Promise<{ ok: true; body: SaveSimulationResponse } | { ok: false; response: Response }> {
  if (result.status !== "quoted") {
    return { ok: false, response: Response.json({ error: "Sólo se guardan simulaciones con un importe estimado.", result }, { status: 422, headers: NO_STORE }) }
  }
  if (tariff.status === "draft") {
    return { ok: false, response: Response.json({ error: "Publicá la tarifa antes de guardar simulaciones con ella." }, { status: 409, headers: NO_STORE }) }
  }
  const { data, error } = await admin.rpc("correo_sim_record_simulation", {
    p_actor_id: actorId,
    p_idempotency_key: idempotencyKey,
    p_tariff_version_id: tariff.id,
    p_rerun_of: rerunOf,
    p_simulation: simulationSnapshot(input, result, comparison),
    p_observation: observation,
  })
  if (error) return { ok: false, response: databaseErrorResponse(error, "simulation_save") }
  const saved = data as RecordSimulationResult
  return {
    ok: true,
    body: { simulation: mapSimulation(saved.simulation), observationId: saved.observation?.id ?? null, repeatOfObservationId: saved.observation?.repeat_of_observation_id ?? null, result, replayed: saved.replayed },
  }
}
