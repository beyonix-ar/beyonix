"use client"

import { useCallback, useRef, useState, type ReactNode } from "react"

import { AdminButton, AdminModal } from "@/app/admin/components/admin-controls"

export interface ConfirmRequest {
  title: string
  description: string
  /** Acción concreta: "Publicar tarifario", no "Aceptar". */
  confirmLabel: string
  busyLabel?: string
  tone?: "primary" | "destructive"
  details?: ReactNode
  /** Si falla, el diálogo queda abierto con el error y se puede reintentar. */
  action: () => void | Promise<void>
}

/**
 * Reemplazo de window.confirm con el diálogo de Admin. Bloquea el doble clic
 * de forma síncrona y no se cierra mientras la acción está en curso.
 */
export function useConfirmDialog(): [ReactNode, (request: ConfirmRequest) => void] {
  const [request, setRequest] = useState<ConfirmRequest | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const running = useRef(false)

  const ask = useCallback((next: ConfirmRequest) => { setError(""); setRequest(next) }, [])
  const close = () => { if (!running.current) setRequest(null) }
  const confirm = async () => {
    if (!request || running.current) return
    running.current = true
    setBusy(true)
    setError("")
    try {
      await request.action()
      setRequest(null)
    } catch (cause) {
      setError(cause instanceof Error && cause.message ? cause.message : "No se pudo completar. Probá de nuevo.")
    } finally {
      running.current = false
      setBusy(false)
    }
  }

  const dialog = (
    <AdminModal
      open={request !== null}
      compact
      title={request?.title ?? ""}
      description={request?.description}
      onClose={close}
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          <AdminButton variant="ghost" disabled={busy} onClick={close}>Cancelar</AdminButton>
          <AdminButton variant={request?.tone ?? "primary"} disabled={busy} aria-busy={busy} onClick={() => void confirm()}>{busy ? request?.busyLabel ?? "Procesando…" : request?.confirmLabel}</AdminButton>
        </div>
      }
    >
      {request?.details}
      {error ? <p role="alert" className="text-sm font-bold text-red-300">{error}</p> : null}
    </AdminModal>
  )
  return [dialog, ask]
}
