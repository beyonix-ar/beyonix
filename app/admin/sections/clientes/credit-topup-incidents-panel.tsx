"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { AlertTriangle, CheckCircle2, Eye, RefreshCw } from "lucide-react"

import {
  CREDIT_TOPUP_INCIDENT_LABELS,
  FINANCIAL_INCIDENT_STATUS_LABELS,
  FINANCIAL_RESOLUTION_HINTS,
  FINANCIAL_RESOLUTION_LABELS,
  FINANCIAL_RESOLUTION_METHODS,
  getCreditTopupIncidentStatus,
  isFinancialObligation,
  isFinancialResolutionMethod,
  type FinancialResolutionMethod,
} from "@/lib/admin/financial-incidents"
import type { CreditTopupIncidentView } from "@/lib/admin/financial-incidents-server"
import { requestFinancialIncidentApi } from "@/lib/admin/financial-incidents-client"
import { notifyOrderNotificationsChanged } from "@/lib/admin/order-notifications"
import { formatPrice } from "../productos/helpers"
import { AdminSecondaryButton, AdminSelect } from "../../components/admin-controls"
import {
  FinancialIncidentHistory,
  FinancialIncidentNoteModal,
  formatIncidentDateTime,
} from "../../components/financial-incident-controls"

const TOPUP_STATUS_LABELS: Record<string, string> = {
  pendiente_pago: "Pendiente de pago",
  en_revision: "En revisión",
  acreditado: "Acreditada",
  rechazado: "Rechazada",
  cancelado: "Cancelada",
}

function money(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? formatPrice(value) : null
}

type Action = { incident: CreditTopupIncidentView; kind: "review" | "resolve" }

/**
 * Incidencias de cargas de saldo de Mercado Pago (Admin y Super Admin): datos
 * para investigar, revisión con motivo y resolución con evidencia verificable.
 * Nunca acredita ni reintegra: eso se hace por los caminos existentes y acá
 * sólo se registra la evidencia.
 */
export function CreditTopupIncidentsPanel() {
  const [incidents, setIncidents] = useState<CreditTopupIncidentView[]>([])
  const [includeClosed, setIncludeClosed] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState("")
  const [action, setAction] = useState<Action | null>(null)
  const [note, setNote] = useState("")
  const [method, setMethod] = useState<FinancialResolutionMethod>("refunded_in_mercadopago")
  const [movementId, setMovementId] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const inFlight = useRef(false)

  const load = useCallback(async (closed: boolean) => {
    setLoading(true)
    setLoadError("")
    try {
      const data = await requestFinancialIncidentApi<{ incidents: CreditTopupIncidentView[] }>(
        `/api/admin/financial-incidents/credit-topups${closed ? "?include=closed" : ""}`)
      setIncidents(data.incidents)
    } catch (cause) {
      setLoadError(cause instanceof Error ? cause.message : "No se pudieron cargar las incidencias.")
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { void load(includeClosed) }, [load, includeClosed])

  useEffect(() => {
    const target = window.location.hash.slice(1)
    if (!target.startsWith("topup-incident-") || loading) return
    const row = document.getElementById(target)
    row?.scrollIntoView({ block: "center" })
    row?.focus({ preventScroll: true })
  }, [loading])

  const open = (incident: CreditTopupIncidentView, kind: Action["kind"]) => {
    setNote("")
    setMovementId("")
    setMethod("refunded_in_mercadopago")
    setError("")
    setAction({ incident, kind })
  }

  const submit = async () => {
    if (!action || inFlight.current) return
    inFlight.current = true
    setBusy(true)
    setError("")
    try {
      await requestFinancialIncidentApi(`/api/admin/financial-incidents/credit-topups/${action.incident.id}`, action.kind === "review"
        ? { action: "review", note: note.trim() }
        : { action: "resolve", note: note.trim(), method, movementId: method === "credited_manually" ? movementId.trim() : null })
      setAction(null)
      notifyOrderNotificationsChanged()
      await load(includeClosed)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "No se pudo registrar la acción.")
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  return (
    <section id="financial-incidents" className="rounded-xl border border-[var(--admin-border)] bg-[var(--admin-surface)] p-3" aria-label="Incidencias de cargas de saldo">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-black text-[var(--admin-text)]">Incidencias de cargas de saldo · Mercado Pago</h3>
          <p className="text-xs text-[var(--admin-text-soft)]">
            Revisar deja constancia; una obligación (pago cobrado sin acreditar) sólo se cierra con evidencia.
          </p>
        </div>
        <div className="flex gap-2">
          <AdminSecondaryButton size="sm" disabled={loading} onClick={() => setIncludeClosed((value) => !value)} icon={<Eye className="size-4" />}>
            {includeClosed ? "Sólo abiertas" : "Ver también cerradas"}
          </AdminSecondaryButton>
          <AdminSecondaryButton size="sm" disabled={loading} onClick={() => void load(includeClosed)} icon={<RefreshCw className={`size-4 ${loading ? "animate-spin" : ""}`} />}>
            Actualizar
          </AdminSecondaryButton>
        </div>
      </div>

      {loadError && <p role="alert" className="mt-2 text-sm font-bold text-[var(--admin-text)]">{loadError}</p>}
      {!loadError && !loading && !incidents.length && (
        <p className="mt-2 text-sm text-[var(--admin-text-soft)]">No hay incidencias {includeClosed ? "registradas" : "abiertas"}.</p>
      )}

      <ul className="mt-2 space-y-2">
        {incidents.map((incident) => {
          const status = getCreditTopupIncidentStatus(incident)
          const closed = Boolean(incident.resolved_at)
          const obligation = isFinancialObligation(incident.reason)
          const reported = money(incident.detail.amount)
          const code = typeof incident.detail.code === "string" ? incident.detail.code : null
          const customer = incident.customer
          const topup = incident.topup
          return (
            <li key={incident.id} id={`topup-incident-${incident.id}`} tabIndex={-1}
              className="flex flex-col gap-2 rounded-lg border border-[var(--admin-border-soft)] p-2.5 sm:flex-row sm:items-start sm:justify-between">
              <div className="flex min-w-0 items-start gap-2">
                {closed || status === "reviewed" ? (
                  <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-400" aria-hidden="true" />
                ) : (
                  <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-400" aria-hidden="true" />
                )}
                <div className="min-w-0 space-y-0.5 text-sm">
                  <p className="font-bold text-[var(--admin-text)]">
                    {CREDIT_TOPUP_INCIDENT_LABELS[incident.reason]}
                    <span className="ml-2 text-xs font-bold text-[var(--admin-text-soft)]">{FINANCIAL_INCIDENT_STATUS_LABELS[status]}</span>
                  </p>
                  <p className="text-xs text-[var(--admin-text-soft)]">
                    Cliente: {customer?.nombre || customer?.username || "Sin nombre"} · {customer?.email || "Sin email"}{customer?.dni ? ` · DNI ${customer.dni}` : ""}
                  </p>
                  {topup && (
                    <p className="text-xs text-[var(--admin-text-soft)]">
                      Carga {topup.id.slice(0, 8)}: {money(topup.amount) ?? "sin importe"}{money(topup.gross_amount) && topup.gross_amount !== topup.amount ? ` (cobrado ${money(topup.gross_amount)})` : ""}
                      {` · ${TOPUP_STATUS_LABELS[topup.status] ?? topup.status} · creada el ${formatIncidentDateTime(topup.created_at)}`}
                      {topup.mercadopago_payment_id ? ` · acreditada con el pago ${topup.mercadopago_payment_id}` : ""}
                    </p>
                  )}
                  {incident.payment_id && (
                    <p className="text-xs text-[var(--admin-text-soft)]">
                      Pago Mercado Pago {incident.payment_id}{incident.payment_status ? ` (${incident.payment_status})` : ""}
                      {reported ? ` · importe informado ${reported}` : ""}{typeof incident.detail.currency === "string" ? ` ${incident.detail.currency}` : ""}
                      {code ? ` · motivo ${code}` : ""}
                    </p>
                  )}
                  <p className="text-xs text-[var(--admin-text-soft)]">
                    Detectada el {formatIncidentDateTime(incident.detected_at)}
                    {incident.occurrences > 1 ? ` · vista ${incident.occurrences} veces (última ${formatIncidentDateTime(incident.last_seen_at)})` : ""}
                  </p>
                  {incident.reviewed_at && (
                    <p className="text-xs text-[var(--admin-text-soft)]">
                      Revisada el {formatIncidentDateTime(incident.reviewed_at)}{incident.reviewed_by_email ? ` por ${incident.reviewed_by_email}` : ""}: {incident.review_note}
                    </p>
                  )}
                  {incident.resolved_at && (
                    <p className="text-xs text-[var(--admin-text-soft)]">
                      {isFinancialResolutionMethod(incident.resolution) ? FINANCIAL_RESOLUTION_LABELS[incident.resolution] : FINANCIAL_INCIDENT_STATUS_LABELS[status]}
                      {` el ${formatIncidentDateTime(incident.resolved_at)}`}{incident.resolved_by_email ? ` por ${incident.resolved_by_email}` : ""}
                      {incident.resolution_note ? `: ${incident.resolution_note}` : ""}
                    </p>
                  )}
                  <FinancialIncidentHistory events={incident.events} />
                </div>
              </div>
              {!closed && (
                <div className="flex shrink-0 flex-wrap gap-2">
                  {!incident.reviewed_at && (
                    <AdminSecondaryButton size="sm" disabled={busy} onClick={() => open(incident, "review")}>Registrar revisión</AdminSecondaryButton>
                  )}
                  {obligation && (
                    <AdminSecondaryButton size="sm" disabled={busy} onClick={() => open(incident, "resolve")}>Resolver con evidencia</AdminSecondaryButton>
                  )}
                </div>
              )}
            </li>
          )
        })}
      </ul>

      <FinancialIncidentNoteModal
        open={Boolean(action)}
        title={action?.kind === "resolve" ? "Resolver obligación con evidencia" : "Registrar revisión"}
        description={action?.kind === "resolve"
          ? "Sólo registra cómo se resolvió: no acredita ni reintegra dinero. BEYONIX verifica la evidencia antes de cerrar."
          : action && isFinancialObligation(action.incident.reason)
            ? "La revisión queda en la auditoría, pero la obligación sigue abierta hasta resolverse con evidencia."
            : "La revisión queda en la auditoría y la incidencia deja de figurar como alerta."}
        note={note}
        onNoteChange={setNote}
        busy={busy}
        error={error}
        canConfirm={action?.kind !== "resolve" || method !== "credited_manually" || movementId.trim().length > 0}
        onClose={() => setAction(null)}
        onConfirm={() => void submit()}
      >
        {action?.kind === "resolve" && (
          <>
            <AdminSelect title="Cómo se resolvió" value={method} onChange={(value) => { if (isFinancialResolutionMethod(value)) setMethod(value) }}>
              {FINANCIAL_RESOLUTION_METHODS.map((item) => <option key={item} value={item}>{FINANCIAL_RESOLUTION_LABELS[item]}</option>)}
            </AdminSelect>
            <p className="text-xs text-[var(--admin-text-soft)]">{FINANCIAL_RESOLUTION_HINTS[method]}</p>
            {method === "credited_manually" && (action.incident.evidence_movements.length ? (
              <AdminSelect title="Movimiento de saldo" value={movementId} onChange={setMovementId}>
                <option value="">Elegí el crédito manual</option>
                {action.incident.evidence_movements.map((movement) => (
                  <option key={movement.id} value={movement.id}>
                    {`${formatPrice(movement.amount)} · ${formatIncidentDateTime(movement.created_at)} · ${movement.description}`}
                  </option>
                ))}
              </AdminSelect>
            ) : (
              <p role="status" className="text-xs font-bold text-[var(--admin-text)]">
                Este cliente no tiene un crédito manual posterior a la carga que cubra el importe cobrado. Acreditalo primero desde su ficha de saldo.
              </p>
            ))}
          </>
        )}
      </FinancialIncidentNoteModal>
    </section>
  )
}
