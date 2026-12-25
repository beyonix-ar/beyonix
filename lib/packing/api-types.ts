import type { MiCorreoCompatibility, PhysicalShipment } from "./shipment.ts"
import type { PackingConfig, PackingNotice, PackingPlan, WeightMeasurement } from "./types.ts"

/** Cotización de una alternativa con el tarifario propio. Separada del cálculo físico. */
export interface AlternativeQuote {
  status: "quoted" | "unavailable"
  /** Estimación de lo que cobraría el transportista, sin política comercial. */
  carrierCostCents: number | null
  zoneName: string | null
  eta: { minDays: number | null; maxDays: number | null } | null
  message: string | null
  /** Por qué no hay importe; null si lo hay. */
  issue?: "no_coverage" | "weight_out_of_range" | "invalid_tariff" | "multiple_parcels" | "product_data" | "packaging" | "destination" | null
  /** Cómo se llegó al importe. */
  detail?: { rateId: string; minWeightG: number; maxWeightG: number } | null
  /** Respaldo del importe en cotizaciones reales; null si la tarifa no registra ninguna. */
  evidence?: { level: "observed" | "deduced" | "inferred" | "conflict" | "pending"; message: string } | null
}
export interface PackageBilling { volumetricWeightG: number; billableWeightG: number }

/** `Breakdown` lo define quien cotiza: el motor de armado no conoce los precios de venta. */
export interface AlternativeLogistics<Breakdown = never> {
  /** true: no usar el costo ni las medidas para vender o despachar sin revisión. */
  experimental: boolean
  shipment: PhysicalShipment
  miCorreo: MiCorreoCompatibility
  /** Por paquete; null si la tarifa no tiene divisor volumétrico configurado. */
  billing: PackageBilling[] | null
  quote: AlternativeQuote | null
  /** De la tarifa a lo que pagaría el cliente; null si no hay importe o no se pudo leer la configuración de envíos. */
  breakdown?: Breakdown | null
}

/**
 * Coherencia entre provincia, localidad y código postal, y con qué fuente. No
 * dice nada sobre la zona, la tarifa ni si el transportista entrega ahí.
 * verified: coinciden. conflict: el catálogo los contradice. unverified e
 * insufficient: no hay datos con que afirmarlo. unavailable: el catálogo no respondió.
 */
export interface DestinationAddress { status: "verified" | "unverified" | "conflict" | "insufficient" | "unavailable"; source: string | null; message: string }

export interface PackingResponse<Breakdown = never> {
  plan: PackingPlan
  logistics: Record<string, AlternativeLogistics<Breakdown>>
  /** Por qué no hay costo (sin tarifa, simulador desactivado, falta destino…). */
  quoteNotice: PackingNotice | null
  /** null: sin tarifa o sin destino. */
  address?: DestinationAddress | null
}

/** Por qué no se pudo leer o guardar la configuración. Sólo la tabla inexistente habilita el modo navegador. */
export type PackingConfigFailure = "connection" | "permission" | "invalid_document" | "conflict" | "missing_table" | "unexpected"

/**
 * Registro de un armado real. El navegador dice QUÉ armado midió y los
 * valores; la firma, la estimación, la fecha y el autor los pone el servidor.
 */
export interface MeasurementResponse {
  /** Con base de datos, la configuración ya guardada. En modo navegador, null: la guarda quien la pidió. */
  saved: PackingConfigResponse | null
  measurement: WeightMeasurement
}

export interface PackingConfigResponse {
  config: PackingConfig
  rowVersion: number | null
  /** browser: la base todavía no tiene la tabla; se guarda en este navegador. */
  storage: "database" | "browser"
  /** Separa las copias del navegador por administrador y por proyecto. */
  owner: { adminId: string; context: string }
}
