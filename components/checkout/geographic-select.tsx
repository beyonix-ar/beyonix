"use client"

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from "react"
import { createPortal } from "react-dom"
import { Check, ChevronDown, LoaderCircle, Search, X } from "lucide-react"

import { cn } from "@/lib/utils"
import { filterGeographicOptions } from "@/lib/validation/locality-search"

export interface GeographicSelectOption {
  value: string
  label: string
  /** Aclaración bajo el nombre (p. ej. localidades homónimas). */
  detail?: string
}

/** Filas de alto fijo: permiten dibujar sólo las visibles en listas largas. */
const ROW_HEIGHT = 44
const SEARCH_HEIGHT = 49
const LIST_PADDING = 4
/** Hasta acá se dibuja la lista entera; Buenos Aires tiene más de 2.000 localidades. */
const VIRTUALIZE_FROM = 150
const OVERSCAN = 8

interface DropdownPosition {
  left: number
  top?: number
  bottom?: number
  width: number
  maxHeight: number
}

export function GeographicSelect({
  id,
  value,
  options,
  onChange,
  placeholder,
  loading = false,
  loadingLabel = "Cargando…",
  disabled = false,
  locked = false,
  searchable = false,
  compact = false,
  invalid = false,
  emptyLabel = "No hay opciones disponibles.",
  errorMessage = "",
  ariaLabel,
  describedBy,
  variant = "field",
  anchorRef,
}: {
  id: string
  value: string
  options: GeographicSelectOption[]
  onChange: (value: string) => void
  placeholder: string
  loading?: boolean
  loadingLabel?: string
  disabled?: boolean
  locked?: boolean
  searchable?: boolean
  compact?: boolean
  invalid?: boolean
  emptyLabel?: string
  errorMessage?: string
  ariaLabel: string
  /** id(s) del texto de ayuda/error asociado al campo (aria-describedby). */
  describedBy?: string
  /** "icon": sólo la flecha, para acompañar un campo de texto. */
  variant?: "field" | "icon"
  /** Elemento bajo el que se abre la lista; por defecto, el propio botón. */
  anchorRef?: RefObject<HTMLElement | null>
}) {
  const listboxId = useId()
  const triggerRef = useRef<HTMLButtonElement>(null)
  const dropdownRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")
  const [activeIndex, setActiveIndex] = useState(0)
  const [position, setPosition] = useState<DropdownPosition | null>(null)
  const [scrollTop, setScrollTop] = useState(0)

  const selectedOption = options.find((option) => option.value === value)
  const visibleOptions = useMemo(
    () => (searchable ? filterGeographicOptions(options, query) : options),
    [options, query, searchable],
  )
  const unavailable = disabled || loading || locked

  const updatePosition = useCallback(() => {
    const anchor = anchorRef?.current ?? triggerRef.current
    if (!anchor) return

    const rect = anchor.getBoundingClientRect()
    const viewportPadding = 8
    const gap = 6
    const chromeHeight = (searchable ? SEARCH_HEIGHT : 0) + LIST_PADDING * 2 + 2
    // Con búsqueda la altura no depende de cuántas queden al filtrar: la lista no salta.
    const desiredHeight =
      Math.min(compact || searchable ? 8 : 12, Math.max(2, options.length)) *
        ROW_HEIGHT +
      chromeHeight
    const availableBelow = window.innerHeight - rect.bottom - viewportPadding - gap
    const availableAbove = rect.top - viewportPadding - gap
    const openAbove = availableBelow < Math.min(320, desiredHeight) &&
      availableAbove > availableBelow
    const availableHeight = Math.min(
      desiredHeight,
      Math.max(0, openAbove ? availableAbove : availableBelow),
    )
    const width = Math.min(rect.width, window.innerWidth - viewportPadding * 2)
    const left = Math.min(
      Math.max(viewportPadding, rect.left),
      window.innerWidth - viewportPadding - width,
    )

    setPosition({
      left,
      width,
      maxHeight: availableHeight,
      ...(openAbove
        ? { bottom: window.innerHeight - rect.top + gap }
        : { top: rect.bottom + gap }),
    })
  }, [anchorRef, compact, options.length, searchable])

  useLayoutEffect(() => {
    if (!open) return
    updatePosition()

    const handleViewportChange = () => updatePosition()
    window.addEventListener("resize", handleViewportChange)
    window.addEventListener("scroll", handleViewportChange, true)

    return () => {
      window.removeEventListener("resize", handleViewportChange)
      window.removeEventListener("scroll", handleViewportChange, true)
    }
  }, [open, updatePosition])

  const positioned = open && position !== null
  useEffect(() => {
    if (!positioned) return
    // En pantallas táctiles no se abre el teclado solo: taparía la lista.
    const touch = window.matchMedia("(pointer: coarse)").matches
    const focusTimer = window.setTimeout(() => {
      if (searchable && !touch) searchRef.current?.focus()
      else listRef.current?.focus({ preventScroll: true })
    }, 0)
    return () => window.clearTimeout(focusTimer)
  }, [positioned, searchable])

  useEffect(() => {
    if (!open) return

    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node
      if (
        !triggerRef.current?.contains(target) &&
        !dropdownRef.current?.contains(target)
      ) {
        setOpen(false)
      }
    }
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false)
        triggerRef.current?.focus()
      }
    }

    document.addEventListener("mousedown", handlePointerDown)
    document.addEventListener("keydown", handleEscape)
    return () => {
      document.removeEventListener("mousedown", handlePointerDown)
      document.removeEventListener("keydown", handleEscape)
    }
  }, [open])

  // Al abrir, la opción elegida queda a la vista.
  useLayoutEffect(() => {
    if (!positioned || !listRef.current) return
    const selectedIndex = options.findIndex((option) => option.value === value)
    listRef.current.scrollTop = Math.max(0, selectedIndex - 2) * ROW_HEIGHT
    // Sólo al abrir: después manda el desplazamiento de la persona.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [positioned])

  const openList = () => {
    setQuery("")
    setActiveIndex(Math.max(0, options.findIndex((option) => option.value === value)))
    setScrollTop(0)
    setPosition(null)
    setOpen(true)
  }

  const search = (text: string) => {
    setQuery(text)
    setActiveIndex(0)
    setScrollTop(0)
    if (listRef.current) listRef.current.scrollTop = 0
  }

  const selectOption = (option: GeographicSelectOption) => {
    // Volver a elegir la opción actual no es un cambio: no limpia campos dependientes (p. ej. el CP).
    if (option.value !== value) onChange(option.value)
    setOpen(false)
    triggerRef.current?.focus()
  }

  const handleTriggerKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
  ) => {
    if (unavailable) return
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault()
      if (!open) openList()
      return
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault()
      if (open) setOpen(false)
      else openList()
    }
  }

  const moveTo = (index: number) => {
    const next = Math.min(visibleOptions.length - 1, Math.max(0, index))
    setActiveIndex(next)
    const list = listRef.current
    if (!list) return
    const top = LIST_PADDING + next * ROW_HEIGHT
    if (top < list.scrollTop) list.scrollTop = top - LIST_PADDING
    else if (top + ROW_HEIGHT > list.scrollTop + list.clientHeight) list.scrollTop = top + ROW_HEIGHT + LIST_PADDING - list.clientHeight
  }

  const handleListKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Tab") {
      setOpen(false)
      triggerRef.current?.focus()
      return
    }
    if (!visibleOptions.length) return
    const count = visibleOptions.length
    const inSearch = event.target === searchRef.current
    const target =
      event.key === "ArrowDown" ? (activeIndex + 1) % count
        : event.key === "ArrowUp" ? (activeIndex - 1 + count) % count
          : event.key === "PageDown" ? activeIndex + 7
            : event.key === "PageUp" ? activeIndex - 7
              // Dentro de la búsqueda, Inicio y Fin mueven el cursor del texto.
              : event.key === "Home" && !inSearch ? 0
                : event.key === "End" && !inSearch ? count - 1
                  : null
    if (target !== null) {
      event.preventDefault()
      moveTo(target)
      return
    }
    if (event.key === "Enter" && !(event.target instanceof HTMLButtonElement)) {
      event.preventDefault()
      const option = visibleOptions[activeIndex]
      if (option) selectOption(option)
    }
  }

  const virtual = visibleOptions.length > VIRTUALIZE_FROM
  const listHeight = position ? Math.max(ROW_HEIGHT * 2, position.maxHeight - (searchable ? SEARCH_HEIGHT : 0) - 2) : 0
  const firstRow = virtual ? Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN) : 0
  const lastRow = virtual ? Math.min(visibleOptions.length, Math.ceil((scrollTop + listHeight) / ROW_HEIGHT) + OVERSCAN) : visibleOptions.length
  const optionId = (index: number) => `${listboxId}-${index}`
  const activeOptionId = visibleOptions[activeIndex] && activeIndex >= firstRow && activeIndex < lastRow ? optionId(activeIndex) : undefined

  const dropdown = open && position && (
    <div
      ref={dropdownRef}
      className="beyonix-select-portal fixed z-[120] overflow-hidden rounded-lg border border-[rgba(148,197,255,0.24)] bg-[#080D14] font-heading shadow-[0_22px_60px_rgba(0,0,0,0.72)]"
      style={{
        left: position.left,
        top: position.top,
        bottom: position.bottom,
        width: position.width,
        maxHeight: position.maxHeight,
      }}
      onKeyDown={handleListKeyDown}
    >
      {searchable && (
        <div className="sticky top-0 z-10 border-b border-beyonix-blue-light/14 bg-[#080D14] p-1">
          <div className="flex h-10 items-center gap-2 rounded-md px-2.5 text-white/72 transition-colors focus-within:bg-[#101923] focus-within:text-[#D7ECFF]">
            <Search aria-hidden="true" className="size-3.5 shrink-0 text-white/42" />
            <input
              ref={searchRef}
              value={query}
              onChange={(event) => search(event.target.value)}
              placeholder="Buscar localidad…"
              aria-label="Buscar localidad"
              aria-controls={listboxId}
              aria-activedescendant={activeOptionId}
              autoComplete="off"
              className="min-w-0 flex-1 bg-transparent text-sm font-semibold text-white outline-none placeholder:text-white/36"
            />
            {query && (
              <button
                type="button"
                aria-label="Limpiar búsqueda"
                title="Limpiar búsqueda"
                onClick={() => {
                  search("")
                  searchRef.current?.focus()
                }}
                className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/42 transition-colors hover:bg-white/[0.06] hover:text-[#D7ECFF] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-beyonix-blue-light/35"
              >
                <X aria-hidden="true" className="size-3.5" />
              </button>
            )}
          </div>
        </div>
      )}

      <div
        ref={listRef}
        id={listboxId}
        role="listbox"
        tabIndex={-1}
        aria-label={ariaLabel}
        aria-activedescendant={activeOptionId}
        onScroll={virtual ? (event) => setScrollTop(event.currentTarget.scrollTop) : undefined}
        className="custom-scrollbar overflow-y-auto overscroll-contain p-1 outline-none"
        style={{ maxHeight: listHeight }}
      >
        <div role="presentation" style={{ height: firstRow * ROW_HEIGHT }} />
        {visibleOptions.length === 0 ? (
          <p
            className={cn(
              "px-3 py-4 text-center text-sm",
              errorMessage ? "text-red-300" : "text-white/48",
            )}
          >
            {errorMessage ||
              (options.length === 0
                ? emptyLabel
                : "No encontramos coincidencias.")}
          </p>
        ) : (
          visibleOptions.slice(firstRow, lastRow).map((option, offset) => {
            const index = firstRow + offset
            const selected = option.value === value
            const active = index === activeIndex
            return (
              <button
                key={option.value}
                id={optionId(index)}
                type="button"
                role="option"
                tabIndex={-1}
                aria-selected={selected}
                aria-setsize={visibleOptions.length}
                aria-posinset={index + 1}
                title={option.detail}
                style={{ height: ROW_HEIGHT }}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() => selectOption(option)}
                className={cn(
                  "flex w-full cursor-pointer items-center justify-between gap-3 rounded-md px-3 text-left text-sm font-semibold leading-5 transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-beyonix-blue-light/35",
                  selected
                    ? "bg-[#112A43] text-[#F8FAFC] shadow-[inset_0_0_0_1px_rgba(148,197,255,0.22)]"
                    : active
                      ? "bg-beyonix-blue-light/10 text-[#D7ECFF]"
                      : "text-white/72 hover:bg-beyonix-blue-light/10 hover:text-[#D7ECFF]",
                )}
              >
                <span className="min-w-0 flex-1">
                  <span className={option.detail ? "block truncate" : "line-clamp-2 [overflow-wrap:anywhere]"}>{option.label}</span>
                  {option.detail ? <span className="block truncate text-11px font-medium leading-4 opacity-75">{option.detail}</span> : null}
                </span>
                {selected && <Check className="size-3.5 shrink-0 text-beyonix-sky" />}
              </button>
            )
          })
        )}
        <div role="presentation" style={{ height: (visibleOptions.length - lastRow) * ROW_HEIGHT }} />
      </div>
    </div>
  )

  return (
    <>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-controls={open ? listboxId : undefined}
        aria-expanded={open}
        aria-disabled={unavailable}
        aria-describedby={describedBy || undefined}
        disabled={disabled || loading}
        onClick={() => {
          if (unavailable) return
          if (open) setOpen(false)
          else openList()
        }}
        onKeyDown={handleTriggerKeyDown}
        className={variant === "icon" ? "flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/60 transition-colors hover:bg-[#112A43] hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-beyonix-blue-light/35 disabled:cursor-default disabled:opacity-50" : cn(
          "beyonix-checkout-input flex min-h-10 w-full min-w-0 items-center justify-between gap-3 rounded-lg border bg-[#10151C] px-3 py-1.5 text-left font-heading text-sm font-semibold leading-tight transition-all focus-visible:outline-none focus-visible:ring-2",
          open
            ? "border-beyonix-blue-light/65 text-[#D7ECFF] ring-2 ring-beyonix-blue-light/18"
            : "border-beyonix-blue-light/18 text-white hover:border-beyonix-blue-light/35",
          !selectedOption && "text-white/36",
          invalid &&
            "border-red-400/70 shadow-[0_0_0_2px_rgba(248,113,113,0.1)]",
          (disabled || loading) && "cursor-not-allowed opacity-60",
          locked && "cursor-default",
        )}
      >
        {variant === "icon" ? null : (
          <span className="line-clamp-2 min-w-0 [overflow-wrap:anywhere]">
            {loading ? loadingLabel : selectedOption?.label ?? placeholder}
          </span>
        )}
        {variant === "icon" && loading ? (
          <LoaderCircle aria-hidden="true" className="size-4 shrink-0 animate-spin" />
        ) : locked && selectedOption ? (
          <Check className="size-3.5 shrink-0 text-beyonix-sky" />
        ) : (
          <ChevronDown
            aria-hidden="true"
            className={cn(
              "size-4 shrink-0 text-white/45 transition-transform",
              open && "rotate-180 text-beyonix-focus",
            )}
          />
        )}
      </button>
      {typeof document !== "undefined" && dropdown
        ? createPortal(dropdown, document.body)
        : null}
    </>
  )
}
