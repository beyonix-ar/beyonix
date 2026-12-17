"use client"

import { useCallback, useEffect, useState } from "react"
import { CircleCheck, LoaderCircle, Mail, RefreshCw } from "lucide-react"

import { supabase } from "@/lib/supabase/client"
import {
  AdminBadge,
  AdminFormField,
  AdminModal,
  AdminPrimaryButton,
  AdminSecondaryButton,
  AdminTextInput,
  adminSurfaceLevel,
} from "../../components/admin-controls"

interface VoucherEmailRow {
  id: string
  /** null en comprobantes de facturación manual (venta externa). */
  order_id: number | null
  voucher_kind: "invoice" | "credit_note" | "manual_invoice" | "manual_credit_note"
  recipient: string | null
  status: "pending" | "sending" | "failed" | "skipped" | "review"
  attempts: number
  next_attempt_at: string | null
  last_error: string | null
  review_reason?: string | null
}

type EmailAction = "retry" | "resolve_sent"

function emailRowReference(row: Pick<VoucherEmailRow, "order_id">) {
  return row.order_id == null ? "Venta externa" : `BX-${1000 + row.order_id}`
}

const STATUS: Readonly<Record<VoucherEmailRow["status"], { label: string; tone: "info" | "warning" | "danger" }>> = {
  pending: { label: "En cola", tone: "info" },
  sending: { label: "Enviando", tone: "info" },
  failed: { label: "Falló", tone: "danger" },
  skipped: { label: "Sin enviar", tone: "warning" },
  review: { label: "Revisar envío", tone: "danger" },
}

async function authorizedFetch(path: string, init: RequestInit = {}) {
  const {
    data: { session },
  } = await supabase.auth.getSession()
  if (!session?.access_token) throw new Error("La sesión administrativa venció.")
  const headers = new Headers(init.headers)
  headers.set("Authorization", `Bearer ${session.access_token}`)
  return fetch(path, { ...init, headers, signal: AbortSignal.timeout(20_000) })
}

/**
 * Envíos por correo de comprobantes autorizados que no salieron (o siguen en
 * cola). Reintentar sólo reencola el correo: nunca vuelve a emitir.
 */
export function VoucherEmailPanel() {
  const [rows, setRows] = useState<VoucherEmailRow[]>([])
  const [loadError, setLoadError] = useState("")
  const [retrying, setRetrying] = useState<{ row: VoucherEmailRow; action: EmailAction } | null>(null)
  const [recipient, setRecipient] = useState("")
  const [reason, setReason] = useState("")
  const [saving, setSaving] = useState(false)
  const [retryError, setRetryError] = useState("")

  const load = useCallback(async () => {
    try {
      const response = await authorizedFetch("/api/admin/facturacion/emails")
      const data = (await response.json().catch(() => ({}))) as { emails?: VoucherEmailRow[]; error?: string }
      if (!response.ok) throw new Error(data.error || "No se pudieron cargar los envíos de comprobantes.")
      setRows(data.emails ?? [])
      setLoadError("")
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : "No se pudieron cargar los envíos de comprobantes.")
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const open = (row: VoucherEmailRow, action: EmailAction) => {
    setRetrying({ row, action })
    setRecipient(row.recipient ?? "")
    setReason("")
    setRetryError("")
  }

  const retry = async () => {
    if (!retrying || saving) return
    const { row, action } = retrying
    setSaving(true)
    setRetryError("")
    try {
      const response = await authorizedFetch(`/api/admin/facturacion/emails/${row.id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action,
          // Sólo se informa el email si Admin lo cambió.
          recipient: action === "retry" && recipient.trim() && recipient.trim() !== row.recipient ? recipient.trim() : null,
          reason: reason.trim() || null,
        }),
      })
      const data = (await response.json().catch(() => ({}))) as { error?: string }
      if (!response.ok) throw new Error(data.error || "No se pudo reintentar el envío.")
      setRetrying(null)
      await load()
    } catch (error) {
      setRetryError(error instanceof Error ? error.message : "No se pudo reintentar el envío.")
    } finally {
      setSaving(false)
    }
  }

  if (!loadError && rows.length === 0) return null

  return (
    <section data-arca-voucher-emails className={`${adminSurfaceLevel.section} rounded-2xl border border-white/10 bg-white/3 p-3 sm:p-4`}>
      <h2 className="mb-3 flex items-center gap-2 px-1 text-sm font-black text-white">
        <Mail className="size-4" />
        Envío de comprobantes por correo
      </h2>
      {loadError ? (
        <div role="alert" className="p-4 text-center text-sm">
          <p>{loadError}</p>
          <AdminSecondaryButton className="mt-3" size="sm" onClick={() => void load()}>Reintentar carga</AdminSecondaryButton>
        </div>
      ) : (
        <div className="divide-y divide-white/8">
          {rows.map((row) => (
            <div key={row.id} className="flex flex-wrap items-center gap-3 px-1 py-2.5 text-sm text-white/78">
              <span className="font-black text-white">{emailRowReference(row)}</span>
              <span>{row.voucher_kind === "credit_note" || row.voucher_kind === "manual_credit_note" ? "Nota de crédito" : "Factura"}</span>
              <AdminBadge tone={STATUS[row.status].tone}>{STATUS[row.status].label}</AdminBadge>
              <span className="min-w-0 flex-1 truncate text-xs text-white/50">
                {row.recipient ?? "Sin email"}{row.last_error ? ` · ${row.last_error}` : ""}
              </span>
              {row.status === "review" && (
                <AdminSecondaryButton size="sm" onClick={() => open(row, "resolve_sent")}>
                  <CircleCheck className="size-4" />
                  Marcar como enviado
                </AdminSecondaryButton>
              )}
              {(row.status === "failed" || row.status === "skipped" || row.status === "review") && (
                <AdminSecondaryButton size="sm" onClick={() => open(row, "retry")}>
                  <RefreshCw className="size-4" />
                  {row.status === "review" ? "Reenviar" : "Reintentar envío"}
                </AdminSecondaryButton>
              )}
            </div>
          ))}
        </div>
      )}

      {retrying && (
        <AdminModal
          open
          compact
          title={retrying.action === "resolve_sent" ? "Marcar como enviado" : "Reintentar envío"}
          eyebrow={emailRowReference(retrying.row)}
          description={
            retrying.action === "resolve_sent"
              ? "Confirmá sólo si verificaste que el correo llegó (panel del proveedor o el cliente). No se envía nada."
              : retrying.row.status === "review"
                ? "No se pudo confirmar el envío anterior: el cliente podría recibir el comprobante dos veces. No se emite un comprobante nuevo."
                : "Se vuelve a enviar el mismo comprobante autorizado. No se emite un comprobante nuevo."
          }
          onClose={() => setRetrying(null)}
          footer={
            <div className="flex flex-wrap justify-end gap-2">
              <AdminSecondaryButton onClick={() => setRetrying(null)} disabled={saving}>Cancelar</AdminSecondaryButton>
              <AdminPrimaryButton onClick={() => void retry()} disabled={saving}>
                {saving && <LoaderCircle className="size-4 animate-spin" />}
                {retrying.action === "resolve_sent" ? "Marcar como enviado" : "Reintentar envío"}
              </AdminPrimaryButton>
            </div>
          }
        >
          {retrying.action === "retry" && (
            <AdminFormField label="Email del comprador">
              <AdminTextInput title="Email del comprador" placeholder="cliente@ejemplo.com" type="email" name="bx_voucher_email" autoComplete="off" value={recipient} onChange={setRecipient} />
            </AdminFormField>
          )}
          {retrying.row.status === "review" && (
            <AdminFormField label="Motivo (obligatorio)">
              <AdminTextInput title="Motivo" placeholder="Cómo lo verificaste o por qué se reenvía" name="bx_voucher_email_reason" autoComplete="off" value={reason} onChange={setReason} />
            </AdminFormField>
          )}
          {retryError && <p role="alert" className="mt-3 text-sm text-red-200">{retryError}</p>}
        </AdminModal>
      )}
    </section>
  )
}
