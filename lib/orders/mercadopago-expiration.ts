import "server-only"

import {
  classifyMercadoPagoOrderPaymentsForCancellation,
  findMercadoPagoPaymentsForOrder,
  type MercadoPagoOrderPaymentSearch,
} from "../mercadopago/customer-credit-topups.ts"
import { MERCADOPAGO_ABANDONED_ORDER_GRACE_HOURS } from "../mercadopago/checkout-attempt.ts"
import { alertApprovedPaymentPendingConfirmation } from "../mercadopago/unconfirmed-payment-alert.ts"
import {
  cancelMercadoPagoCheckoutWithRestitution,
  recoverMercadoPagoCheckoutRestitutions,
} from "../mercadopago/checkout-cancellation.ts"
import { loadMercadoPagoOrderLocalPaymentEvidence } from "./unconfirmed-payment-incidents-server.ts"
import { safeErrorMetadata } from "../security/safe-error.ts"
import type { createAdminClient } from "../supabase/admin.ts"

type AdminClient = ReturnType<typeof createAdminClient>

interface ExpirableMercadoPagoOrder {
  id: number
  created_at?: string | null
  mercadopago_checkout_fingerprint?: string | null
  mercadopago_reference?: string | null
  mercadopago_reference_assigned_at?: string | null
  estado: string
  total?: number | null
  external_amount_due?: number | null
  payment_status?: string | null
  payment_confirmed_at?: string | null
  financial_status?: string | null
  credit_balance_used?: number | null
  store_benefit_id?: string | null
  mercadopago_preference_expires_at?: string | null
  andreani_creation_status?: string | null
  andreani_envio_id?: string | null
}

// Auditoría Andreani Parte 4/4 (hardening final): en operación normal, un
// pedido nunca llega a andreani_creation_status='claimed'/
// 'reconciliation_required'/'created' mientras financial_status sigue en
// 'pending_payment' -- claim_andreani_shipment_creation exige evidencia de
// pago confirmado (ver supabase/migrations/20260917100000_...). Esta función
// dependía únicamente de esa invariante indirecta para no cruzarse con un
// envío Andreani en curso. Acá se agrega la MISMA garantía de forma
// explícita y local, sin depender de que esa invariante se mantenga para
// siempre en código futuro que toque pagos MP.
const ANDREANI_ORDER_IN_PROGRESS_STATUSES = new Set([
  "claimed",
  "reconciliation_required",
  "created",
])

function isAndreaniShipmentInProgressOrCreated(order: ExpirableMercadoPagoOrder) {
  return (
    ANDREANI_ORDER_IN_PROGRESS_STATUSES.has(order.andreani_creation_status ?? "") ||
    Boolean((order.andreani_envio_id ?? "").toString().trim())
  )
}

export function getMercadoPagoAbandonedOrderCutoff(now = new Date()) {
  return new Date(
    now.getTime() -
      MERCADOPAGO_ABANDONED_ORDER_GRACE_HOURS * 60 * 60 * 1000,
  )
}

/**
 * Recorrido acotado y con progreso garantizado. Antes se tomaban siempre los
 * 50 vencidos más antiguos: si esos 50 seguían pendientes (pago aprobado sin
 * confirmar, errores del proveedor), el 51 nunca se revisaba. Ahora se
 * recorre por (vencimiento, id) con un cursor persistido
 * (mercadopago_expiration_scan_cursor): cada corrida retoma después del
 * último pedido examinado, al llegar al final vuelve a empezar, y nunca
 * examina más de MAX_ORDERS_PER_RUN pedidos ni empieza uno nuevo pasado el
 * presupuesto de tiempo (el timer del VPS corta curl a los 120 s).
 */
export const MERCADOPAGO_EXPIRATION_PAGE_SIZE = 50
export const MERCADOPAGO_EXPIRATION_MAX_ORDERS_PER_RUN = 200
// 60 s: aun si el último pedido iniciado tarda (búsquedas de 10 s de timeout),
// la respuesta llega antes de los 120 s de curl.
export const MERCADOPAGO_EXPIRATION_TIME_BUDGET_MS = 60_000
export const MERCADOPAGO_EXPIRATION_CURSOR_TABLE = "mercadopago_expiration_scan_cursor"

const EXPIRABLE_ORDER_COLUMNS =
  "id, created_at, estado, total, external_amount_due, payment_status, payment_confirmed_at, financial_status, credit_balance_used, store_benefit_id, mercadopago_preference_expires_at, mercadopago_checkout_fingerprint, mercadopago_reference, mercadopago_reference_assigned_at, andreani_creation_status, andreani_envio_id"

export interface MercadoPagoExpirationScanCursor {
  /** Valor crudo de la base (conserva microsegundos para comparar exacto). */
  expiresAt: string
  orderId: number
}

/**
 * Última posición conocida por ESTE proceso y si quedó confirmada en la base.
 * Es el respaldo acotado cuando la tabla del cursor falla: mientras el
 * proceso siga vivo, la corrida siguiente retoma desde acá en lugar de volver
 * a revisar los mismos pedidos. Se pierde al reiniciar el proceso (por eso
 * nunca se informa como progreso garantizado).
 */
export interface MercadoPagoExpirationCursorMemory {
  last: { cursor: MercadoPagoExpirationScanCursor | null; persisted: boolean } | null
}

export function createMercadoPagoExpirationCursorMemory(): MercadoPagoExpirationCursorMemory {
  return { last: null }
}

const processCursorMemory = createMercadoPagoExpirationCursorMemory()

export interface MercadoPagoExpirationOptions {
  pageSize?: number
  maxOrdersPerRun?: number
  timeBudgetMs?: number
  /** Reloj del presupuesto de tiempo (inyectable en tests). */
  clock?: () => number
  /** Respaldo en memoria del cursor (por defecto, el del proceso). */
  cursorMemory?: MercadoPagoExpirationCursorMemory
}

export type MercadoPagoExpirationCursorLoad = "found" | "empty" | "error"

/**
 * Semántica de una corrida (la ruta del cron la traduce a HTTP):
 * - complete: se recorrió hasta el final, sin verificaciones pendientes.
 * - partial: todo lo examinado se verificó bien, pero se cortó por el tope de
 *   pedidos o de tiempo; la próxima corrida continúa desde el cursor.
 * - degraded: al menos un pedido quedó sin verificar (búsqueda de pagos
 *   incompleta) o una alerta de pago aprobado no se pudo registrar. Nada se
 *   canceló sin evidencia, pero la conciliación NO está completa.
 * - failed: la corrida se interrumpió (error de base al listar o al cancelar
 *   un pedido) o el avance del cursor no quedó confirmado.
 */
export type MercadoPagoExpirationRunStatus = "complete" | "partial" | "degraded" | "failed"

export type MercadoPagoExpirationStopReason =
  | "end_of_scan"
  | "max_orders"
  | "time_budget"
  | "page_limit"
  | "order_query_error"
  | "order_persistence_error"

export interface MercadoPagoExpirationRunReport {
  status: MercadoPagoExpirationRunStatus
  stopReason: MercadoPagoExpirationStopReason
  /** Quedan pedidos vencidos por examinar en una próxima corrida. */
  pendingProcessing: boolean
  expired: number
  examined: number
  /** Pedidos que no se cancelan por tener un pago aprobado o en curso. */
  protectedOrders: number
  /** Pedidos que NO se cancelaron porque la consulta a Mercado Pago fue incompleta. */
  incompletePaymentSearches: number
  /** Alertas nuevas de pago aprobado sin confirmar registradas en esta corrida. */
  incidentsRecorded: number
  /** Alertas de pago aprobado sin confirmar que no se pudieron registrar. */
  incidentFailures: number
  /** Pedidos cuya cancelación falló en la base (interrumpe la corrida). */
  orderErrors: number
  /**
   * Pedidos ya cancelados (vencidos o reemplazados) cuyo saldo o beneficio
   * se restituyó en esta corrida porque había quedado pendiente.
   */
  restitutionsRecovered: number
  /**
   * Restituciones que siguen pendientes tras esta corrida: pedidos cuya
   * recuperación falló, o -1 si no se pudo consultar. Vuelven a intentarse.
   */
  restitutionsPending: number
  cursor: {
    load: MercadoPagoExpirationCursorLoad
    /** Desde dónde arrancó: la base, el respaldo en memoria o el principio. */
    source: "database" | "memory" | "start"
    /** La posición final quedó confirmada en la base. */
    persisted: boolean
  }
  /**
   * true sólo si el cursor se leyó bien y la posición final se guardó
   * confirmada: recién ahí la próxima corrida continúa con certeza.
   */
  progressPersisted: boolean
}

function timestampMicros(value: string) {
  const millis = Date.parse(value)
  const fraction = /\.(\d+)/.exec(value)?.[1] ?? ""
  return millis * 1000 + Number(`${fraction}000000`.slice(3, 6))
}

/** Orden total del recorrido: vencimiento y, a igual vencimiento, id. */
export function compareExpirationScanKeys(
  left: MercadoPagoExpirationScanCursor,
  right: MercadoPagoExpirationScanCursor,
) {
  const byTime = timestampMicros(left.expiresAt) - timestampMicros(right.expiresAt)
  return byTime !== 0 ? Math.sign(byTime) : Math.sign(left.orderId - right.orderId)
}

function scanKeyOf(order: ExpirableMercadoPagoOrder): MercadoPagoExpirationScanCursor | null {
  const expiresAt = order.mercadopago_preference_expires_at
  if (!expiresAt || !Number.isFinite(Date.parse(expiresAt))) return null
  return { expiresAt, orderId: Number(order.id) }
}

type StoredScanCursor =
  | { status: "found"; cursor: MercadoPagoExpirationScanCursor }
  | { status: "empty" }
  | { status: "error" }

async function loadScanCursor(admin: AdminClient): Promise<StoredScanCursor> {
  try {
    const { data, error } = await admin
      .from(MERCADOPAGO_EXPIRATION_CURSOR_TABLE)
      .select("last_expires_at, last_order_id")
      .eq("id", 1)
      .maybeSingle()
    if (error) throw error
    // Sin fila, o fila con la posición vacía (fin de una vuelta): principio.
    if (!data || (data.last_expires_at == null && data.last_order_id == null)) return { status: "empty" }
    const expiresAt = typeof data.last_expires_at === "string" ? data.last_expires_at : null
    const orderId = Number(data.last_order_id)
    if (!expiresAt || !Number.isFinite(Date.parse(expiresAt)) || !Number.isSafeInteger(orderId)) {
      throw new Error("Cursor de vencimiento con formato inválido")
    }
    return { status: "found", cursor: { expiresAt, orderId } }
  } catch (error) {
    console.warn("MERCADOPAGO_EXPIRATION_CURSOR_LOAD_FAILED", { error: safeErrorMetadata(error) })
    return { status: "error" }
  }
}

const CURSOR_SAVE_ATTEMPTS = 2

/** true sólo si la base confirmó la escritura (un reintento inmediato ante fallos transitorios). */
async function saveScanCursor(
  admin: AdminClient,
  cursor: MercadoPagoExpirationScanCursor | null,
  now: Date,
) {
  for (let attempt = 1; attempt <= CURSOR_SAVE_ATTEMPTS; attempt += 1) {
    try {
      const { error } = await admin
        .from(MERCADOPAGO_EXPIRATION_CURSOR_TABLE)
        .upsert({
          id: 1,
          last_expires_at: cursor?.expiresAt ?? null,
          last_order_id: cursor?.orderId ?? null,
          updated_at: now.toISOString(),
        } as never)
      if (error) throw error
      return true
    } catch (error) {
      console.warn("MERCADOPAGO_EXPIRATION_CURSOR_SAVE_FAILED", { attempt, error: safeErrorMetadata(error) })
    }
  }
  return false
}

async function fetchExpirableOrdersPage(
  admin: AdminClient,
  cutoff: string,
  after: MercadoPagoExpirationScanCursor | null,
  pageSize: number,
) {
  let query = admin
    .from("ordenes")
    .select(EXPIRABLE_ORDER_COLUMNS)
    .eq("payment_method_id", "mercadopago")
    .eq("estado", "pendiente")
    .eq("financial_status", "pending_payment")
    .lte("mercadopago_preference_expires_at", cutoff)
  if (after) {
    const expiresAt = JSON.stringify(after.expiresAt)
    query = query.or(
      `mercadopago_preference_expires_at.gt.${expiresAt},and(mercadopago_preference_expires_at.eq.${expiresAt},id.gt.${after.orderId})`,
    )
  }
  const { data, error } = await query
    .order("mercadopago_preference_expires_at", { ascending: true })
    .order("id", { ascending: true })
    .limit(pageSize)

  if (error) {
    throw new Error(
      error.message || "No se pudieron buscar órdenes abandonadas.",
    )
  }
  return (data ?? []) as unknown as ExpirableMercadoPagoOrder[]
}

/**
 * Compatibilidad: cantidad de pedidos vencidos de la corrida. Lanza si la
 * corrida se interrumpió por un error de base (como antes de existir el
 * reporte); el resto de los estados se lee en runMercadoPagoExpirationScan.
 */
export async function expireAbandonedMercadoPagoOrders(
  admin: AdminClient,
  now = new Date(),
  options: MercadoPagoExpirationOptions = {},
) {
  const report = await runMercadoPagoExpirationScan(admin, now, options)
  if (report.stopReason === "order_query_error" || report.stopReason === "order_persistence_error") {
    throw new Error(`La corrida de vencimientos de Mercado Pago se interrumpió (${report.stopReason}).`)
  }
  return report.expired
}

export async function runMercadoPagoExpirationScan(
  admin: AdminClient,
  now = new Date(),
  options: MercadoPagoExpirationOptions = {},
): Promise<MercadoPagoExpirationRunReport> {
  const cutoff = getMercadoPagoAbandonedOrderCutoff(now).toISOString()
  const pageSize = options.pageSize ?? MERCADOPAGO_EXPIRATION_PAGE_SIZE
  const maxOrders = options.maxOrdersPerRun ?? MERCADOPAGO_EXPIRATION_MAX_ORDERS_PER_RUN
  const timeBudgetMs = options.timeBudgetMs ?? MERCADOPAGO_EXPIRATION_TIME_BUDGET_MS
  const clock = options.clock ?? Date.now
  const memory = options.cursorMemory ?? processCursorMemory
  const startedAt = clock()

  const stored = await loadScanCursor(admin)
  let startCursor: MercadoPagoExpirationScanCursor | null
  let source: MercadoPagoExpirationRunReport["cursor"]["source"]
  // `undefined` = la base no tiene confirmada la posición actual.
  let savedCursor: MercadoPagoExpirationScanCursor | null | undefined
  if (memory.last && (!memory.last.persisted || stored.status === "error")) {
    // La última escritura falló en este proceso (la memoria es más nueva que
    // la base) o la base no se pudo leer: se retoma desde la memoria.
    startCursor = memory.last.cursor
    source = "memory"
    savedCursor = undefined
  } else if (stored.status === "error") {
    // Sin base ni memoria: desde el principio, acotado (nunca sin límite).
    startCursor = null
    source = "start"
    savedCursor = undefined
  } else {
    startCursor = stored.status === "found" ? stored.cursor : null
    source = "database"
    savedCursor = startCursor
  }
  let cursor = startCursor
  let wrapped = false
  let examined = 0
  let expired = 0
  let protectedOrders = 0
  let incompletePaymentSearches = 0
  let incidentsRecorded = 0
  let incidentFailures = 0
  let orderErrors = 0
  let stopReason: MercadoPagoExpirationStopReason = "page_limit"
  let saveFailed = false
  let persisted = false
  // Tope defensivo de consultas: nunca más páginas que las necesarias para
  // maxOrders, más el final del recorrido y la segunda vuelta.
  let pagesLeft = Math.ceil(maxOrders / pageSize) + 2

  // Sólo se da por guardado lo que la base confirmó. Tras un fallo no se
  // insiste en cada página: queda un único intento final (acotado).
  const persistCursor = async (final: boolean) => {
    if (savedCursor !== undefined && cursor === savedCursor) return
    if (saveFailed && !final) return
    if (await saveScanCursor(admin, cursor, now)) {
      savedCursor = cursor
      saveFailed = false
    } else {
      saveFailed = true
    }
  }

  try {
    scan: while (pagesLeft > 0) {
      pagesLeft -= 1
      let page: ExpirableMercadoPagoOrder[]
      try {
        page = await fetchExpirableOrdersPage(admin, cutoff, cursor, pageSize)
      } catch (error) {
        console.error("MERCADOPAGO_EXPIRATION_ORDER_QUERY_FAILED", { examined, error: safeErrorMetadata(error) })
        stopReason = "order_query_error"
        break scan
      }

      for (const order of page) {
        const key = scanKeyOf(order)
        if (!key) {
          stopReason = "end_of_scan"
          break scan
        }
        // Segunda vuelta: se detiene al alcanzar el último pedido de la corrida
        // anterior (ya examinado); desde ahí sigue la próxima vuelta.
        if (wrapped && startCursor && compareExpirationScanKeys(key, startCursor) >= 0) {
          stopReason = "end_of_scan"
          break scan
        }
        if (examined >= maxOrders || clock() - startedAt >= timeBudgetMs) {
          stopReason = examined >= maxOrders ? "max_orders" : "time_budget"
          break scan
        }
        // El cursor avanza ANTES de procesar: un pedido que falla siempre no
        // vuelve a frenar el recorrido; se reintenta en la próxima vuelta
        // (también los que quedan sin verificar: siguen pendientes y vencidos,
        // así que el recorrido los vuelve a encontrar).
        cursor = key
        examined += 1
        let result: ExpirableOrderResult
        try {
          result = await processExpirableOrder(admin, order, cutoff, now)
        } catch (error) {
          // Error de base al cancelar: se corta la corrida (la base puede
          // estar caída) y queda informada como fallida, nunca como exitosa.
          console.error("MERCADOPAGO_EXPIRATION_ORDER_PERSISTENCE_FAILED", {
            orderId: order.id,
            error: safeErrorMetadata(error),
          })
          orderErrors += 1
          stopReason = "order_persistence_error"
          break scan
        }
        incidentsRecorded += result.incidentsRecorded
        incidentFailures += result.incidentFailures
        if (result.outcome === "expired") expired += 1
        else if (result.outcome === "protected") protectedOrders += 1
        else if (result.outcome === "payment_search_incomplete") incompletePaymentSearches += 1
      }

      if (page.length < pageSize) {
        // Fin de los vencidos. Si esta corrida empezó a mitad del recorrido,
        // da una (única) segunda vuelta desde el principio hasta su inicio.
        if (startCursor && !wrapped) {
          wrapped = true
          cursor = null
          continue
        }
        cursor = null
        stopReason = "end_of_scan"
        break
      }
      await persistCursor(false)
    }
  } finally {
    await persistCursor(true)
    persisted = savedCursor !== undefined && cursor === savedCursor
    memory.last = { cursor, persisted }
    if (!persisted || stored.status === "error") {
      // Nunca se informa progreso que no quedó guardado.
      console.error("MERCADOPAGO_EXPIRATION_PROGRESS_NOT_PERSISTED", {
        examined,
        cursorLoad: stored.status,
        cursorSaved: persisted,
        source,
      })
    }
  }

  if (incompletePaymentSearches > 0) {
    console.warn("MERCADOPAGO_EXPIRATION_INCOMPLETE_PAYMENT_SEARCHES", { count: incompletePaymentSearches })
  }
  // Recuperación de restituciones pendientes de pedidos YA cancelados (no
  // vuelven a aparecer en el recorrido de pendientes). Acotada e idempotente.
  const recovery = await recoverMercadoPagoCheckoutRestitutions(admin)
  const restitutionsRecovered = recovery.status === "ok" ? recovery.recovered.length : 0
  const restitutionsPending = recovery.status === "ok" ? recovery.failed.length : -1
  const progressPersisted = persisted && stored.status !== "error"
  const interrupted = stopReason === "order_query_error" || stopReason === "order_persistence_error"
  const status: MercadoPagoExpirationRunStatus =
    interrupted || !progressPersisted
      ? "failed"
      : incompletePaymentSearches > 0 || incidentFailures > 0 || restitutionsPending !== 0
        ? "degraded"
        : stopReason === "end_of_scan"
          ? "complete"
          : "partial"
  return {
    status,
    stopReason,
    pendingProcessing: stopReason !== "end_of_scan",
    expired,
    examined,
    protectedOrders,
    incompletePaymentSearches,
    incidentsRecorded,
    incidentFailures,
    orderErrors,
    restitutionsRecovered,
    restitutionsPending,
    cursor: { load: stored.status, source, persisted },
    progressPersisted,
  }
}

interface ExpirableOrderResult {
  outcome: "expired" | "kept" | "protected" | "payment_search_incomplete"
  incidentsRecorded: number
  incidentFailures: number
}

const keptOrder = (outcome: ExpirableOrderResult["outcome"]): ExpirableOrderResult => ({
  outcome,
  incidentsRecorded: 0,
  incidentFailures: 0,
})

/** Un pedido vencido: lo protege si tiene pago, si no lo cancela. Lanza sólo ante errores de base. */
async function processExpirableOrder(
  admin: AdminClient,
  order: ExpirableMercadoPagoOrder,
  cutoff: string,
  now: Date,
): Promise<ExpirableOrderResult> {
  if (isAndreaniShipmentInProgressOrCreated(order)) return keptOrder("kept")

  let search: MercadoPagoOrderPaymentSearch

  try {
    // Sólo pagos de ESTA orden: un pago aprobado de una orden vieja con el
    // mismo número (ids reutilizados) no puede frenar la expiración.
    search = await findMercadoPagoPaymentsForOrder(order, now)
  } catch (reconciliationError) {
    console.warn("MERCADOPAGO_ABANDONED_ORDER_RECONCILIATION_ERROR", {
      orderId: order.id,
      error: safeErrorMetadata(reconciliationError),
    })
    return keptOrder("payment_search_incomplete")
  }
  // Misma definición que el reemplazo de checkout: aprobado o pago no
  // rechazado/cancelado (sea o no el más reciente) protegen; una búsqueda
  // incompleta nunca equivale a "sin pagos".
  const evidence = classifyMercadoPagoOrderPaymentsForCancellation(search)

  if (evidence.kind === "approved") {
    // Protegido contra la cancelación. CADA pago aprobado a esta altura
    // significa que el webhook no logró confirmarlo: una alerta
    // administrativa idempotente por pago (un segundo pago aprobado es un
    // posible doble cobro). Nunca lanza ni confirma nada. Vale también con
    // una consulta incompleta: lo ya leído alcanza para proteger.
    const result = keptOrder("protected")
    for (const approved of evidence.approved) {
      const alert = await alertApprovedPaymentPendingConfirmation(admin, order, approved, { now })
      if (alert === "recorded") result.incidentsRecorded += 1
      else if (alert === "failed") result.incidentFailures += 1
    }
    return result
  }
  if (evidence.kind === "in_process") return keptOrder("protected")

  if (evidence.kind === "incomplete") {
    // Fail-closed: sin la lista COMPLETA de pagos no hay evidencia para
    // cancelar (podría faltar justo el aprobado). Nada se modifica; el pedido
    // vuelve a revisarse en la próxima vuelta del recorrido.
    console.warn("MERCADOPAGO_ABANDONED_ORDER_PAYMENT_SEARCH_INCOMPLETE", {
      orderId: order.id,
      reason: evidence.reason,
      paymentsRead: evidence.payments.length,
    })
    return keptOrder("payment_search_incomplete")
  }

  // Mercado Pago no devolvió pagos que protejan el pedido; antes de cancelar
  // se exige además que la base no tenga evidencia de cobro (alerta abierta
  // de pago aprobado o confirmación registrada). Si la hay, o no se pudo
  // consultar, el pedido se conserva y queda registrado para revisión.
  const localEvidence = await loadMercadoPagoOrderLocalPaymentEvidence(admin, order)
  if (localEvidence.kind !== "none") {
    console.warn("MERCADOPAGO_ABANDONED_ORDER_LOCAL_PAYMENT_EVIDENCE", {
      orderId: order.id,
      evidence: localEvidence.kind,
      paymentsRead: evidence.payments.length,
    })
    return keptOrder(localEvidence.kind === "unavailable" ? "payment_search_incomplete" : "protected")
  }

  // Cancelación + reintegro de saldo + liberación del beneficio + auditoría en
  // UNA transacción de la base: si la restitución falla, nada se aplica y el
  // pedido sigue pendiente (la próxima corrida lo vuelve a intentar). Mismas
  // condiciones que el UPDATE condicional anterior: si otro proceso cambió el
  // pedido (webhook, Andreani, reemplazo), no se toca.
  const expiredAt = now.toISOString()
  const result = await cancelMercadoPagoCheckoutWithRestitution(admin, {
    kind: "expired",
    orderId: order.id,
    cancelledAt: expiredAt,
    preferenceExpiredBefore: cutoff,
    auditMetadata: {
      reason: "checkout_abandoned",
      expiredAt,
      preferenceExpiredAt: order.mercadopago_preference_expires_at ?? null,
    },
  })
  return keptOrder(result.cancelled ? "expired" : "kept")
}
