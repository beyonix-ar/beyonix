/**
 * Transportistas externos de BEYONIX (Envío BEYONIX es entrega propia y vive
 * en lib/shipping/local-delivery.ts).
 *
 * El nombre del transportista es un dato administrativo: la tienda sólo
 * muestra modalidades genéricas ("Envío a domicilio", "Entrega en sucursal") y la
 * trazabilidad interna (pedidos, etiquetas, seguimiento) conserva el
 * transportista real de cada envío.
 */

export const SHIPPING_CARRIER_IDS = ["andreani", "correo_argentino"] as const
export type ShippingCarrierId = (typeof SHIPPING_CARRIER_IDS)[number]

export function isShippingCarrierId(value: unknown): value is ShippingCarrierId {
  return typeof value === "string" && (SHIPPING_CARRIER_IDS as readonly string[]).includes(value)
}

/**
 * Capacidad de una integración:
 * - "integrated": implementada y usada por los flujos de BEYONIX;
 * - "api": la API oficial la ofrece y el cliente de BEYONIX la implementa,
 *   pero todavía no está conectada a los flujos operativos;
 * - "platform": se gestiona en la plataforma web del transportista;
 * - "unsupported": la documentación oficial no la ofrece por API.
 */
export type CarrierCapabilityState = "integrated" | "api" | "platform" | "unsupported"

/**
 * Hasta dónde puede venderse con el transportista:
 * - "production": checkout, pedidos y despacho integrados de punta a punta;
 * - "test_only": checkout y pedidos integrados, despacho todavía no: sólo
 *   puede activarse en el ambiente TEST con autorización explícita de
 *   laboratorio (nunca en PROD);
 * - "none": no se puede activar.
 */
export type CarrierCheckoutStage = "production" | "test_only" | "none"

export const CARRIER_CAPABILITY_KEYS = [
  "quote",
  "homeDelivery",
  "branchDelivery",
  "shipmentCreation",
  "label",
  "tracking",
  "cancellation",
  "returns",
] as const
export type CarrierCapability = (typeof CARRIER_CAPABILITY_KEYS)[number]

export const CARRIER_CAPABILITY_LABELS: Record<CarrierCapability, string> = {
  quote: "Cotización",
  homeDelivery: "Entrega a domicilio",
  branchDelivery: "Entrega en sucursal",
  shipmentCreation: "Generación de envíos",
  label: "Etiquetas",
  tracking: "Seguimiento",
  cancellation: "Cancelaciones",
  returns: "Devoluciones y reemplazos",
}

export interface ShippingCarrierDefinition {
  id: ShippingCarrierId
  /** Nombre administrativo. Nunca se muestra en la tienda. */
  adminName: string
  integration: string
  checkoutStage: CarrierCheckoutStage
  /** Servicios que el cliente puede elegir (nombres genéricos). */
  services: readonly string[]
  capabilities: Record<CarrierCapability, CarrierCapabilityState>
  /** Funcionalidades pendientes de habilitación (Admin). */
  pending: readonly string[]
}

export const SHIPPING_CARRIERS: Record<ShippingCarrierId, ShippingCarrierDefinition> = {
  andreani: {
    id: "andreani",
    adminName: "Andreani",
    integration: "API Andreani (B2C)",
    checkoutStage: "production",
    services: ["Envío a domicilio", "Entrega en sucursal"],
    capabilities: {
      quote: "integrated",
      homeDelivery: "integrated",
      branchDelivery: "integrated",
      shipmentCreation: "integrated",
      label: "integrated",
      tracking: "integrated",
      cancellation: "platform",
      returns: "integrated",
    },
    pending: ["Validar en PROD la combinación de credenciales, contrato y sucursal."],
  },
  correo_argentino: {
    id: "correo_argentino",
    adminName: "Correo Argentino",
    integration: "API MiCorreo (PAQ.AR API 2.0 preparada aparte)",
    checkoutStage: "test_only",
    services: ["Envío clásico", "Envío expreso", "Envío a domicilio", "Entrega en sucursal"],
    // MiCorreo (2026-05-18): /rates, /rates/packages, /rates/calculate,
    // /agencies, /users/validate, /shipping/import y /shipping/tracking. Sin
    // etiqueta, cancelación ni logística inversa. PAQ.AR API 2.0 (abril 2023)
    // documenta rótulos y cancelación, pero con otro acuerdo comercial y sin
    // compatibilidad confirmada con MiCorreo: queda como cliente aparte.
    capabilities: {
      quote: "integrated",
      homeDelivery: "integrated",
      branchDelivery: "integrated",
      shipmentCreation: "api",
      label: "api",
      tracking: "api",
      cancellation: "api",
      returns: "unsupported",
    },
    pending: [
      "Credenciales oficiales MiCorreo TEST/PROD y CP de origen.",
      "Despacho: importación desde el tablero de despacho y carga del número de envío (MiCorreo no lo devuelve).",
      "Etiquetas y cancelación: sólo PAQ.AR (acuerdo y API-Key aparte); compatibilidad con MiCorreo sin confirmar.",
      "Seguimiento automático y avisos al cliente.",
      "Devoluciones y reemplazos: no documentados por ninguna de las dos API.",
      "Facturación y pago de los envíos: no documentados por API.",
    ],
  },
}
