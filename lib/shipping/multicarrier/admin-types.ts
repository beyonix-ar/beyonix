import type { AnnouncementBarConfig } from "../../announcements/announcement-bar.ts"
import type { CheckoutShippingProvider } from "../checkout-shipping-options.ts"
import type { ShippingBreakdown } from "../shipping-breakdown.ts"
import type { CarrierIssue } from "./carrier-issues.ts"
import type { CarrierQuoteFailure } from "./central-quote-types.ts"
import type { LocalDeliverySettings } from "../local-delivery.ts"
import type { LocalDeliverySchedule } from "../local-delivery-schedule.ts"
import type { StorefrontFlags } from "./flags.ts"
import type { CarrierFacts, CarrierRules } from "./modalities.ts"
import type { ShippingOptionInput } from "./option-cards.ts"

/** Contratos de /api/admin/logistics/carriers. */
export interface AdminDocument<T> { document: T; rowVersion: number | null; error: string | null }

export interface CarriersOverview {
  flags: StorefrontFlags
  /** Banderas pedidas en el servidor que no tienen efecto por faltar la multitransporte. */
  blockedFlags: Array<"checkoutSelector" | "announcementBar">
  facts: Omit<CarrierFacts, "localSuspended" | "localEnabled" | "localHasPostalCodes">
  local: LocalDeliverySettings
  national: { freeShippingMinAmount: number; shippingBonusMax: number; active: boolean }
  carriers: AdminDocument<CarrierRules>
  schedule: AdminDocument<LocalDeliverySchedule>
  announcements: AdminDocument<AnnouncementBarConfig>
  serverNow: string
}

export interface PreviewRequest {
  items: Array<{ productId: number; variantId: number | null; quantity: number }>
  destination: { provincia: string; localidad: string; cpDestino: string }
  carriers: Record<CheckoutShippingProvider, boolean>
  /** "AAAA-MM-DDTHH:MM" en hora argentina. */
  now: string
  accreditedAt: string | null
  payment: "mercadopago" | "transferencia"
  /** Borradores sin guardar que se están probando. */
  rules: CarrierRules
  schedule: LocalDeliverySchedule
}

export interface PreviewCarrier { provider: CheckoutShippingProvider; status: "quoted" | CarrierQuoteFailure; message: string; /** Qué falta resolver; null si cotizó. */ issue: CarrierIssue | null }
export interface PreviewBranch { id: string; nombre: string; direccion: string; localidad: string | null; codigoPostal: string | null; quoteToken: string }
export interface PreviewResponse {
  productsTotal: number
  /** Descuento por transferencia sobre los productos (0 con Mercado Pago). */
  paymentDiscount: number
  options: ShippingOptionInput[]
  /** Cálculo interno de cada opción, por clave. Sólo Admin: nunca forma parte de la cotización pública. */
  breakdowns: Record<string, ShippingBreakdown>
  branches: Record<string, PreviewBranch[]>
  carriers: PreviewCarrier[]
  local: { usual: string; sameDay: string | null } | null
  /** Plazo definitivo con la acreditación simulada; null si no hay acreditación. */
  delivery: { text: string; sameDayPossible: boolean } | null
}
