import type { ElementType, InputHTMLAttributes, ReactNode } from "react"

import { cn } from "@/lib/utils"

export function InputField({
  label,
  type,
  value,
  onChange,
  placeholder,
  icon: Icon,
  rightElement,
  error,
  success,
  maxLength,
  inputMode,
  className,
  id,
}: {
  label: string
  type: string
  value: string
  onChange: (value: string) => void
  placeholder?: string
  icon: ElementType
  rightElement?: ReactNode
  error?: string
  /** Estado visual positivo (borde/foco verde), ej. confirmación de contraseña que coincide. Independiente de `error`. */
  success?: boolean
  maxLength?: number
  inputMode?: InputHTMLAttributes<HTMLInputElement>["inputMode"]
  className?: string
  /** Asocia label, input y mensaje de error (accesibilidad y foco al primer error). */
  id?: string
}) {
  const errorId = id && error ? `${id}-error` : undefined

  return (
    <div className={cn("space-y-1", className)}>
      <label htmlFor={id} className="block text-11px font-semibold uppercase tracking-widest text-[var(--account-text-muted)]">
        {label}
      </label>
      <div
        className={`relative flex h-11 items-center rounded-xl border bg-[var(--account-input)] transition-colors focus-within:ring-3 ${
          error
            ? "border-[var(--account-danger-border)] focus-within:border-[var(--account-danger-border)] focus-within:ring-[var(--account-danger-border)]/20"
            : success
              ? "border-[var(--account-success-border)] focus-within:border-[var(--account-success-border)] focus-within:ring-[var(--account-success-border)]/20"
              : "border-[var(--account-border)] hover:border-[var(--account-border-strong)] focus-within:border-[var(--account-border-strong)] focus-within:ring-[var(--account-focus-ring)]"
        }`}
      >
        <Icon className="pointer-events-none absolute left-3.5 size-4 text-[var(--account-text-muted)]" />
        <input
          id={id}
          type={type}
          aria-invalid={error ? true : undefined}
          aria-describedby={errorId}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          maxLength={maxLength}
          inputMode={inputMode}
          className="h-full w-full bg-transparent pl-10 pr-10 text-sm font-medium text-[var(--account-text-primary)] outline-none placeholder:text-[var(--account-text-muted)]"
        />
        {rightElement && <div className="absolute right-3">{rightElement}</div>}
      </div>
      {error && <p id={errorId} className="text-xs text-[var(--account-danger-text)]">{error}</p>}
    </div>
  )
}

export function TextareaField({
  label,
  value,
  onChange,
  placeholder,
  icon: Icon,
  maxLength,
  className,
  id,
  error,
  hint,
}: {
  label: string
  value: string
  onChange: (value: string) => void
  placeholder?: string
  icon: ElementType
  maxLength?: number
  className?: string
  id?: string
  error?: string
  hint?: string
}) {
  const errorId = id && error ? `${id}-error` : undefined
  const hintId = id && hint ? `${id}-hint` : undefined

  return (
    <div className={cn("space-y-1", className)}>
      <label htmlFor={id} className="block text-11px font-semibold uppercase tracking-widest text-[var(--account-text-muted)]">
        {label}
      </label>
      <div
        className={`relative rounded-xl border bg-[var(--account-input)] transition-colors focus-within:ring-3 ${
          error
            ? "border-[var(--account-danger-border)] focus-within:border-[var(--account-danger-border)] focus-within:ring-[var(--account-danger-border)]/20"
            : "border-[var(--account-border)] hover:border-[var(--account-border-strong)] focus-within:border-[var(--account-border-strong)] focus-within:ring-[var(--account-focus-ring)]"
        }`}
      >
        <Icon className="pointer-events-none absolute left-3.5 top-3.5 size-4 text-[var(--account-text-muted)]" />
        <textarea
          id={id}
          aria-invalid={error ? true : undefined}
          aria-describedby={[hintId, errorId].filter(Boolean).join(" ") || undefined}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          maxLength={maxLength}
          rows={2}
          className="min-h-16 w-full resize-none bg-transparent py-2.5 pl-10 pr-4 text-sm font-medium text-[var(--account-text-primary)] outline-none placeholder:text-[var(--account-text-muted)]"
        />
      </div>
      {hint && <p id={hintId} className="text-11px text-[var(--account-text-muted)]">{hint}</p>}
      {error && <p id={errorId} className="text-xs text-[var(--account-danger-text)]">{error}</p>}
    </div>
  )
}

export function ReadOnlyField({
  label,
  value,
  icon: Icon,
  help,
  className,
}: {
  label: string
  value: string
  icon: ElementType
  help?: string
  className?: string
}) {
  return (
    <div className={cn("min-w-0 space-y-1", className)}>
      <label className="block text-11px font-semibold uppercase tracking-widest text-[var(--account-text-muted)]">
        {label}
      </label>
      <div className="flex h-11 items-center gap-2 rounded-xl border border-[var(--account-border-subtle)] bg-[var(--account-surface-raised)] px-3.5">
        <Icon className="size-4 shrink-0 text-[var(--account-text-muted)]" />
        <span
          title={value}
          className="min-w-0 flex-1 truncate text-sm font-medium text-[var(--account-text-secondary)]"
        >
          {value}
        </span>
      </div>
      {help && <p className="text-11px text-[var(--account-text-muted)]">{help}</p>}
    </div>
  )
}
