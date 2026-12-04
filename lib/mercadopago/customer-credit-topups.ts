import { createAdminClient } from "../supabase/admin.ts"
import {
  isMercadoPagoPaymentForOrder,
  type MercadoPagoPaymentOwnershipOrder,
} from "./order-payment.ts"
import {
  getMercadoPagoOrderPaymentSearchReferences,
  parseMercadoPagoExternalReference,
} from "./order-reference.ts"

export interface MercadoPagoPaymentFeeDetail {
  type?: string | null
  amount?: number | null
}

export interface MercadoPagoPaymentTransactionDetails {
  net_received_amount?: number | null
  total_paid_amount?: number | null
}

export interface MercadoPagoPayment {
  id: number
  status: string
  status_detail?: string | null
  external_reference?: string | null
  payment_method_id?: string | null
  payment_type_id?: string | null
  date_created?: string | null
  date_approved?: string | null
  transaction_amount?: number | null
  transaction_amount_refunded?: number | null
  /** Refunds que Mercado Pago registró para el pago (totales o parciales). */
  refunds?: Array<{ id?: number | string | null; amount?: number | null; status?: string | null }> | null
  currency_id?: string | null
  live_mode?: boolean
  metadata?: Record<string, unknown> | null
  /** Cantidad real de cuotas con la que se procesó el pago (costo REAL posterior, distinto del % configurado usado para armar el precio). */
  installments?: number | null
  /** Cargos/comisiones reales que Mercado Pago descuenta de la operación. */
  fee_details?: MercadoPagoPaymentFeeDetail[] | null
  /** Monto bruto pagado y neto recibido/a liquidar, según informa Mercado Pago. */
  transaction_details?: MercadoPagoPaymentTransactionDetails | null
  /** Cargos reales discriminados (nombre, tasa exacta con IVA y montos). */
  charges_details?: Array<{
    name?: string | null
    type?: string | null
    rate?: number | null
    amounts?: { original?: number | null; refunded?: number | null } | null
  }> | null
  /** Fecha y estado de liberación del dinero, según Mercado Pago. */
  money_release_date?: string | null
  money_release_status?: string | null
}

export interface CustomerCreditTopupPaymentResult {
  credited: boolean
  duplicated?: boolean
  topup?: unknown
  paymentStatus: string
  /** Pago aprobado que no acreditó y quedó registrado para revisión administrativa. */
  incident?: CustomerCreditTopupIncidentReason
}

/**
 * Únicos estados de Mercado Pago que representan una devolución REAL del
 * dinero ya acreditado -- deben disparar reverse_customer_credit_topup.
 * Deliberadamente NO incluye:
 * - pending / in_process / authorized / in_mediation: transitorios, nunca
 *   deberían aparecer sobre un topup ya 'acreditado' (ese payment_id ya fue
 *   'approved' antes), pero si llegaran por una notificación fuera de orden
 *   no representan que el dinero se haya ido -- debitar por esto sería un
 *   falso positivo.
 * - cancelled / rejected: en el modelo real de Mercado Pago son estados
 *   PRE-aprobación (un pago nunca pasa de approved a cancelled/rejected).
 *   Si aparecieran sobre un topup ya acreditado sería una anomalía de datos
 *   (entrega fuera de orden, ID reciclado), no una reversa genuina -- se
 *   ignoran sin tocar el saldo en vez de debitar por accidente.
 * Mismo criterio que POST_CONFIRMATION_REVERSAL_STATUSES en el webhook de
 * órdenes (app/api/mercadopago/webhook/route.ts).
 */
export const MERCADOPAGO_TOPUP_REVERSAL_STATUSES = new Set([
  "refunded",
  "charged_back",
])

/** Compartido con lib/mercadopago/bank-transfer-search.ts: nunca imprimir/loguear el valor devuelto. */
export function getAccessToken() {
  const accessToken = process.env.MERCADOPAGO_ACCESS_TOKEN
  if (!accessToken) throw new Error("MERCADOPAGO_ACCESS_TOKEN no configurado")
  return accessToken
}

export function mercadoPagoHeaders() {
  return {
    Authorization: `Bearer ${getAccessToken()}`,
    Accept: "application/json",
  }
}

export function isProductionMercadoPagoToken() {
  return getAccessToken().startsWith("APP_USR-")
}

export async function getMercadoPagoPayment(paymentId: string) {
  const normalizedPaymentId = paymentId.trim()
  if (!/^\d+$/.test(normalizedPaymentId)) {
    throw new Error("El identificador del pago no es válido")
  }

  const response = await fetch(
    `https://api.mercadopago.com/v1/payments/${encodeURIComponent(normalizedPaymentId)}`,
    {
      headers: mercadoPagoHeaders(),
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    },
  )

  if (!response.ok) throw new Error(`Mercado Pago respondió ${response.status}`)
  return (await response.json()) as MercadoPagoPayment
}

function buildMercadoPagoPaymentSearchUrl(externalReference: string, limit: number, offset: number) {
  const params = new URLSearchParams({
    external_reference: externalReference,
    sort: "date_created",
    criteria: "desc",
    limit: String(limit),
  })
  if (offset > 0) params.set("offset", String(offset))
  return `https://api.mercadopago.com/v1/payments/search?${params.toString()}`
}

const ORDER_PAYMENT_SEARCH_PAGE_SIZE = 50
const ORDER_PAYMENT_SEARCH_MAX_PAGES = 4

/**
 * Por qué una búsqueda de pagos de un pedido NO alcanza para decidir:
 * - truncated: quedan pagos sin consultar (se llegó al tope de páginas).
 * - invalid_response: HTTP 200 sin `results`/`paging.total` válidos o con
 *   pagos sin id/estado, o con algún resultado sin external_reference
 *   verificable.
 * - inconsistent_paging: páginas cortas, vacías, repetidas, con más filas de
 *   las pedidas o con un total que cambia entre páginas.
 * - provider_error: error HTTP o de red de Mercado Pago.
 * - timeout: Mercado Pago no respondió a tiempo.
 * - outside_search_horizon: el pedido es anterior a la ventana que cubre
 *   /v1/payments/search (ver getMercadoPagoPaymentSearchHorizonStart): una
 *   lista vacía no prueba que no haya pagos.
 */
export type MercadoPagoOrderPaymentSearchIncompleteReason =
  | "truncated"
  | "invalid_response"
  | "inconsistent_paging"
  | "provider_error"
  | "timeout"
  | "outside_search_horizon"

/**
 * Documentación oficial de GET /v1/payments/search ("Buscar en pagos"): el
 * endpoint "devuelve los pagos efectuados en los últimos doce meses a partir
 * de la fecha de la consulta". Se toman 12 meses calendario menos un margen
 * de seguridad (zona horaria, reloj y redondeos del proveedor).
 */
export const MERCADOPAGO_PAYMENT_SEARCH_HORIZON_MONTHS = 12
export const MERCADOPAGO_PAYMENT_SEARCH_HORIZON_SAFETY_DAYS = 7

/** Inicio de la ventana en la que una búsqueda vacía todavía es concluyente. */
export function getMercadoPagoPaymentSearchHorizonStart(now: Date) {
  const start = new Date(now.getTime())
  start.setUTCMonth(start.getUTCMonth() - MERCADOPAGO_PAYMENT_SEARCH_HORIZON_MONTHS)
  return new Date(start.getTime() + MERCADOPAGO_PAYMENT_SEARCH_HORIZON_SAFETY_DAYS * 24 * 60 * 60 * 1000)
}

/**
 * Los pagos de una orden sólo pueden existir desde su creación. La búsqueda
 * cubre todo el período de riesgo si la orden se creó dentro de la ventana;
 * sin fecha de creación válida no se puede afirmar cobertura.
 */
export function isMercadoPagoOrderWithinPaymentSearchHorizon(
  order: Pick<MercadoPagoPaymentOwnershipOrder, "created_at">,
  now: Date,
) {
  const createdAt = Date.parse(order.created_at ?? "")
  return Number.isFinite(createdAt) && createdAt >= getMercadoPagoPaymentSearchHorizonStart(now).getTime()
}

/**
 * Resultado explícito: una lista vacía sólo significa "sin pagos" cuando
 * `complete` es true. Con `complete: false`, `payments` trae únicamente lo
 * leído antes de la interrupción (útil para proteger, nunca para cancelar).
 */
export type MercadoPagoOrderPaymentSearch =
  | { complete: true; payments: MercadoPagoPayment[] }
  | { complete: false; reason: MercadoPagoOrderPaymentSearchIncompleteReason; payments: MercadoPagoPayment[] }

class MercadoPagoPaymentSearchIncomplete extends Error {
  readonly reason: MercadoPagoOrderPaymentSearchIncompleteReason

  constructor(reason: MercadoPagoOrderPaymentSearchIncompleteReason) {
    super(reason)
    this.reason = reason
  }
}

function isTimeoutError(error: unknown) {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")
}

function isSearchResultPayment(value: unknown): value is MercadoPagoPayment {
  if (!value || typeof value !== "object") return false
  const { id, status } = value as { id?: unknown; status?: unknown }
  const validId =
    (typeof id === "number" && Number.isSafeInteger(id) && id > 0) ||
    (typeof id === "string" && /^\d+$/.test(id))
  return validId && typeof status === "string" && status.length > 0
}

/**
 * Relación entre la referencia de un resultado y la buscada:
 * - match: es exactamente la referencia buscada.
 * - foreign: referencia bien formada de otra carga/orden (se descarta).
 * - unverifiable: ausente, nula, vacía, con espacios, de formato desconocido
 *   o equivalente a la buscada sin ser idéntica. No prueba que el pago sea
 *   ajeno, así que vuelve incompleta la búsqueda.
 */
function classifySearchResultReference(
  value: unknown,
  externalReference: string,
): "match" | "foreign" | "unverifiable" {
  if (typeof value !== "string" || value.length === 0 || value !== value.trim()) return "unverifiable"
  if (value === externalReference) return "match"
  if (value.toLowerCase() === externalReference.toLowerCase()) return "unverifiable"
  return parseMercadoPagoExternalReference(value).kind === "invalid" ? "unverifiable" : "foreign"
}

/** Una página validada contra el contrato de /v1/payments/search. */
async function fetchValidatedMercadoPagoPaymentSearchPage(externalReference: string, offset: number) {
  let response: Response
  let payload: unknown
  try {
    response = await fetch(
      buildMercadoPagoPaymentSearchUrl(externalReference, ORDER_PAYMENT_SEARCH_PAGE_SIZE, offset),
      {
        headers: mercadoPagoHeaders(),
        cache: "no-store",
        signal: AbortSignal.timeout(10_000),
      },
    )
  } catch (error) {
    throw new MercadoPagoPaymentSearchIncomplete(isTimeoutError(error) ? "timeout" : "provider_error")
  }
  if (!response.ok) throw new MercadoPagoPaymentSearchIncomplete("provider_error")
  try {
    payload = await response.json()
  } catch (error) {
    throw new MercadoPagoPaymentSearchIncomplete(isTimeoutError(error) ? "timeout" : "invalid_response")
  }
  if (!payload || typeof payload !== "object") throw new MercadoPagoPaymentSearchIncomplete("invalid_response")
  const { results, paging } = payload as { results?: unknown; paging?: unknown }
  // Cada resultado se valida por separado (ver el recorrido de la página):
  // una fila malformada no descarta la evidencia de las válidas.
  if (!Array.isArray(results)) throw new MercadoPagoPaymentSearchIncomplete("invalid_response")
  const { total, offset: pagingOffset } = (paging && typeof paging === "object" ? paging : {}) as {
    total?: unknown
    offset?: unknown
  }
  if (typeof total !== "number" || !Number.isSafeInteger(total) || total < 0) {
    throw new MercadoPagoPaymentSearchIncomplete("invalid_response")
  }
  if (pagingOffset !== undefined && pagingOffset !== offset) {
    throw new MercadoPagoPaymentSearchIncomplete("inconsistent_paging")
  }
  return { results: results as unknown[], total }
}

/**
 * Todas las páginas (acotadas) de pagos bajo una referencia. Sólo es
 * `complete` cuando se leyeron exactamente los `paging.total` pagos que
 * informa Mercado Pago; alcanzar el tope de páginas NUNCA cuenta como completa.
 */
async function searchAllMercadoPagoPaymentsByExternalReference(
  externalReference: string,
): Promise<MercadoPagoOrderPaymentSearch> {
  const payments: MercadoPagoPayment[] = []
  const seenIds = new Set<string>()
  let firstTotal: number | null = null
  // Algún resultado malformado (sin id/status válidos) o con referencia no
  // verificable: podría ser un pago propio, así que la búsqueda nunca será
  // concluyente. No corta la lectura: la paginación sigue siendo confiable y
  // los pagos válidos de las páginas siguientes siguen siendo evidencia.
  let invalidResult = false
  try {
    for (let page = 0; page < ORDER_PAYMENT_SEARCH_MAX_PAGES; page += 1) {
      const offset = page * ORDER_PAYMENT_SEARCH_PAGE_SIZE
      const { results, total } = await fetchValidatedMercadoPagoPaymentSearchPage(externalReference, offset)
      if (firstTotal === null) firstTotal = total
      else if (total !== firstTotal) throw new MercadoPagoPaymentSearchIncomplete("inconsistent_paging")
      // Cuántos pagos DEBE traer esta página según el total informado: una
      // página corta, vacía o excedida no es una lectura confiable.
      const expected = Math.max(0, Math.min(ORDER_PAYMENT_SEARCH_PAGE_SIZE, total - offset))
      let pageError: MercadoPagoPaymentSearchIncomplete | null =
        results.length === expected ? null : new MercadoPagoPaymentSearchIncomplete("inconsistent_paging")
      for (const result of results) {
        if (!isSearchResultPayment(result)) {
          invalidResult = true
          continue
        }
        const key = String(result.id)
        if (seenIds.has(key)) {
          pageError = new MercadoPagoPaymentSearchIncomplete("inconsistent_paging")
          continue
        }
        seenIds.add(key)
        const match = classifySearchResultReference(result.external_reference, externalReference)
        if (match === "unverifiable") invalidResult = true
        // Lo leído se conserva aun si la página es inconsistente: un pago
        // aprobado encontrado sigue protegiendo al pedido. Sólo se asocian
        // pagos con identidad válida y exactamente la referencia buscada.
        if (match === "match") payments.push(result)
      }
      if (pageError) throw pageError
      if (offset + results.length >= total) {
        return invalidResult ? { complete: false, reason: "invalid_response", payments } : { complete: true, payments }
      }
    }
    return { complete: false, reason: invalidResult ? "invalid_response" : "truncated", payments }
  } catch (error) {
    const reason = error instanceof MercadoPagoPaymentSearchIncomplete ? error.reason : "provider_error"
    return { complete: false, reason, payments }
  }
}

function pickMostRelevantPayment(payments: MercadoPagoPayment[]) {
  return (
    payments.find((payment) => payment.status === "approved") ??
    payments.find((payment) => payment.status === "pending") ??
    payments[0] ??
    null
  )
}

/**
 * Para referencias únicas por diseño (cargas de saldo: `credit-topup:<uuid>`).
 * Para pedidos usar SIEMPRE findMercadoPagoPaymentsForOrder: el id de orden
 * puede reutilizarse y la referencia sola no prueba que el pago sea suyo.
 *
 * Misma búsqueda paginada y validada que los pedidos: `null` significa "sin
 * pago" sólo si la búsqueda fue completa. Una búsqueda incompleta lanza
 * (quien abandona o concilia una carga nunca lo toma como ausencia de pago),
 * salvo que lo leído ya incluya un aprobado: esa evidencia no se descarta.
 */
export async function findMercadoPagoPaymentByExternalReference(
  externalReference: string,
) {
  const search = await searchAllMercadoPagoPaymentsByExternalReference(externalReference)
  if (search.complete) return pickMostRelevantPayment(search.payments)
  const approved = search.payments.find((payment) => payment.status === "approved")
  if (approved) return approved
  throw new Error(`La búsqueda de pagos de Mercado Pago quedó incompleta (${search.reason}).`)
}

/**
 * TODOS los pagos de una carga de saldo (`credit-topup:<uuid>`, referencia
 * única por diseño), con la misma búsqueda paginada y validada que los
 * pedidos y la misma protección por horizonte: sólo es `complete` si se leyó
 * todo y la carga nació dentro de la ventana de /v1/payments/search. Nunca lanza.
 */
export async function findMercadoPagoPaymentsForTopup(
  topup: { external_reference: string; created_at: string | null },
  now: Date = new Date(),
): Promise<MercadoPagoOrderPaymentSearch> {
  const search = await searchAllMercadoPagoPaymentsByExternalReference(topup.external_reference)
  if (!search.complete) return search
  if (!isMercadoPagoOrderWithinPaymentSearchHorizon(topup, now)) {
    return { complete: false, reason: "outside_search_horizon", payments: search.payments }
  }
  return search
}

function getPaymentCreatedAt(payment: MercadoPagoPayment) {
  const createdAt = Date.parse(payment.date_created ?? "")
  return Number.isFinite(createdAt) ? createdAt : 0
}

/**
 * TODOS los pagos de Mercado Pago que pertenecen REALMENTE a esta orden
 * (isMercadoPagoPaymentForOrder): busca bajo cada referencia posible de la
 * orden (`order:<uuid>` y, sólo si es legada, su id numérico), descarta pagos
 * de una orden anterior con el mismo número y recorre la paginación del
 * proveedor de forma acotada, sin repetidos y del más nuevo al más viejo. Lo
 * usan el cron de vencimiento y el reemplazo de checkout (ver
 * classifyMercadoPagoOrderPaymentsForCancellation).
 *
 * Nunca lanza. Sólo es `complete` si TODAS las referencias se leyeron
 * completas y válidas y la orden está dentro del horizonte de la búsqueda; si
 * no, informa el motivo y lo leído hasta ese momento (un aprobado leído de una
 * orden antigua sigue protegiéndola).
 */
export async function findMercadoPagoPaymentsForOrder(
  order: MercadoPagoPaymentOwnershipOrder,
  now: Date = new Date(),
): Promise<MercadoPagoOrderPaymentSearch> {
  const searches = await Promise.all(
    getMercadoPagoOrderPaymentSearchReferences(order).map((reference) =>
      searchAllMercadoPagoPaymentsByExternalReference(reference),
    ),
  )
  const byId = new Map<string, MercadoPagoPayment>()
  for (const payment of searches.flatMap((search) => search.payments)) {
    if (!isMercadoPagoPaymentForOrder(payment, order)) continue
    const key = String(payment.id)
    if (!byId.has(key)) byId.set(key, payment)
  }
  const payments = [...byId.values()].sort((left, right) => getPaymentCreatedAt(right) - getPaymentCreatedAt(left))
  for (const search of searches) {
    if (!search.complete) return { complete: false, reason: search.reason, payments }
  }
  if (!isMercadoPagoOrderWithinPaymentSearchHorizon(order, now)) {
    return { complete: false, reason: "outside_search_horizon", payments }
  }
  return { complete: true, payments }
}

/** Únicos estados de Mercado Pago que no representan dinero cobrado ni en curso. */
export const MERCADOPAGO_TERMINAL_UNPAID_STATUSES = new Set(["rejected", "cancelled"])

/**
 * Qué permite hacer la búsqueda de pagos de un pedido con una cancelación
 * automática (vencimiento o reemplazo de checkout). Definición ÚNICA para
 * ambos caminos:
 * - approved: hay al menos un pago aprobado. Se informa aunque la búsqueda
 *   sea incompleta (la evidencia positiva nunca se descarta).
 * - in_process: algún pago no es rechazado/cancelado (pending, in_process,
 *   authorized, in_mediation, refunded, charged_back o un estado
 *   desconocido): sea el más nuevo o no, el pedido queda protegido.
 * - incomplete: no se leyeron todos los pagos (o la respuesta fue inválida).
 *   Nunca equivale a "sin pagos".
 * - cancellable: búsqueda completa y válida, y todos los pagos (si hay) están
 *   rechazados o cancelados.
 */
export type MercadoPagoOrderCancellationEvidence =
  | { kind: "approved"; approved: MercadoPagoPayment[]; payments: MercadoPagoPayment[] }
  | { kind: "in_process"; payment: MercadoPagoPayment; payments: MercadoPagoPayment[] }
  | { kind: "incomplete"; reason: MercadoPagoOrderPaymentSearchIncompleteReason; payments: MercadoPagoPayment[] }
  | { kind: "cancellable"; payments: MercadoPagoPayment[] }

export function classifyMercadoPagoOrderPaymentsForCancellation(
  search: MercadoPagoOrderPaymentSearch,
): MercadoPagoOrderCancellationEvidence {
  const { payments } = search
  const approved = payments.filter((payment) => payment.status === "approved")
  if (approved.length > 0) return { kind: "approved", approved, payments }
  const inProcess = payments.find((payment) => !MERCADOPAGO_TERMINAL_UNPAID_STATUSES.has(payment.status))
  if (inProcess) return { kind: "in_process", payment: inProcess, payments }
  if (!search.complete) return { kind: "incomplete", reason: search.reason, payments }
  return { kind: "cancellable", payments }
}

type AdminClient = ReturnType<typeof createAdminClient>

/**
 * Motivos durables (tabla customer_credit_topup_payment_incidents) por los que
 * una carga requiere revisión administrativa. Nunca acreditan ni reintegran solos.
 * - additional_approved_payment: otro pago aprobado sobre una carga ya
 *   acreditada (TOPUP_ALREADY_CREDITED_BY_DIFFERENT_PAYMENT).
 * - approved_payment_not_credited: pago aprobado que no supera la validación
 *   (importe, moneda, reintegro, pago de prueba, datos internos).
 * - verification_pending: la carga no pudo conciliarse con Mercado Pago a tiempo.
 */
export type CustomerCreditTopupIncidentReason =
  | "additional_approved_payment"
  | "approved_payment_not_credited"
  | "verification_pending"

type TopupPaymentRejection =
  | "REFERENCE_MISMATCH"
  | "TEST_PAYMENT"
  | "METADATA_TOPUP_MISMATCH"
  | "METADATA_OWNER_MISMATCH"
  | "INVALID_PAYMENT_ID"
  | "CURRENCY_MISMATCH"
  | "PAYMENT_REFUNDED"
  | "PAYMENT_AMOUNT_MISMATCH"

const TOPUP_PAYMENT_REJECTION_MESSAGES: Record<TopupPaymentRejection, string> = {
  REFERENCE_MISMATCH: "La referencia del pago no coincide con la carga",
  TEST_PAYMENT: "Un pago de prueba no puede acreditar saldo real",
  METADATA_TOPUP_MISMATCH: "Los datos internos del pago no coinciden con la carga",
  METADATA_OWNER_MISMATCH: "El titular interno del pago no coincide con la carga",
  INVALID_PAYMENT_ID: "El identificador del pago no es válido",
  CURRENCY_MISMATCH: "La moneda de la carga de saldo no coincide",
  PAYMENT_REFUNDED: "El pago registra un reintegro y no puede acreditarse",
  PAYMENT_AMOUNT_MISMATCH: "El importe del pago no coincide con la carga",
}

/** Identidad, referencia y titular del pago contra la carga. */
function getTopupPaymentIdentityRejection(
  payment: MercadoPagoPayment,
  topupId: string,
  externalReference: string,
  topupUserId: string,
): TopupPaymentRejection | null {
  if (payment.external_reference !== externalReference) return "REFERENCE_MISMATCH"
  if (isProductionMercadoPagoToken() && payment.live_mode !== true) return "TEST_PAYMENT"
  const metadataTopupId = payment.metadata?.topup_id
  if (metadataTopupId && String(metadataTopupId) !== topupId) return "METADATA_TOPUP_MISMATCH"
  const metadataUserId = payment.metadata?.user_id
  if (metadataUserId && String(metadataUserId) !== topupUserId) return "METADATA_OWNER_MISMATCH"
  return null
}

function assertValidTopupPayment(
  payment: MercadoPagoPayment,
  topupId: string,
  externalReference: string,
  topupUserId: string,
) {
  const rejection = getTopupPaymentIdentityRejection(payment, topupId, externalReference, topupUserId)
  if (rejection) throw new Error(TOPUP_PAYMENT_REJECTION_MESSAGES[rejection])
}

/** Todo lo que un pago aprobado debe cumplir para acreditar (el importe lo valida la RPC). */
function getApprovedTopupPaymentRejection(
  payment: MercadoPagoPayment,
  topup: CustomerCreditTopupForCredit,
): TopupPaymentRejection | null {
  if (!/^\d+$/.test(String(payment.id))) return "INVALID_PAYMENT_ID"
  const identity = getTopupPaymentIdentityRejection(payment, topup.id, `credit-topup:${topup.id}`, topup.user_id)
  if (identity) return identity
  if (payment.currency_id !== "ARS") return "CURRENCY_MISMATCH"
  if (Number(payment.transaction_amount_refunded ?? 0) > 0) return "PAYMENT_REFUNDED"
  return null
}

export interface CustomerCreditTopupForCredit {
  id: string
  user_id: string
  status?: string | null
  mercadopago_payment_id?: string | null
}

export type ApprovedTopupPaymentOutcome =
  | { kind: "credited"; topup: unknown }
  | { kind: "already_credited" }
  | { kind: "reversed"; topup: unknown }
  | {
      kind: "incident"
      reason: Exclude<CustomerCreditTopupIncidentReason, "verification_pending">
      code: TopupPaymentRejection | "TOPUP_ALREADY_CREDITED_BY_DIFFERENT_PAYMENT"
      recorded: "recorded" | "duplicate"
    }

function rpcErrorMessage(error: unknown) {
  return error && typeof error === "object" && "message" in error ? String((error as { message?: unknown }).message ?? "") : ""
}

/** Registro durable e idempotente (incident_key único). Lanza si no pudo guardarse. */
export async function recordCustomerCreditTopupIncident(
  admin: AdminClient,
  topupId: string,
  reason: CustomerCreditTopupIncidentReason,
  payment: MercadoPagoPayment | null,
  detail: Record<string, unknown>,
) {
  const { data, error } = await admin.rpc("record_customer_credit_topup_payment_incident", {
    p_topup_id: topupId,
    p_reason: reason,
    p_payment_id: payment ? String(payment.id) : null,
    p_payment_status: payment?.status ?? null,
    p_detail: payment
      ? {
          ...detail,
          amount: payment.transaction_amount ?? null,
          currency: payment.currency_id ?? null,
          dateApproved: payment.date_approved ?? null,
          liveMode: payment.live_mode ?? null,
        }
      : detail,
  })
  if (error) throw error
  const result = String(data ?? "")
  if (!["recorded", "duplicate", "already_credited"].includes(result)) {
    throw new Error(`No se pudo registrar la incidencia de la carga (${result || "sin respuesta"}).`)
  }
  return result as "recorded" | "duplicate" | "already_credited"
}

async function recordApprovedPaymentIncident(
  admin: AdminClient,
  topup: CustomerCreditTopupForCredit,
  payment: MercadoPagoPayment,
  reason: Exclude<CustomerCreditTopupIncidentReason, "verification_pending">,
  code: TopupPaymentRejection | "TOPUP_ALREADY_CREDITED_BY_DIFFERENT_PAYMENT",
): Promise<ApprovedTopupPaymentOutcome> {
  const recorded = await recordCustomerCreditTopupIncident(admin, topup.id, reason, payment, { code })
  // Carrera: la carga terminó acreditada con ESTE mismo pago mientras se decidía.
  if (recorded === "already_credited") return { kind: "already_credited" }
  console.warn("CUSTOMER_CREDIT_TOPUP_PAYMENT_INCIDENT", { topupId: topup.id, reason, code })
  return { kind: "incident", reason, code, recorded }
}

/**
 * Único camino para acreditar un pago APROBADO de una carga (webhook,
 * conciliación del cron y verificación manual). Valida identidad, referencia,
 * titular, moneda y reintegros; el importe y la idempotencia (fila bloqueada +
 * source_key) los garantiza credit_customer_credit_topup_from_mercadopago. Un
 * pago aprobado que no puede acreditarse nunca se pierde: queda registrado
 * como incidencia durable. Sólo lanza ante errores transitorios (red/base).
 */
export async function creditApprovedCustomerCreditTopupPayment(
  admin: AdminClient,
  topup: CustomerCreditTopupForCredit,
  payment: MercadoPagoPayment,
): Promise<ApprovedTopupPaymentOutcome> {
  if (payment.status !== "approved") throw new Error("El pago no está aprobado")
  if (topup.status === "acreditado" && topup.mercadopago_payment_id === String(payment.id)) {
    return { kind: "already_credited" }
  }
  const rejection = getApprovedTopupPaymentRejection(payment, topup)
  if (rejection) return recordApprovedPaymentIncident(admin, topup, payment, "approved_payment_not_credited", rejection)

  const { data, error } = await admin.rpc("credit_customer_credit_topup_from_mercadopago", {
    p_topup_id: topup.id,
    p_payment_id: String(payment.id),
    p_payment_status: payment.status,
    p_paid_amount: Number(payment.transaction_amount ?? 0),
  })
  if (error) {
    const message = rpcErrorMessage(error)
    if (message.includes("TOPUP_ALREADY_CREDITED_BY_DIFFERENT_PAYMENT")) {
      return recordApprovedPaymentIncident(
        admin, topup, payment, "additional_approved_payment", "TOPUP_ALREADY_CREDITED_BY_DIFFERENT_PAYMENT")
    }
    if (message.includes("PAYMENT_AMOUNT_MISMATCH")) {
      return recordApprovedPaymentIncident(admin, topup, payment, "approved_payment_not_credited", "PAYMENT_AMOUNT_MISMATCH")
    }
    throw error
  }

  const result = Array.isArray(data) ? data[0] : data
  // 'revertido' es terminal: un approved tardío (reentrega fuera de orden)
  // nunca vuelve a acreditar saldo, aunque la RPC responda sin error.
  const status =
    result && typeof result === "object" && "topup_status" in result
      ? (result as { topup_status?: string }).topup_status
      : undefined
  if (status === "revertido") return { kind: "reversed", topup: result }
  if (status !== "acreditado") throw new Error("La acreditación de la carga no devolvió un estado verificable")
  return { kind: "credited", topup: result }
}

export async function processCustomerCreditTopupPayment(
  payment: MercadoPagoPayment,
  admin: AdminClient = createAdminClient(),
): Promise<CustomerCreditTopupPaymentResult> {
  const externalReference = payment.external_reference ?? ""
  if (!externalReference.startsWith("credit-topup:")) {
    throw new Error("El pago no corresponde a una carga de saldo")
  }

  const topupId = externalReference.replace(/^credit-topup:/, "")
  const { data: topup, error: topupError } = await admin
    .from("customer_credit_topups")
    .select("id, status, user_id, external_reference, mercadopago_payment_id")
    .eq("id", topupId)
    .eq("external_reference", externalReference)
    .eq("payment_method", "mercadopago")
    .maybeSingle()

  if (topupError || !topup) {
    throw new Error(`Carga de saldo ${topupId} no encontrada`)
  }

  if (
    payment.status === "approved" &&
    topup.status === "acreditado" &&
    topup.mercadopago_payment_id === String(payment.id)
  ) {
    return { credited: true, duplicated: true, paymentStatus: payment.status }
  }

  if (payment.status !== "approved") {
    assertValidTopupPayment(payment, topupId, externalReference, topup.user_id)

    // P1: una carga ya acreditada nunca debe quedarse "acreditado" para
    // siempre si Mercado Pago informa después un estado que representa
    // devolución real del dinero (MERCADOPAGO_TOPUP_REVERSAL_STATUSES) --
    // eso dejaba saldo ficticio disponible sin devolución real.
    // reverse_customer_credit_topup debita el monto acreditado (o lo que
    // quede disponible, registrando la diferencia como deuda explícita si
    // el cliente ya lo gastó) de forma transaccional e idempotente. Un
    // estado transitorio/no-reversivo sobre un topup ya acreditado (ver
    // MERCADOPAGO_TOPUP_REVERSAL_STATUSES) nunca debita nada.
    if (topup.status === "acreditado") {
      if (!MERCADOPAGO_TOPUP_REVERSAL_STATUSES.has(payment.status)) {
        return { credited: true, duplicated: true, paymentStatus: payment.status }
      }

      const { data, error } = await admin.rpc("reverse_customer_credit_topup", {
        p_topup_id: topupId,
        p_payment_id: String(payment.id),
        p_payment_status: payment.status,
      })
      if (error) throw error
      return {
        credited: false,
        topup: Array.isArray(data) ? data[0] : data,
        paymentStatus: payment.status,
      }
    }

    const nextStatus = ["cancelled", "rejected"].includes(payment.status)
      ? "rechazado"
      : topup.status
    const { error: updateError } = await admin
      .from("customer_credit_topups")
      .update({
        status: nextStatus,
        mercadopago_payment_id: String(payment.id),
        mercadopago_status: payment.status,
        updated_at: new Date().toISOString(),
      })
      .eq("id", topupId)

    if (updateError) throw updateError
    return { credited: false, paymentStatus: payment.status }
  }

  const outcome = await creditApprovedCustomerCreditTopupPayment(admin, topup, payment)
  switch (outcome.kind) {
    case "credited":
      return { credited: true, topup: outcome.topup, paymentStatus: payment.status }
    case "already_credited":
      return { credited: true, duplicated: true, paymentStatus: payment.status }
    case "reversed":
      return { credited: false, topup: outcome.topup, paymentStatus: payment.status }
    case "incident":
      // Registrado de forma durable: responder 200 al webhook (reintentar no lo cambia).
      return { credited: false, incident: outcome.reason, paymentStatus: payment.status }
  }
}
