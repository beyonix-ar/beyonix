"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { AlertTriangle, CheckCircle2 } from "lucide-react"

import type { CancelledOrderReconciliationView } from "@/lib/admin/financial-incidents-server"
import { requestFinancialIncidentApi } from "@/lib/admin/financial-incidents-client"
import { notifyOrderNotificationsChanged } from "@/lib/admin/order-notifications"
import type { SupabasePedido } from "@/lib/supabase/types"
import { AdminSecondaryButton } from "../../components/admin-controls"
import {
  FinancialIncidentHistory,
  FinancialIncidentNoteModal,
  formatIncidentDateTime,
} from "../../components/financial-incident-controls"

function describeLastResult(value: string | null) {
  if (!value) return ""
  if (value.includes("outside_search_horizon")) return "el pedido es anterior a la ventana de búsqueda de Mercado Pago"
  if (value.includes("protected:payment_in_process")) return "Mercado Pago muestra un pago en curso"
  if (value.includes("incomplete")) return "la búsqueda en Mercado Pago no se completó"
  if (value.includes("error")) return "Mercado Pago no respondió"
  return ""
}

/**
 * Conciliación posterior de un pedido de Mercado Pago cancelado
 * (mercadopago_cancelled_order_reconciliation): si no pudo verificarse, Admin
 * revisa en Mercado Pago y deja constancia con motivo. No reactiva el pedido
 * ni reintegra: un pago aprobado detectado aparece en Incidentes de pago.
 */
export function CancelledOrderReconciliationPanel({ pedido }: { pedido: SupabasePedido }) {
  const eligible = pedido.payment_method_id === "mercadopago" && pedido.estado === "cancelado"
  const [reconciliation, setReconciliation] = useState<CancelledOrderReconciliationView | null>(null)
  const [loadError, setLoadError] = useState("")
  const [reviewing, setReviewing] = useState(false)
  const [note, setNote] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const inFlight = useRef(false)

  const load = useCallback(async () => {
    setLoadError("")
    try {
      const data = await requestFinancialIncidentApi<{ reconciliation: CancelledOrderReconciliationView | null }>(
        `/api/admin/orders/${pedido.id}/mercadopago-reconciliation`)
      setReconciliation(data.reconciliation)
    } catch (cause) {
      setLoadError(cause instanceof Error ? cause.message : "No se pudo cargar la conciliación con Mercado Pago.")
    }
  }, [pedido.id])

  useEffect(() => { if (eligible) void load() }, [eligible, load])

  if (!eligible) return null
  if (loadError) {
    return (
      <section className="admin-order-data-panel rounded-xl border p-3" aria-label="Conciliación con Mercado Pago">
        <p role="alert" className="text-sm font-bold text-[var(--admin-text)]">{loadError}</p>
      </section>
    )
  }
  if (!reconciliation || (!reconciliation.unverifiable_at && !reconciliation.events.length)) return null

  const pending = reconciliation.review_pending
  const unverifiable = Boolean(reconciliation.unverifiable_at)
  const reason = describeLastResult(reconciliation.last_result)

  const submit = async () => {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    setError("")
    try {
      const data = await requestFinancialIncidentApi<{ reconciliation: CancelledOrderReconciliationView | null }>(
        `/api/admin/orders/${pedido.id}/mercadopago-reconciliation`, { note: note.trim() })
      if (data.reconciliation) setReconciliation(data.reconciliation)
      else await load()
      notifyOrderNotificationsChanged()
      setReviewing(false)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "No se pudo registrar la revisión.")
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  return (
    <section className="admin-order-data-panel rounded-xl border p-3" aria-label="Conciliación con Mercado Pago">
      <h3 className="text-sm font-black text-[var(--admin-text)]">Conciliación con Mercado Pago</h3>
      <div className="mt-2 flex flex-col gap-2 rounded-lg border border-[var(--admin-border-soft)] p-2.5 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex min-w-0 items-start gap-2">
          {pending ? (
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-400" aria-hidden="true" />
          ) : (
            <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-400" aria-hidden="true" />
          )}
          <div className="min-w-0 space-y-0.5 text-sm">
            <p className="font-bold text-[var(--admin-text)]">
              {!unverifiable ? "Verificado contra Mercado Pago" : pending ? "Pedido cancelado no verificable" : "No verificable · revisado"}
            </p>
            {unverifiable && (
              <p className="text-xs text-[var(--admin-text-soft)]">
                Sin verificación desde el {formatIncidentDateTime(reconciliation.unverifiable_at)}{reason ? `: ${reason}` : ""}.
                {reconciliation.next_attempt_at
                  ? ` Próxima verificación automática: ${formatIncidentDateTime(reconciliation.next_attempt_at)}.`
                  : " Ya no se verifica automáticamente."}
                {` Intentos: ${reconciliation.attempts}.`}
              </p>
            )}
            {pending && (
              <p className="text-xs text-[var(--admin-text-soft)]">
                Buscá en Mercado Pago pagos aprobados de este pedido. Si encontrás uno, no lo cierres acá: queda en Incidentes de pago.
              </p>
            )}
            {reconciliation.reviewed_at && (
              <p className="text-xs text-[var(--admin-text-soft)]">
                Última revisión el {formatIncidentDateTime(reconciliation.reviewed_at)}{reconciliation.reviewed_by_email ? ` por ${reconciliation.reviewed_by_email}` : ""}: {reconciliation.review_note}
              </p>
            )}
            <FinancialIncidentHistory events={reconciliation.events} />
          </div>
        </div>
        {pending && (
          <AdminSecondaryButton size="sm" disabled={busy} onClick={() => { setNote(""); setError(""); setReviewing(true) }}>
            Registrar revisión
          </AdminSecondaryButton>
        )}
      </div>
      <FinancialIncidentNoteModal
        open={reviewing}
        title="Registrar revisión"
        description="Queda en la auditoría y el pedido deja de figurar como alerta. Si vuelve a quedar sin verificar, se pide una revisión nueva."
        note={note}
        onNoteChange={setNote}
        busy={busy}
        error={error}
        onClose={() => setReviewing(false)}
        onConfirm={() => void submit()}
      />
    </section>
  )
}
