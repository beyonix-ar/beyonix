"use client"

import type { ReactNode } from "react"
import { RefreshCw } from "lucide-react"

import {
  FINANCIAL_INCIDENT_NOTE_MAX,
  FINANCIAL_INCIDENT_NOTE_MIN,
  FINANCIAL_RESOLUTION_LABELS,
  isFinancialResolutionMethod,
} from "@/lib/admin/financial-incidents"
import type { FinancialIncidentEvent } from "@/lib/admin/financial-incidents-server"
import { AdminButton, AdminModal, AdminSecondaryButton, AdminTextarea } from "./admin-controls"

export function formatIncidentDateTime(value?: string | null) {
  if (!value) return ""
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ""
  return new Intl.DateTimeFormat("es-AR", {
    dateStyle: "short",
    timeStyle: "short",
    timeZone: "America/Argentina/Buenos_Aires",
  }).format(date)
}

function describeEvidence(evidence: Record<string, unknown>) {
  if (typeof evidence.movementId === "string") return `Movimiento de saldo ${evidence.movementId}`
  if (typeof evidence.annulledMovementId === "string") {
    return `Crédito anulado ${evidence.annulledMovementId} (anulación ${String(evidence.annulmentMovementId ?? "")})`
  }
  if (evidence.source === "mercadopago_api") {
    return `Mercado Pago: pago ${String(evidence.paymentId ?? "")} ${String(evidence.status ?? "")}, verificado el ${formatIncidentDateTime(String(evidence.verifiedAt ?? ""))}`
  }
  return ""
}

/** Historial inmutable de revisiones y resoluciones (financial_incident_events). */
export function FinancialIncidentHistory({ events }: { events: FinancialIncidentEvent[] }) {
  if (!events.length) return null
  return (
    <details className="mt-1.5 text-xs text-[var(--admin-text-soft)]">
      <summary className="cursor-pointer font-bold text-[var(--admin-text)]">Historial ({events.length})</summary>
      <ul className="mt-1 space-y-1">
        {events.map((event) => {
          const evidence = describeEvidence(event.evidence)
          const outcome = isFinancialResolutionMethod(event.outcome) ? FINANCIAL_RESOLUTION_LABELS[event.outcome] : ""
          return (
            <li key={event.id}>
              {formatIncidentDateTime(event.created_at)} · {event.action === "resolved"
                ? `Resuelta (${outcome})`
                : event.action === "reopened" ? `Reabierta (se anuló la evidencia${outcome ? `: ${outcome}` : ""})` : "Revisada"}
              {event.actor_email ? ` por ${event.actor_email}` : ""}: {event.note}
              {evidence ? ` · ${evidence}` : ""}
            </li>
          )
        })}
      </ul>
    </details>
  )
}

/** Modal con motivo obligatorio (revisión o resolución). */
export function FinancialIncidentNoteModal({
  open,
  title,
  description,
  note,
  onNoteChange,
  busy,
  error,
  confirmLabel = "Confirmar",
  canConfirm = true,
  onClose,
  onConfirm,
  children,
}: {
  open: boolean
  title: string
  description: string
  note: string
  onNoteChange: (value: string) => void
  busy: boolean
  error: string
  confirmLabel?: string
  canConfirm?: boolean
  onClose: () => void
  onConfirm: () => void
  children?: ReactNode
}) {
  const noteValid = note.trim().length >= FINANCIAL_INCIDENT_NOTE_MIN
  return (
    <AdminModal
      open={open}
      title={title}
      eyebrow="Incidencia financiera"
      description={description}
      compact
      onClose={() => { if (!busy) onClose() }}
      footer={
        <div className="flex justify-end gap-2">
          <AdminSecondaryButton onClick={onClose} disabled={busy}>Cancelar</AdminSecondaryButton>
          <AdminButton variant="primary" onClick={onConfirm} disabled={busy || !noteValid || !canConfirm}
            icon={busy ? <RefreshCw className="size-4 animate-spin" /> : undefined}>
            {confirmLabel}
          </AdminButton>
        </div>
      }
    >
      <div className="space-y-3">
        {children}
        <AdminTextarea
          title="Motivo"
          ariaLabel="Motivo"
          value={note}
          onChange={onNoteChange}
          maxLength={FINANCIAL_INCIDENT_NOTE_MAX}
          placeholder="Qué revisaste y qué encontraste (ej.: consulté el pago en Mercado Pago y figura reintegrado el 03/12)."
        />
        <p className="text-xs text-[var(--admin-text-soft)]">Obligatorio, al menos {FINANCIAL_INCIDENT_NOTE_MIN} caracteres. Queda en la auditoría con tu usuario y la fecha.</p>
        {error && <p role="alert" className="text-sm font-bold text-[var(--admin-text)]">{error}</p>}
      </div>
    </AdminModal>
  )
}
