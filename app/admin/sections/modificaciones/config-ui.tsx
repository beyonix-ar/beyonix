"use client"

import { useState, type ReactNode } from "react"
import { CheckCircle2, ChevronRight, Pencil, Save, ShieldAlert } from "lucide-react"

import { cn } from "@/lib/utils"
import {
  AdminPrimaryButton,
  AdminSecondaryButton,
  adminCardClassName,
  adminSurfaceLevel,
} from "../../components/admin-controls"

export type ConfigTone = "neutral" | "info" | "success" | "warning" | "danger"

export interface ConfigFeedback {
  tone: "success" | "danger"
  text: string
}

interface ConfigSaveActionsProps {
  dirty: boolean
  saving: boolean
  disabled: boolean
  onSave: () => void
}

/**
 * Guardado por bloque: sólo se habilita con cambios propios del bloque. Sin
 * cambios queda discreto (botón secundario); con cambios pasa a primario.
 */
export function ConfigSaveActions({ dirty, saving, disabled, onSave }: ConfigSaveActionsProps) {
  const Button = dirty ? AdminPrimaryButton : AdminSecondaryButton
  return (
    <div className="flex items-center gap-2">
      <span className="admin-config-dirty text-11px font-bold" data-dirty={dirty ? "true" : "false"}>
        {dirty ? "Cambios sin guardar" : "Sin cambios"}
      </span>
      <Button
        type="button"
        size="sm"
        onClick={onSave}
        disabled={disabled || saving || !dirty}
        className="admin-config-save shrink-0"
      >
        <Save className="size-3.5" />
        {saving ? "Guardando…" : "Guardar cambios"}
      </Button>
    </div>
  )
}

interface ConfigSectionProps {
  icon?: ReactNode
  title: string
  /** Estado corto junto al título (chip o texto), nunca un párrafo. */
  summary?: ReactNode
  description?: string
  actions?: ReactNode
  feedback?: ConfigFeedback | null
  className?: string
  children: ReactNode
  [dataAttribute: `data-${string}`]: string | undefined
}

/**
 * Tarjeta de un bloque de configuración: título compacto con su estado y
 * acciones a la derecha; el contenido sin cajas anidadas.
 */
export function ConfigSection({
  icon,
  title,
  summary,
  description,
  actions,
  feedback,
  className,
  children,
  ...rest
}: ConfigSectionProps) {
  return (
    <section
      className={cn(adminCardClassName, adminSurfaceLevel.section, "admin-config-section min-w-0 p-3.5", className)}
      {...rest}
    >
      <header className="mb-2.5 flex min-h-8 flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <div className="min-w-0">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            {icon ? <span className="admin-config-icon flex shrink-0 items-center">{icon}</span> : null}
            <h3 className="text-sm font-black leading-tight text-white">{title}</h3>
            {summary}
          </div>
          {description ? <p className="mt-0.5 text-12px leading-4 text-white/62">{description}</p> : null}
        </div>
        {actions ? <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div> : null}
      </header>
      {children}
      {feedback ? (
        <p
          role={feedback.tone === "danger" ? "alert" : "status"}
          className="admin-config-feedback mt-2.5 flex items-center gap-1.5 text-12px font-semibold"
          data-tone={feedback.tone}
        >
          {feedback.tone === "success" ? (
            <CheckCircle2 className="size-3.5 shrink-0" />
          ) : (
            <ShieldAlert className="size-3.5 shrink-0" />
          )}
          {feedback.text}
        </p>
      ) : null}
    </section>
  )
}

/** Agrupación de bloques por categoría (Integraciones, Inventario, …). */
export function ConfigGroup({
  id,
  label,
  className,
  children,
}: {
  id: string
  label: string
  className?: string
  children: ReactNode
}) {
  return (
    <section aria-labelledby={`config-group-${id}`} data-config-group={id} className={cn("admin-config-cluster min-w-0 space-y-2", className)}>
      <h2 id={`config-group-${id}`} className="admin-config-group-title px-0.5 text-11px font-black uppercase tracking-widest">
        {label}
      </h2>
      <div className="grid gap-3">{children}</div>
    </section>
  )
}

/** Fila de datos "etiqueta: valor" sin cajas, para estados de un vistazo. */
export function ConfigStats({ className, children }: { className?: string; children: ReactNode }) {
  return <dl className={cn("grid gap-x-4 gap-y-2.5", className)}>{children}</dl>
}

export function ConfigStat({
  label,
  value,
  tone,
  detail,
  className,
  ...rest
}: {
  label: string
  value: ReactNode
  tone?: ConfigTone
  detail?: ReactNode
  className?: string
  [dataAttribute: `data-${string}`]: string | undefined
}) {
  return (
    <div className={cn("min-w-0", className)} {...rest}>
      <dt className="text-11px font-bold text-white/62">{label}</dt>
      <dd className="mt-0.5 flex min-w-0 items-center gap-1.5 text-sm font-black text-white">
        {tone ? <span className="admin-config-dot size-2 shrink-0 rounded-full" data-tone={tone} /> : null}
        <span className="min-w-0 truncate">{value}</span>
      </dd>
      {detail ? <dd className="mt-0.5 text-12px leading-4 text-white/62">{detail}</dd> : null}
    </div>
  )
}

/** "Lo técnico se despliega": detalle colapsado por defecto. */
export function ConfigDisclosure({
  summary,
  className,
  children,
  ...rest
}: {
  summary: string
  className?: string
  children: ReactNode
  [dataAttribute: `data-${string}`]: string | undefined
}) {
  return (
    <details className={cn("admin-config-details group text-12px leading-5 text-white/72", className)} {...rest}>
      <summary className="flex cursor-pointer items-center gap-1 font-bold text-white/80">
        <ChevronRight className="admin-config-details-icon size-3.5 shrink-0 transition-transform" aria-hidden="true" />
        {summary}
      </summary>
      <div className="mt-1.5 space-y-1 pl-4.5">{children}</div>
    </details>
  )
}

/**
 * "Lectura primero, edición después": filas "etiqueta … valor". En edición
 * el valor se reemplaza por su control (a ancho completo en mobile).
 */
export function ConfigValueList({ className, children }: { className?: string; children: ReactNode }) {
  return <dl className={cn("admin-config-values", className)}>{children}</dl>
}

export function ConfigValueRow({
  label,
  tone,
  editing = false,
  className,
  children,
  ...rest
}: {
  label: ReactNode
  tone?: ConfigTone
  editing?: boolean
  className?: string
  children: ReactNode
  [dataAttribute: `data-${string}`]: string | undefined
}) {
  return (
    <div
      className={cn(
        "admin-config-value-row flex min-h-8 justify-between gap-x-3 py-1",
        editing ? "flex-col items-stretch gap-y-1 sm:flex-row sm:items-center" : "items-center",
        className,
      )}
      {...rest}
    >
      <dt className="flex min-w-0 items-center gap-1.5 text-12px font-semibold text-white/72">
        {tone ? <span className="admin-config-dot size-2 shrink-0 rounded-full" data-tone={tone} /> : null}
        {label}
      </dt>
      <dd
        className={cn(
          "min-w-0 text-sm font-black text-white",
          // En edición el control ocupa todo el ancho en mobile (AdminTextInput envuelve el input en un <label>).
          editing ? "flex items-center gap-1.5 sm:justify-end [&>label]:w-full sm:[&>label]:w-auto" : "text-right",
        )}
      >
        {children}
      </dd>
    </div>
  )
}

/** Valores guardados con la versión de la que salieron: siempre viajan juntos. */
interface ConfigSnapshot<T> {
  value: T
  version: string | null | undefined
}

interface ConfigDraft<T> {
  /** Valores y versión sobre los que se empezó a editar. */
  base: ConfigSnapshot<T>
  draft: T
}

export interface ConfigConflict<T> {
  draft: T
  current: T
  /** Campos en los que el borrador difiere de lo guardado ahora; `keeps` = qué queda con "Mantener mis cambios". */
  fields: Array<{ key: keyof T; keeps: "draft" | "current" }>
}

const sameValue = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right)

/**
 * Borrador vigente frente a lo guardado ahora. Sin cambios propios (o si ya
 * coincide) pasa entero a los valores y la versión actuales; con cambios
 * propios y otros valores guardados conserva su base: es un conflicto.
 */
function resolveDraft<T>(edit: ConfigDraft<T>, current: ConfigSnapshot<T>): ConfigDraft<T> & { conflict: boolean } {
  if (sameValue(edit.draft, edit.base.value)) return { base: current, draft: current.value, conflict: false }
  if (sameValue(edit.base.value, current.value) || sameValue(edit.draft, current.value)) return { base: current, draft: edit.draft, conflict: false }
  return { ...edit, conflict: true }
}

/**
 * Estado local de un bloque editable: lectura por defecto, borrador sólo al
 * editar. En lectura siempre se muestra lo guardado; `version` es la de los
 * valores sobre los que se armó el borrador, nunca la de una lectura posterior.
 */
export function useConfigEditing<T extends object>(saved: T, savedVersion?: string | null) {
  const [edit, setEdit] = useState<ConfigDraft<T> | null>(null)
  const [discarded, setDiscarded] = useState<ConfigDraft<T> | null>(null)
  const current: ConfigSnapshot<T> = { value: saved, version: savedVersion }
  const resolved = edit ? resolveDraft(edit, current) : { base: current, draft: saved, conflict: false }
  const keys = Object.keys(saved) as Array<keyof T>
  const conflict: ConfigConflict<T> | null = resolved.conflict ? {
    draft: resolved.draft,
    current: saved,
    fields: keys.filter((key) => !sameValue(resolved.draft[key], saved[key]))
      .map((key) => ({ key, keeps: sameValue(resolved.draft[key], resolved.base.value[key]) ? "current" : "draft" })),
  } : null
  return {
    editing: edit !== null,
    draft: resolved.draft,
    version: resolved.base.version,
    conflict,
    canRecover: discarded !== null && !resolved.conflict,
    setField: <K extends keyof T>(key: K, value: T[K]) => setEdit((previous) => {
      if (!previous) return previous
      const { base, draft } = resolveDraft(previous, current)
      return { base, draft: { ...draft, [key]: value } }
    }),
    start: () => {
      setDiscarded(null)
      setEdit({ base: current, draft: saved })
    },
    /** Descarta los cambios locales y vuelve a lectura (no toca otros bloques). */
    cancel: () => {
      setDiscarded(null)
      setEdit(null)
    },
    /** Lleva a los valores actuales sólo los campos que se editaron. No guarda. */
    keepMine: () => setEdit((previous) => previous && {
      base: current,
      draft: Object.fromEntries(keys.map((key) => [key, sameValue(previous.draft[key], previous.base.value[key]) ? saved[key] : previous.draft[key]])) as T,
    }),
    /** Toma los valores actuales; el borrador se puede recuperar mientras se edita. */
    useCurrent: () => {
      setDiscarded(edit)
      setEdit({ base: current, draft: saved })
    },
    recover: () => {
      setEdit(discarded)
      setDiscarded(null)
    },
  }
}

/** Etiqueta y formato de cada campo del borrador, para comparar en un conflicto. */
export type ConfigFieldLabels<T> = { [K in keyof T]: { label: string; format?: (value: T[K]) => string } }

/** Otra persona cambió el bloque mientras se editaba: diferencias y decisión explícita. */
export function ConfigConflictNotice<T extends object>({ block, labels }: { block: ReturnType<typeof useConfigEditing<T>>; labels: ConfigFieldLabels<T> }) {
  const { conflict } = block
  if (!conflict) {
    return block.canRecover ? (
      <p className="mb-2 flex flex-wrap items-center gap-2 text-12px leading-5 text-white/72">
        Estás viendo los valores actuales.
        <AdminSecondaryButton type="button" size="sm" onClick={block.recover} data-conflict-recover>Recuperar mi borrador</AdminSecondaryButton>
      </p>
    ) : null
  }
  const text = <K extends keyof T>(key: K, value: T[K]) => labels[key].format?.(value) ?? String(value)
  return (
    <div role="alert" className="admin-config-callout mb-2 space-y-2 px-2.5 py-2 text-12px leading-5 text-white/80" data-config-conflict>
      <p className="font-bold">Estos valores cambiaron mientras editabas. Tu borrador está intacto y no se guardó nada.</p>
      <dl className="space-y-1">
        {conflict.fields.map(({ key, keeps }) => (
          <div key={String(key)} data-conflict-field={String(key)} data-conflict-keeps={keeps}>
            <dt className="font-semibold">{labels[key].label}{keeps === "draft" ? " (editado por vos)" : ""}</dt>
            <dd>Tu borrador: {text(key, conflict.draft[key])} · Valor actual: {text(key, conflict.current[key])}</dd>
          </div>
        ))}
      </dl>
      <p>“Mantener mis cambios” conserva sólo lo que editaste y toma el resto de los valores actuales. Después revisá y guardá.</p>
      <div className="flex flex-wrap gap-2">
        <AdminSecondaryButton type="button" size="sm" onClick={block.keepMine} data-conflict-keep>Mantener mis cambios</AdminSecondaryButton>
        <AdminSecondaryButton type="button" size="sm" onClick={block.useCurrent} data-conflict-discard>Usar los valores actuales</AdminSecondaryButton>
      </div>
    </div>
  )
}

/**
 * Acciones de un bloque editable: en lectura sólo [Editar]; en edición el
 * estado de cambios + [Cancelar] [Guardar] (guarda sólo este bloque).
 */
export function ConfigEditActions({
  editing,
  dirty,
  saving,
  disabled,
  canSave = true,
  onEdit,
  onCancel,
  onSave,
}: {
  editing: boolean
  dirty: boolean
  saving: boolean
  disabled: boolean
  canSave?: boolean
  onEdit: () => void
  onCancel: () => void
  onSave: () => void
}) {
  if (!editing) {
    return (
      <AdminSecondaryButton type="button" size="sm" onClick={onEdit} disabled={disabled} data-config-edit>
        <Pencil className="size-3.5" />
        Editar
      </AdminSecondaryButton>
    )
  }
  return (
    <div className="flex flex-wrap items-center gap-2" data-config-editing>
      <span className="admin-config-dirty text-11px font-bold" data-dirty={dirty ? "true" : "false"}>
        {saving ? "Guardando…" : dirty ? "Cambios sin guardar" : "Sin cambios"}
      </span>
      <AdminSecondaryButton type="button" size="sm" onClick={onCancel} disabled={saving} data-config-cancel>
        Cancelar
      </AdminSecondaryButton>
      <AdminPrimaryButton
        type="button"
        size="sm"
        onClick={onSave}
        disabled={disabled || saving || !dirty || !canSave}
        data-config-save
      >
        <Save className="size-3.5" />
        {saving ? "Guardando…" : "Guardar"}
      </AdminPrimaryButton>
    </div>
  )
}

/** Chip discreto de estado. */
export function ConfigChip({
  tone = "neutral",
  className,
  children,
  ...rest
}: {
  tone?: ConfigTone
  className?: string
  children: ReactNode
  [dataAttribute: `data-${string}`]: string | undefined
}) {
  return (
    <span className={cn("admin-config-chip text-11px font-bold", className)} data-tone={tone} {...rest}>
      {children}
    </span>
  )
}

export function sanitizePercentInput(value: string) {
  return value.replace(/[^0-9,.]/g, "")
}

export function sanitizeAmountInput(value: string) {
  return value.replace(/\D/g, "")
}

export function withInputSymbol(value: string, symbol: "$" | "%") {
  return value ? `${symbol} ${value}` : ""
}

export function parseAmount(value: string) {
  const amount = Number.parseInt(value.replace(/[^\d]/g, ""), 10)
  return Number.isFinite(amount) && amount >= 0 ? amount : 0
}

export function parsePercentage(value: string) {
  const percentage = Number(value.replace(",", "."))
  return Number.isFinite(percentage)
    ? Math.min(100, Math.max(0, Math.round(percentage * 100) / 100))
    : 0
}

export const formatARS = (value: number) =>
  new Intl.NumberFormat("es-AR", {
    style: "currency",
    currency: "ARS",
    maximumFractionDigits: 0,
  }).format(value)

export const formatPercent = (value: number, maximumFractionDigits = 2) =>
  `${new Intl.NumberFormat("es-AR", { maximumFractionDigits }).format(value)}%`

export const formatDateTime = (value: string) =>
  new Date(value).toLocaleString("es-AR", {
    timeZone: "America/Argentina/Buenos_Aires",
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  })
