"use client"

import { Check } from "lucide-react"

import type { CarrierCheckoutBranch } from "@/lib/shipping/carrier-checkout-options"
import { cn } from "@/lib/utils"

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
  return (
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
      {branches.map((branch) => {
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
  )
}
