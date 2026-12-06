"use client"

import { useCallback, useEffect, useState } from "react"
import { LoaderCircle } from "lucide-react"

import { supabase } from "@/lib/supabase/client"
import type { ConflictAction, ConflictEvaluation, ConflictEvidence } from "@/lib/arca/invoice-conflict-resolution"
import {
  AdminFormField,
  AdminInfoBlock,
  AdminModal,
  AdminPrimaryButton,
  AdminSecondaryButton,
  AdminTextInput,
} from "../../components/admin-controls"

interface ConflictState {
  requestedNumber: number | null
  evidence: ConflictEvidence
  evaluation: ConflictEvaluation
}

async function authorizedFetch(path: string, init: RequestInit = {}) {
  const {
    data: { session },
  } = await supabase.auth.getSession()
  if (!session?.access_token) throw new Error("La sesión administrativa venció.")
  const headers = new Headers(init.headers)
  headers.set("Authorization", `Bearer ${session.access_token}`)
  return fetch(path, { ...init, headers, signal: AbortSignal.timeout(45_000) })
}

const formatArcaDate = (value: string | null) =>
  value && /^\d{8}$/.test(value) ? `${value.slice(6, 8)}/${value.slice(4, 6)}/${value.slice(0, 4)}` : "—"

/**
 * Conflicto de conciliación: el servidor consulta ARCA en el momento y sólo
 * habilita la acción que esa evidencia permite. Al confirmar, vuelve a
 * consultar ARCA (nunca usa la evidencia de esta pantalla).
 */
export function InvoiceConflictDialog({
  orderId,
  orderLabel,
  onClose,
  onResolved,
}: {
  orderId: number
  orderLabel: string
  onClose: () => void
  onResolved: (action: ConflictAction) => void
}) {
  const [state, setState] = useState<ConflictState | null>(null)
  const [loadError, setLoadError] = useState("")
  const [reason, setReason] = useState("")
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")

  const load = useCallback(async () => {
    setLoadError("")
    try {
      const response = await authorizedFetch(`/api/admin/orders/${orderId}/invoice-conflict`)
      const data = (await response.json().catch(() => ({}))) as Partial<ConflictState> & { error?: string }
      if (!response.ok || !data.evaluation || !data.evidence) {
        throw new Error(data.error || "No se pudo consultar ARCA.")
      }
      setState({ requestedNumber: data.requestedNumber ?? null, evidence: data.evidence, evaluation: data.evaluation })
    } catch (loadFailure) {
      setLoadError(loadFailure instanceof Error ? loadFailure.message : "No se pudo consultar ARCA.")
    }
  }, [orderId])

  useEffect(() => {
    void load()
  }, [load])

  const resolve = async (action: ConflictAction) => {
    if (!state?.requestedNumber || saving) return
    setSaving(true)
    setError("")
    try {
      const response = await authorizedFetch(`/api/admin/orders/${orderId}/invoice-conflict`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, reason, expectedNumber: state.requestedNumber }),
      })
      const data = (await response.json().catch(() => ({}))) as { error?: string }
      if (!response.ok) throw new Error(data.error || "No se pudo resolver el conflicto.")
      onResolved(action)
    } catch (resolveFailure) {
      setError(resolveFailure instanceof Error ? resolveFailure.message : "No se pudo resolver el conflicto.")
      void load()
    } finally {
      setSaving(false)
    }
  }

  const evidence = state?.evidence
  const evaluation = state?.evaluation
  const reasonReady = reason.trim().length >= 10

  return (
    <AdminModal
      open
      compact
      title="Resolver conflicto con ARCA"
      eyebrow={orderLabel}
      description="BEYONIX no adopta comprobantes ajenos ni pide otro CAE sin evidencia de ARCA. Ante la duda, el bloqueo se conserva."
      onClose={onClose}
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          <AdminSecondaryButton onClick={onClose} disabled={saving}>Cerrar</AdminSecondaryButton>
          {evaluation?.canRelease && (
            <AdminPrimaryButton onClick={() => void resolve("release")} disabled={saving || !reasonReady}>
              {saving && <LoaderCircle className="size-4 animate-spin" />}
              Liberar número y pedir uno nuevo
            </AdminPrimaryButton>
          )}
          {evaluation?.canAdopt && (
            <AdminPrimaryButton onClick={() => void resolve("adopt")} disabled={saving || !reasonReady}>
              {saving && <LoaderCircle className="size-4 animate-spin" />}
              Adoptar CAE de ARCA
            </AdminPrimaryButton>
          )}
        </div>
      }
    >
      {loadError ? (
        <div role="alert" className="text-sm text-red-200">
          <p>{loadError}</p>
          <AdminSecondaryButton className="mt-3" size="sm" onClick={() => void load()}>Volver a consultar</AdminSecondaryButton>
        </div>
      ) : !evidence || !evaluation ? (
        <p className="flex items-center gap-2 text-sm text-white/70">
          <LoaderCircle className="size-4 animate-spin" />
          Consultando ARCA…
        </p>
      ) : (
        <div className="space-y-3 text-sm text-white/78">
          <AdminInfoBlock tone={evaluation.canAdopt || evaluation.canRelease ? "warning" : "danger"}>
            {evaluation.summary}
          </AdminInfoBlock>
          <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
            <dt className="text-white/50">Número reservado</dt>
            <dd>{state?.requestedNumber ?? "—"}</dd>
            <dt className="text-white/50">Último autorizado en ARCA</dt>
            <dd>{evidence.lastAuthorized}</dd>
            <dt className="text-white/50">En ARCA</dt>
            <dd>{evidence.found ? `CAE ${evidence.cae ?? "—"} · ${formatArcaDate(evidence.date)} · $ ${evidence.total ?? "—"}` : "Sin comprobante"}</dd>
            <dt className="text-white/50">Receptor en ARCA</dt>
            <dd>{evidence.docType != null ? `${evidence.docType} / ${evidence.docNumber}` : "No informado"}</dd>
          </dl>
          {evaluation.findings.length > 0 && (
            <p className="text-xs text-white/60">Diferencias: {evaluation.findings.join(", ")}.</p>
          )}
          {(evaluation.canAdopt || evaluation.canRelease) && (
            <AdminFormField label="Motivo y verificación en ARCA (obligatorio)">
              <AdminTextInput
                title="Motivo"
                placeholder="Qué cotejaste en Mis Comprobantes de ARCA"
                name="bx_invoice_conflict_reason"
                autoComplete="off"
                value={reason}
                onChange={setReason}
              />
            </AdminFormField>
          )}
          {error && <p role="alert" className="text-sm text-red-200">{error}</p>}
        </div>
      )}
    </AdminModal>
  )
}
