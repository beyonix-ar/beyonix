import { createHash } from "node:crypto"

import { renderBeyonixEmail } from "../email/beyonix-email-layout.ts"
import type { EmailSendResult, EmailWithAttachmentPayload } from "../email/send-email-with-attachment.ts"

/**
 * Envío por correo de comprobantes ARCA autorizados (cola
 * arca_voucher_emails, migración 20261205123000).
 *
 * Reglas:
 *   * Sólo LEE comprobantes ya autorizados: un error de correo nunca pide
 *     otro CAE ni toca la factura.
 *   * Antes de cada corrida se encolan los comprobantes autorizados que
 *     quedaron sin fila (reconcile_arca_voucher_emails, idempotente).
 *   * claim con lease; finish con el número de intento del claim.
 *   * El PDF es determinista (lib/arca/invoice-pdf.ts) y el contenido de cada
 *     generación se fija con su SHA-256 antes de llamar al proveedor
 *     (prepare_arca_voucher_email_send): la misma Idempotency-Key nunca viaja
 *     con otro contenido.
 *   * Resultado ambiguo -> reintento con la misma clave sólo dentro de la
 *     protección de idempotencia; después, revisión de Admin. Rechazo
 *     confirmado -> 'failed'. Conflicto de clave -> revisión.
 * Todas las dependencias se inyectan: los tests nunca envían correos reales.
 */

export interface VoucherEmailRow {
  id: string
  voucher_key: string
  /** null en comprobantes de facturación manual (venta externa sin pedido). */
  order_id: number | null
  voucher_kind: "invoice" | "credit_note" | "manual_invoice" | "manual_credit_note"
  credit_note_id: string | null
  manual_invoice_id?: string | null
  manual_credit_note_id?: string | null
  recipient: string | null
  attempts: number
}

function isManualVoucher(row: Pick<VoucherEmailRow, "voucher_kind">) {
  return row.voucher_kind === "manual_invoice" || row.voucher_kind === "manual_credit_note"
}

export type VoucherPdfResult =
  | { ok: true; pdf: Uint8Array; filename: string; voucher: { type: 11 | 13; point: number; number: number } }
  | { ok: false; status: number; error: string }

export interface VoucherEmailDependencies {
  rpc: (fn: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: { message?: string } | null }>
  buildPdf: (orderId: number, kind: "invoice" | "credit_note", creditNoteId: string | null) => Promise<VoucherPdfResult>
  /** PDF de un comprobante de facturación manual. Sin él, esas filas se reintentan más tarde. */
  buildManualPdf?: (invoiceId: string, creditNoteId: string | null) => Promise<VoucherPdfResult>
  send: (payload: EmailWithAttachmentPayload) => Promise<EmailSendResult>
  /** URL pública para "Ver mi pedido"; null omite el botón. */
  siteUrl: string | null
}

export interface VoucherEmailBatchResult {
  enqueued: number
  claimed: number
  sent: number
  retried: number
  failed: number
  review: number
}

type DeliveryOutcome = "sent" | "retry" | "failed" | "review" | "stale"

/** Huella del contenido exacto que viaja al proveedor. */
export function voucherEmailPayloadSha256(payload: Omit<EmailWithAttachmentPayload, "idempotencyKey">) {
  const pdf = createHash("sha256").update(payload.attachment.content).digest("hex")
  return createHash("sha256")
    .update(JSON.stringify([payload.to, payload.subject, payload.html, payload.attachment.filename, pdf]))
    .digest("hex")
}

const LEASE_SECONDS = 300

function pad(value: number, length: number) {
  return String(value).padStart(length, "0")
}

export function voucherEmailContent(
  row: Pick<VoucherEmailRow, "order_id" | "voucher_kind">,
  voucher: { type: 11 | 13; point: number; number: number },
  siteUrl: string | null,
) {
  if (isManualVoucher(row) || row.order_id == null) return manualVoucherEmailContent(voucher)
  const orderCode = `BX-${1000 + row.order_id}`
  const voucherName = voucher.type === 13 ? "Nota de Crédito C" : "Factura C"
  const voucherCode = `${pad(voucher.point, 5)}-${pad(voucher.number, 8)}`
  const isCreditNote = voucher.type === 13
  const subject = `${voucherName} ${voucherCode} · Pedido ${orderCode}`
  const html = renderBeyonixEmail({
    title: isCreditNote ? "Tu nota de crédito" : "Tu factura",
    preheader: `${voucherName} ${voucherCode} de tu pedido ${orderCode}.`,
    icon: 0x1F9FE,
    paragraphs: [
      isCreditNote
        ? `Adjuntamos la ${voucherName} emitida para tu pedido ${orderCode}.`
        : `Adjuntamos la ${voucherName} de tu compra ${orderCode}.`,
      "También podés descargarla cuando quieras desde el detalle de tu compra.",
    ],
    orderCode,
    details: [{ label: "Comprobante", value: `${voucherName} ${voucherCode}` }],
    action: siteUrl ? { label: "Ver mi pedido", url: `${siteUrl}/cuenta/compras/${row.order_id}` } : null,
    note: "Comprobante electrónico autorizado por ARCA.",
  })
  return { subject, html }
}

/**
 * Venta externa (sin cuenta ni pedido): sin código de pedido ni enlace a "Mis
 * compras", que el receptor no tiene.
 */
function manualVoucherEmailContent(voucher: { type: 11 | 13; point: number; number: number }) {
  const voucherName = voucher.type === 13 ? "Nota de Crédito C" : "Factura C"
  const voucherCode = `${pad(voucher.point, 5)}-${pad(voucher.number, 8)}`
  const isCreditNote = voucher.type === 13
  const html = renderBeyonixEmail({
    title: isCreditNote ? "Tu nota de crédito" : "Tu factura",
    preheader: `${voucherName} ${voucherCode} de tu compra en BEYONIX.`,
    icon: 0x1F9FE,
    paragraphs: [
      isCreditNote
        ? `Adjuntamos la ${voucherName} emitida sobre tu compra en BEYONIX.`
        : `Adjuntamos la ${voucherName} de tu compra en BEYONIX.`,
      "Guardá este correo: el PDF adjunto es tu comprobante.",
    ],
    details: [{ label: "Comprobante", value: `${voucherName} ${voucherCode}` }],
    action: null,
    note: "Comprobante electrónico autorizado por ARCA.",
  })
  return { subject: `${voucherName} ${voucherCode} · BEYONIX`, html }
}

async function finish(
  deps: VoucherEmailDependencies,
  row: VoucherEmailRow,
  outcome: "sent" | "retry" | "failed" | "review",
  error: string | null,
  { messageId = null, uncertain = false }: { messageId?: string | null; uncertain?: boolean } = {},
) {
  const { error: rpcError } = await deps.rpc("finish_arca_voucher_email", {
    p_id: row.id,
    p_attempt: row.attempts,
    p_outcome: outcome,
    p_error: error,
    p_message_id: messageId,
    p_uncertain: uncertain,
  })
  // Sin poder registrar el resultado, el lease vence y la fila se retoma con
  // la misma clave de idempotencia: no hay duplicado.
  if (rpcError) console.error("ARCA_VOUCHER_EMAIL_FINISH_ERROR", { id: row.id, outcome })
}

async function deliver(deps: VoucherEmailDependencies, row: VoucherEmailRow): Promise<DeliveryOutcome> {
  if (!row.recipient) {
    await finish(deps, row, "failed", isManualVoucher(row)
      ? "La factura manual no tiene un email del receptor."
      : "El pedido no tiene un email válido del comprador.")
    return "failed"
  }

  let pdf: VoucherPdfResult
  try {
    if (isManualVoucher(row)) {
      pdf = deps.buildManualPdf && row.manual_invoice_id
        ? await deps.buildManualPdf(row.manual_invoice_id, row.voucher_kind === "manual_credit_note" ? row.manual_credit_note_id ?? null : null)
        : { ok: false, status: 503, error: "El envío de comprobantes manuales no está disponible en esta corrida." }
    } else if (row.order_id != null && (row.voucher_kind === "invoice" || row.voucher_kind === "credit_note")) {
      pdf = await deps.buildPdf(row.order_id, row.voucher_kind, row.credit_note_id)
    } else {
      pdf = { ok: false, status: 422, error: "El envío no identifica un comprobante." }
    }
  } catch {
    pdf = { ok: false, status: 500, error: "No se pudo generar el PDF del comprobante." }
  }
  if (!pdf.ok) {
    // 4xx: el comprobante no está disponible o está incompleto (no mejora
    // reintentando). 5xx: error transitorio de lectura.
    const outcome = pdf.status >= 500 ? "retry" : "failed"
    await finish(deps, row, outcome, pdf.error)
    return outcome
  }

  const { subject, html } = voucherEmailContent(row, pdf.voucher, deps.siteUrl)
  const content = { to: row.recipient, subject, html, attachment: { filename: pdf.filename, content: pdf.pdf } }

  // La base fija el contenido de la generación y entrega la clave; un
  // contenido distinto nunca reutiliza una clave que pudo haber llegado.
  const { data, error: prepareError } = await deps.rpc("prepare_arca_voucher_email_send", {
    p_id: row.id,
    p_attempt: row.attempts,
    p_payload_sha256: voucherEmailPayloadSha256(content),
  })
  if (prepareError) {
    await finish(deps, row, "retry", "No se pudo preparar el envío del comprobante.")
    return "retry"
  }
  const gate = (Array.isArray(data) ? data[0] : data) as { action?: string; idempotency_key?: string | null } | null
  if (gate?.action === "stale") return "stale"
  if (gate?.action === "review") return "review"
  if (gate?.action !== "send" || !gate.idempotency_key) {
    await finish(deps, row, "retry", "No se pudo preparar el envío del comprobante.")
    return "retry"
  }

  const result = await deps.send({ ...content, idempotencyKey: gate.idempotency_key })
  if (result.ok) {
    await finish(deps, row, "sent", null, { messageId: result.messageId })
    return "sent"
  }
  const outcome = result.kind === "retry" ? "retry" : result.kind === "conflict" ? "review" : "failed"
  await finish(deps, row, outcome, result.error, { uncertain: result.uncertain })
  return outcome
}

/**
 * Reserva de a UNA fila y corta al agotar el presupuesto de tiempo: la
 * corrida comparte el timer de facturación (curl --max-time 180), y una fila
 * reservada sin procesar quedaría esperando el vencimiento del lease.
 */
export async function processVoucherEmailQueue(
  deps: VoucherEmailDependencies,
  { limit = 10, deadlineMs = 60_000, now = Date.now }: { limit?: number; deadlineMs?: number; now?: () => number } = {},
): Promise<VoucherEmailBatchResult> {
  const startedAt = now()
  const result: VoucherEmailBatchResult = { enqueued: 0, claimed: 0, sent: 0, retried: 0, failed: 0, review: 0 }

  // Comprobantes autorizados cuyo encolado falló: se recuperan (idempotente).
  const reconciled = await deps.rpc("reconcile_arca_voucher_emails", { p_limit: 200 })
  if (reconciled.error) console.error("ARCA_VOUCHER_EMAIL_RECONCILE_ERROR")
  else result.enqueued = Number(reconciled.data) || 0

  while (result.claimed < limit && now() - startedAt < deadlineMs) {
    const { data, error } = await deps.rpc("claim_arca_voucher_emails", { p_limit: 1, p_lease_seconds: LEASE_SECONDS })
    if (error) throw new Error("No se pudo reservar la cola de correos de comprobantes.")
    const row = (Array.isArray(data) ? data[0] : null) as VoucherEmailRow | null | undefined
    if (!row) break
    result.claimed += 1
    try {
      const outcome = await deliver(deps, row)
      if (outcome === "sent") result.sent += 1
      else if (outcome === "retry") result.retried += 1
      else if (outcome === "review") result.review += 1
      else if (outcome === "failed") result.failed += 1
    } catch {
      console.error("ARCA_VOUCHER_EMAIL_UNEXPECTED_ERROR", { id: row.id })
      await finish(deps, row, "retry", "Error inesperado al enviar el comprobante.")
      result.retried += 1
    }
  }
  return result
}
