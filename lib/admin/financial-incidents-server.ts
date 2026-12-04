import type { createAdminClient } from "../supabase/admin.ts"
import { getMercadoPagoPayment, type MercadoPagoPayment } from "../mercadopago/customer-credit-topups.ts"
import {
  buildMercadoPagoResolutionEvidence,
  getFinancialIncidentError,
  isCreditTopupIncidentReason,
  type CreditTopupIncidentReason,
  type FinancialResolutionMethod,
} from "./financial-incidents.ts"

type AdminClient = ReturnType<typeof createAdminClient>

export interface FinancialIncidentEvent {
  id: number
  action: "reviewed" | "resolved" | "reopened"
  outcome: string | null
  note: string
  evidence: Record<string, unknown>
  actor_email: string | null
  actor_role: string
  created_at: string
}

export interface CreditTopupIncidentView {
  id: number
  reason: CreditTopupIncidentReason
  payment_id: string | null
  payment_status: string | null
  detail: Record<string, unknown>
  detected_at: string
  last_seen_at: string
  occurrences: number
  reviewed_at: string | null
  reviewed_by_email: string | null
  review_note: string | null
  resolved_at: string | null
  resolved_by_email: string | null
  resolution: string | null
  resolution_note: string | null
  resolution_evidence: Record<string, unknown> | null
  topup: {
    id: string
    amount: number | null
    gross_amount: number | null
    status: string
    created_at: string
    mercadopago_payment_id: string | null
    mercadopago_status: string | null
    external_reference: string | null
  } | null
  customer: { id: string; nombre: string | null; email: string | null; dni: string | null; username: string | null } | null
  events: FinancialIncidentEvent[]
  /** Créditos manuales del cliente que podrían respaldar la acreditación (la base vuelve a validarlos). */
  evidence_movements: EvidenceMovement[]
}

export interface EvidenceMovement {
  id: string
  amount: number
  description: string
  created_at: string
}

function parseAmount(value: unknown) {
  const amount = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN
  return Number.isFinite(amount) ? amount : null
}

/** Créditos manuales sin vencimiento, sin anular (débito/vencimiento vinculado) y no usados como evidencia, por cliente. */
async function loadEvidenceMovements(admin: AdminClient, userIds: string[]) {
  const byUser = new Map<string, Array<EvidenceMovement & { user_id: string }>>()
  if (!userIds.length) return byUser
  const { data, error } = await admin
    .from("customer_credit_movements")
    .select("id, user_id, amount, description, created_at")
    .in("user_id", userIds)
    .eq("movement_type", "credit")
    .eq("source_type", "admin_adjustment")
    .is("expires_at", null)
    .order("created_at", { ascending: false })
    .limit(200)
  fail("customer_credit_movements", error)
  const movements = (data ?? []) as Array<{ id: string; user_id: string; amount: number | string; description: string; created_at: string }>
  const ids = movements.map((movement) => movement.id)
  const excluded = new Set<string>()
  if (ids.length) {
    const [{ data: reversals, error: reversalError }, { data: used, error: usedError }] = await Promise.all([
      admin.from("customer_credit_movements").select("related_movement_id").in("movement_type", ["debit", "expiration"]).in("related_movement_id", ids),
      admin.from("customer_credit_topup_payment_incidents").select("evidence_movement_id").in("evidence_movement_id", ids),
    ])
    fail("customer_credit_movements reversals", reversalError)
    fail("customer_credit_topup_payment_incidents evidence", usedError)
    for (const row of reversals ?? []) if (row.related_movement_id) excluded.add(String(row.related_movement_id))
    for (const row of used ?? []) if (row.evidence_movement_id) excluded.add(String(row.evidence_movement_id))
  }
  for (const movement of movements) {
    const amount = parseAmount(movement.amount)
    if (excluded.has(movement.id) || amount === null) continue
    const list = byUser.get(movement.user_id) ?? []
    list.push({ id: movement.id, user_id: movement.user_id, amount, description: movement.description, created_at: movement.created_at })
    byUser.set(movement.user_id, list)
  }
  return byUser
}

export interface CancelledOrderReconciliationView {
  order_id: number
  attempts: number
  last_result: string | null
  unverifiable_at: string | null
  reconciled_at: string | null
  next_attempt_at: string | null
  review_pending: boolean
  reviewed_at: string | null
  reviewed_by_email: string | null
  review_note: string | null
  events: FinancialIncidentEvent[]
}

type IncidentRow = Omit<CreditTopupIncidentView, "topup" | "customer" | "events" | "evidence_movements" | "reviewed_by_email" | "resolved_by_email" | "reason"> & {
  reason: string
  topup_id: string
  user_id: string
  reviewed_by: string | null
  resolved_by: string | null
}

type EventRow = Omit<FinancialIncidentEvent, "actor_email"> & { incident_ref: string; actor_id: string }

const INCIDENT_COLUMNS = "id, topup_id, user_id, reason, payment_id, payment_status, detail, detected_at, last_seen_at, occurrences, reviewed_at, reviewed_by, review_note, resolved_at, resolved_by, resolution, resolution_note, resolution_evidence"

function fail(context: string, error: { message?: string } | null) {
  if (error) throw new Error(`${context}: ${error.message ?? "error"}`)
}

async function loadProfiles(admin: AdminClient, ids: Array<string | null | undefined>) {
  const unique = [...new Set(ids.filter((id): id is string => Boolean(id)))]
  if (!unique.length) return new Map<string, { id: string; nombre: string | null; email: string | null; dni: string | null; username: string | null }>()
  const { data, error } = await admin.from("profiles").select("id, nombre, email, dni, username").in("id", unique)
  fail("profiles", error)
  return new Map((data ?? []).map((row) => [String(row.id), row as { id: string; nombre: string | null; email: string | null; dni: string | null; username: string | null }]))
}

async function loadEvents(admin: AdminClient, kind: string, refs: string[]) {
  if (!refs.length) return [] as EventRow[]
  const { data, error } = await admin
    .from("financial_incident_events")
    .select("id, incident_ref, action, outcome, note, evidence, actor_id, actor_role, created_at")
    .eq("incident_kind", kind)
    .in("incident_ref", refs)
    .order("created_at", { ascending: true })
  fail("financial_incident_events", error)
  return (data ?? []) as EventRow[]
}

function toEvents(rows: EventRow[], ref: string, emails: Map<string, { email: string | null }>): FinancialIncidentEvent[] {
  return rows.filter((row) => row.incident_ref === ref).map((row) => ({
    id: Number(row.id), action: row.action, outcome: row.outcome, note: row.note, evidence: row.evidence ?? {},
    actor_email: emails.get(row.actor_id)?.email ?? null, actor_role: row.actor_role, created_at: row.created_at,
  }))
}

/** Abiertas (o también las cerradas) con la información financiera necesaria para investigar. */
export async function listCreditTopupIncidents(
  admin: AdminClient,
  { includeClosed = false }: { includeClosed?: boolean } = {},
): Promise<CreditTopupIncidentView[]> {
  let query = admin.from("customer_credit_topup_payment_incidents").select(INCIDENT_COLUMNS)
  if (!includeClosed) query = query.is("resolved_at", null)
  const { data, error } = await query.order("detected_at", { ascending: false }).limit(100)
  fail("customer_credit_topup_payment_incidents", error)
  const rows = ((data ?? []) as IncidentRow[]).filter((row) => isCreditTopupIncidentReason(row.reason))

  const topupIds = [...new Set(rows.map((row) => row.topup_id))]
  const topups = new Map<string, NonNullable<CreditTopupIncidentView["topup"]>>()
  if (topupIds.length) {
    const { data: topupRows, error: topupError } = await admin
      .from("customer_credit_topups")
      .select("id, amount, gross_amount, status, created_at, mercadopago_payment_id, mercadopago_status, external_reference")
      .in("id", topupIds)
    fail("customer_credit_topups", topupError)
    for (const topup of topupRows ?? []) {
      topups.set(String(topup.id), {
        ...(topup as NonNullable<CreditTopupIncidentView["topup"]>),
        amount: topup.amount == null ? null : Number(topup.amount),
        gross_amount: topup.gross_amount == null ? null : Number(topup.gross_amount),
      })
    }
  }
  const events = await loadEvents(admin, "credit_topup_payment", rows.map((row) => String(row.id)))
  const evidence = await loadEvidenceMovements(admin, [...new Set(rows
    .filter((row) => !row.resolved_at && row.reason !== "verification_pending")
    .map((row) => row.user_id))])
  const profiles = await loadProfiles(admin, [
    ...rows.flatMap((row) => [row.user_id, row.reviewed_by, row.resolved_by]),
    ...events.map((event) => event.actor_id),
  ])

  return rows.map((row) => ({
    id: Number(row.id),
    reason: row.reason as CreditTopupIncidentReason,
    payment_id: row.payment_id,
    payment_status: row.payment_status,
    detail: row.detail ?? {},
    detected_at: row.detected_at,
    last_seen_at: row.last_seen_at,
    occurrences: Number(row.occurrences),
    reviewed_at: row.reviewed_at,
    reviewed_by_email: row.reviewed_by ? profiles.get(row.reviewed_by)?.email ?? null : null,
    review_note: row.review_note,
    resolved_at: row.resolved_at,
    resolved_by_email: row.resolved_by ? profiles.get(row.resolved_by)?.email ?? null : null,
    resolution: row.resolution,
    resolution_note: row.resolution_note,
    resolution_evidence: row.resolution_evidence,
    topup: topups.get(row.topup_id) ?? null,
    customer: profiles.get(row.user_id) ?? null,
    events: toEvents(events, String(row.id), profiles),
    evidence_movements: getEvidenceCandidates(row, topups.get(row.topup_id)?.created_at ?? null, evidence.get(row.user_id) ?? []),
  }))
}

function getEvidenceCandidates(row: IncidentRow, topupCreatedAt: string | null, movements: EvidenceMovement[]) {
  const required = parseAmount(row.detail?.amount)
  if (row.resolved_at || row.reason === "verification_pending" || required === null) return []
  const since = Date.parse(topupCreatedAt ?? row.detected_at)
  return movements
    .filter((movement) => movement.amount >= required && Date.parse(movement.created_at) >= since)
    .map(({ id, amount, description, created_at }) => ({ id, amount, description, created_at }))
}

export async function getCancelledOrderReconciliation(
  admin: AdminClient,
  orderId: number,
): Promise<CancelledOrderReconciliationView | null> {
  const { data, error } = await admin
    .from("mercadopago_cancelled_order_reconciliation")
    .select("order_id, attempts, last_result, unverifiable_at, reconciled_at, next_attempt_at, review_pending, reviewed_at, reviewed_by, review_note")
    .eq("order_id", orderId)
    .maybeSingle()
  fail("mercadopago_cancelled_order_reconciliation", error)
  if (!data) return null
  const row = data as Omit<CancelledOrderReconciliationView, "events" | "reviewed_by_email"> & { reviewed_by: string | null }
  const events = await loadEvents(admin, "cancelled_order_reconciliation", [String(orderId)])
  const profiles = await loadProfiles(admin, [row.reviewed_by, ...events.map((event) => event.actor_id)])
  return {
    order_id: Number(row.order_id),
    attempts: Number(row.attempts),
    last_result: row.last_result,
    unverifiable_at: row.unverifiable_at,
    reconciled_at: row.reconciled_at,
    next_attempt_at: row.next_attempt_at,
    review_pending: Boolean(row.review_pending),
    reviewed_at: row.reviewed_at,
    reviewed_by_email: row.reviewed_by ? profiles.get(row.reviewed_by)?.email ?? null : null,
    review_note: row.review_note,
    events: toEvents(events, String(orderId), profiles),
  }
}

export type FinancialActionResult =
  | { ok: true; data: unknown }
  | { ok: false; status: number; message: string }

function rpcResult(context: string, data: unknown, error: { message?: string } | null): FinancialActionResult {
  if (!error) return { ok: true, data }
  console.error(context, { message: error.message })
  const known = getFinancialIncidentError(error.message)
  return { ok: false, status: known.status, message: known.message }
}

export async function reviewCreditTopupIncident(admin: AdminClient, incidentId: number, actorId: string, note: string) {
  const { data, error } = await admin.rpc("review_customer_credit_topup_incident", {
    p_incident_id: incidentId, p_actor: actorId, p_note: note,
  })
  return rpcResult("FINANCIAL_INCIDENT_REVIEW_ERROR", data, error)
}

export async function reviewCancelledOrderReconciliation(admin: AdminClient, orderId: number, actorId: string, note: string) {
  const { data, error } = await admin.rpc("review_cancelled_order_reconciliation", {
    p_order_id: orderId, p_actor: actorId, p_note: note,
  })
  return rpcResult("CANCELLED_ORDER_RECONCILIATION_REVIEW_ERROR", data, error)
}

/**
 * Resolución con evidencia. La de Mercado Pago la obtiene el servidor en el
 * momento; un error del proveedor nunca resuelve nada.
 */
export async function resolveCreditTopupIncident(
  admin: AdminClient,
  input: { incidentId: number; actorId: string; note: string; method: FinancialResolutionMethod; movementId?: string | null },
  getPayment: (paymentId: string) => Promise<MercadoPagoPayment> = getMercadoPagoPayment,
): Promise<FinancialActionResult> {
  let evidence: Record<string, unknown>
  if (input.method === "credited_manually") {
    evidence = { movementId: input.movementId ?? null }
  } else {
    const { data: incident, error } = await admin
      .from("customer_credit_topup_payment_incidents")
      .select("id, topup_id, payment_id, resolved_at")
      .eq("id", input.incidentId)
      .maybeSingle()
    if (error) return rpcResult("FINANCIAL_INCIDENT_LOOKUP_ERROR", null, error)
    if (!incident) return { ok: false, ...getFinancialIncidentError("FINANCIAL_INCIDENT_NOT_FOUND") }
    if (incident.resolved_at) return { ok: false, ...getFinancialIncidentError("FINANCIAL_INCIDENT_ALREADY_RESOLVED") }
    if (!incident.payment_id) return { ok: false, ...getFinancialIncidentError("FINANCIAL_INCIDENT_NOT_AN_OBLIGATION") }
    let payment: MercadoPagoPayment
    try {
      payment = await getPayment(String(incident.payment_id))
    } catch (cause) {
      console.error("FINANCIAL_INCIDENT_MERCADOPAGO_LOOKUP_ERROR", { incidentId: input.incidentId, message: cause instanceof Error ? cause.message : "unknown" })
      return { ok: false, status: 502, message: "No se pudo verificar el pago en Mercado Pago. Probá de nuevo en unos minutos." }
    }
    const built = buildMercadoPagoResolutionEvidence(
      payment, { payment_id: String(incident.payment_id), topup_id: String(incident.topup_id) }, input.method)
    if (!built.ok) return { ok: false, status: 409, message: built.message }
    evidence = built.evidence
  }
  const { data, error } = await admin.rpc("resolve_customer_credit_topup_incident", {
    p_incident_id: input.incidentId,
    p_actor: input.actorId,
    p_note: input.note,
    p_method: input.method,
    p_evidence: evidence,
  })
  return rpcResult("FINANCIAL_INCIDENT_RESOLVE_ERROR", data, error)
}
