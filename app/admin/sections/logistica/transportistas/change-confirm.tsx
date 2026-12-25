"use client"

import { useCallback, type ReactNode } from "react"

import { useConfirmDialog } from "@/app/admin/components/confirm-dialog"

export interface Change { label: string; before: string; after: string }

export interface ChangeRequest {
  title: string
  changes: readonly Change[]
  consequence: string
  /** true: la tienda lo usa apenas se confirma. false: se guarda, pero falta habilitarlo en el servidor. */
  live: boolean
  /** Cuando "de inmediato" o "falta habilitarlo" no alcanzan para decir a quién afecta. */
  effect?: string
  confirmLabel: string
  tone?: "primary" | "destructive"
  /** El error que lance queda en el diálogo, que sigue abierto para reintentar. */
  action: () => Promise<void>
}

/** Resumen previo a un cambio comercial: qué valor cambia, qué provoca y a quién afecta. */
export function useChangeConfirm(): [ReactNode, (request: ChangeRequest) => void] {
  const [dialog, ask] = useConfirmDialog()
  const confirm = useCallback(({ title, changes, consequence, live, effect, confirmLabel, tone, action }: ChangeRequest) => ask({
    title, description: consequence, confirmLabel, busyLabel: "Guardando…", tone, action,
    details: (
      <div className="space-y-3 text-sm" data-change-summary>
        <ul className="custom-scrollbar max-h-64 space-y-2 overflow-y-auto">
          {changes.map((change) => (
            <li key={change.label}>
              <span className="block font-bold text-white">{change.label}</span>
              <span className="text-white/75">Antes: {change.before} · Ahora: <strong className="text-white">{change.after}</strong></span>
            </li>
          ))}
        </ul>
        <p className="font-semibold text-white/85" data-change-effect={live ? "live" : "pending"}>
          {effect ?? (live ? "Afecta a los clientes de inmediato." : "No afecta a los clientes todavía: requiere habilitación técnica en el servidor.")}
        </p>
      </div>
    ),
  }), [ask])
  return [dialog, confirm]
}
