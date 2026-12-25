import type { AnnouncementBarConfig } from "../../announcements/announcement-bar.ts"
import type { CheckoutShippingProvider } from "../checkout-shipping-options.ts"
import type { ShippingBreakdown } from "../shipping-breakdown.ts"
import type { CarrierIssue } from "./carrier-issues.ts"
import type { CarrierQuoteFailure } from "./central-quote-types.ts"
import type { LocalDeliverySettings } from "../local-delivery.ts"
import type { LocalDeliverySchedule } from "../local-delivery-schedule.ts"
import type { StorefrontFlags } from "./flags.ts"
import type { CarrierRules } from "./modalities.ts"
import type { StoreInputs, StoreStatus } from "./store-status.ts"
import type { PackingResponse } from "../../packing/api-types.ts"
import type { ShippingBonusSettings } from "../../store-config.ts"
import type { ShippingOptionInput } from "./option-cards.ts"

/** Contratos de /api/admin/logistics/carriers. */
export interface AdminDocument<T> { document: T; rowVersion: number | null; error: string | null }

export interface CarriersOverview {
  flags: StorefrontFlags
  /** Banderas pedidas en el servidor que no tienen efecto por faltar la multitransporte. */
  blockedFlags: Array<"checkoutSelector" | "announcementBar">
  /** Estado efectivo, calculado en el servidor con lo guardado. */
  store: StoreStatus
  andreani: StoreInputs["andreani"]
  correo: StoreInputs["correo"] & { tariff: { name: string; versionNumber: number; validFrom: string; updatedAt: string; zones: number; national: boolean } | null }
  local: LocalDeliverySettings
  shipping: ShippingBonusSettings
  carriers: AdminDocument<CarrierRules>
  schedule: AdminDocument<LocalDeliverySchedule>
  announcements: AdminDocument<AnnouncementBarConfig>
  serverNow: string
}

/** store: lo que un cliente encontraría ahora. experimental: suma Correo Argentino, fechas y borradores sin guardar. */
export type PreviewMode = "store" | "experimental"

export interface PreviewRequest {
  mode: PreviewMode
  items: Array<{ productId: number; variantId: number | null; quantity: number }>
  destination: { provincia: string; localidad: string; cpDestino: string }
  carriers: Record<CheckoutShippingProvider, boolean>
  /** "AAAA-MM-DDTHH:MM" en hora argentina. La tienda actual usa siempre la hora del servidor. */
  now: string
  accreditedAt: string | null
  payment: "mercadopago" | "transferencia"
  /** Borradores sin guardar que se están probando. */
  rules: CarrierRules
  schedule: LocalDeliverySchedule
}

export interface PreviewCarrier { provider: CheckoutShippingProvider; status: "quoted" | CarrierQuoteFailure; message: string; /** Qué falta resolver; null si cotizó. */ issue: CarrierIssue | null }
export interface PreviewBranch { id: string; nombre: string; direccion: string; localidad: string | null; codigoPostal: string | null; quoteToken: string }
/** Cuatro preguntas distintas sobre un destino: que una tenga respuesta no contesta las demás. */
/** Cinco preguntas independientes: ninguna respuesta se deduce de otra. */
export interface DestinationCheck {
  id: "address" | "zone" | "evidence" | "delivery" | "commercial"
  label: string
  state: "yes" | "no" | "unknown"
  /** Respuesta en palabras cuando "Sí", "No" o "Sin confirmar" no alcanza. */
  answer?: string
  detail: string
}

export interface PreviewResponse {
  mode: PreviewMode
  productsTotal: number
  /** Descuento por transferencia sobre los productos (0 con Mercado Pago). */
  paymentDiscount: number
  options: ShippingOptionInput[]
  /** Cálculo interno de cada opción, por clave. Sólo Admin: nunca forma parte de la cotización pública. */
  breakdowns: Record<string, ShippingBreakdown>
  branches: Record<string, PreviewBranch[]>
  carriers: PreviewCarrier[]
  /** Lo que se sabe del destino para Correo Argentino; null si no participó. */
  destination: DestinationCheck[] | null
  /** Armado en 3D; null si no se pudo calcular. `forCorreo`: es el que usó la cotización de Correo Argentino. */
  packing: (Pick<PackingResponse<ShippingBreakdown>, "plan" | "logistics"> & { forCorreo: boolean }) | null
  local: { usual: string; sameDay: string | null } | null
  /** Plazo definitivo con la acreditación simulada; null si no hay acreditación. */
  delivery: { text: string; sameDayPossible: boolean } | null
}
