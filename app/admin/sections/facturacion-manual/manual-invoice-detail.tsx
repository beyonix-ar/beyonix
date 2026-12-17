"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { Download, Eye, LoaderCircle, Mail, Pencil, Printer, RefreshCw, Undo2, XCircle } from "lucide-react"

import {
  CLASS_C_RECEIVER_VAT_CONDITIONS,
  RECEIVER_DOC_TYPE,
  formatReceiverDocument,
  receiverDocTypeLabel,
  receiverVatConditionLabel,
} from "@/lib/arca/fiscal-receiver"
import {
  MANUAL_CREDIT_NOTE_STATUS_LABELS,
  MANUAL_INVOICE_CHANNEL_LABELS,
  MANUAL_INVOICE_PAYMENT_LABELS,
  MANUAL_INVOICE_STATUS_LABELS,
  manualInvoiceCode,
  type ManualCreditNoteRow,
  type ManualInvoiceRow,
} from "@/lib/arca/manual-invoice"
import {
  AdminBadge,
  AdminFormField,
  AdminInfoBlock,
  AdminModal,
  AdminPrimaryButton,
  AdminSecondaryButton,
  AdminSelect,
  AdminSkeleton,
  AdminTextInput,
} from "../../components/admin-controls"
import { formatPrice } from "../productos/helpers"
import {
  RequestError,
  adminJson,
  formatArgentinaDate,
  formatArgentinaDateTime,
  formatVoucherNumber,
  newIdempotencyKey,
  openPdf,
  type EmissionResponse,
  type ManualInvoiceDetail,
} from "./manual-invoice-client"

const RECEIVER_DOC_TYPES = [
  RECEIVER_DOC_TYPE.dni,
  RECEIVER_DOC_TYPE.cuil,
  RECEIVER_DOC_TYPE.cuit,
  RECEIVER_DOC_TYPE.cdi,
  RECEIVER_DOC_TYPE.anonymous,
] as const

type Tone = "neutral" | "info" | "success" | "warning" | "danger"

export function manualInvoiceStatusTone(status: ManualInvoiceRow["status"]): Tone {
  if (status === "authorized") return "success"
  if (status === "error") return "danger"
  if (status === "processing" || status === "pending") return "warning"
  if (status === "discarded") return "neutral"
  return "info"
}

const EVENT_LABELS: Readonly<Record<string, string>> = {
  draft_created: "Borrador creado",
  draft_updated: "Borrador actualizado",
  confirmed: "Confirmada (venta registrada)",
  receiver_updated: "Receptor corregido",
  discarded: "Descartada",
  arca_attempt_started: "Intento de emisión en ARCA",
  arca_number_requested: "Número pedido a ARCA",
  arca_authorized: "Autorizada por ARCA",
  arca_attempt_failed: "Intento fallido",
  arca_blocked: "Bloqueada para revisión",
  credit_note_created: "Nota de crédito creada",
  credit_note_cancelled: "Nota de crédito cancelada",
  credit_note_arca_attempt_started: "NC: intento de emisión",
  credit_note_number_requested: "NC: número pedido a ARCA",
  credit_note_arca_authorized: "NC: autorizada por ARCA",
  credit_note_arca_attempt_failed: "NC: intento fallido",
  voucher_email_requested: "Envío por correo solicitado",
  voucher_email_resend: "Reenvío por correo solicitado",
  voucher_email_retry: "Reintento de correo",
  voucher_email_resolved_sent: "Correo marcado como enviado",
}

type Dialog =
  | { kind: "discard" }
  | { kind: "receiver" }
  | { kind: "email"; noteId: string | null }
  | { kind: "credit_note" }
  | { kind: "cancel_note"; note: ManualCreditNoteRow }
  | null

export function ManualInvoiceDetailModal({
  invoiceId,
  notice,
  onClose,
  onEditDraft,
  onChanged,
}: {
  invoiceId: string
  notice: { message: string; ok: boolean } | null
  onClose: () => void
  onEditDraft: (detail: ManualInvoiceDetail) => void
  onChanged: () => void
}) {
  const [detail, setDetail] = useState<ManualInvoiceDetail | null>(null)
  const [loadError, setLoadError] = useState("")
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState(notice)
  const [dialog, setDialog] = useState<Dialog>(null)
  const [reason, setReason] = useState("")
  const [recipient, setRecipient] = useState("")
  const [amount, setAmount] = useState("")
  const [receiverDoc, setReceiverDoc] = useState({ docType: "96", docNumber: "", name: "", vatCondition: "5", email: "" })
  const noteKey = useRef<string | null>(null)
  // Guard síncrono: dos clicks en el mismo frame no repiten una acción.
  const inFlight = useRef(false)

  const load = useCallback(async () => {
    try {
      setDetail(await adminJson<ManualInvoiceDetail>(`/api/admin/manual-invoices/${invoiceId}`))
      setLoadError("")
    } catch (cause) {
      setLoadError(cause instanceof Error ? cause.message : "No se pudo cargar la factura.")
    }
  }, [invoiceId])

  useEffect(() => { void load() }, [load])

  const run = async (action: () => Promise<string>) => {
    if (busy || inFlight.current) return
    inFlight.current = true
    setBusy(true)
    try {
      setMessage({ message: await action(), ok: true })
      setDialog(null)
    } catch (cause) {
      const body = cause instanceof RequestError ? cause.body as EmissionResponse : null
      setMessage({ message: cause instanceof Error ? cause.message : "No se pudo completar la operación.", ok: false })
      if (body?.status) setDialog(null)
    } finally {
      inFlight.current = false
      setBusy(false)
      await load()
      onChanged()
    }
  }

  const emissionMessage = (result: EmissionResponse, subject: string) =>
    result.status === "authorized" || result.status === "already_authorized"
      ? `${subject} autorizada por ARCA.`
      : result.error ?? "Operación registrada."

  if (!detail) {
    return (
      <AdminModal open wide title="Factura manual" onClose={onClose}>
        {loadError ? <p role="alert" className="text-sm text-red-200">{loadError}</p> : <AdminSkeleton rows={4} />}
      </AdminModal>
    )
  }

  const { invoice, items, creditNotes, events, emails, externalSales } = detail
  const code = manualInvoiceCode(invoice.invoice_code)
  const isTest = invoice.arca_environment === "homologation"
  const receiver = {
    docType: Number(invoice.receiver_doc_type),
    docNumber: Number(invoice.receiver_doc_number),
    name: invoice.receiver_name,
    vatCondition: Number(invoice.receiver_vat_condition),
  }
  const credited = creditNotes.filter((note) => note.status !== "cancelled").reduce((sum, note) => sum + Number(note.amount), 0)
  const remaining = Math.round((Number(invoice.total) - credited) * 100) / 100
  const canEmit = invoice.status === "pending" || invoice.status === "error"
  const neverReachedArca = invoice.requested_number == null && invoice.cae == null
  const pdfBase = `/api/admin/manual-invoices/${invoice.id}/pdf?kind=`
  const pdf = (path: string, mode: "view" | "download" | "print") =>
    void openPdf(path, mode).catch((cause: unknown) => setMessage({ message: cause instanceof Error ? cause.message : "No se pudo abrir el PDF.", ok: false }))

  const openReceiverDialog = () => {
    setReceiverDoc({
      docType: String(invoice.receiver_doc_type),
      docNumber: Number(invoice.receiver_doc_number) ? String(invoice.receiver_doc_number) : "",
      name: invoice.receiver_name ?? "",
      vatCondition: String(invoice.receiver_vat_condition),
      email: invoice.receiver_email ?? "",
    })
    setReason("")
    setDialog({ kind: "receiver" })
  }

  return (
    <>
      <AdminModal
        open
        extraWide
        title={`Factura manual ${code}`}
        eyebrow={`Venta externa · ${MANUAL_INVOICE_CHANNEL_LABELS[invoice.channel]}${invoice.channel_label ? ` (${invoice.channel_label})` : ""}`}
        onClose={onClose}
      >
        <div className="space-y-5 text-sm text-white/80">
          <div className="flex flex-wrap items-center gap-2">
            <AdminBadge tone={manualInvoiceStatusTone(invoice.status)}>{MANUAL_INVOICE_STATUS_LABELS[invoice.status]}</AdminBadge>
            {isTest && <AdminBadge tone="warning">Prueba · ARCA homologación</AdminBadge>}
            <span className="text-xs text-white/50">Creada {formatArgentinaDateTime(invoice.created_at)}</span>
          </div>
          {message && <AdminInfoBlock tone={message.ok ? "success" : "danger"} role="status">{message.message}</AdminInfoBlock>}

          {invoice.status === "authorized" ? (
            <div className="grid gap-3 md:grid-cols-4">
              <div><span className="block text-10px uppercase text-white/45">Factura C</span><strong className="text-white">{formatVoucherNumber(invoice.voucher_point, invoice.voucher_number)}</strong></div>
              <div><span className="block text-10px uppercase text-white/45">CAE</span><strong className="text-white">{invoice.cae}</strong></div>
              <div><span className="block text-10px uppercase text-white/45">Vencimiento CAE</span>{formatArgentinaDate(invoice.cae_due)}</div>
              <div><span className="block text-10px uppercase text-white/45">Emitida</span>{formatArgentinaDate(invoice.authorized_at)}</div>
            </div>
          ) : invoice.invoice_error ? (
            <AdminInfoBlock tone={invoice.block_reason ? "danger" : "warning"}>
              {invoice.invoice_error}
              {invoice.requested_number != null && (
                <span className="mt-1 block text-xs">Número {formatVoucherNumber(invoice.requested_point, invoice.requested_number)} pedido a ARCA: el próximo intento lo concilia antes de pedir otro.</span>
              )}
            </AdminInfoBlock>
          ) : null}

          <div className="flex flex-wrap gap-2">
            {invoice.status === "draft" && (
              <AdminSecondaryButton size="sm" onClick={() => onEditDraft(detail)}><Pencil className="size-4" />Editar borrador</AdminSecondaryButton>
            )}
            {invoice.status !== "authorized" && invoice.status !== "discarded" && (
              <AdminSecondaryButton size="sm" onClick={() => pdf(`${pdfBase}preview`, "view")}><Eye className="size-4" />Vista previa</AdminSecondaryButton>
            )}
            {canEmit && (
              <AdminPrimaryButton size="sm" disabled={busy} onClick={() => void run(async () => {
                const result = await adminJson<EmissionResponse>(`/api/admin/manual-invoices/${invoice.id}/emit`, { method: "POST" })
                return emissionMessage(result, "Factura C")
              })}>
                {busy ? <LoaderCircle className="size-4 animate-spin" /> : <RefreshCw className="size-4" />}
                {invoice.requested_number != null ? "Conciliar con ARCA" : invoice.status === "pending" ? "Emitir Factura C" : "Reintentar emisión"}
              </AdminPrimaryButton>
            )}
            {canEmit && neverReachedArca && (
              <AdminSecondaryButton size="sm" onClick={openReceiverDialog}>Corregir receptor</AdminSecondaryButton>
            )}
            {(invoice.status === "draft" || (canEmit && neverReachedArca)) && (
              <AdminSecondaryButton size="sm" onClick={() => { setReason(""); setDialog({ kind: "discard" }) }}><XCircle className="size-4" />Descartar</AdminSecondaryButton>
            )}
            {invoice.status === "authorized" && (
              <>
                <AdminSecondaryButton size="sm" onClick={() => pdf(`${pdfBase}invoice`, "view")}><Eye className="size-4" />Ver PDF</AdminSecondaryButton>
                <AdminSecondaryButton size="sm" onClick={() => pdf(`${pdfBase}invoice`, "download")}><Download className="size-4" />Descargar</AdminSecondaryButton>
                <AdminSecondaryButton size="sm" onClick={() => pdf(`${pdfBase}invoice`, "print")}><Printer className="size-4" />Imprimir</AdminSecondaryButton>
                <AdminSecondaryButton size="sm" onClick={() => { setRecipient(invoice.receiver_email ?? ""); setReason(""); setDialog({ kind: "email", noteId: null }) }}><Mail className="size-4" />Enviar por email</AdminSecondaryButton>
                {remaining > 0 && (
                  <AdminSecondaryButton size="sm" onClick={() => { setAmount(String(remaining)); setReason(""); noteKey.current = null; setDialog({ kind: "credit_note" }) }}><Undo2 className="size-4" />Nota de crédito</AdminSecondaryButton>
                )}
              </>
            )}
          </div>

          <div className="grid gap-4 md:grid-cols-3">
            <div>
              <h3 className="mb-1 text-10px font-black uppercase tracking-widest text-white/45">Receptor</h3>
              <p className="font-semibold text-white">{invoice.receiver_name ?? "Consumidor final"}</p>
              <p>{formatReceiverDocument(receiver)}</p>
              <p>{receiverVatConditionLabel(receiver.vatCondition)}</p>
              <p className="text-white/55">{invoice.receiver_email ?? "Sin email"}</p>
              {invoice.include_address && (
                <p className="text-white/55">{[invoice.address_street, invoice.address_number].filter(Boolean).join(" ")}, {invoice.address_locality}, {invoice.address_province}</p>
              )}
            </div>
            <div>
              <h3 className="mb-1 text-10px font-black uppercase tracking-widest text-white/45">Venta</h3>
              <p>Fecha: {formatArgentinaDate(invoice.sale_date)}</p>
              <p>Pago: {MANUAL_INVOICE_PAYMENT_LABELS[invoice.payment_method]}{invoice.payment_label ? ` (${invoice.payment_label})` : ""}</p>
              <p>{invoice.sale_mode === "existing_sale" ? "Venta ya registrada (sin movimiento de stock)" : invoice.stock_effect === "consume" ? "Venta nueva · descontó stock" : "Venta nueva · sin stock"}</p>
              {externalSales.length > 0 && (
                <p className="text-white/55">Ventas externas: {externalSales.map((sale) => `VE-${sale.sale_number}${sale.status === "reversed" ? " (anulada)" : ""}`).join(", ")}</p>
              )}
            </div>
            <div>
              <h3 className="mb-1 text-10px font-black uppercase tracking-widest text-white/45">Importes</h3>
              <p>Subtotal: {formatPrice(Number(invoice.subtotal))}</p>
              <p>Descuentos: {formatPrice(Number(invoice.discount_total))}</p>
              <p className="text-base font-black text-white">Total: {formatPrice(Number(invoice.total))}</p>
              {credited > 0 && <p className="text-white/55">Acreditado: {formatPrice(credited)} · Saldo: {formatPrice(remaining)}</p>}
            </div>
          </div>

          <div>
            <h3 className="mb-1 text-10px font-black uppercase tracking-widest text-white/45">Detalle</h3>
            <div className="divide-y divide-white/8">
              {items.map((item) => (
                <div key={item.id} className="flex flex-wrap gap-3 py-1.5">
                  <span className="min-w-0 flex-1">{item.quantity} × {item.description}{item.variant_name ? ` · ${item.variant_name}` : ""}<span className="ml-2 text-xs text-white/45">{item.kind === "custom" ? "Concepto" : item.kind === "catalog" ? "Catálogo" : "Venta registrada"}</span></span>
                  <span className="text-white/55">{formatPrice(Number(item.unit_price))}{Number(item.discount_amount) ? ` − ${formatPrice(Number(item.discount_amount))}` : ""}</span>
                  <strong className="text-white">{formatPrice(Number(item.line_total))}</strong>
                </div>
              ))}
            </div>
          </div>

          {creditNotes.length > 0 && (
            <div>
              <h3 className="mb-1 text-10px font-black uppercase tracking-widest text-white/45">Notas de crédito</h3>
              <p className="mb-2 text-xs text-white/50">La nota de crédito es fiscal: no anula la venta externa ni devuelve stock (hacelo desde Ventas externas).</p>
              <div className="divide-y divide-white/8">
                {creditNotes.map((note) => (
                  <div key={note.id} className="flex flex-wrap items-center gap-2 py-2">
                    <AdminBadge tone={note.status === "authorized" ? "success" : note.status === "error" ? "danger" : note.status === "cancelled" ? "neutral" : "warning"}>{MANUAL_CREDIT_NOTE_STATUS_LABELS[note.status]}</AdminBadge>
                    <strong className="text-white">{formatPrice(Number(note.amount))}</strong>
                    <span className="min-w-0 flex-1 truncate" title={note.reason}>{note.status === "authorized" ? `NC ${formatVoucherNumber(note.voucher_point, note.voucher_number)} · ` : ""}{note.reason}{note.error ? ` · ${note.error}` : ""}</span>
                    {note.status === "authorized" ? (
                      <>
                        <AdminSecondaryButton size="sm" onClick={() => pdf(`${pdfBase}credit_note&note=${note.id}`, "view")}>Ver PDF</AdminSecondaryButton>
                        <AdminSecondaryButton size="sm" onClick={() => pdf(`${pdfBase}credit_note&note=${note.id}`, "download")}>Descargar</AdminSecondaryButton>
                        <AdminSecondaryButton size="sm" onClick={() => { setRecipient(invoice.receiver_email ?? ""); setReason(""); setDialog({ kind: "email", noteId: note.id }) }}>Enviar</AdminSecondaryButton>
                      </>
                    ) : note.status === "pending" || note.status === "error" ? (
                      <>
                        <AdminSecondaryButton size="sm" disabled={busy} onClick={() => void run(async () => {
                          const result = await adminJson<EmissionResponse>(`/api/admin/manual-invoices/${invoice.id}/credit-notes/${note.id}/emit`, { method: "POST" })
                          return emissionMessage(result, "Nota de crédito")
                        })}>{note.requested_number != null ? "Conciliar" : "Reintentar"}</AdminSecondaryButton>
                        {note.requested_number == null && (
                          <AdminSecondaryButton size="sm" onClick={() => { setReason(""); setDialog({ kind: "cancel_note", note }) }}>Cancelar</AdminSecondaryButton>
                        )}
                      </>
                    ) : null}
                  </div>
                ))}
              </div>
            </div>
          )}

          {emails.length > 0 && (
            <div>
              <h3 className="mb-1 text-10px font-black uppercase tracking-widest text-white/45">Correos</h3>
              {emails.map((row) => (
                <p key={row.id} className="text-xs">
                  {row.voucher_kind === "manual_credit_note" ? "Nota de crédito" : "Factura"} → {row.recipient ?? "sin email"}: <strong className="text-white">{row.status === "sent" ? `enviado ${formatArgentinaDateTime(row.sent_at)}` : row.status}</strong>{row.last_error ? ` · ${row.last_error}` : ""}
                </p>
              ))}
            </div>
          )}

          <details>
            <summary className="cursor-pointer text-10px font-black uppercase tracking-widest text-white/45">Trazabilidad ({events.length})</summary>
            <ul className="mt-2 space-y-1 text-xs text-white/60">
              {events.map((event) => (
                <li key={event.id}>{formatArgentinaDateTime(event.created_at)} · {event.actor_type === "admin" ? "Admin" : "Sistema"} · {EVENT_LABELS[event.action] ?? event.action}</li>
              ))}
            </ul>
          </details>
        </div>
      </AdminModal>

      {dialog?.kind === "discard" && (
        <ReasonDialog
          title="Descartar factura"
          eyebrow={code}
          description={invoice.status === "draft"
            ? "El borrador queda descartado. No se registró ninguna venta."
            : "La factura nunca llegó a ARCA. La venta externa registrada se conserva: podés facturarla luego o anularla desde Ventas externas."}
          confirmLabel="Descartar"
          busy={busy}
          reason={reason}
          onReason={setReason}
          onClose={() => setDialog(null)}
          onConfirm={() => void run(async () => {
            await adminJson(`/api/admin/manual-invoices/${invoice.id}/discard`, { method: "POST", body: JSON.stringify({ reason }) })
            return "Factura descartada."
          })}
        />
      )}

      {dialog?.kind === "cancel_note" && (
        <ReasonDialog
          title="Cancelar nota de crédito"
          eyebrow={code}
          description="ARCA nunca recibió esta nota de crédito. El importe vuelve a quedar disponible para acreditar."
          confirmLabel="Cancelar nota"
          busy={busy}
          reason={reason}
          onReason={setReason}
          onClose={() => setDialog(null)}
          onConfirm={() => void run(async () => {
            await adminJson(`/api/admin/manual-invoices/${invoice.id}/credit-notes/${dialog.note.id}/cancel`, { method: "POST", body: JSON.stringify({ reason }) })
            return "Nota de crédito cancelada."
          })}
        />
      )}

      {dialog?.kind === "email" && (
        <AdminModal
          open
          compact
          title="Enviar comprobante por email"
          eyebrow={code}
          description="Se envía el mismo PDF autorizado. Un error de correo nunca vuelve a emitir el comprobante."
          onClose={() => !busy && setDialog(null)}
          footer={
            <div className="flex justify-end gap-2">
              <AdminSecondaryButton disabled={busy} onClick={() => setDialog(null)}>Cancelar</AdminSecondaryButton>
              <AdminPrimaryButton disabled={busy || !recipient.trim()} onClick={() => void run(async () => {
                const result = await adminJson<{ delivery: { status: string; last_error?: string | null } | null }>(
                  `/api/admin/manual-invoices/${invoice.id}/email`,
                  { method: "POST", body: JSON.stringify({ note_id: dialog.noteId, recipient, reason }) },
                )
                const status = result.delivery?.status
                if (status === "sent") return "Comprobante enviado."
                if (status === "failed" || status === "review") throw new Error(result.delivery?.last_error || "El correo no pudo enviarse.")
                return "Envío en cola: se completa en los próximos minutos."
              })}>
                {busy && <LoaderCircle className="size-4 animate-spin" />}
                Enviar
              </AdminPrimaryButton>
            </div>
          }
        >
          <div className="space-y-3">
            <AdminFormField label="Email"><AdminTextInput placeholder="" title="Email del destinatario" type="email" maxLength={254} value={recipient} onChange={setRecipient} /></AdminFormField>
            <AdminFormField label="Motivo (si es un reenvío)" help="Obligatorio si un envío anterior quedó en revisión.">
              <AdminTextInput placeholder="" title="Motivo del envío" maxLength={500} value={reason} onChange={setReason} />
            </AdminFormField>
          </div>
        </AdminModal>
      )}

      {dialog?.kind === "credit_note" && (
        <AdminModal
          open
          compact
          title="Emitir nota de crédito C"
          eyebrow={`${code} · saldo ${formatPrice(remaining)}`}
          description="Total o parcial. Es un comprobante fiscal: no anula la venta externa ni devuelve stock."
          onClose={() => !busy && setDialog(null)}
          footer={
            <div className="flex justify-end gap-2">
              <AdminSecondaryButton disabled={busy} onClick={() => setDialog(null)}>Cancelar</AdminSecondaryButton>
              <AdminPrimaryButton disabled={busy} onClick={() => void run(async () => {
                noteKey.current ??= newIdempotencyKey("manual-credit-note")
                try {
                  const result = await adminJson<EmissionResponse>(`/api/admin/manual-invoices/${invoice.id}/credit-notes`, {
                    method: "POST",
                    headers: { "Idempotency-Key": noteKey.current },
                    body: JSON.stringify({ amount: Number(amount.replace(",", ".")), reason }),
                  })
                  noteKey.current = null
                  return emissionMessage(result, "Nota de crédito")
                } catch (cause) {
                  if (cause instanceof RequestError && cause.status < 500 && !(cause.body as EmissionResponse)?.status) noteKey.current = null
                  throw cause
                }
              })}>
                {busy && <LoaderCircle className="size-4 animate-spin" />}
                Emitir nota de crédito
              </AdminPrimaryButton>
            </div>
          }
        >
          <div className="space-y-3">
            <AdminFormField label="Importe"><AdminTextInput placeholder="" title="Importe de la nota de crédito" inputMode="decimal" maxLength={14} value={amount} onChange={setAmount} /></AdminFormField>
            <AdminFormField label="Motivo"><AdminTextInput placeholder="" title="Motivo de la nota de crédito" maxLength={500} value={reason} onChange={setReason} /></AdminFormField>
          </div>
        </AdminModal>
      )}

      {dialog?.kind === "receiver" && (
        <AdminModal
          open
          compact
          title="Corregir receptor"
          eyebrow={code}
          description="Sólo mientras ARCA no recibió ningún número para esta factura. El detalle y el total no cambian."
          onClose={() => !busy && setDialog(null)}
          footer={
            <div className="flex justify-end gap-2">
              <AdminSecondaryButton disabled={busy} onClick={() => setDialog(null)}>Cancelar</AdminSecondaryButton>
              <AdminPrimaryButton disabled={busy} onClick={() => void run(async () => {
                await adminJson(`/api/admin/manual-invoices/${invoice.id}/receiver`, {
                  method: "POST",
                  body: JSON.stringify({
                    reason,
                    receiver: {
                      doc_type: Number(receiverDoc.docType),
                      doc_number: receiverDoc.docType === "99" ? "0" : receiverDoc.docNumber,
                      name: receiverDoc.docType === "99" ? null : receiverDoc.name,
                      vat_condition: Number(receiverDoc.vatCondition),
                      email: receiverDoc.email,
                    },
                    include_address: invoice.include_address,
                    address: invoice.include_address ? {
                      street: invoice.address_street, number: invoice.address_number, floor: invoice.address_floor,
                      apartment: invoice.address_apartment, locality: invoice.address_locality,
                      province: invoice.address_province, postal_code: invoice.address_postal_code,
                    } : null,
                  }),
                })
                return "Receptor actualizado. Ya podés reintentar la emisión."
              })}>
                {busy && <LoaderCircle className="size-4 animate-spin" />}
                Guardar receptor
              </AdminPrimaryButton>
            </div>
          }
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <AdminFormField label="Documento">
              <AdminSelect title="Tipo de documento" value={receiverDoc.docType} onChange={(value) => setReceiverDoc((current) => ({ ...current, docType: value }))}>
                {RECEIVER_DOC_TYPES.map((type) => (
                  <option key={type} value={String(type)}>{type === RECEIVER_DOC_TYPE.anonymous ? "Consumidor final sin identificar" : receiverDocTypeLabel(type)}</option>
                ))}
              </AdminSelect>
            </AdminFormField>
            <AdminFormField label="Número"><AdminTextInput placeholder="" title="Número de documento" inputMode="numeric" maxLength={13} value={receiverDoc.docNumber} onChange={(value) => setReceiverDoc((current) => ({ ...current, docNumber: value }))} /></AdminFormField>
            <AdminFormField label="Nombre o razón social" className="sm:col-span-2"><AdminTextInput placeholder="" title="Nombre o razón social" maxLength={200} value={receiverDoc.name} onChange={(value) => setReceiverDoc((current) => ({ ...current, name: value }))} /></AdminFormField>
            <AdminFormField label="Condición frente al IVA">
              <AdminSelect title="Condición frente al IVA" value={receiverDoc.vatCondition} onChange={(value) => setReceiverDoc((current) => ({ ...current, vatCondition: value }))}>
                {Object.entries(CLASS_C_RECEIVER_VAT_CONDITIONS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </AdminSelect>
            </AdminFormField>
            <AdminFormField label="Email"><AdminTextInput placeholder="" title="Email" type="email" maxLength={254} value={receiverDoc.email} onChange={(value) => setReceiverDoc((current) => ({ ...current, email: value }))} /></AdminFormField>
            <AdminFormField label="Motivo de la corrección" className="sm:col-span-2"><AdminTextInput placeholder="" title="Motivo" maxLength={500} value={reason} onChange={setReason} /></AdminFormField>
          </div>
        </AdminModal>
      )}
    </>
  )
}

function ReasonDialog({
  title,
  eyebrow,
  description,
  confirmLabel,
  busy,
  reason,
  onReason,
  onClose,
  onConfirm,
}: {
  title: string
  eyebrow: string
  description: string
  confirmLabel: string
  busy: boolean
  reason: string
  onReason: (value: string) => void
  onClose: () => void
  onConfirm: () => void
}) {
  return (
    <AdminModal
      open
      compact
      title={title}
      eyebrow={eyebrow}
      description={description}
      onClose={() => !busy && onClose()}
      footer={
        <div className="flex justify-end gap-2">
          <AdminSecondaryButton disabled={busy} onClick={onClose}>Volver</AdminSecondaryButton>
          <AdminPrimaryButton disabled={busy || reason.trim().length < 5} onClick={onConfirm}>
            {busy && <LoaderCircle className="size-4 animate-spin" />}
            {confirmLabel}
          </AdminPrimaryButton>
        </div>
      }
    >
      <AdminFormField label="Motivo" help="Al menos 5 caracteres. Queda en la trazabilidad.">
        <AdminTextInput placeholder="" title="Motivo" maxLength={500} value={reason} onChange={onReason} />
      </AdminFormField>
    </AdminModal>
  )
}
