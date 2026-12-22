"use client"

import { useRef, useState, type ReactNode } from "react"
import { AlertTriangle, FlaskConical, Lock, Save, Undo2 } from "lucide-react"

import {
  adminControlClassName,
  AdminBadge,
  AdminButton,
  AdminInfoBlock,
  AdminModal,
} from "@/app/admin/components/admin-controls"
import { cn } from "@/lib/utils"
import type { TariffIssue } from "@/lib/correo-argentino/simulator/validation"
import { CORREO_SIM_TARIFF_STATUS_LABELS, type CorreoSimTariffStatus } from "@/lib/correo-argentino/simulator/types"
import type { DraftRecovery, TariffEditor } from "./use-tariff-editor"

export function SimulationNotice() {
  return (
    <AdminInfoBlock tone="info" icon={<FlaskConical className="size-4" />}>
      <strong className="font-black">Simulación administrativa sin impacto comercial.</strong>{" "}
      Las tarifas y simulaciones de este módulo no se muestran a clientes, no cambian el checkout ni los pedidos y no consultan a Correo Argentino.
    </AdminInfoBlock>
  )
}

export function StatusBadge({ status }: { status: CorreoSimTariffStatus }) {
  const tone = status === "published" ? "success" : status === "draft" ? "warning" : "neutral"
  return <AdminBadge tone={tone}>{CORREO_SIM_TARIFF_STATUS_LABELS[status]}</AdminBadge>
}

/**
 * Campo numérico o de texto que edita libremente y confirma al salir (o con
 * Enter). Un valor inválido no se guarda: se muestra el error y se conserva el
 * anterior. Para reiniciarlo desde afuera, renderizarlo con `key` del valor.
 */
export function CommitInput<T>({
  label,
  initial,
  parse,
  onCommit,
  disabled = false,
  placeholder = "",
  suffix,
  className,
  inputMode = "decimal",
  hideLabel = false,
  invalidMessage = "Valor inválido",
}: {
  label: string
  initial: string
  parse: (text: string) => { ok: true; value: T } | { ok: false }
  onCommit: (value: T) => void
  disabled?: boolean
  placeholder?: string
  suffix?: string
  className?: string
  inputMode?: "decimal" | "numeric" | "text"
  hideLabel?: boolean
  invalidMessage?: string
}) {
  const [text, setText] = useState(initial)
  const [invalid, setInvalid] = useState(false)
  const commit = () => {
    if (text === initial) { setInvalid(false); return }
    const parsed = parse(text)
    if (!parsed.ok) { setInvalid(true); return }
    setInvalid(false)
    onCommit(parsed.value)
  }
  return (
    <label className={cn("block min-w-0", className)}>
      {/* Sin cn(): tailwind-merge toma text-10px como color y lo descarta frente a text-white/55. */}
      <span className={hideLabel ? "sr-only" : "mb-1 block text-10px font-black uppercase tracking-wider text-white/55"}>{label}{suffix ? ` (${suffix})` : ""}</span>
      <input
        aria-label={hideLabel ? label : undefined}
        aria-invalid={invalid || undefined}
        value={text}
        disabled={disabled}
        placeholder={placeholder}
        inputMode={inputMode}
        onChange={(event) => setText(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); commit() } }}
        className={cn(adminControlClassName, "h-9 px-3 tabular-nums", invalid && "border-red-400/70")}
      />
      {invalid ? <span role="alert" className="mt-1 block text-xs text-red-200">{invalidMessage}</span> : null}
    </label>
  )
}

export function IssueList({ issues, empty = "Sin problemas de configuración." }: { issues: readonly TariffIssue[]; empty?: string }) {
  if (issues.length === 0) return <p className="text-sm text-emerald-200">{empty}</p>
  return (
    <ul className="space-y-1.5" aria-label="Problemas de configuración">
      {issues.map((issue, index) => (
        <li key={`${issue.code}-${index}`} className={cn("flex items-start gap-2 text-sm", issue.level === "error" ? "text-red-200" : "text-amber-200")}>
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          <span><span className="font-black">{issue.level === "error" ? "Error" : "Advertencia"}:</span> {issue.message}</span>
        </li>
      ))}
    </ul>
  )
}

/** Barra fija del borrador: guardar / descartar o aviso de sólo lectura. */
export function DraftBar({ editor }: { editor: TariffEditor }) {
  if (!editor.tariff) return null
  if (editor.readOnly) {
    return (
      <AdminInfoBlock tone="neutral" icon={<Lock className="size-4" />}>
        Versión {editor.tariff.versionNumber} {editor.tariff.status === "published" ? "publicada" : "archivada"}: es inmutable. Para cambiarla creá una nueva versión desde Tarifas.
      </AdminInfoBlock>
    )
  }
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/10 bg-white/4 px-4 py-3">
      <p className="text-sm text-white/75">
        Editando borrador <strong className="text-white">{editor.tariff.name}</strong> v{editor.tariff.versionNumber}
        {editor.dirty ? <span className="ml-2 font-bold text-amber-200">· cambios sin guardar</span> : <span className="ml-2 text-white/50">· guardado</span>}
      </p>
      <div className="flex gap-2">
        <AdminButton size="sm" variant="ghost" icon={<Undo2 className="size-3.5" />} disabled={!editor.dirty || editor.saving} onClick={editor.discard}>Descartar</AdminButton>
        <AdminButton size="sm" variant="primary" icon={<Save className="size-3.5" />} disabled={!editor.dirty || editor.saving} onClick={() => void editor.save()}>{editor.saving ? "Guardando…" : "Guardar borrador"}</AdminButton>
      </div>
      {editor.backupFailure ? (
        <div role="alert" data-backup-failure={editor.backupFailure} className="flex w-full flex-wrap items-center gap-2 rounded-lg border border-red-300/30 bg-red-400/8 px-3 py-2 text-sm text-red-100">
          <span>No pudimos guardar una copia de recuperación. Guardá los cambios antes de salir para evitar perderlos.</span>
          <AdminButton size="sm" variant="ghost" onClick={editor.retryBackup}>Reintentar copia</AdminButton>
        </div>
      ) : null}
      <DraftRecoveryPanel recovery={editor.recovery} dirty={editor.dirty} onRecover={editor.recoverDraft} onDiscard={editor.discardStoredDraft} />
      {editor.error ? (
        <p role="alert" className="w-full text-sm font-bold text-red-200">
          {editor.error}
          {editor.conflict ? <button type="button" className="ml-2 underline hover:text-white" onClick={editor.reload}>Recargar la versión actual</button> : null}
        </p>
      ) : null}
    </div>
  )
}

const formatSavedAt = (value: string) => {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? "fecha desconocida" : date.toLocaleString("es-AR", { hour: "2-digit", minute: "2-digit", day: "2-digit", month: "2-digit" })
}

/** Copias de recuperación de esta pestaña: recuperables, en conflicto (sólo consulta) y dañadas. */
function DraftRecoveryPanel({ recovery, dirty, onRecover, onDiscard }: { recovery: DraftRecovery; dirty: boolean; onRecover: (key: string) => void; onDiscard: (key: string) => void }) {
  const [viewing, setViewing] = useState<DraftRecovery["conflicts"][number] | null>(null)
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle")
  const textRef = useRef<HTMLTextAreaElement>(null)
  if (recovery.recoverable.length === 0 && recovery.conflicts.length === 0 && recovery.invalid.length === 0 && !recovery.error) return null

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopyState("copied")
    } catch {
      // Sin portapapeles (p. ej. HTTP local): queda seleccionado para copiarlo a mano.
      textRef.current?.select()
      setCopyState("failed")
    }
  }
  const download = (item: DraftRecovery["conflicts"][number]) => {
    const url = URL.createObjectURL(new Blob([item.exportText], { type: "application/json" }))
    const link = window.document.createElement("a")
    link.href = url
    link.download = `borrador-tarifa-v${item.baseRowVersion}.json`
    link.click()
    URL.revokeObjectURL(url)
  }

  return (
    <div className="w-full space-y-2">
      {recovery.recoverable.map((item) => (
        <div key={item.key} role="status" data-draft-recovery className="flex w-full flex-wrap items-center gap-2 rounded-lg border border-amber-300/30 bg-amber-400/8 px-3 py-2 text-sm text-amber-100">
          <span>Hay cambios sin guardar de esta pestaña ({formatSavedAt(item.savedAt)}) que no llegaron a guardarse.</span>
          {dirty ? <span className="text-xs text-amber-200/80">Guardá o descartá los cambios actuales para recuperarlos.</span> : null}
          <AdminButton size="sm" variant="ghost" onClick={() => onDiscard(item.key)}>Descartarlos</AdminButton>
          <AdminButton size="sm" disabled={dirty} onClick={() => onRecover(item.key)}>Recuperar cambios</AdminButton>
        </div>
      ))}
      {recovery.conflicts.map((item) => (
        <div key={item.key} role="alert" data-draft-conflict className="flex w-full flex-wrap items-center gap-2 rounded-lg border border-amber-300/30 bg-amber-400/8 px-3 py-2 text-sm text-amber-100">
          <span>Hay cambios sin guardar de esta pestaña ({formatSavedAt(item.savedAt)}) hechos sobre una versión anterior de esta tarifa, que cambió después. No se aplicaron para no pisar la versión actual.</span>
          <AdminButton size="sm" variant="ghost" onClick={() => { setCopyState("idle"); setViewing(item) }}>Ver contenido</AdminButton>
          <AdminButton size="sm" variant="ghost" onClick={() => onDiscard(item.key)}>Descartar copia</AdminButton>
        </div>
      ))}
      {recovery.invalid.map((item) => (
        <div key={item.key} role="alert" data-draft-invalid className="flex w-full flex-wrap items-center gap-2 rounded-lg border border-red-300/30 bg-red-400/8 px-3 py-2 text-sm text-red-100">
          <span>Se encontró una copia de recuperación dañada o incompatible: no se puede recuperar y no se aplicó.</span>
          <AdminButton size="sm" variant="ghost" onClick={() => onDiscard(item.key)}>Descartar copia</AdminButton>
        </div>
      ))}
      {recovery.error ? <p role="alert" className="text-sm text-red-200">{recovery.error}</p> : null}
      <AdminModal
        open={viewing !== null}
        title="Contenido de la copia en conflicto"
        description="Sólo lectura. Copialo o descargalo para rescatar lo que necesites y volver a cargarlo sobre la versión actual."
        wide
        onClose={() => setViewing(null)}
        footer={viewing ? (
          <div className="flex flex-wrap items-center justify-end gap-2">
            {copyState === "copied" ? <span role="status" className="text-sm text-emerald-200">Copiado.</span> : null}
            {copyState === "failed" ? <span role="status" className="text-sm text-amber-200">No se pudo copiar automáticamente: el texto quedó seleccionado.</span> : null}
            <AdminButton variant="ghost" onClick={() => setViewing(null)}>Cerrar</AdminButton>
            <AdminButton variant="ghost" onClick={() => download(viewing)}>Descargar JSON</AdminButton>
            <AdminButton variant="primary" onClick={() => void copy(viewing.exportText)}>Copiar</AdminButton>
          </div>
        ) : null}
      >
        <textarea ref={textRef} readOnly data-draft-conflict-content value={viewing?.exportText ?? ""} className={cn(adminControlClassName, "h-80 w-full p-3 font-mono text-xs")} />
      </AdminModal>
    </div>
  )
}

export function KeyValue({ label, value, help }: { label: string; value: ReactNode; help?: string }) {
  return (
    <div className="min-w-0">
      <p className="text-10px font-black uppercase tracking-wider text-white/50">{label}</p>
      <p className="mt-1 text-sm font-bold tabular-nums text-white">{value}</p>
      {help ? <p className="mt-0.5 text-xs text-white/45">{help}</p> : null}
    </div>
  )
}

export function NoTariffSelected({ action }: { action?: ReactNode }) {
  return (
    <div className="rounded-xl border border-dashed border-white/15 p-6 text-center text-sm text-white/60">
      <p>Elegí una versión de tarifa en la pestaña <strong className="text-white">Tarifas</strong> para editar esta sección.</p>
      {action ? <div className="mt-3">{action}</div> : null}
    </div>
  )
}

export const ok = <T,>(value: T) => ({ ok: true as const, value })
export const fail = { ok: false as const }
export const parseWith = <T,>(parser: (text: string) => T | null, allowEmpty = false) => (text: string) => {
  if (allowEmpty && !text.trim()) return ok<T | null>(null)
  const value = parser(text)
  return value == null ? fail : ok<T | null>(value)
}
