import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import { mock } from "node:test"

// PostgREST + Mercado Pago simulados y COMPARTIDOS por el webhook, el cron de
// vencimiento y el reemplazo de checkout reales, para reproducir
// intercalaciones deterministas (barreras sobre requests concretos, nunca
// demoras arbitrarias). Sólo lo que esos caminos usan, con semántica SQL de
// los filtros (neq/eq nunca matchean NULL) y las reglas reales de las RPC:
// alertas (20261127120000), baja transaccional con restitución y su
// recuperación (20261202120000, con la guarda de evidencia de 20261202150000).
// Cada RPC se aplica de forma atómica (sin awaits entre la condición y la
// escritura), como bajo el advisory lock + FOR UPDATE de PostgreSQL.

export const WEBHOOK_SECRET = "test-webhook-secret"
export const SUPABASE_HOST = "race-harness.invalid"
export const ORDER_REFERENCE = "a7c3e1d2-5b4f-4c6a-9e8d-7f6a5b4c3d2e"

export type Row = Record<string, unknown>

export interface MercadoPagoPaymentFixture {
  id: number
  status: string
  external_reference: string
  transaction_amount: number
  currency_id: string
  date_created: string
  date_approved?: string | null
  payment_type_id?: string
  payment_method_id?: string
}

export interface PatchContext {
  table: string
  body: Row
  url: URL
}

export interface HarnessHooks {
  /** Corre ANTES de aplicar un PATCH (barreras / cambios concurrentes). */
  beforePatch?: (context: PatchContext) => Promise<void> | void
  /** Reemplaza la respuesta de un GET a ordenes (fallos de relectura). */
  onOrdersGet?: (url: URL, call: number) => Response | undefined
  /** Lanza DESPUÉS de aplicar un PATCH (respuesta perdida). */
  loseResponseAfterPatch?: (context: PatchContext) => boolean
  /** Reemplaza la respuesta de la RPC de alertas. */
  onIncidentRpc?: (args: Row) => Response | undefined
  /** Responde otras RPC que el escenario espera (por defecto, cualquier otra RPC falla el test). */
  onOtherRpc?: (name: string, args: Row) => Response | undefined
  /**
   * Corre ANTES de que una RPC simulada tome sus locks y evalúe sus
   * condiciones (request en vuelo): barreras sobre la baja transaccional.
   */
  beforeRpc?: (name: string, args: Row) => Promise<void> | void
}

/** Movimiento de saldo creado por reverse_customer_credit_for_order (idempotente por source_key). */
export interface CreditMovement {
  id: string
  orderId: number
  userId: string
  amount: number
  sourceKey: string
  description: string
}

/** Beneficio de tienda (customer_store_benefits) que la baja libera. */
export interface StoreBenefit {
  id: string
  status: string
  used_order_id: number | null
  used_at: string | null
}

export interface HarnessState {
  orders: Map<number, Row>
  audits: Row[]
  incidents: Map<string, Row>
  rpcCalls: Array<{ name: string; args: Row }>
  cursor: Row | null
  /** Pagos que Mercado Pago devuelve en GET /v1/payments/:id. */
  payments: Map<string, MercadoPagoPaymentFixture>
  /** Pagos que la búsqueda de Mercado Pago devuelve (lo que el cron/reemplazo "ve"). */
  searchResults: MercadoPagoPaymentFixture[]
  hooks: HarnessHooks
  ordersGets: number
  /** customer_credit_movements de tipo reversal. */
  creditMovements: CreditMovement[]
  benefits: Map<string, StoreBenefit>
}

export function pendingOrder(overrides: Row = {}): Row {
  return {
    id: 31,
    created_at: "2026-11-30T12:00:00.000Z",
    estado: "pendiente",
    total: 25_000,
    external_amount_due: 25_000,
    credit_balance_used: 0,
    cliente_email: null,
    cliente_nombre: "Cliente",
    financial_status: "pending_payment",
    payment_method_id: "mercadopago",
    payment_id: null,
    payment_status: "preference_created",
    payment_confirmed_at: null,
    mercadopago_checkout_fingerprint: null,
    mercadopago_reference: ORDER_REFERENCE,
    mercadopago_reference_assigned_at: null,
    mercadopago_preference_id: "pref-31",
    mercadopago_preference_expires_at: "2026-11-30T12:30:00.000Z",
    mercadopago_preference_claimed_at: null,
    mercadopago_init_point: "https://mercadopago.example/checkout/31",
    shipping_provider: null,
    envio_proveedor: null,
    pricing_snapshot: { economicFingerprint: "checkout-economics:v2:old" },
    store_benefit_id: null,
    andreani_creation_status: null,
    andreani_envio_id: null,
    ...overrides,
  }
}

export function approvedPayment(id: number, overrides: Partial<MercadoPagoPaymentFixture> = {}): MercadoPagoPaymentFixture {
  return {
    id,
    status: "approved",
    external_reference: `order:${ORDER_REFERENCE}`,
    transaction_amount: 25_000,
    currency_id: "ARS",
    date_created: "2026-11-30T12:10:00.000Z",
    date_approved: "2026-11-30T12:11:00.000Z",
    payment_type_id: "credit_card",
    payment_method_id: "visa",
    ...overrides,
  }
}

/** Espera máxima de una barrera: una intercalación que ya no ocurre falla en lugar de colgar la suite. */
export const BARRIER_TIMEOUT_MS = 10_000

function withTimeout<T>(promise: Promise<T>, label: string, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`BARRIER_TIMEOUT: ${label} (${timeoutMs} ms)`)), timeoutMs)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/**
 * Promesa controlada: `wait()` bloquea hasta `open()`; `reached` avisa que
 * alguien llegó. Ambas esperas vencen a los `timeoutMs` con un error claro.
 */
export function createBarrier(timeoutMs = BARRIER_TIMEOUT_MS) {
  let release!: () => void
  let arrive!: () => void
  const opened = new Promise<void>((resolve) => { release = resolve })
  const arrived = new Promise<void>((resolve) => { arrive = resolve })
  return {
    /** El temporizador arranca recién cuando se espera, y se libera al resolver. */
    get reached() {
      return withTimeout(arrived, "nadie llegó a la barrera", timeoutMs)
    },
    async wait() {
      arrive()
      await withTimeout(opened, "la barrera no se abrió", timeoutMs)
    },
    open: () => release(),
  }
}

function splitTopLevel(raw: string) {
  const parts: string[] = []
  let depth = 0
  let quoted = false
  let current = ""
  for (const char of raw) {
    if (char === '"') quoted = !quoted
    if (!quoted && char === "(") depth += 1
    if (!quoted && char === ")") depth -= 1
    if (!quoted && depth === 0 && char === ",") {
      parts.push(current)
      current = ""
      continue
    }
    current += char
  }
  if (current) parts.push(current)
  return parts
}

function unquote(value: string) {
  return value.startsWith('"') && value.endsWith('"') ? (JSON.parse(value) as string) : value
}

function compareValues(left: unknown, right: string) {
  const leftTime = typeof left === "string" ? Date.parse(left) : Number.NaN
  const rightTime = Date.parse(right)
  if (Number.isFinite(leftTime) && Number.isFinite(rightTime) && /\d{4}-\d{2}-\d{2}T/.test(right)) return leftTime - rightTime
  return Number(left) - Number(right)
}

/** Un filtro PostgREST "op.valor" con semántica SQL (NULL nunca es igual ni distinto). */
function matchesCondition(row: Row, column: string, expression: string): boolean {
  const dot = expression.indexOf(".")
  const op = expression.slice(0, dot)
  const value = unquote(expression.slice(dot + 1))
  const cell = row[column]
  if (op === "is") return value === "null" ? cell == null : String(cell) === value
  if (cell == null) return false
  switch (op) {
    case "eq": return String(cell) === value
    case "neq": return String(cell) !== value
    case "lt": return compareValues(cell, value) < 0
    case "lte": return compareValues(cell, value) <= 0
    case "gt": return compareValues(cell, value) > 0
    case "gte": return compareValues(cell, value) >= 0
    case "in": return value.replace(/^\(|\)$/g, "").split(",").map(unquote).includes(String(cell))
    default: throw new Error(`operador no soportado: ${op}`)
  }
}

function matchesLogic(row: Row, raw: string, mode: "or" | "and"): boolean {
  const parts = splitTopLevel(raw.replace(/^\(|\)$/g, ""))
  const results = parts.map((part) => {
    if (part.startsWith("and(")) return matchesLogic(row, part.slice(3), "and")
    if (part.startsWith("or(")) return matchesLogic(row, part.slice(2), "or")
    const dot = part.indexOf(".")
    return matchesCondition(row, part.slice(0, dot), part.slice(dot + 1))
  })
  return mode === "or" ? results.some(Boolean) : results.every(Boolean)
}

const NON_FILTER_PARAMS = new Set(["select", "order", "limit", "offset", "on_conflict", "columns"])

function rowMatches(row: Row, url: URL) {
  for (const [key, value] of url.searchParams) {
    if (NON_FILTER_PARAMS.has(key)) continue
    if (key === "or") {
      if (!matchesLogic(row, value, "or")) return false
      continue
    }
    if (!matchesCondition(row, key, value)) return false
  }
  return true
}

function respondRows(request: { accept: string | null }, rows: Row[]) {
  if (request.accept?.includes("vnd.pgrst.object")) {
    if (rows.length !== 1) {
      return Response.json(
        { code: "PGRST116", message: "JSON object requested, multiple (or no) rows returned", details: `The result contains ${rows.length} rows` },
        { status: 406 },
      )
    }
    return Response.json(rows[0])
  }
  return Response.json(rows)
}

function headerOf(init: RequestInit | undefined, name: string) {
  const headers = new Headers(init?.headers)
  return headers.get(name)
}

/** Regla de record_mercadopago_unconfirmed_payment_incident (migración 20261127120000). */
function recordIncident(state: HarnessState, args: Row) {
  const order = state.orders.get(Number(args.p_order_id))
  if (!order) return "order_not_found"
  const metadata = args.p_metadata as Row
  if (order.payment_confirmed_at != null && String(order.payment_id) === String(metadata.paymentId)) return "already_confirmed"
  const key = String(args.p_incident_key)
  if (state.incidents.has(key)) return "duplicate"
  const event = {
    order_id: order.id,
    actor_type: "system",
    action: "mp_approved_payment_unconfirmed",
    previous_status: order.financial_status,
    new_status: order.financial_status,
    metadata: { ...metadata, incidentKey: key },
  }
  state.incidents.set(key, event)
  state.audits.push(event)
  return "recorded"
}

/** Error de PL/pgSQL tal como lo devuelve PostgREST (RAISE EXCEPTION => P0001). */
function rpcError(message: string) {
  return Response.json({ code: "P0001", message, details: null, hint: null }, { status: 400 })
}

/** open_unconfirmed_payment_incidents (20261127120000): alertas sin resolver ni confirmadas con ese mismo pago. */
function openIncidents(state: HarnessState, orderId: number | null) {
  return [...state.incidents.values()].flatMap((event, index) => {
    const order = state.orders.get(Number(event.order_id))
    const paymentId = String((event.metadata as Row).paymentId ?? "")
    const confirmedWithIt = order?.payment_confirmed_at != null && paymentId.length > 0 && String(order.payment_id) === paymentId
    if (confirmedWithIt || (orderId != null && Number(event.order_id) !== orderId)) return []
    return [{ audit_event_id: index + 1, order_id: Number(event.order_id), created_at: "2026-12-01T15:00:00.000Z" }]
  })
}

/** order_has_open_mercadopago_payment_evidence (20261202150000). */
function hasOpenPaymentEvidence(state: HarnessState, order: Row) {
  return ["authorized", "in_mediation"].includes(String(order.payment_status ?? "")) || openIncidents(state, Number(order.id)).length > 0
}

/** order_customer_credit_reversal_on_hold: obligación fiscal abierta (los pedidos del harness nunca tienen picking). */
function creditReversalOnHold(order: Row) {
  return order.invoice_queued_at != null || order.invoice_cae != null
}

/** reverse_customer_credit_for_order: idempotente por source_key; repone el pendiente completo. */
function reverseCustomerCredit(state: HarnessState, order: Row, description: string) {
  const amount = Math.round(Number(order.credit_balance_used ?? 0) * 100) / 100
  if (order.usuario_id == null || amount <= 0) return { movementId: null, restored: 0 }
  const sourceKey = `order:${order.id}:customer-credit:reversal`
  const existing = state.creditMovements.find((movement) => movement.sourceKey === sourceKey)
  if (existing) return { movementId: existing.id, restored: existing.amount }
  if (creditReversalOnHold(order)) return { movementId: null, restored: 0 }
  const movement: CreditMovement = {
    id: `movement-${state.creditMovements.length + 1}`,
    orderId: Number(order.id),
    userId: String(order.usuario_id),
    amount,
    sourceKey,
    description,
  }
  state.creditMovements.push(movement)
  order.credit_balance_used = 0
  order.external_amount_due = Math.max(Number(order.original_total ?? order.total ?? 0), 0)
  return { movementId: movement.id, restored: amount }
}

function releaseStoreBenefit(state: HarnessState, order: Row) {
  const benefit = order.store_benefit_id == null ? undefined : state.benefits.get(String(order.store_benefit_id))
  if (!benefit || benefit.status !== "used" || benefit.used_order_id !== Number(order.id)) return false
  Object.assign(benefit, { status: "active", used_at: null, used_order_id: null })
  return true
}

function benefitStillUsed(state: HarnessState, order: Row) {
  const benefit = order.store_benefit_id == null ? undefined : state.benefits.get(String(order.store_benefit_id))
  return Boolean(benefit && benefit.status === "used" && benefit.used_order_id === Number(order.id))
}

/** mercadopago_checkout_restitution_pending (20261202120000). */
function restitutionPending(state: HarnessState, order: Row) {
  return order.estado === "cancelado"
    && order.payment_method_id === "mercadopago"
    && ["checkout_expired", "checkout_superseded"].includes(String(order.payment_status))
    && ((order.usuario_id != null && Number(order.credit_balance_used ?? 0) > 0 && !creditReversalOnHold(order)) || benefitStillUsed(state, order))
}

/** Ejecuta `apply` como una transacción: si lanza, se restauran pedidos, movimientos, beneficios y auditoría. */
function inTransaction<T>(state: HarnessState, apply: () => T): T {
  const orders = new Map([...state.orders].map(([id, row]) => [id, { ...row }]))
  const movements = state.creditMovements.length
  const benefits = new Map([...state.benefits].map(([id, benefit]) => [id, { ...benefit }]))
  const audits = state.audits.length
  try {
    return apply()
  } catch (error) {
    for (const [id, row] of orders) Object.assign(state.orders.get(id) ?? {}, row)
    state.creditMovements.length = movements
    for (const [id, benefit] of benefits) Object.assign(state.benefits.get(id) ?? {}, benefit)
    state.audits.length = audits
    throw error
  }
}

const NOT_CANCELLED = { cancelled: false, credit_restored: 0, credit_movement_id: null, credit_deferred: false, benefit_restored: false }

/** cancel_mercadopago_checkout_with_restitution (20261202120000 + guarda de evidencia de 20261202150000). */
function cancelCheckoutWithRestitution(state: HarnessState, args: Row) {
  const kindOk = (args.p_payment_status === "checkout_expired" && args.p_audit_action === "mercadopago_checkout_auto_expired")
    || (args.p_payment_status === "checkout_superseded" && args.p_audit_action === "mercadopago_checkout_superseded")
  if (args.p_order_id == null) return rpcError("ORDER_REQUIRED")
  if (!kindOk) return rpcError("INVALID_CANCELLATION_KIND")
  const order = state.orders.get(Number(args.p_order_id))
  const envio = String(order?.andreani_envio_id ?? "").trim()
  const supersedable = args.p_supersedable_payment_statuses as string[] | null | undefined
  const eligible = order != null
    && order.payment_method_id === "mercadopago"
    && order.estado === "pendiente"
    && order.financial_status === "pending_payment"
    && (order.andreani_creation_status == null || ["failed", "rejected"].includes(String(order.andreani_creation_status)))
    && envio.length === 0
    && (args.p_preference_expired_before == null
      || (order.mercadopago_preference_expires_at != null
        && compareValues(order.mercadopago_preference_expires_at, String(args.p_preference_expired_before)) <= 0))
    && (supersedable == null || supersedable.includes(String(order.payment_status)))
    && (args.p_claim_cutoff == null || order.mercadopago_preference_claimed_at == null
      || compareValues(order.mercadopago_preference_claimed_at, String(args.p_claim_cutoff)) < 0)
    && !hasOpenPaymentEvidence(state, order)
  if (!order || !eligible) return Response.json([NOT_CANCELLED])

  try {
    const row = inTransaction(state, () => {
      const previousFinancialStatus = order.financial_status
      Object.assign(order, {
        estado: "cancelado",
        payment_status: args.p_payment_status,
        financial_status: "cancelled",
        cancelled_at: args.p_cancelled_at,
        mercadopago_init_point: null,
        mercadopago_preference_claim_token: null,
        mercadopago_preference_claimed_at: null,
      })
      const description = String(args.p_credit_description ?? "").trim() || "Reintegro de saldo a favor por cancelación"
      const reversal = reverseCustomerCredit(state, order, description)
      const benefitRestored = releaseStoreBenefit(state, order)
      const deferred = creditReversalOnHold(order)
      if (order.usuario_id != null && Number(order.credit_balance_used ?? 0) > 0 && !deferred) throw new Error("CREDIT_RESTITUTION_NOT_VERIFIED")
      if (benefitStillUsed(state, order)) throw new Error("BENEFIT_RESTITUTION_NOT_VERIFIED")
      const creditDeferred = deferred && Number(order.credit_balance_used ?? 0) > 0
      state.audits.push({
        order_id: order.id,
        actor_type: "system",
        action: args.p_audit_action,
        previous_status: previousFinancialStatus ?? "pending_payment",
        new_status: "cancelled",
        metadata: {
          ...((args.p_audit_metadata as Row | null) ?? {}),
          restitution: { creditRestored: reversal.restored, creditMovementId: reversal.movementId, creditDeferred, benefitRestored },
        },
      })
      return { cancelled: true, credit_restored: reversal.restored, credit_movement_id: reversal.movementId, credit_deferred: creditDeferred, benefit_restored: benefitRestored }
    })
    return Response.json([row])
  } catch (error) {
    return rpcError(error instanceof Error ? error.message : String(error))
  }
}

/** recover_mercadopago_checkout_restitutions (20261202120000): subtransacción por pedido. */
function recoverCheckoutRestitutions(state: HarnessState, args: Row) {
  const limit = Math.max(1, Math.min(Number(args.p_limit ?? 20), 100))
  const candidates = [...state.orders.values()]
    .filter((order) => restitutionPending(state, order))
    .sort((left, right) => Number(left.id) - Number(right.id))
    .slice(0, limit)
  return Response.json(candidates.map((order) => {
    try {
      return inTransaction(state, () => {
        const description = order.payment_status === "checkout_superseded"
          ? "Reintegro de saldo: la compra se actualizó con nuevos precios o condiciones"
          : "Reintegro de saldo por checkout de Mercado Pago vencido"
        const reversal = reverseCustomerCredit(state, order, description)
        const benefitRestored = releaseStoreBenefit(state, order)
        if (restitutionPending(state, order)) throw new Error("RESTITUTION_NOT_VERIFIED")
        state.audits.push({
          order_id: order.id, actor_type: "system", action: "mercadopago_checkout_restitution_recovered",
          previous_status: "cancelled", new_status: "cancelled",
          metadata: { creditRestored: reversal.restored, creditMovementId: reversal.movementId, benefitRestored },
        })
        return { order_id: Number(order.id), recovered: true, credit_restored: reversal.restored, benefit_restored: benefitRestored, error_code: null }
      })
    } catch (error) {
      return { order_id: Number(order.id), recovered: false, credit_restored: 0, benefit_restored: false, error_code: error instanceof Error ? error.message : "unknown" }
    }
  }))
}

export const CANCEL_CHECKOUT_RPC = "cancel_mercadopago_checkout_with_restitution"

export function installRaceHarness(initialOrders: Row[]) {
  const previousEnv = { ...process.env }
  process.env.MERCADOPAGO_WEBHOOK_SECRET = WEBHOOK_SECRET
  process.env.MERCADOPAGO_ACCESS_TOKEN = "TEST-secret-token-never-logged"
  process.env.NEXT_PUBLIC_SUPABASE_URL = `https://${SUPABASE_HOST}`
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "test-anon"
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service"
  delete process.env.RESEND_API_KEY

  const state: HarnessState = {
    orders: new Map(initialOrders.map((order) => [Number(order.id), { ...order }])),
    audits: [],
    incidents: new Map(),
    rpcCalls: [],
    cursor: null,
    payments: new Map(),
    searchResults: [],
    hooks: {},
    ordersGets: 0,
    creditMovements: [],
    benefits: new Map(),
  }

  const fetchMock = mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input))
    const method = (init?.method ?? "GET").toUpperCase()
    const accept = headerOf(init, "Accept")

    if (url.host === "api.mercadopago.com") {
      assert.equal(method, "GET", "sólo lecturas a Mercado Pago")
      if (url.pathname === "/v1/payments/search") {
        const reference = url.searchParams.get("external_reference")
        const limit = Number(url.searchParams.get("limit") ?? 50)
        const offset = Number(url.searchParams.get("offset") ?? 0)
        const matching = state.searchResults.filter((payment) => payment.external_reference === reference)
        return Response.json({ results: matching.slice(offset, offset + limit), paging: { total: matching.length, limit, offset } })
      }
      const id = url.pathname.split("/").pop() ?? ""
      const payment = state.payments.get(id)
      return payment ? Response.json(payment) : Response.json({ message: "not found" }, { status: 404 })
    }

    assert.equal(url.host, SUPABASE_HOST, `host inesperado: ${url.host}`)
    const table = url.pathname.replace(/^\/rest\/v1\//, "")

    if (table.startsWith("rpc/")) {
      const name = table.slice(4)
      const args = JSON.parse(String(init?.body ?? "{}")) as Row
      state.rpcCalls.push({ name, args })
      await state.hooks.beforeRpc?.(name, args)
      if (name === "record_mercadopago_unconfirmed_payment_incident") {
        const replaced = state.hooks.onIncidentRpc?.(args)
        if (replaced) return replaced
        return Response.json(recordIncident(state, args))
      }
      if (name === CANCEL_CHECKOUT_RPC) return cancelCheckoutWithRestitution(state, args)
      if (name === "recover_mercadopago_checkout_restitutions") return recoverCheckoutRestitutions(state, args)
      if (name === "open_unconfirmed_payment_incidents") {
        return Response.json(openIncidents(state, args.p_order_id == null ? null : Number(args.p_order_id)))
      }
      const other = state.hooks.onOtherRpc?.(name, args)
      if (other) return other
      throw new Error(`RPC inesperada: ${name}`)
    }

    if (table === "order_audit_events" && method === "POST") {
      const body = JSON.parse(String(init?.body ?? "{}")) as Row | Row[]
      for (const event of Array.isArray(body) ? body : [body]) state.audits.push(event)
      return new Response(null, { status: 201 })
    }

    if (table === "mercadopago_expiration_scan_cursor") {
      if (method === "GET") return Response.json(state.cursor ? [state.cursor] : [])
      state.cursor = JSON.parse(String(init?.body ?? "{}")) as Row
      return new Response(null, { status: 201 })
    }

    if (table === "ordenes") {
      if (method === "GET") {
        state.ordersGets += 1
        const replaced = state.hooks.onOrdersGet?.(url, state.ordersGets)
        if (replaced) return replaced
        const rows = [...state.orders.values()].filter((row) => rowMatches(row, url))
        const order = url.searchParams.get("order")
        if (order?.startsWith("mercadopago_preference_expires_at")) {
          rows.sort((left, right) => compareValues(left.mercadopago_preference_expires_at, String(right.mercadopago_preference_expires_at)) || Number(left.id) - Number(right.id))
        }
        const limit = Number(url.searchParams.get("limit") ?? rows.length)
        return respondRows({ accept }, rows.slice(0, limit).map((row) => ({ ...row })))
      }
      if (method === "PATCH") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Row
        const context = { table, body, url }
        await state.hooks.beforePatch?.(context)
        // Compare-and-set atómico: filtro y escritura en el mismo paso (como
        // un UPDATE ... WHERE de PostgreSQL bajo bloqueo de fila).
        const matched = [...state.orders.values()].filter((row) => rowMatches(row, url))
        for (const row of matched) Object.assign(row, body)
        if (state.hooks.loseResponseAfterPatch?.(context)) throw new TypeError("fetch failed: socket hang up")
        const wantsRows = headerOf(init, "Prefer")?.includes("return=representation")
        return wantsRows ? respondRows({ accept }, matched.map((row) => ({ ...row }))) : new Response(null, { status: 204 })
      }
    }

    throw new Error(`petición inesperada: ${method} ${url.pathname}`)
  })

  const silence = [
    mock.method(console, "log", () => undefined),
    mock.method(console, "warn", () => undefined),
    mock.method(console, "error", () => undefined),
  ]

  return {
    state,
    restore() {
      fetchMock.mock.restore()
      for (const silenced of silence) silenced.mock.restore()
      for (const key of ["MERCADOPAGO_WEBHOOK_SECRET", "MERCADOPAGO_ACCESS_TOKEN", "NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_ANON_KEY", "SUPABASE_SERVICE_ROLE_KEY", "RESEND_API_KEY"]) {
        if (previousEnv[key] === undefined) delete process.env[key]
        else process.env[key] = previousEnv[key]
      }
    },
  }
}

let deliverySequence = 0

/** Notificación firmada de Mercado Pago (x-signature real) con un request-id único por entrega. */
export function signedWebhookRequest(paymentId: number | string, requestId = `race-${++deliverySequence}`) {
  const id = String(paymentId)
  const ts = String(Date.now())
  const v1 = createHmac("sha256", WEBHOOK_SECRET).update(`id:${id};request-id:${requestId};ts:${ts};`).digest("hex")
  return new Request(`http://localhost/api/mercadopago/webhook?type=payment&data.id=${id}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-signature": `ts=${ts},v1=${v1}`, "x-request-id": requestId },
    body: JSON.stringify({ type: "payment", data: { id } }),
  })
}

export const isConfirmPatch = (context: PatchContext) => context.body.estado === "pagado"
/** La baja del cron y del reemplazo es la RPC transaccional (P1 n.º 3), nunca un PATCH. */
export const isCancelRpc = (name: string) => name === CANCEL_CHECKOUT_RPC
