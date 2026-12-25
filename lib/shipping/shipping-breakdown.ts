import { calculateCustomerShippingCost, hasShippingBonus, type ShippingBonusSettings } from "../store-config.ts"
import { buildShippingPriceBreakdown, fromCents, toCents } from "./shipping-pricing.ts"

/**
 * Desglose administrativo de un envío, armado por el servidor con el mismo
 * cálculo que fija el precio. Incluye tarifa del transportista y recargo: es
 * dato interno y sólo viaja en las rutas de Admin, nunca en las públicas.
 */
export interface PriceBreakdown {
  /** Lo que informa el transportista (o la tarifa propia de Envío BEYONIX). */
  baseAmount: number
  /** null: no lleva recargo (Envío BEYONIX). */
  markupPercent: number | null
  markupAmount: number
  roundingAmount: number
  /** Tarifa + recargo + redondeo. */
  logisticsAmount: number
  bonusAmount: number
  bonusKind: "purchase" | "subsidy" | null
  finalAmount: number
}

export interface BreakdownParcel {
  dims: readonly [number, number, number]
  realWeightG: number
  /** null: el transportista no lo informa y no se calcula. */
  volumetricWeightG: number | null
  billableWeightG: number | null
}

export interface ShippingBreakdown {
  carrier: string
  modality: string
  price: PriceBreakdown
  parcels: BreakdownParcel[]
  source: string
  /** Respaldo del importe en cotizaciones reales (sólo Correo Argentino). */
  evidence: { level: string; message: string } | null
  zone: string | null
  /** Por qué ese destino está en esa zona (sólo tarifario propio de Correo Argentino). */
  zoneSource?: { source: string; label: string; detail: string } | null
  weightRange: { minWeightG: number; maxWeightG: number } | null
  /** AAAA-MM-DD desde la que vale el importe usado. */
  referenceDate: string | null
  /** Compra desde la que es gratis (Envío BEYONIX). */
  freeThreshold: number | null
  warnings: string[]
}

/**
 * Qué queda del envío para BEYONIX según la tarifa estimada. null si no hay un
 * transportista al que pagarle. No es ganancia: faltan embalaje, comisiones,
 * impuestos y la diferencia con el costo que Correo termine cobrando.
 */
export function shippingResult({ baseAmount, markupPercent, finalAmount }: PriceBreakdown): { carrierCost: number; absorbed: number; difference: number } | null {
  if (markupPercent === null) return null
  const difference = fromCents(toCents(finalAmount) - toCents(baseAmount))
  return { carrierCost: baseAmount, absorbed: Math.max(0, -difference), difference }
}

/** Lo que fija el precio al cliente además de la tarifa. */
export interface CustomerPricing {
  markupBasisPoints: number
  productsTotal: number
  shipping: ShippingBonusSettings
}

/** tarifa → recargo → redondeo a $10 (una vez) → bonificación → importe final. */
export function priceBreakdown({ providerAmount, markupBasisPoints, productsTotal, shipping }: CustomerPricing & { providerAmount: number }): PriceBreakdown {
  const cents = buildShippingPriceBreakdown(providerAmount, markupBasisPoints)
  const logisticsAmount = fromCents(cents.logisticsCents)
  const finalAmount = calculateCustomerShippingCost(productsTotal, logisticsAmount, shipping)
  const bonusAmount = fromCents(cents.logisticsCents - toCents(finalAmount))
  return {
    baseAmount: fromCents(cents.providerCents),
    markupPercent: cents.markupBasisPoints / 100,
    markupAmount: fromCents(cents.markupCents),
    roundingAmount: fromCents(cents.roundingCents),
    logisticsAmount,
    bonusAmount,
    bonusKind: bonusAmount === 0 ? null : hasShippingBonus(productsTotal, shipping) ? "purchase" : "subsidy",
    finalAmount,
  }
}
