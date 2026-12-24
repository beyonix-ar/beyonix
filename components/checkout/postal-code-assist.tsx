"use client"

import { useEffect, useRef, type RefObject } from "react"

import { GeographicSelect } from "@/components/checkout/geographic-select"
import type { PostalAssistState } from "@/hooks/use-postal-code-assist"
import { conflictMessage, type PostalDestination } from "@/lib/validation/postal-code-lookup"
import { cn } from "@/lib/utils"

/** Flecha que lista los códigos postales de la localidad, dentro del campo de texto. */
export function PostalCodeSuggestions({ id, value, codes, loading, anchorRef, onSelect }: {
  id: string
  value: string
  codes: readonly string[]
  loading: boolean
  anchorRef: RefObject<HTMLElement | null>
  onSelect: (postalCode: string) => void
}) {
  if (!loading && codes.length < 2) return null
  return (
    <GeographicSelect
      id={`${id}-opciones`}
      variant="icon"
      anchorRef={anchorRef}
      value={value}
      options={codes.map((code) => ({ value: code, label: code }))}
      onChange={onSelect}
      placeholder="Seleccioná un código postal"
      loading={loading}
      compact
      ariaLabel={loading ? "Cargando códigos postales" : "Seleccionar código postal"}
    />
  )
}

const TONES = {
  site: { muted: "text-white/60", danger: "text-red-300", action: "text-beyonix-cyan hover:text-white" },
  account: { muted: "text-[var(--account-text-muted)]", danger: "text-[var(--account-danger-text)]", action: "text-[var(--account-accent-soft)] hover:text-[var(--account-text-primary)]" },
  admin: { muted: "text-white/65", danger: "text-amber-200", action: "text-beyonix-cyan hover:text-white" },
} as const

const list = (names: readonly string[]) => names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} y ${names[names.length - 1]}`

function describe({ postalCode, outcome, loading, failed, waiting }: PostalAssistState, current: PostalDestination): { text: string; options: PostalDestination[]; withProvince: boolean; warning: boolean } | null {
  const message = (text: string, options: PostalDestination[] = [], withProvince = false, warning = false) => ({ text, options, withProvince, warning })
  if (loading) return message(waiting ? "Buscando el código postal… Seguimos apenas lo encontremos." : "Buscando el código postal…")
  if (failed) return message(current.province && current.locality
    ? "No pudimos buscar el código postal. Revisá que sea el correcto: podés continuar o reintentar."
    : "No pudimos buscar el código postal. Completá la provincia y la localidad, o reintentá.")
  if (!outcome) return null
  if (outcome.kind === "unknown") return message(`No encontramos el código postal ${postalCode}. Revisalo o completá la provincia y la localidad.`)
  if (outcome.kind === "unverified") return message(`No pudimos confirmar que el código postal ${postalCode} sea de ${current.locality}. Revisalo antes de continuar.`)
  if (outcome.kind === "choose") {
    if (!outcome.province) {
      const provinces = [...new Set(outcome.options.map((option) => option.province))]
      return message(`El código postal ${postalCode} está en ${provinces.length > 1 ? list(provinces) : "más de una provincia"}. Elegí tu destino:`, outcome.options, true)
    }
    return outcome.options.length > 0
      ? message(`El código postal ${postalCode} es de ${outcome.province}. Elegí tu localidad:`, outcome.options)
      : message(`El código postal ${postalCode} es de ${outcome.province}. Elegí tu localidad de la lista.`)
  }
  if (outcome.kind === "conflict") {
    return message(`${conflictMessage(outcome.field, current, postalCode)} ${outcome.options.length > 0 ? "Corregilo o usá:" : "Revisalo."}`, outcome.options, true, true)
  }
  return null
}

/** Mensajes del código postal: opciones para elegir, incompatibilidades y fallas del catálogo. */
export function PostalCodeMessages({ state, current, onChoose, loadError = "", onRetry, noCodes = false, tone = "site" }: {
  state: PostalAssistState | null
  current: PostalDestination
  onChoose: (destination: PostalDestination) => void
  loadError?: string
  onRetry?: () => void
  /** La localidad elegida no tiene códigos postales en el catálogo. */
  noCodes?: boolean
  tone?: keyof typeof TONES
}) {
  const colors = TONES[tone]
  const view = state ? describe(state, current) : null
  const actionClassName = cn("cursor-pointer text-11px font-semibold transition-colors", colors.action)
  // Se quiso enviar con un código que no corresponde: se lleva a la persona hasta el aviso.
  const containerRef = useRef<HTMLDivElement>(null)
  const blocked = state?.blocked ?? 0
  useEffect(() => {
    if (blocked === 0) return
    containerRef.current?.scrollIntoView({ block: "center" })
    containerRef.current?.focus({ preventScroll: true })
  }, [blocked])
  return (
    <div ref={containerRef} tabIndex={-1} aria-live={blocked ? "assertive" : "polite"} className="text-11px font-semibold leading-4 outline-none [&:not(:empty)]:mt-1" data-postal-assist={state?.outcome?.kind ?? ""}>
      {view ? (
        <>
          <p className={view.warning ? colors.danger : colors.muted}>
            {view.text}
            {state?.retry ? <>{" "}<button type="button" onClick={state.retry} className={actionClassName}>Reintentar</button></> : null}
          </p>
          {view.options.length > 0 ? (
            <ul className="custom-scrollbar mt-1.5 flex max-h-32 flex-wrap gap-1.5 overflow-y-auto">
              {view.options.map((option) => (
                <li key={`${option.province}|${option.locality}`}>
                  <button
                    type="button"
                    onClick={() => onChoose(option)}
                    className="min-h-8 cursor-pointer rounded-md bg-[#112A43] px-2.5 py-1 text-left text-11px font-bold text-[#F8FAFC] transition-colors hover:bg-[#1B4167] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-beyonix-blue-light/60"
                  >
                    {view.withProvince ? `${option.locality}, ${option.province}` : option.locality}
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </>
      ) : loadError ? (
        <p className={colors.danger}>
          No pudimos cargar los códigos postales. Escribí el tuyo.{" "}
          {onRetry ? <button type="button" onClick={onRetry} className={actionClassName}>Reintentar</button> : null}
        </p>
      ) : noCodes ? (
        <p className={colors.muted}>No encontramos códigos postales para esta localidad. Escribí el tuyo.</p>
      ) : null}
    </div>
  )
}
