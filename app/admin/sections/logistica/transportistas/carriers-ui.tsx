"use client"

import type { ReactNode } from "react"
import { Save, Undo2 } from "lucide-react"

import { adminControlClassName, AdminButton, AdminInfoBlock } from "@/app/admin/components/admin-controls"
import { cn } from "@/lib/utils"
import type { Editor } from "./use-logistics-document"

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

/** Estado del guardado de un documento, en palabras. */
function editorStatus({ saving, conflict, dirty, feedback }: Editor<unknown>): { text: string; tone: string } {
  if (saving) return { text: "Guardando…", tone: "text-white/75" }
  if (conflict) return { text: "Cambios realizados desde otra sesión.", tone: "text-amber-200" }
  if (feedback) return { text: feedback.text, tone: feedback.tone === "success" ? "text-emerald-300" : "text-red-300" }
  return dirty ? { text: "Cambios pendientes.", tone: "text-amber-200" } : { text: "Sin cambios.", tone: "text-white/65" }
}

/** `onSave` reemplaza al guardado directo cuando el cambio se confirma antes. */
export function SaveBar<T>({ editor, note, error, onSave }: { editor: Editor<T>; note?: string; error?: string | null; onSave?: () => void }) {
  const locked = editor.saved.rowVersion === null
  const status = editorStatus(editor as Editor<unknown>)
  return (
    <div className="space-y-2" data-save-bar>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-white/65"><span role={editor.feedback?.tone === "danger" ? "alert" : "status"} className={cn("font-bold", status.tone)} data-save-status>{status.text}</span> {note}</p>
        <div className="flex gap-2">
          <AdminButton size="sm" variant="ghost" icon={<Undo2 className="size-3.5" />} disabled={!editor.dirty || editor.saving} onClick={editor.discard}>Descartar</AdminButton>
          <AdminButton size="sm" variant="primary" icon={<Save className="size-3.5" />} disabled={!editor.dirty || editor.saving || locked || Boolean(error) || editor.conflict !== null} onClick={onSave ?? (() => void editor.save())}>{editor.saving ? "Guardando…" : "Guardar"}</AdminButton>
        </div>
      </div>
      {editor.conflict ? (
        <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-white/80" data-document-conflict>
          <p className="min-w-0 flex-1 basis-72">Otra persona guardó mientras editabas. No se guardó nada tuyo y tu borrador sigue acá.</p>
          <AdminButton size="sm" onClick={() => editor.resolve("mine")}>Seguir con mi borrador</AdminButton>
          <AdminButton size="sm" variant="ghost" onClick={() => editor.resolve("theirs")}>Usar lo guardado ahora</AdminButton>
        </div>
      ) : null}
      {error ? <p role="alert" className="text-sm font-bold text-red-300">{error}</p> : null}
      {locked ? <AdminInfoBlock tone="warning">{editor.saved.error ?? "Todavía no se puede guardar: falta aplicar la migración de Transportistas. Podés editar y probar los cambios en el simulador."}</AdminInfoBlock> : null}
    </div>
  )
}
