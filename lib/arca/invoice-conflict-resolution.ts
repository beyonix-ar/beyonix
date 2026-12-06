import type { ArcaInvoiceGateway } from "./invoice-automation.ts"
import type { AuthorizedVoucher } from "./wsfe.ts"

/**
 * Resolución administrativa de un conflicto de conciliación de Factura C
 * (invoice_block_reason = 'reconciliation_conflict'). La evidencia la obtiene
 * el servidor consultando ARCA en el momento; nunca la escribe Admin. La base
 * (resolve_arca_invoice_conflict, migración 20261205124000) repite estas
 * reglas: la aplicación no puede adoptar ni liberar sin evidencia suficiente.
 */

export interface ConflictOrder {
  id: number
  invoice_cae?: string | null
  invoice_status?: string | null
  invoice_block_reason?: string | null
  invoice_arca_environment?: string | null
  invoice_requested_point?: number | string | null
  invoice_requested_type?: number | string | null
  invoice_requested_number?: number | string | null
  invoice_requested_total?: number | string | null
  invoice_requested_date?: string | null
  invoice_receiver_doc_type?: number | string | null
  invoice_receiver_doc_number?: number | string | null
  invoice_receiver_vat_condition?: number | string | null
}

/** Mismas claves que lee resolve_arca_invoice_conflict (p_evidence). */
export interface ConflictEvidence {
  environment: string
  lastAuthorized: number
  found: boolean
  point: number | null
  type: number | null
  number: number | null
  date: string | null
  total: number | null
  currency: string | null
  currencyRate: number | null
  cae: string | null
  caeDue: string | null
  result: string | null
  docType: number | null
  docNumber: number | null
  vatCondition: number | null
}

export type ConflictAction = "adopt" | "release"

export interface ConflictEvaluation {
  canAdopt: boolean
  canRelease: boolean
  /** Diferencias o faltantes respecto de lo que se pidió, en español. */
  findings: string[]
  /** Qué significa la evidencia, para Admin. */
  summary: string
}

const cents = (value: unknown) => {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? Math.round(parsed * 100) : Number.NaN
}

const isoDate = (value: string | null | undefined) =>
  value && /^\d{8}$/.test(value) ? `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}` : null

export function conflictEvidenceFromArca(
  environment: string,
  lastAuthorized: number,
  voucher: AuthorizedVoucher | null,
): ConflictEvidence {
  return {
    environment,
    lastAuthorized,
    found: voucher !== null,
    point: voucher ? Number(voucher.pointOfSale) : null,
    type: voucher ? Number(voucher.voucherType) : null,
    number: voucher ? Number(voucher.voucherNumber) : null,
    date: voucher?.voucherDate ?? null,
    total: voucher?.total ?? null,
    currency: voucher?.currency ?? null,
    currencyRate: voucher?.currencyRate ?? null,
    cae: voucher?.cae ?? null,
    caeDue: isoDate(voucher?.caeDueDate),
    result: voucher?.result ?? null,
    docType: voucher?.docType ?? null,
    docNumber: voucher?.docNumber ?? null,
    vatCondition: voucher?.receiverVatCondition ?? null,
  }
}

/** Mismas reglas que resolve_arca_invoice_conflict. */
export function evaluateInvoiceConflict(order: ConflictOrder, evidence: ConflictEvidence): ConflictEvaluation {
  const none = (summary: string, findings: string[] = []): ConflictEvaluation =>
    ({ canAdopt: false, canRelease: false, findings, summary })
  const requested = Number(order.invoice_requested_number)
  if (order.invoice_cae || order.invoice_block_reason !== "reconciliation_conflict" || !Number.isFinite(requested)) {
    return none("La venta no tiene un conflicto de conciliación pendiente.")
  }
  if (evidence.environment !== order.invoice_arca_environment) {
    return none("El número se pidió en otro ambiente de ARCA: no se puede verificar desde éste. Se conserva el bloqueo.")
  }

  if (!evidence.found) {
    if (evidence.lastAuthorized < requested) {
      return {
        canAdopt: false,
        canRelease: true,
        findings: [`El último comprobante autorizado es el ${evidence.lastAuthorized}`],
        summary: "ARCA confirma que el número pedido no se autorizó: se puede liberar y pedir uno nuevo.",
      }
    }
    return none("ARCA no devolvió el comprobante aunque el número ya fue alcanzado: evidencia insuficiente. Se conserva el bloqueo.")
  }

  const point = Number(order.invoice_requested_point)
  const type = Number(order.invoice_requested_type ?? 11)
  if (evidence.point !== point || evidence.type !== type || evidence.number !== requested || evidence.lastAuthorized < requested) {
    return none("La respuesta de ARCA no corresponde al comprobante pedido. Se conserva el bloqueo.")
  }

  // Un dato obligatorio ausente NO es una diferencia: no sirve para adoptar ni
  // para liberar (mismo criterio que resolve_arca_invoice_conflict).
  const findings: string[] = []
  const missing: string[] = []
  const currency = evidence.currency?.trim() || null
  const totalCents = evidence.total == null ? Number.NaN : cents(evidence.total)
  if (!evidence.date || !order.invoice_requested_date) missing.push("fecha")
  else if (evidence.date !== order.invoice_requested_date) findings.push("fecha")
  if (!Number.isFinite(totalCents) || !Number.isFinite(cents(order.invoice_requested_total))) missing.push("importe")
  else if (totalCents !== cents(order.invoice_requested_total)) findings.push("importe")
  if (!currency) missing.push("moneda")
  else if (currency !== "PES") findings.push("moneda")
  if (evidence.currencyRate != null && Number(evidence.currencyRate) !== 1) findings.push("cotización")
  const hardDiffers = findings.length > 0

  // Receptor con el que se pidió el número (captura inmutable del pedido; sin
  // captura = 99/0/Consumidor Final, lo que efectivamente se envió). Del lado de
  // ARCA, en cambio, un campo ausente NUNCA se interpreta como 99/0: sin DocTipo
  // y DocNro explícitos no hay evidencia del receptor y no se adopta.
  const expectedDocType = Number(order.invoice_receiver_doc_type ?? 99)
  const expectedDocNumber = Number(order.invoice_receiver_doc_number ?? 0)
  const expectedVat = Number(order.invoice_receiver_vat_condition ?? 5)
  const docReported = Number.isFinite(evidence.docType ?? Number.NaN) && Number.isFinite(evidence.docNumber ?? Number.NaN)
  const docDiffers = docReported && (evidence.docType !== expectedDocType || evidence.docNumber !== expectedDocNumber)
  if (docDiffers) findings.push("documento del receptor")
  else if (!docReported) findings.push("ARCA no informa el documento del receptor")
  const vatDiffers = evidence.vatCondition != null && evidence.vatCondition !== expectedVat
  if (vatDiffers) findings.push("condición frente al IVA del receptor")

  if (hardDiffers || docDiffers) {
    return {
      canAdopt: false,
      canRelease: true,
      findings,
      summary: "ARCA tiene ese número autorizado para OTRO comprobante: no es de esta venta. Se puede liberar y pedir un número nuevo. Revisá quién más emite en este punto de venta.",
    }
  }
  // Mismos datos duros pero sin el receptor: tampoco alcanza para liberar (el
  // número podría ser de esta venta). Se conserva el bloqueo.
  if (!docReported) {
    return none("ARCA no informa el documento del receptor (DocTipo y DocNro): no se puede confirmar que el comprobante sea de esta venta. Se conserva el bloqueo.", findings)
  }
  if (missing.length > 0) {
    return none(`ARCA no informa datos obligatorios del comprobante (${missing.join(", ")}). Se conserva el bloqueo.`,
      missing.map((field) => `ARCA no informa ${field}`))
  }
  const authorized = Boolean(evidence.cae?.trim()) && Boolean(evidence.caeDue) && evidence.result === "A"
  if (authorized && !vatDiffers) {
    return {
      canAdopt: true,
      canRelease: false,
      findings,
      summary: "ARCA autorizó ese número con los datos de esta venta, incluido el documento del receptor. Se puede adoptar el CAE.",
    }
  }
  return none("La evidencia de ARCA es contradictoria o incompleta. Se conserva el bloqueo.", findings)
}

export interface ResolveConflictDependencies {
  gateway: Pick<ArcaInvoiceGateway, "environment" | "lastAuthorized" | "consult">
  rpc: (fn: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: { message?: string; code?: string } | null }>
}

/** Consulta ARCA en el momento (sólo lectura: nunca pide un CAE). */
export async function gatherConflictEvidence(
  gateway: ResolveConflictDependencies["gateway"],
  order: ConflictOrder,
): Promise<ConflictEvidence> {
  const point = Number(order.invoice_requested_point)
  const type = Number(order.invoice_requested_type ?? 11)
  const number = Number(order.invoice_requested_number)
  const last = await gateway.lastAuthorized(point, type)
  const voucher = last >= number ? await gateway.consult(point, number, type) : null
  return conflictEvidenceFromArca(gateway.environment, last, voucher)
}

export type ResolveConflictResult =
  | { ok: true; action: ConflictAction; evaluation: ConflictEvaluation }
  | { ok: false; code: string; evaluation: ConflictEvaluation | null }

export async function resolveInvoiceConflict(
  deps: ResolveConflictDependencies,
  order: ConflictOrder,
  request: { actorId: string; action: ConflictAction; reason: string; expectedNumber: number },
): Promise<ResolveConflictResult> {
  const evidence = await gatherConflictEvidence(deps.gateway, order)
  const evaluation = evaluateInvoiceConflict(order, evidence)
  const allowed = request.action === "adopt" ? evaluation.canAdopt : evaluation.canRelease
  if (!allowed) return { ok: false, code: "INVOICE_CONFLICT_EVIDENCE_INSUFFICIENT", evaluation }
  const { error } = await deps.rpc("resolve_arca_invoice_conflict", {
    p_order_id: order.id,
    p_actor_id: request.actorId,
    p_action: request.action,
    p_reason: request.reason,
    p_expected_number: request.expectedNumber,
    p_evidence: evidence,
  })
  if (error) return { ok: false, code: String(error.message ?? "").trim() || "INVOICE_CONFLICT_ERROR", evaluation }
  return { ok: true, action: request.action, evaluation }
}
