import type { CheckoutShippingOptionKey, CheckoutShippingProvider } from "../checkout-shipping-options.ts"
import { LOCAL_DELIVERY_SUBTITLE } from "../local-delivery.ts"

/**
 * Tarjetas del selector de envío: agrupa por modalidad, ordena por precio
 * final y agrega sólo las etiquetas que los datos respaldan. Lo usan el
 * checkout y la vista previa de Admin.
 */
export interface ShippingEta { minDays: number | null; maxDays: number; businessDays: boolean }

export interface ShippingOptionInput {
  key: CheckoutShippingOptionKey
  provider: CheckoutShippingProvider
  modality: "domicilio" | "sucursal"
  /** "Envío clásico", etc. */
  service?: string | null
  /** Lo que paga el cliente. */
  finalPrice: number
  /** Precio sin bonificación; sólo si hay una bonificación que comunicar. */
  previousPrice?: number | null
  eta: ShippingEta | null
  /** Reemplaza al plazo habitual cuando hoy no se cumple (p. ej. fechas estimadas por una suspensión). */
  etaLabel?: string | null
  /** Texto propio (p. ej. posibilidad de entrega hoy). */
  note?: string | null
  /** Simulación administrativa: nunca llega a un cliente. */
  experimental?: boolean
}

export type ShippingOptionTag = "cheapest" | "fastest" | "free" | "bonus"
export const SHIPPING_TAG_LABELS: Record<ShippingOptionTag, string> = { cheapest: "Más económico", fastest: "Más rápido", free: "Envío gratis", bonus: "Envío bonificado" }
export const SHIPPING_PROVIDER_NAMES: Record<CheckoutShippingProvider, string> = { beyonix: "Envío BEYONIX", correo_argentino: "Correo Argentino", andreani: "Andreani" }
export const SHIPPING_GROUP_LABELS = { domicilio: "Envío a domicilio", sucursal: "Retiro en sucursal" } as const

export interface ShippingOptionCard extends ShippingOptionInput {
  name: string
  etaText: string
  previousPrice: number | null
  tags: ShippingOptionTag[]
}
export interface ShippingOptionGroup { modality: "domicilio" | "sucursal"; label: string; cards: ShippingOptionCard[] }

export function formatEta(eta: ShippingEta | null) {
  if (!eta) return "Plazo a confirmar por el transportista"
  const unit = (count: number) => (eta.businessDays ? (count === 1 ? "día hábil" : "días hábiles") : count === 1 ? "día" : "días")
  return eta.minDays !== null && eta.minDays < eta.maxDays ? `${eta.minDays} a ${eta.maxDays} ${unit(eta.maxDays)}` : `${eta.maxDays} ${unit(eta.maxDays)}`
}

/** Días informados por el transportista (no aclara si son hábiles). */
export function etaFromCarrierDays(days: { min?: number | null; max?: number | null } | null | undefined): ShippingEta | null {
  const whole = (value: number | null | undefined) => (typeof value === "number" && value > 0 ? Math.round(value) : null)
  const min = whole(days?.min), max = whole(days?.max) ?? min
  return max === null ? null : { minDays: min, maxDays: max, businessDays: false }
}

/** Única mejor opción, o null: con empate o una sola alternativa no hay nada que destacar. */
function onlyBest<T>(items: readonly T[], value: (item: T) => number): T | null {
  if (items.length < 2) return null
  const best = Math.min(...items.map(value))
  const winners = items.filter((item) => value(item) === best)
  return winners.length === 1 ? winners[0] : null
}

export function buildShippingOptionGroups(inputs: readonly ShippingOptionInput[]): ShippingOptionGroup[] {
  const cheapest = onlyBest(inputs, (item) => item.finalPrice)
  // "Más rápido" exige conocer el plazo de TODAS y en la misma unidad: no se compara contra un dato que falta.
  const comparable = inputs.every((item) => item.eta && item.eta.businessDays === inputs[0].eta?.businessDays)
  const fastest = comparable ? onlyBest(inputs, (item) => item.eta!.maxDays) : null
  const card = (item: ShippingOptionInput): ShippingOptionCard => {
    const previousPrice = item.previousPrice != null && item.previousPrice > item.finalPrice ? item.previousPrice : null
    return {
      ...item,
      previousPrice,
      name: SHIPPING_PROVIDER_NAMES[item.provider],
      etaText: item.etaLabel ? item.etaLabel : !item.eta && item.provider === "beyonix" ? LOCAL_DELIVERY_SUBTITLE : formatEta(item.eta),
      tags: [
        ...(item.finalPrice === 0 ? ["free" as const] : previousPrice !== null ? ["bonus" as const] : []),
        ...(item === cheapest ? ["cheapest" as const] : []),
        ...(item === fastest ? ["fastest" as const] : []),
      ],
    }
  }
  return (["domicilio", "sucursal"] as const).flatMap((modality) => {
    const cards = inputs.filter((item) => item.modality === modality).map(card)
      .sort((left, right) => left.finalPrice - right.finalPrice || left.name.localeCompare(right.name, "es") || left.key.localeCompare(right.key))
    return cards.length ? [{ modality, label: SHIPPING_GROUP_LABELS[modality], cards }] : []
  })
}

/** La elección se conserva mientras exista; si desaparece queda vacía y elige el comprador, nunca el sistema. */
export function keepShippingSelection(current: CheckoutShippingOptionKey | null, options: readonly { key: CheckoutShippingOptionKey }[]) {
  return current && options.some((option) => option.key === current) ? current : null
}
