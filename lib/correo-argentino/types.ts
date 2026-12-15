/**
 * Tipos de la API MiCorreo de Correo Argentino.
 *
 * Fuente única: "Correo Argentino - API MiCorreo" (documento oficial del
 * 2026-05-18, publicado en https://www.correoargentino.com.ar/MiCorreo/public/mi-correo).
 * Sólo se modela lo que ese documento describe: token, registro/validación de
 * usuario, sucursales, cotización (simple y multi-paquete), importación de
 * envíos y seguimiento. La API MiCorreo NO documenta etiquetas, cancelaciones
 * ni logística inversa: esas operaciones se gestionan en la plataforma
 * MiCorreo (ver CORREO_ARGENTINO_CAPABILITIES en lib/shipping/carriers.ts).
 */

export type CorreoArgentinoEnvironment = "TEST" | "PROD"

/** "D" entrega a domicilio, "S" entrega en sucursal (campo `deliveredType` / `deliveryType`). */
export type CorreoArgentinoDeliveredType = "D" | "S"

/**
 * Códigos de producto que devuelve la cotización oficial: "CP" Correo
 * Argentino Clásico y "EP" Correo Argentino Expreso.
 */
export type CorreoArgentinoProductType = "CP" | "EP"

export type CorreoArgentinoErrorCode =
  | "CONFIGURATION_ERROR"
  | "PRODUCTION_BLOCKED"
  | "VALIDATION_ERROR"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "REQUEST_FAILED"
  | "CONFLICT"
  | "RATE_LIMITED"
  | "SERVICE_UNAVAILABLE"
  | "TIMEOUT"
  | "INVALID_RESPONSE"

export interface CorreoArgentinoSafeError {
  code: CorreoArgentinoErrorCode
  message: string
  status: number | null
  retryable: boolean
}

/** Dimensiones de un paquete: gramos y centímetros enteros, como exige la API. */
export interface CorreoArgentinoPackageDimensions {
  weightGrams: number
  heightCm: number
  widthCm: number
  lengthCm: number
}

export interface CorreoArgentinoRateRequest {
  postalCodeOrigin: string
  postalCodeDestination: string
  /** Sin valor, la API devuelve domicilio y sucursal en la misma respuesta. */
  deliveredType?: CorreoArgentinoDeliveredType
  dimensions: CorreoArgentinoPackageDimensions
}

export interface CorreoArgentinoPackagesRateRequest {
  postalCodeOrigin: string
  postalCodeDestination: string
  deliveredType?: CorreoArgentinoDeliveredType
  packages: Array<CorreoArgentinoPackageDimensions & { quantity: number }>
}

export interface CorreoArgentinoRate {
  deliveredType: CorreoArgentinoDeliveredType
  productType: CorreoArgentinoProductType
  productName: string
  /** Importe informado por Correo Argentino, sin transformar. */
  price: number
  deliveryTimeMin: number | null
  deliveryTimeMax: number | null
}

export interface CorreoArgentinoRateResponse {
  customerId: string
  validTo: string | null
  rates: CorreoArgentinoRate[]
}

export interface CorreoArgentinoPackagesRateResponse extends CorreoArgentinoRateResponse {
  /** Paquete lógico resultante del apilamiento que hizo Correo Argentino. */
  stackedDimensions: { weight: number; height: number; width: number; length: number } | null
}

/** Paquete lógico resultante de /rates/calculate (gramos y centímetros). */
export interface CorreoArgentinoStackedPackage {
  weight: number
  height: number
  width: number
  length: number
}

export interface CorreoArgentinoValidatedUser {
  customerId: string
  createdAt: string | null
}

export interface CorreoArgentinoAddress {
  streetName: string | null
  streetNumber: string | null
  floor: string | null
  apartment: string | null
  locality: string | null
  city: string | null
  province: string | null
  provinceCode: string | null
  postalCode: string | null
}

export interface CorreoArgentinoAgencyHours {
  start: string
  end: string
}

export type CorreoArgentinoWeekday =
  | "sunday" | "monday" | "tuesday" | "wednesday" | "thursday" | "friday" | "saturday" | "holidays"

export interface CorreoArgentinoAgency {
  code: string
  name: string
  services: { packageReception: boolean; pickupAvailability: boolean }
  address: CorreoArgentinoAddress
  latitude: number | null
  longitude: number | null
  hours: Partial<Record<CorreoArgentinoWeekday, CorreoArgentinoAgencyHours | null>>
  status: string | null
}

export type CorreoArgentinoAgencyService = "package_reception" | "pickup_availability"

export interface CorreoArgentinoShipmentAddress {
  streetName: string
  streetNumber: string
  floor?: string | null
  apartment?: string | null
  city: string
  provinceCode: string
  postalCode: string
}

export interface CorreoArgentinoSender {
  name: string | null
  phone: string | null
  cellPhone: string | null
  email: string | null
  originAddress: CorreoArgentinoShipmentAddress | null
}

export interface CorreoArgentinoImportShipmentInput {
  /** Identificador externo de la orden: la API rechaza una segunda importación con el mismo valor. */
  extOrderId: string
  /** Número visible en MiCorreo. */
  orderNumber: string
  /** Sin remitente, se envían los campos en null como en el ejemplo oficial (datos de la cuenta). */
  sender?: CorreoArgentinoSender | null
  recipient: {
    name: string
    phone?: string | null
    cellPhone?: string | null
    email: string
  }
  deliveryType: CorreoArgentinoDeliveredType
  productType: CorreoArgentinoProductType
  /** Código de sucursal: obligatorio sólo para entrega en sucursal. */
  agency?: string | null
  /** Obligatorio para entrega a domicilio. */
  address?: CorreoArgentinoShipmentAddress | null
  declaredValue: number
  dimensions: CorreoArgentinoPackageDimensions
}

export type CorreoArgentinoImportShipmentResult =
  | { status: "imported"; createdAt: string }
  /** La API respondió "La orden ya fue importada con anterioridad": reintento idempotente. */
  | { status: "already_imported" }

export interface CorreoArgentinoTrackingEvent {
  event: string
  /** Fecha tal como la informa la API ("dd-mm-aaaa hh:mm"). */
  rawDate: string
  /** Instante UTC interpretado en hora argentina (-03:00); null si el formato no es el documentado. */
  occurredAt: string | null
  branch: string | null
  status: string | null
  sign: string | null
}

export interface CorreoArgentinoTrackingResult {
  id: string | null
  productId: string | null
  trackingNumber: string
  events: CorreoArgentinoTrackingEvent[]
}

export interface CorreoArgentinoIntegrationStatus {
  environment: CorreoArgentinoEnvironment | "INVALID"
  configured: boolean
  message: string
}

export interface CorreoArgentinoConnectionTestResult {
  status: "success" | "error"
  environment: CorreoArgentinoEnvironment
  testedAt: string
  message: string
}
