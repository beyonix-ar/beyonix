"use client"

import { useId } from "react"
import { Check } from "lucide-react"

import type { CheckoutShippingOptionKey, CheckoutShippingProvider } from "@/lib/shipping/checkout-shipping-options"
import { SHIPPING_TAG_LABELS, type ShippingOptionGroup } from "@/lib/shipping/multicarrier/option-cards"
import { formatWholeARS } from "@/lib/legal/shipping-terms"
import { cn } from "@/lib/utils"

/**
 * Identificación del operador. No hay archivos oficiales de Andreani ni de
 * Correo Argentino en el proyecto: se usa el nombre en tipografía propia, sin
 * imitar sus logos. Para sumarlos alcanza con cambiar este componente.
 */
const CARRIER_MARKS: Record<CheckoutShippingProvider, string> = { beyonix: "BEYONIX", correo_argentino: "Correo Argentino", andreani: "Andreani" }

export function CarrierMark({ provider }: { provider: CheckoutShippingProvider }) {
  return <span className="shipping-selector-mark" data-carrier={provider} aria-hidden="true">{CARRIER_MARKS[provider]}</span>
}

interface ShippingSelectorProps {
  groups: readonly ShippingOptionGroup[]
  selectedKey: CheckoutShippingOptionKey | null
  onSelect: (key: CheckoutShippingOptionKey) => void
  /** Hay operadores consultándose: se reserva lugar sin mostrar precios anteriores. */
  loading?: boolean
  invalid?: boolean
}

/** Selector de envío por modalidad. Lo comparten el checkout y la vista previa de Admin. */
export function ShippingSelector({ groups, selectedKey, onSelect, loading = false, invalid = false }: ShippingSelectorProps) {
  const name = useId()
  return (
    <div className="shipping-selector" data-shipping-selector="" data-invalid={invalid || undefined} aria-busy={loading}>
      {groups.map((group) => (
        <fieldset key={group.modality} className="shipping-selector-group" data-shipping-group={group.modality}>
          <legend>{group.label}</legend>
          {group.cards.map((card) => {
            const selected = card.key === selectedKey
            return (
              <label key={card.key} className={cn("shipping-selector-card", selected && "is-selected")} data-shipping-option={card.key}>
                <input type="radio" name={name} value={card.key} checked={selected} onChange={() => onSelect(card.key)} className="shipping-selector-input" />
                <CarrierMark provider={card.provider} />
                <span className="shipping-selector-body">
                  <span className="shipping-selector-name">
                    {card.name}
                    {card.service ? <span className="shipping-selector-service"> · {card.service}</span> : null}
                  </span>
                  <span className="shipping-selector-eta">{card.etaText}</span>
                  {card.note ? <span className="shipping-selector-note">{card.note}</span> : null}
                  {card.tags.length > 0 || card.experimental ? (
                    <span className="shipping-selector-tags">
                      {card.tags.map((tag) => <span key={tag} className="shipping-selector-tag" data-tag={tag}>{SHIPPING_TAG_LABELS[tag]}</span>)}
                      {card.experimental ? <span className="shipping-selector-tag" data-tag="experimental">Simulación</span> : null}
                    </span>
                  ) : null}
                </span>
                <span className="shipping-selector-price">
                  {card.previousPrice !== null ? <s><span className="sr-only">Antes </span>{formatWholeARS(card.previousPrice)}</s> : null}
                  <strong data-free={card.finalPrice === 0 || undefined}>{card.finalPrice === 0 ? "Gratis" : formatWholeARS(card.finalPrice)}</strong>
                </span>
                <span className="shipping-selector-check" aria-hidden="true">{selected ? <Check className="size-3" /> : null}</span>
              </label>
            )
          })}
        </fieldset>
      ))}
      {loading ? (
        <div role="status" className="shipping-selector-loading">
          <span className="sr-only">Consultando envíos…</span>
          <span aria-hidden="true" /><span aria-hidden="true" />
        </div>
      ) : null}
    </div>
  )
}
