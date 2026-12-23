"use client"

import type { ReactNode } from "react"
import { Save, Undo2 } from "lucide-react"

import { adminControlClassName, AdminButton, AdminInfoBlock } from "@/app/admin/components/admin-controls"
import type { AdminDocument } from "@/lib/shipping/multicarrier/admin-types"
import { cn } from "@/lib/utils"

export function Switch({ label, description, checked, disabled = false, onChange }: { label: string; description?: ReactNode; checked: boolean; disabled?: boolean; onChange: (checked: boolean) => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn("admin-toggle flex w-full cursor-pointer items-center justify-between gap-4 rounded-xl border px-3 py-2.5 text-left disabled:cursor-not-allowed disabled:opacity-50", checked && "admin-toggle-on")}
    >
      <span className="min-w-0">
        <span className="block text-sm font-bold text-white">{label}</span>
        {description ? <span className="mt-0.5 block text-xs leading-4 text-white/60">{description}</span> : null}
      </span>
      <span aria-hidden="true" className="admin-toggle-track relative h-6 w-11 shrink-0 rounded-full border transition">
        <span className={cn("admin-toggle-knob absolute top-0.5 size-4.5 rounded-full transition", checked ? "left-5.5" : "left-0.5")} />
      </span>
    </button>
  )
}

export function Field({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <label className={cn("block min-w-0", className)}>
      <span className="mb-1 block text-xs font-bold text-white/60">{label}</span>
      {children}
    </label>
  )
}

export function Input({ className, ...props }: React.InputHTMLAttributes<HTMLInputElement>) {
  return <input {...props} className={cn(adminControlClassName, "h-9 px-3", className)} />
}

/** Un documento editable: borrador, versión guardada y su resultado. */
export interface Editor<T> {
  saved: AdminDocument<T>
  draft: T
  dirty: boolean
  saving: boolean
  feedback: { tone: "success" | "danger"; text: string } | null
  change: (next: T) => void
  discard: () => void
  save: () => Promise<void>
}

export function SaveBar<T>({ editor, note, error }: { editor: Editor<T>; note?: string; error?: string | null }) {
  const locked = editor.saved.rowVersion === null
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-white/65">{editor.dirty ? <span className="font-bold text-amber-200">Cambios sin guardar.</span> : "Todo guardado."} {note}</p>
        <div className="flex gap-2">
          <AdminButton size="sm" variant="ghost" icon={<Undo2 className="size-3.5" />} disabled={!editor.dirty || editor.saving} onClick={editor.discard}>Descartar</AdminButton>
          <AdminButton size="sm" variant="primary" icon={<Save className="size-3.5" />} disabled={!editor.dirty || editor.saving || locked || Boolean(error)} onClick={() => void editor.save()}>{editor.saving ? "Guardando…" : "Guardar"}</AdminButton>
        </div>
      </div>
      {error ? <p role="alert" className="text-sm font-bold text-red-300">{error}</p> : null}
      {editor.feedback ? <p role="status" className={cn("text-sm font-bold", editor.feedback.tone === "success" ? "text-emerald-300" : "text-red-300")}>{editor.feedback.text}</p> : null}
      {locked ? <AdminInfoBlock tone="warning">{editor.saved.error ?? "Todavía no se puede guardar: falta aplicar la migración de Transportistas. Podés editar y probar los cambios en la vista previa."}</AdminInfoBlock> : null}
    </div>
  )
}
