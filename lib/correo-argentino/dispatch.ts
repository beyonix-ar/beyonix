import "server-only"

import { randomUUID } from "node:crypto"

import { declaredValueOf } from "../andreani/checkout-quote.ts"
import { loadOrderShipmentItems } from "../andreani/order-shipment.ts"
import { isOrderPaymentConfirmed } from "../orders/order-payment-status.ts"
import type { createAdminClient } from "../supabase/admin.ts"
import { assertCorreoArgentinoEnabled } from "./checkout-quote.ts"
import { createCorreoArgentinoClient, CorreoArgentinoError } from "./client.ts"
import {
  CorreoArgentinoImportPreparationError,
  importCorreoArgentinoOrder,
  type CorreoArgentinoImportOutcome,
  type CorreoArgentinoImportStore,
  type CorreoArgentinoOrderForImport,
} from "./shipment-import.ts"

type AdminClient = ReturnType<typeof createAdminClient>

/**
 * Circuito de despacho de Correo Argentino (API MiCorreo), separado del Bulto
 * general Andreani y de la entrega local BEYONIX:
 *   preparación → importación (/shipping/import, sin reintento automático) →
 *   reconciliación de resultados inciertos → registro del seguimiento.
 * MiCorreo no documenta etiquetas, cancelación ni número de envío en la
 * respuesta: la etiqueta y el número se obtienen en la plataforma MiCorreo y
 * el número se registra acá. Cada operación deja evento de auditoría (SQL).
 */

const OUT_OF_DISPATCH = ["cancelado", "entregado"]
const LIST_LIMIT = 200
export const CORREO_ARGENTINO_EXCEPTIONS_PAGE_SIZE = 50

export const CORREO_ARGENTINO_DISPATCH_COLUMNS =
  "id,estado,created_at,paid_at,payment_status,financial_status,payment_confirmed_amount,invoice_status,cliente_nombre,cliente_email,cliente_telefono,cliente_direccion,localidad,provincia,cp_destino,shipping_type,shipping_service,shipping_branch,shipping_estimate,tracking_number"

export type CorreoArgentinoDispatchStage =
  | "preparation"
  | "ready"
  | "importing"
  | "rejected"
  | "uncertain"
  | "verification_required"
  | "conflict"
  | "imported"
  | "tracking_registered"
  | "inconsistent"

export type CorreoArgentinoDispatchAction = "import" | "confirm" | "release" | "tracking"

/** Motivo por el que un pedido despachado o entregado no es coherente con su importación. */
export type CorreoArgentinoInconsistency =
  | "no_import"
  | "import_not_confirmed"
  | "missing_tracking"
  | "tracking_mismatch"

export interface CorreoArgentinoDispatchRow {
  orderId: number
  createdAt: string
  customerName: string | null
  destination: string
  modality: "domicilio" | "sucursal"
  service: "clasico" | "expreso" | null
  branch: { code: string; name: string | null } | null
  stage: CorreoArgentinoDispatchStage
  /** Sólo en la etapa "inconsistent". */
  inconsistency: CorreoArgentinoInconsistency | null
  /** Entregado con inconsistencia: excepción fuera de la cola operativa. */
  delivered: boolean
  /** Requisitos de preparación pendientes (informativo: la base decide al reclamar). */
  pending: string[]
  environment: "TEST" | "PROD" | null
  extOrderId: string | null
  attempts: number
  lastError: string | null
  importedAt: string | null
  trackingNumber: string | null
  actions: CorreoArgentinoDispatchAction[]
}

interface ShipmentRow {
  order_id: number
  environment: "TEST" | "PROD"
  ext_order_id: string
  status: string
  attempts: number
  imported_at: string | null
  last_error: string | null
  tracking_number: string | null
}

type OrderRow = CorreoArgentinoOrderForImport & {
  estado: string | null
  created_at: string
  paid_at: string | null
  payment_status: string | null
  financial_status: string | null
  payment_confirmed_amount: number | null
  invoice_status: string | null
  tracking_number: string | null
}

const SERVICE_KEYS = new Set(["clasico", "expreso"])

/** Estados de despacho: mismos que la guarda SQL guard_correo_argentino_order_dispatch. */
export const CORREO_ARGENTINO_DISPATCHED_ESTADOS: readonly string[] = [
  "enviado", "en_camino", "visita_fallida", "en_sucursal", "retiro_pendiente",
  "retiro_vencido", "en_devolucion", "devuelto_beyonix", "entregado",
]

const TRACKING_PATTERN = /^[A-Z0-9]{1,40}$/

/** Mismo criterio que public.correo_argentino_normalize_tracking (+ formato). */
export function normalizeCorreoArgentinoTracking(value: string | null | undefined): string | null {
  const normalized = (value ?? "").trim().toUpperCase()
  return TRACKING_PATTERN.test(normalized) ? normalized : null
}

export function isCorreoArgentinoOrder(order: { shipping_provider?: string | null }) {
  return (order.shipping_provider ?? "").trim().toLowerCase() === "correo_argentino"
}

/** null si la importación está confirmada con seguimiento, igual en el pedido. */
function inconsistencyOf(shipment: Pick<ShipmentRow, "status" | "tracking_number"> | null | undefined, orderTracking: string | null): CorreoArgentinoInconsistency | null {
  if (!shipment) return "no_import"
  if (shipment.status !== "imported") return "import_not_confirmed"
  if (!shipment.tracking_number) return orderTracking ? "tracking_mismatch" : "missing_tracking"
  return orderTracking === shipment.tracking_number ? null : "tracking_mismatch"
}

function isDispatchReady(shipment: Pick<ShipmentRow, "status" | "tracking_number"> | null | undefined, orderTracking: string | null) {
  return inconsistencyOf(shipment, orderTracking) === null
}

/**
 * Reconciliación válida sobre un pedido ya despachado o entregado: nunca
 * importar ni liberar (habilitaría reimportar; la base también lo rechaza).
 * Confirmar sólo una importación pendiente de verificación; registrar el
 * seguimiento sólo si no hay dos números distintos (si el pedido ya tiene uno,
 * la base sólo acepta ese mismo).
 */
function reconciliationActions(shipment: ShipmentRow | undefined, orderTracking: string | null, inconsistency: CorreoArgentinoInconsistency): CorreoArgentinoDispatchAction[] {
  if (inconsistency === "import_not_confirmed") {
    return shipment && ["uncertain", "verification_required", "conflict"].includes(shipment.status) ? ["confirm"] : []
  }
  if (inconsistency === "missing_tracking") return ["tracking"]
  if (inconsistency === "tracking_mismatch") return shipment?.tracking_number && orderTracking ? [] : ["tracking"]
  return []
}

function stageOf(shipment: ShipmentRow | undefined, pending: string[]): CorreoArgentinoDispatchStage {
  if (!shipment) return pending.length ? "preparation" : "ready"
  switch (shipment.status) {
    case "imported":
      return shipment.tracking_number ? "tracking_registered" : "imported"
    case "claimed":
      return "importing"
    case "rejected":
      return pending.length ? "preparation" : "rejected"
    case "uncertain":
    case "verification_required":
    case "conflict":
      return shipment.status
    default:
      return "conflict"
  }
}

const ACTIONS_BY_STAGE: Record<CorreoArgentinoDispatchStage, CorreoArgentinoDispatchAction[]> = {
  preparation: [],
  ready: ["import"],
  importing: [],
  rejected: ["import"],
  uncertain: ["confirm", "release"],
  verification_required: ["confirm", "release"],
  conflict: ["confirm"],
  imported: ["tracking"],
  tracking_registered: [],
  inconsistent: [],
}

export function buildCorreoArgentinoDispatchRow(
  order: OrderRow,
  shipment: ShipmentRow | undefined,
  hasDispatchBlock: boolean,
): CorreoArgentinoDispatchRow {
  const pending: string[] = []
  if (!isOrderPaymentConfirmed(order)) pending.push("Pago confirmado")
  if (order.invoice_status !== "authorized") pending.push("Factura autorizada")
  if (hasDispatchBlock) pending.push("Resolver el bloqueo de despacho")
  // Despachado o entregado sin importación confirmada o con seguimiento
  // distinto (alta manual previa a la guarda): queda visible con su motivo y
  // sólo las acciones de reconciliación válidas. No cambia su estado.
  const inconsistency = CORREO_ARGENTINO_DISPATCHED_ESTADOS.includes(order.estado ?? "")
    ? inconsistencyOf(shipment, order.tracking_number)
    : null
  const stage: CorreoArgentinoDispatchStage = inconsistency ? "inconsistent" : stageOf(shipment, pending)
  const actions = inconsistency ? reconciliationActions(shipment, order.tracking_number, inconsistency) : ACTIONS_BY_STAGE[stage]
  const branchCode = typeof order.shipping_branch?.code === "string" ? order.shipping_branch.code : null
  const branchName = order.shipping_branch && "name" in order.shipping_branch && typeof order.shipping_branch.name === "string" ? order.shipping_branch.name : null
  return {
    orderId: order.id,
    createdAt: order.created_at,
    customerName: order.cliente_nombre,
    destination: [order.localidad, order.provincia, order.cp_destino].filter(Boolean).join(", "),
    modality: order.shipping_type === "sucursal" ? "sucursal" : "domicilio",
    service: order.shipping_service && SERVICE_KEYS.has(order.shipping_service) ? (order.shipping_service as "clasico" | "expreso") : null,
    branch: branchCode ? { code: branchCode, name: branchName } : null,
    stage,
    inconsistency,
    delivered: order.estado === "entregado",
    pending,
    environment: shipment?.environment ?? null,
    extOrderId: shipment?.ext_order_id ?? null,
    attempts: shipment?.attempts ?? 0,
    lastError: shipment?.last_error ?? null,
    importedAt: shipment?.imported_at ?? null,
    trackingNumber: shipment?.tracking_number ?? null,
    actions,
  }
}

export interface CorreoArgentinoExceptionsPage {
  page: number
  pageSize: number
  pageCount: number
  total: number
}

export interface CorreoArgentinoDispatchView {
  /** Cola operativa + la página pedida de entregados inconsistentes. */
  orders: CorreoArgentinoDispatchRow[]
  exceptions: CorreoArgentinoExceptionsPage
}

type ExceptionIdRow = { order_id: number | null; total_count: number | string }

async function loadExceptionPage(admin: AdminClient, page: number) {
  const { data, error } = await admin.rpc("list_correo_argentino_delivered_exceptions", {
    p_page_size: CORREO_ARGENTINO_EXCEPTIONS_PAGE_SIZE,
    p_offset: (page - 1) * CORREO_ARGENTINO_EXCEPTIONS_PAGE_SIZE,
  })
  if (error) throw new Error("CORREO_ARGENTINO_DISPATCH_LOAD_FAILED")
  const rows = (data ?? []) as ExceptionIdRow[]
  return {
    ids: rows.flatMap((row) => (row.order_id === null ? [] : [Number(row.order_id)])),
    total: rows.length > 0 ? Number(rows[0].total_count) : 0,
  }
}

/** Mayor desplazamiento que admite el integer de PostgreSQL (p_offset). */
const PG_INTEGER_MAX = 2_147_483_647
/** Mayor página cuyo desplazamiento entra en integer: más allá, fuera de rango igual. */
export const CORREO_ARGENTINO_EXCEPTIONS_MAX_PAGE = Math.floor(PG_INTEGER_MAX / CORREO_ARGENTINO_EXCEPTIONS_PAGE_SIZE) + 1

function clampExceptionsPage(page: number) {
  if (!Number.isInteger(page) || page < 1) return 1
  return Math.min(page, CORREO_ARGENTINO_EXCEPTIONS_MAX_PAGE)
}

/**
 * Página pedida por el cliente: entero decimal ≥ 1. Cualquier otro valor es la
 * primera; una página enorme se acota a la máxima representable (y, al no
 * existir, se resuelve como fuera de rango: la última válida).
 */
export function parseCorreoArgentinoExceptionsPage(value: string | null | undefined) {
  const text = (value ?? "").trim()
  if (!/^\d+$/.test(text)) return 1
  return clampExceptionsPage(Number(text))
}

export async function loadCorreoArgentinoDispatch(admin: AdminClient, exceptionsPage = 1): Promise<CorreoArgentinoDispatchView> {
  // Cola operativa (sin entregados ni cancelados) + una página de entregados
  // inconsistentes, que la base identifica y pagina (orden estable) sin traer
  // el historial de entregas.
  let page = clampExceptionsPage(exceptionsPage)
  const [queue, firstExceptions] = await Promise.all([
    admin
      .from("ordenes")
      .select(CORREO_ARGENTINO_DISPATCH_COLUMNS)
      .eq("shipping_provider", "correo_argentino")
      .is("test_order_at", null)
      .not("estado", "in", `(${OUT_OF_DISPATCH.join(",")})`)
      .order("created_at", { ascending: true })
      .limit(LIST_LIMIT),
    loadExceptionPage(admin, page),
  ])
  if (queue.error) throw new Error("CORREO_ARGENTINO_DISPATCH_LOAD_FAILED")
  let exceptions = firstExceptions
  const pageCount = Math.max(1, Math.ceil(exceptions.total / CORREO_ARGENTINO_EXCEPTIONS_PAGE_SIZE))
  // Página fuera de rango (p. ej. se reconciliaron excepciones): la última válida.
  if (page > pageCount) {
    page = pageCount
    exceptions = await loadExceptionPage(admin, page)
  }
  const exceptionIds = exceptions.ids
  let delivered: OrderRow[] = []
  if (exceptionIds.length > 0) {
    const { data, error } = await admin
      .from("ordenes")
      .select(CORREO_ARGENTINO_DISPATCH_COLUMNS)
      .in("id", exceptionIds)
      .eq("estado", "entregado")
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
    if (error) throw new Error("CORREO_ARGENTINO_DISPATCH_LOAD_FAILED")
    // El orden definitivo es el de la función SQL (created_at, id ascendentes).
    const position = new Map(exceptionIds.map((id, index) => [id, index]))
    delivered = ((data ?? []) as unknown as OrderRow[])
      .filter((row) => position.has(row.id))
      .sort((a, b) => (position.get(a.id) ?? 0) - (position.get(b.id) ?? 0))
  }
  const meta: CorreoArgentinoExceptionsPage = {
    page,
    pageSize: CORREO_ARGENTINO_EXCEPTIONS_PAGE_SIZE,
    pageCount: Math.max(1, Math.ceil(exceptions.total / CORREO_ARGENTINO_EXCEPTIONS_PAGE_SIZE)),
    total: exceptions.total,
  }
  const rows = [...((queue.data ?? []) as unknown as OrderRow[]), ...delivered]
  if (rows.length === 0) return { orders: [], exceptions: meta }
  const ids = rows.map((row) => row.id)
  const [shipments, blocks] = await Promise.all([
    admin.from("correo_argentino_shipments").select("order_id,environment,ext_order_id,status,attempts,imported_at,last_error,tracking_number").in("order_id", ids),
    admin.from("dispatch_blocks").select("order_id").in("order_id", ids).is("resolved_at", null),
  ])
  if (shipments.error || blocks.error) throw new Error("CORREO_ARGENTINO_DISPATCH_LOAD_FAILED")
  const shipmentByOrder = new Map(((shipments.data ?? []) as ShipmentRow[]).map((row) => [row.order_id, row]))
  const blocked = new Set((blocks.data ?? []).map((row: { order_id: number }) => row.order_id))
  return { orders: rows.map((row) => buildCorreoArgentinoDispatchRow(row, shipmentByOrder.get(row.id), blocked.has(row.id))), exceptions: meta }
}

export class CorreoArgentinoDispatchError extends Error {
  constructor(message: string, readonly status = 409) {
    super(message)
    this.name = "CorreoArgentinoDispatchError"
  }
}

/** Store de importación sobre las funciones SQL (service_role); el actor queda auditado. */
export function createCorreoArgentinoImportRpcStore(admin: AdminClient, actorId: string): CorreoArgentinoImportStore {
  return {
    async claim(input) {
      const { data, error } = await admin.rpc("claim_correo_argentino_import", {
        p_order_id: input.orderId,
        p_claim_token: input.claimToken,
        p_environment: input.environment,
        p_ext_order_id: input.extOrderId,
        p_payload_hash: input.payloadHash,
      })
      const row = Array.isArray(data) ? (data[0] as { outcome?: string; shipment_status?: string | null } | undefined) : undefined
      if (error || !row?.outcome) throw new CorreoArgentinoDispatchError("No se pudo reservar la importación. Intentá de nuevo.", 503)
      const outcome = row.outcome
      if (outcome !== "claimed" && outcome !== "already_imported" && outcome !== "in_progress" && outcome !== "blocked" && outcome !== "not_eligible") {
        throw new CorreoArgentinoDispatchError("Respuesta inesperada al reservar la importación.", 503)
      }
      return { outcome, status: row.shipment_status ?? null }
    },
    async record(input) {
      const { data, error } = await admin.rpc("record_correo_argentino_import_result", {
        p_order_id: input.orderId,
        p_claim_token: input.claimToken,
        p_result: input.result,
        p_imported_at: input.importedAt,
        p_error: input.error,
        p_actor: actorId,
      })
      // Sin registro el resultado queda 'claimed' y, al vencer, pasa a verificación: nunca se reenvía solo.
      if (error || typeof data !== "string") throw new CorreoArgentinoDispatchError("MiCorreo respondió pero no se pudo registrar el resultado: verificá en MiCorreo antes de reintentar.", 503)
      return data
    },
  }
}

export interface CorreoArgentinoDispatchDependencies {
  env?: NodeJS.ProcessEnv
  createClient?: typeof createCorreoArgentinoClient
  loadDeclaredValue?: (orderId: number) => Promise<number>
}

export async function importCorreoArgentinoDispatchOrder(
  admin: AdminClient,
  orderId: number,
  actorId: string,
  dependencies: CorreoArgentinoDispatchDependencies = {},
): Promise<CorreoArgentinoImportOutcome> {
  const env = dependencies.env ?? process.env
  // Misma barrera que checkout: fuera del laboratorio autorizado no se importa nada.
  try {
    await assertCorreoArgentinoEnabled({ env }, env)
  } catch {
    throw new CorreoArgentinoDispatchError("Correo Argentino no está habilitado para despachar en esta instalación.", 403)
  }
  const { data, error } = await admin.from("ordenes").select(CORREO_ARGENTINO_DISPATCH_COLUMNS).eq("id", orderId).eq("shipping_provider", "correo_argentino").maybeSingle()
  if (error) throw new CorreoArgentinoDispatchError("No se pudo leer el pedido.", 503)
  if (!data) throw new CorreoArgentinoDispatchError("El pedido no es de Correo Argentino.", 404)
  const order = data as unknown as OrderRow
  const declaredValue = await (dependencies.loadDeclaredValue ?? (async (id: number) => declaredValueOf(await loadOrderShipmentItems(admin, id))))(orderId)
  try {
    const client = (dependencies.createClient ?? createCorreoArgentinoClient)({ env })
    return await importCorreoArgentinoOrder({ order, declaredValue, client, store: createCorreoArgentinoImportRpcStore(admin, actorId), claimToken: randomUUID() })
  } catch (error) {
    if (error instanceof CorreoArgentinoImportPreparationError) throw new CorreoArgentinoDispatchError(error.message, 422)
    if (error instanceof CorreoArgentinoDispatchError) throw error
    if (error instanceof CorreoArgentinoError && error.code === "CONFIGURATION_ERROR") {
      throw new CorreoArgentinoDispatchError("Faltan credenciales de MiCorreo para este ambiente.", 503)
    }
    throw new CorreoArgentinoDispatchError("No se pudo importar en MiCorreo.", 502)
  }
}

const RPC_ERRORS: Array<[RegExp, string, number]> = [
  [/NOT_PENDING_VERIFICATION/, "La importación ya no está pendiente de verificación.", 409],
  [/IMPORT_ORDER_DISPATCHED/, "El pedido ya figura como despachado: no se libera para reimportar. Confirmá la importación en MiCorreo.", 409],
  [/NOT_CONFIRMED/, "Primero tiene que estar confirmada la importación en MiCorreo.", 409],
  [/TRACKING_ALREADY_SET|TRACKING_NOT_REGISTERED/, "El pedido ya tiene otro número de seguimiento registrado.", 409],
  [/INVALID_CORREO_ARGENTINO_TRACKING/, "El número de seguimiento sólo admite letras y números (hasta 40).", 422],
  [/INVALID_CORREO_ARGENTINO_IMPORT_(CONFIRMATION|RELEASE)/, "Escribí una nota de entre 10 y 500 caracteres (y un seguimiento válido, si lo cargás).", 422],
]

async function callReconciliationRpc(admin: AdminClient, name: string, args: Record<string, unknown>) {
  const { data, error } = await admin.rpc(name, args)
  if (error) {
    const known = RPC_ERRORS.find(([pattern]) => pattern.test(error.message ?? ""))
    throw new CorreoArgentinoDispatchError(known?.[1] ?? "No se pudo registrar la operación.", known?.[2] ?? 503)
  }
  return typeof data === "string" ? data : null
}

export function confirmCorreoArgentinoImport(admin: AdminClient, orderId: number, actorId: string, note: string, trackingNumber: string | null) {
  return callReconciliationRpc(admin, "confirm_correo_argentino_import", { p_order_id: orderId, p_actor: actorId, p_note: note, p_tracking_number: trackingNumber })
}

export function releaseCorreoArgentinoImport(admin: AdminClient, orderId: number, actorId: string, note: string) {
  return callReconciliationRpc(admin, "release_correo_argentino_import", { p_order_id: orderId, p_actor: actorId, p_note: note })
}

export function registerCorreoArgentinoTracking(admin: AdminClient, orderId: number, actorId: string, trackingNumber: string) {
  return callReconciliationRpc(admin, "register_correo_argentino_tracking", { p_order_id: orderId, p_actor: actorId, p_tracking_number: trackingNumber })
}

export interface CorreoArgentinoStatusChange {
  dispatched: boolean
  /** undefined: la solicitud no informa seguimiento. */
  trackingNumber: string | null | undefined
  /** undefined: la solicitud no informa transportista. */
  shippingProvider: string | null | undefined
}

export const CORREO_ARGENTINO_MANUAL_DISPATCH_ERROR =
  "Correo Argentino: el pedido sólo se marca como despachado con la importación confirmada en MiCorreo y el seguimiento registrado desde Despachos."
export const CORREO_ARGENTINO_MANUAL_TRACKING_ERROR =
  "El seguimiento de Correo Argentino se registra desde Despachos, sobre la importación confirmada."

/** Errores de la guarda SQL sobre ordenes (por si cambió algo entre la verificación y la escritura). */
export function correoArgentinoOrderGuardError(message: string | null | undefined) {
  if (/CORREO_ARGENTINO_DISPATCH_NOT_READY/.test(message ?? "")) return CORREO_ARGENTINO_MANUAL_DISPATCH_ERROR
  if (/CORREO_ARGENTINO_(TRACKING_NOT_REGISTERED|PROVIDER_LOCKED)/.test(message ?? "")) return CORREO_ARGENTINO_MANUAL_TRACKING_ERROR
  return null
}

/**
 * Cambio manual de estado (ruta general de pedidos, cualquier rol) sobre un
 * pedido Correo Argentino: el despacho exige importación confirmada y
 * seguimiento coherente, y el seguimiento/transportista no se escriben por
 * esa ruta. La guarda SQL repite la regla al escribir.
 */
export async function getCorreoArgentinoStatusChangeError(
  admin: AdminClient,
  order: { id: number; tracking_number: string | null },
  change: CorreoArgentinoStatusChange,
): Promise<{ error: string; status: number } | null> {
  if (change.shippingProvider !== undefined && (change.shippingProvider ?? "").trim().toLowerCase() !== "correo_argentino") {
    return { error: CORREO_ARGENTINO_MANUAL_TRACKING_ERROR, status: 409 }
  }
  if (!change.dispatched && change.trackingNumber === undefined) return null
  const { data, error } = await admin
    .from("correo_argentino_shipments")
    .select("status,tracking_number")
    .eq("order_id", order.id)
    .maybeSingle()
  if (error) return { error: "No se pudo verificar la importación de Correo Argentino.", status: 503 }
  const shipment = data as Pick<ShipmentRow, "status" | "tracking_number"> | null
  const registered = shipment?.status === "imported" ? shipment.tracking_number : null
  if (change.trackingNumber !== undefined && (!registered || normalizeCorreoArgentinoTracking(change.trackingNumber) !== registered)) {
    return { error: CORREO_ARGENTINO_MANUAL_TRACKING_ERROR, status: 409 }
  }
  if (change.dispatched && !isDispatchReady(shipment, order.tracking_number)) {
    return { error: CORREO_ARGENTINO_MANUAL_DISPATCH_ERROR, status: 409 }
  }
  return null
}
