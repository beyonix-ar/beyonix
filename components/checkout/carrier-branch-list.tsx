"use client"

import { useState } from "react"
import { Check, Search } from "lucide-react"

import type { CarrierCheckoutBranch } from "@/lib/shipping/carrier-checkout-options"
import { cn } from "@/lib/utils"
import { normalizeArgentineLocationKey } from "@/lib/validation/account-fields"

/** Con pocas sucursales se leen de un vistazo: el buscador sería ruido. */
const SEARCH_FROM = 7

interface CarrierBranchListProps {
  branches: readonly CarrierCheckoutBranch[]
  selectedId: string | null
  hasSelectionError?: boolean
  onSelect: (branchId: string) => void
}

/**
 * Sucursales de retiro de un transportista sin coordenadas (lista simple, con
 * el mismo estilo de tarjeta que el selector con mapa).
 */
export function CarrierBranchList({ branches, selectedId, hasSelectionError = false, onSelect }: CarrierBranchListProps) {
  const [query, setQuery] = useState("")
  const words = normalizeArgentineLocationKey(query).split(" ").filter(Boolean)
  const visible = branches.length < SEARCH_FROM || words.length === 0 ? branches : branches.filter((branch) => {
    const text = normalizeArgentineLocationKey([branch.nombre, branch.direccion, branch.localidad, branch.codigoPostal].filter(Boolean).join(" "))
    return words.every((word) => text.includes(word))
  })
  return (
    <>
    {branches.length >= SEARCH_FROM ? (
      <label className="relative block">
        <span className="sr-only">Buscar sucursal</span>
        <Search aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-white/50" />
        <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Buscar por nombre, dirección o código postal" className="h-10 w-full rounded-xl border border-white/12 bg-black/20 pl-9 pr-3 text-sm text-white placeholder:text-white/45 focus:border-beyonix-sky/60 focus:outline-none" />
      </label>
    ) : null}
    {visible.length === 0 ? <p role="status" className="text-sm text-white/60">No hay sucursales con esa búsqueda.</p> : null}
    <div
      role="radiogroup"
      aria-label="Sucursales disponibles"
      aria-invalid={hasSelectionError || undefined}
      data-carrier-branch-list
      className={cn(
        "grid max-h-[420px] gap-2 overflow-y-auto rounded-2xl pr-1",
        hasSelectionError && "shadow-[0_0_0_2px_rgba(248,113,113,0.12)]",
      )}
    >
      {visible.map((branch) => {
        const selected = selectedId === branch.id
        return (
          <button
            key={branch.id}
            type="button"
            role="radio"
            aria-checked={selected}
            data-carrier-branch={branch.id}
            onClick={() => onSelect(branch.id)}
            className={cn(
              "flex flex-col items-start gap-0.5 rounded-xl border px-3 py-2.5 text-left transition-colors",
              selected ? "border-beyonix-sky/50 bg-beyonix-blue/30" : "border-white/8 bg-black/20 hover:border-white/20",
            )}
          >
            <span className="flex w-full items-center justify-between gap-2">
              <span className="text-sm font-semibold text-white">{branch.nombre}</span>
              {selected && (
                <span className="flex size-5 shrink-0 items-center justify-center rounded-full border border-beyonix-blue-light/35 bg-beyonix-blue/50 text-beyonix-sky">
                  <Check className="size-3" />
                </span>
              )}
            </span>
            {branch.direccion && <span className="text-xs text-white/60">{branch.direccion}</span>}
            {branch.codigoPostal && <span className="text-xs text-white/45">CP {branch.codigoPostal}</span>}
          </button>
        )
      })}
    </div>
    </>
  )
}
