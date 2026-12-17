/**
 * Emisión ARCA de facturación manual (Factura C y NC C de ventas externas).
 *
 * Mismas garantías que la factura de un pedido (lib/arca/invoice-automation.ts)
 * y la misma infraestructura: gateway WSFE, receptor validado
 * (fiscal-receiver), conciliación estricta (invoiceReconciliationMismatches)
 * y numeración compartida en la base (migración 20261217120000):
 *   1. claim_manual_invoice toma el mismo lock que claim_arca_invoice: nunca
 *      corre a la vez que otra Factura C (pedido o manual).
 *   2. Número, ambiente, fecha e importe se persisten ANTES de FECAESolicitar
 *      (record_manual_invoice_request, con unicidad cruzada contra pedidos).
 *   3. Un número ya pedido se CONCILIA contra ARCA antes de pedir otro; sólo
 *      se libera si ARCA confirma que no lo autorizó.
 *   4. complete_manual_invoice es idempotente; la factura autorizada no cambia.
 * No hay worker automático: lo dispara el Admin al confirmar o al reintentar.
 * Ante un timeout tras pedir el CAE se consulta ARCA en el mismo intento: si
 * el comprobante existe y coincide se adopta; si no, queda para conciliar y
 * nunca se pide otro número sin esa verificación.
 */

import { safeErrorMetadata } from "../security/safe-error.ts"
import { validateFiscalReceiver, FISCAL_RECEIVER_ERROR_MESSAGES, type AuthorizedReceiver } from "./fiscal-receiver.ts"
import {
  FACTURA_C_VOUCHER_TYPE,
  argentinaDate,
  invoiceReconciliationMismatches,
  type ArcaInvoiceGateway,
} from "./invoice-automation.ts"
import type { AuthorizedVoucher } from "./wsfe.ts"

export const MANUAL_NOTA_CREDITO_C_TYPE = 13
const LEASE = "10 minutes"

interface RpcClient {
  rpc(name: string, args: Record<string, unknown>): PromiseLike<{
    data: unknown
    error: { message: string } | null
  }>
}

class ManualInvoiceRpcError extends Error {}

interface ClaimedManualInvoice {
  id: string
  status: string
  total: number | string
  invoice_attempts: number
  receiver_doc_type: number | string
  receiver_doc_number: number | string
  receiver_name: string | null
  receiver_vat_condition: number | string
  requested_point: number | null
  requested_type: number | null
  requested_number: number | string | null
  requested_total: number | string | null
  requested_date: string | null
  arca_environment: string | null
}

export interface ManualVoucherAuthorization {
  environment: string
  pointOfSale: number
  voucherNumber: number
  cae: string
  caeDue: string
  issueDate: string
  reconciled: boolean
}

export type ManualEmissionResult =
  | { status: "authorized"; authorization: ManualVoucherAuthorization }
  | { status: "already_authorized" }
  | { status: "busy"; error: string }
  | { status: "not_ready"; error: string }
  | {
      status: "failed"
      error: string
      /** Hay un número pedido a ARCA sin resultado confirmado. */
      pendingReconciliation: boolean
      blockReason?: "fiscal_data_invalid" | "reconciliation_conflict"
    }

function cents(value: unknown) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? Math.round(parsed * 100) : Number.NaN
}

function arcaDateToIso(value: string | null | undefined) {
  if (!value || !/^\d{8}$/.test(value)) throw new Error("ARCA devolvió una fecha inválida.")
  return `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`
}

async function rpc<T>(admin: RpcClient, name: string, args: Record<string, unknown>) {
  const { data, error } = await admin.rpc(name, args)
  if (error) throw new ManualInvoiceRpcError(error.message)
  return (Array.isArray(data) ? data[0] : data) as T
}

function receiverOf(row: {
  receiver_doc_type: number | string
  receiver_doc_number: number | string
  receiver_name: string | null
  receiver_vat_condition: number | string
}): AuthorizedReceiver {
  return {
    docType: Number(row.receiver_doc_type),
    docNumber: Number(row.receiver_doc_number),
    name: row.receiver_name,
    vatCondition: Number(row.receiver_vat_condition),
  }
}

const BUSY_MESSAGE = "Hay otra Factura C en emisión (pedido o factura manual). Reintentá en unos segundos."

async function claimInvoice(admin: RpcClient, invoiceId: string) {
  try {
    return await rpc<ClaimedManualInvoice>(admin, "claim_manual_invoice", { p_id: invoiceId, p_lease: LEASE })
  } catch (error) {
    const message = error instanceof Error ? error.message : ""
    if (/MANUAL_INVOICE_ALREADY_AUTHORIZED/.test(message)) return { status: "already_authorized" } as const
    if (/INVOICE_PROCESSING_IN_PROGRESS|MANUAL_INVOICE_ALREADY_PROCESSING/.test(message)) {
      return { status: "busy", error: BUSY_MESSAGE } as const
    }
    if (/MANUAL_INVOICE_NOT_CONFIRMED/.test(message)) {
      return { status: "not_ready", error: "Confirmá la factura antes de emitirla." } as const
    }
    if (/MANUAL_INVOICE_DISCARDED/.test(message)) {
      return { status: "not_ready", error: "La factura fue descartada." } as const
    }
    throw error
  }
}

async function failInvoice(
  admin: RpcClient,
  invoiceId: string,
  error: string,
  releaseRequest: boolean,
  pendingReconciliation: boolean,
): Promise<ManualEmissionResult> {
  await rpc(admin, "fail_manual_invoice_attempt", { p_id: invoiceId, p_error: error, p_release_request: releaseRequest })
  console.error("ARCA_MANUAL_INVOICE_ATTEMPT_FAILED", { invoiceId, releaseRequest })
  return { status: "failed", error, pendingReconciliation }
}

async function blockInvoice(
  admin: RpcClient,
  invoiceId: string,
  reason: "fiscal_data_invalid" | "reconciliation_conflict",
  error: string,
  pendingReconciliation: boolean,
): Promise<ManualEmissionResult> {
  await rpc(admin, "block_manual_invoice_attempt", { p_id: invoiceId, p_reason: reason, p_error: error })
  console.error("ARCA_MANUAL_INVOICE_BLOCKED", { invoiceId, reason })
  return { status: "failed", error, pendingReconciliation, blockReason: reason }
}

async function completeInvoice(
  admin: RpcClient,
  invoiceId: string,
  authorization: ManualVoucherAuthorization,
): Promise<ManualEmissionResult> {
  await rpc(admin, "complete_manual_invoice", {
    p_id: invoiceId,
    p_point: authorization.pointOfSale,
    p_type: FACTURA_C_VOUCHER_TYPE,
    p_number: authorization.voucherNumber,
    p_cae: authorization.cae,
    p_cae_due: authorization.caeDue,
    p_issued_at: `${authorization.issueDate}T12:00:00-03:00`,
    p_reconciled: authorization.reconciled,
    p_environment: authorization.environment,
  })
  return { status: "authorized", authorization }
}

/**
 * ¿ARCA autorizó el número pedido? Adopta si TODO coincide, bloquea ante
 * cualquier diferencia y devuelve "not_authorized" sólo si ARCA todavía no
 * llegó a ese número.
 */
async function reconcileInvoice(
  admin: RpcClient,
  invoice: ClaimedManualInvoice,
  gateway: ArcaInvoiceGateway,
): Promise<ManualEmissionResult | "not_authorized"> {
  const point = Number(invoice.requested_point)
  const number = Number(invoice.requested_number)
  if (invoice.arca_environment !== gateway.environment) {
    return blockInvoice(
      admin,
      invoice.id,
      "reconciliation_conflict",
      `El comprobante ${point}-${number} se pidió en ARCA ${invoice.arca_environment ?? "sin ambiente"} y la aplicación está en ${gateway.environment}. Revisión manual: no se concilia entre ambientes.`,
      true,
    )
  }
  const last = await gateway.lastAuthorized(point, FACTURA_C_VOUCHER_TYPE)
  if (last < number) return "not_authorized"
  const voucher = await gateway.consult(point, number, FACTURA_C_VOUCHER_TYPE)
  const mismatches = invoiceReconciliationMismatches(voucher, {
    pointOfSale: point,
    voucherType: FACTURA_C_VOUCHER_TYPE,
    voucherNumber: number,
    total: invoice.requested_total,
    date: invoice.requested_date,
    receiver: receiverOf(invoice),
  })
  if (voucher?.cae && voucher.caeDueDate && mismatches.length === 0) {
    return completeInvoice(admin, invoice.id, {
      environment: gateway.environment,
      pointOfSale: point,
      voucherNumber: number,
      cae: voucher.cae,
      caeDue: arcaDateToIso(voucher.caeDueDate),
      issueDate: arcaDateToIso(voucher.voucherDate),
      reconciled: true,
    })
  }
  return blockInvoice(
    admin,
    invoice.id,
    "reconciliation_conflict",
    `ARCA tiene autorizado el comprobante ${point}-${number} y no coincide con esta factura (${mismatches.join(", ")}). Revisión manual: no se adopta ni se pide otro CAE.`,
    true,
  )
}

export interface EmitManualInvoiceOptions {
  invoiceId: string
  gateway: ArcaInvoiceGateway
  pointOfSale: number
  now?: () => Date
}

export async function emitManualInvoice(admin: RpcClient, options: EmitManualInvoiceOptions): Promise<ManualEmissionResult> {
  const { invoiceId, gateway, pointOfSale } = options
  const now = options.now ?? (() => new Date())
  const claimed = await claimInvoice(admin, invoiceId)
  if (!("id" in claimed)) return claimed
  let invoice: ClaimedManualInvoice = claimed
  let requested = invoice.requested_number != null

  try {
    if (invoice.requested_number != null) {
      const reconciled = await reconcileInvoice(admin, invoice, gateway)
      if (reconciled !== "not_authorized") return reconciled
      // ARCA confirmó que ese número no existe: se libera y se vuelve a tomar
      // la MISMA factura (serializada) para pedir uno nuevo.
      await rpc(admin, "fail_manual_invoice_attempt", {
        p_id: invoiceId,
        p_error: "El pedido de CAE anterior no fue autorizado por ARCA; se reintenta.",
        p_release_request: true,
      })
      requested = false
      const again = await claimInvoice(admin, invoiceId)
      if (!("id" in again)) return again
      invoice = again
    }

    const total = cents(invoice.total) / 100
    const receiver = receiverOf(invoice)
    const receiverError = validateFiscalReceiver(receiver, total)
    if (receiverError) {
      return blockInvoice(admin, invoiceId, "fiscal_data_invalid", FISCAL_RECEIVER_ERROR_MESSAGES[receiverError], false)
    }

    const last = await gateway.lastAuthorized(pointOfSale, FACTURA_C_VOUCHER_TYPE)
    const lastVoucher = await gateway.consult(pointOfSale, last, FACTURA_C_VOUCHER_TYPE)
    const issueDate = argentinaDate(now())
    if (lastVoucher && issueDate.arca < lastVoucher.voucherDate) {
      return failInvoice(admin, invoiceId, "La fecha del comprobante no puede ser anterior a la última autorizada por ARCA.", false, false)
    }

    const voucherNumber = last + 1
    await rpc(admin, "record_manual_invoice_request", {
      p_id: invoiceId,
      p_point: pointOfSale,
      p_type: FACTURA_C_VOUCHER_TYPE,
      p_number: voucherNumber,
      p_total: total,
      p_date: issueDate.arca,
      p_environment: gateway.environment,
    })
    requested = true

    let authorization
    try {
      authorization = await gateway.requestCae({
        pointOfSale,
        voucherType: FACTURA_C_VOUCHER_TYPE,
        voucherNumber,
        voucherDate: issueDate.arca,
        total,
        receiver: { docType: receiver.docType, docNumber: receiver.docNumber, vatCondition: receiver.vatCondition },
      })
    } catch (error) {
      if (gateway.isDefinitiveRejection(error)) {
        return failInvoice(admin, invoiceId, gateway.describeError(error), true, false)
      }
      // Resultado incierto: se consulta ARCA en el mismo intento. Si ARCA ya
      // llegó a ese número se adopta (o se bloquea si difiere); si no, queda
      // pedido para conciliar en el próximo intento: nunca se pide otro.
      const message = gateway.describeError(error)
      try {
        const lastNow = await gateway.lastAuthorized(pointOfSale, FACTURA_C_VOUCHER_TYPE)
        if (lastNow >= voucherNumber) {
          const reconciled = await reconcileInvoice(admin, {
            ...invoice,
            requested_point: pointOfSale,
            requested_type: FACTURA_C_VOUCHER_TYPE,
            requested_number: voucherNumber,
            requested_total: total,
            requested_date: issueDate.arca,
            arca_environment: gateway.environment,
          }, gateway)
          if (reconciled !== "not_authorized") return reconciled
        }
      } catch (consultError) {
        console.error("ARCA_MANUAL_INVOICE_INLINE_RECONCILE_ERROR", { invoiceId, error: safeErrorMetadata(consultError) })
      }
      return failInvoice(
        admin,
        invoiceId,
        `Resultado de ARCA sin confirmar: ${message.replace(/[.\s]+$/, "")}. Reintentá para consultar ARCA; no se pedirá otro número sin verificarlo.`,
        false,
        true,
      )
    }

    if (authorization.voucherNumber !== voucherNumber) {
      return blockInvoice(
        admin,
        invoiceId,
        "reconciliation_conflict",
        `ARCA autorizó el comprobante ${authorization.voucherNumber} en lugar del ${voucherNumber}. Revisión manual.`,
        true,
      )
    }

    return await completeInvoice(admin, invoiceId, {
      environment: gateway.environment,
      pointOfSale,
      voucherNumber,
      cae: authorization.cae,
      caeDue: arcaDateToIso(authorization.caeDueDate),
      issueDate: issueDate.iso,
      reconciled: false,
    })
  } catch (error) {
    const message = error instanceof ManualInvoiceRpcError ? translateRpcFailure(error.message) : gateway.describeError(error)
    try {
      // Con número pedido se conserva para conciliar; sin número, ARCA nunca
      // recibió nada.
      return await failInvoice(admin, invoiceId, message, false, requested)
    } catch (failError) {
      console.error("ARCA_MANUAL_INVOICE_FAIL_RECORD_ERROR", { invoiceId, error: safeErrorMetadata(failError) })
      return { status: "failed", error: message, pendingReconciliation: requested }
    }
  }
}

function translateRpcFailure(message: string) {
  if (/INVOICE_NUMBER_ALREADY_REQUESTED/.test(message)) {
    return "El número siguiente de ARCA está reservado por otra factura pendiente de conciliación. Conciliá esa factura y reintentá."
  }
  if (/INVOICE_TOTAL_MISMATCH/.test(message)) return "El importe a pedir no coincide con el total congelado de la factura."
  return "No se pudo registrar el pedido a ARCA en la base. Reintentá."
}

// ---------------------------------------------------------------------------
// Nota de Crédito C
// ---------------------------------------------------------------------------

interface ClaimedManualCreditNote {
  id: string
  manual_invoice_id: string
  status: string
  amount: number | string
  receiver_doc_type: number | string
  receiver_doc_number: number | string
  receiver_name: string | null
  receiver_vat_condition: number | string
  requested_point: number | null
  requested_number: number | string | null
  requested_total: number | string | null
  requested_date: string | null
  arca_environment: string | null
}

export interface ManualCreditNoteAssociatedInvoice {
  environment: string | null
  pointOfSale: number
  voucherNumber: number
  /** Fecha de la Factura C (YYYYMMDD) para CbteAsoc. */
  voucherDate: string | null
}

const CREDIT_NOTE_BUSY = "Hay otra Nota de Crédito C en emisión. Reintentá en unos minutos."

async function claimNote(admin: RpcClient, noteId: string) {
  try {
    return await rpc<ClaimedManualCreditNote>(admin, "claim_manual_credit_note", { p_id: noteId, p_lease: LEASE })
  } catch (error) {
    const message = error instanceof Error ? error.message : ""
    if (/MANUAL_CREDIT_NOTE_ALREADY_AUTHORIZED/.test(message)) return { status: "already_authorized" } as const
    if (/CREDIT_NOTE_PROCESSING_IN_PROGRESS|MANUAL_CREDIT_NOTE_ALREADY_PROCESSING/.test(message)) {
      return { status: "busy", error: CREDIT_NOTE_BUSY } as const
    }
    if (/MANUAL_CREDIT_NOTE_CANCELLED/.test(message)) {
      return { status: "not_ready", error: "La nota de crédito fue cancelada." } as const
    }
    throw error
  }
}

async function failNote(
  admin: RpcClient,
  noteId: string,
  error: string,
  outcome: "rejected" | "unknown" | "manual_review",
): Promise<ManualEmissionResult> {
  await rpc(admin, "fail_manual_credit_note_attempt", { p_id: noteId, p_error: error, p_outcome: outcome })
  console.error("ARCA_MANUAL_CREDIT_NOTE_ATTEMPT_FAILED", { noteId, outcome })
  return {
    status: "failed",
    error,
    pendingReconciliation: outcome !== "rejected",
    ...(outcome === "manual_review" ? { blockReason: "reconciliation_conflict" as const } : {}),
  }
}

async function completeNote(
  admin: RpcClient,
  noteId: string,
  authorization: ManualVoucherAuthorization,
): Promise<ManualEmissionResult> {
  await rpc(admin, "complete_manual_credit_note", {
    p_id: noteId,
    p_point: authorization.pointOfSale,
    p_number: authorization.voucherNumber,
    p_cae: authorization.cae,
    p_cae_due: authorization.caeDue,
    p_authorized_at: `${authorization.issueDate}T12:00:00-03:00`,
    p_reconciled: authorization.reconciled,
    p_environment: authorization.environment,
  })
  return { status: "authorized", authorization }
}

/** Mismo criterio fail-closed que lib/arca/credit-note-emission.ts. */
export function manualCreditNoteMatches(
  voucher: AuthorizedVoucher | null,
  note: { amount: number | string; requested_date: string | null } & Parameters<typeof receiverOf>[0],
  associated: ManualCreditNoteAssociatedInvoice,
) {
  if (!voucher?.cae || !voucher.caeDueDate) return false
  if (voucher.result && voucher.result !== "A") return false
  if (cents(voucher.total) !== cents(note.amount)) return false
  if (!note.requested_date || voucher.voucherDate !== note.requested_date) return false
  if (voucher.currency !== "PES") return false
  if (voucher.currencyRate != null && Number(voucher.currencyRate) !== 1) return false
  const receiver = receiverOf(note)
  if (voucher.docType == null || voucher.docNumber == null) return false
  if (Number(voucher.docType) !== receiver.docType || Number(voucher.docNumber) !== receiver.docNumber) return false
  if (voucher.receiverVatCondition != null && Number(voucher.receiverVatCondition) !== receiver.vatCondition) return false
  const refs = voucher.associatedVouchers ?? []
  return refs.length === 1 && refs[0].voucherType === FACTURA_C_VOUCHER_TYPE &&
    refs[0].pointOfSale === associated.pointOfSale && refs[0].voucherNumber === associated.voucherNumber
}

async function reconcileNote(
  admin: RpcClient,
  note: ClaimedManualCreditNote,
  gateway: ArcaInvoiceGateway,
  associated: ManualCreditNoteAssociatedInvoice,
): Promise<ManualEmissionResult | "not_authorized"> {
  const point = Number(note.requested_point)
  const number = Number(note.requested_number)
  if (note.arca_environment !== gateway.environment) {
    return failNote(admin, note.id,
      `La NC ${point}-${number} se pidió en ARCA ${note.arca_environment ?? "sin ambiente"} y la aplicación está en ${gateway.environment}. No se concilia entre ambientes.`,
      "manual_review")
  }
  const last = await gateway.lastAuthorized(point, MANUAL_NOTA_CREDITO_C_TYPE)
  if (last < number) return "not_authorized"
  const voucher = await gateway.consult(point, number, MANUAL_NOTA_CREDITO_C_TYPE)
  if (manualCreditNoteMatches(voucher, note, associated) && voucher?.cae && voucher.caeDueDate) {
    return completeNote(admin, note.id, {
      environment: gateway.environment,
      pointOfSale: point,
      voucherNumber: number,
      cae: voucher.cae,
      caeDue: arcaDateToIso(voucher.caeDueDate),
      issueDate: arcaDateToIso(voucher.voucherDate),
      reconciled: true,
    })
  }
  return failNote(admin, note.id,
    `ARCA tiene autorizada la NC ${point}-${number} con otros datos. No se adopta ni se vuelve a emitir.`, "manual_review")
}

export async function emitManualCreditNote(
  admin: RpcClient,
  {
    noteId,
    gateway,
    pointOfSale,
    associatedInvoice,
    now = () => new Date(),
  }: {
    noteId: string
    gateway: ArcaInvoiceGateway
    pointOfSale: number
    associatedInvoice: ManualCreditNoteAssociatedInvoice
    now?: () => Date
  },
): Promise<ManualEmissionResult> {
  const claimed = await claimNote(admin, noteId)
  if (!("id" in claimed)) return claimed
  let note: ClaimedManualCreditNote = claimed
  let requested = note.requested_number != null

  try {
    if (note.requested_number != null) {
      const reconciled = await reconcileNote(admin, note, gateway, associatedInvoice)
      if (reconciled !== "not_authorized") return reconciled
      await rpc(admin, "fail_manual_credit_note_attempt", {
        p_id: noteId,
        p_error: "ARCA no autorizó el número pedido anteriormente; se reintenta.",
        p_outcome: "rejected",
      })
      requested = false
      const again = await claimNote(admin, noteId)
      if (!("id" in again)) return again
      note = again
    }

    if (associatedInvoice.environment !== gateway.environment) {
      return failNote(admin, noteId,
        `La Factura C asociada es de ARCA ${associatedInvoice.environment ?? "sin ambiente"} y la aplicación está en ${gateway.environment}: no se emite la NC en otro ambiente.`,
        "rejected")
    }

    const total = cents(note.amount) / 100
    const receiver = receiverOf(note)
    const last = await gateway.lastAuthorized(pointOfSale, MANUAL_NOTA_CREDITO_C_TYPE)
    const lastVoucher = await gateway.consult(pointOfSale, last, MANUAL_NOTA_CREDITO_C_TYPE)
    const issueDate = argentinaDate(now())
    if (lastVoucher && issueDate.arca < lastVoucher.voucherDate) {
      return failNote(admin, noteId, "La fecha del comprobante no puede ser anterior a la última autorizada por ARCA.", "rejected")
    }
    const voucherNumber = last + 1
    await rpc(admin, "record_manual_credit_note_request", {
      p_id: noteId,
      p_point: pointOfSale,
      p_number: voucherNumber,
      p_total: total,
      p_date: issueDate.arca,
      p_environment: gateway.environment,
    })
    requested = true

    let result
    try {
      result = await gateway.requestCae({
        pointOfSale,
        voucherType: MANUAL_NOTA_CREDITO_C_TYPE,
        voucherNumber,
        voucherDate: issueDate.arca,
        total,
        receiver: { docType: receiver.docType, docNumber: receiver.docNumber, vatCondition: receiver.vatCondition },
        associatedVoucher: {
          voucherType: FACTURA_C_VOUCHER_TYPE,
          pointOfSale: associatedInvoice.pointOfSale,
          voucherNumber: associatedInvoice.voucherNumber,
          voucherDate: associatedInvoice.voucherDate,
        },
      })
    } catch (error) {
      if (gateway.isDefinitiveRejection(error)) return failNote(admin, noteId, gateway.describeError(error), "rejected")
      const message = gateway.describeError(error)
      try {
        const lastNow = await gateway.lastAuthorized(pointOfSale, MANUAL_NOTA_CREDITO_C_TYPE)
        if (lastNow >= voucherNumber) {
          const reconciled = await reconcileNote(admin, {
            ...note,
            requested_point: pointOfSale,
            requested_number: voucherNumber,
            requested_total: total,
            requested_date: issueDate.arca,
            arca_environment: gateway.environment,
          }, gateway, associatedInvoice)
          if (reconciled !== "not_authorized") return reconciled
        }
      } catch (consultError) {
        console.error("ARCA_MANUAL_CREDIT_NOTE_INLINE_RECONCILE_ERROR", { noteId, error: safeErrorMetadata(consultError) })
      }
      return failNote(admin, noteId,
        `Resultado de ARCA sin confirmar: ${message.replace(/[.\s]+$/, "")}. Reintentá para consultar ARCA; no se pedirá otro número sin verificarlo.`,
        "unknown")
    }

    if (result.voucherNumber !== voucherNumber) {
      return failNote(admin, noteId, `ARCA autorizó la NC ${result.voucherNumber} en lugar de la ${voucherNumber}.`, "manual_review")
    }
    return await completeNote(admin, noteId, {
      environment: gateway.environment,
      pointOfSale,
      voucherNumber,
      cae: result.cae,
      caeDue: arcaDateToIso(result.caeDueDate),
      issueDate: issueDate.iso,
      reconciled: false,
    })
  } catch (error) {
    const message = error instanceof ManualInvoiceRpcError
      ? (/CREDIT_NOTE_NUMBER_ALREADY_USED/.test(error.message)
          ? "El número siguiente de NC C está reservado por otra nota pendiente de conciliación. Reintentá más tarde."
          : "No se pudo registrar el pedido a ARCA en la base. Reintentá.")
      : gateway.describeError(error)
    try {
      return await failNote(admin, noteId, message, requested ? "unknown" : "rejected")
    } catch (failError) {
      console.error("ARCA_MANUAL_CREDIT_NOTE_FAIL_RECORD_ERROR", { noteId, error: safeErrorMetadata(failError) })
      return { status: "failed", error: message, pendingReconciliation: requested }
    }
  }
}
