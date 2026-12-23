import type { CheckoutQuoteRawOption, CorreoArgentinoQuoteRawOption } from "../../andreani/checkout-quote-client.ts"
import type { CheckoutShippingProvider } from "../checkout-shipping-options.ts"
import type { PublicLocalPromise } from "./local-promise.ts"

/** Contrato de POST /api/shipping/quote, compartido por servidor y navegador. */
export type CarrierQuoteFailure =
  /** El operador no llega a ese destino. */
  | "no_coverage"
  /** No se vende (interruptor o modalidades). */
  | "disabled"
  | "invalid_destination"
  | "invalid_cart"
  /** Falta peso o medidas de un producto. */
  | "product_data"
  /** El paquete no entra en los límites del operador. */
  | "packaging"
  /** Falta configuración de la integración. */
  | "configuration"
  | "timeout"
  /** El operador informó una indisponibilidad temporal. */
  | "unavailable"
  | "error"
export type CarrierQuoteStatus = "quoted" | "not_requested" | CarrierQuoteFailure

export const ALL_QUOTE_CARRIERS: readonly CheckoutShippingProvider[] = ["andreani", "correo_argentino", "beyonix"]

export interface LocalQuote {
  price: number
  /** Precio sin el beneficio por compra mínima. */
  listPrice: number
  /** Compra mínima desde la que es gratis. */
  freeThreshold: number
  promise: PublicLocalPromise | null
}

export interface CentralQuoteResponse {
  ok: true
  /** Hora del servidor al responder. */
  serverNow: string
  andreani: { status: CarrierQuoteStatus; options: CheckoutQuoteRawOption[] }
  correoArgentino: { status: CarrierQuoteStatus; options: CorreoArgentinoQuoteRawOption[] }
  beyonix: { status: CarrierQuoteStatus } & (LocalQuote | { [Key in keyof LocalQuote]: null })
}

/** Precio vigente para elegir: se vuelve a consultar antes de que venza el token firmado (30 minutos). */
export const CENTRAL_QUOTE_VALIDITY_MS = 10 * 60_000

const STATUSES: readonly string[] = ["quoted", "not_requested", "no_coverage", "disabled", "invalid_destination", "invalid_cart", "product_data", "packaging", "configuration", "timeout", "unavailable", "error"]
const hasStatus = (value: unknown): value is { status: string } => Boolean(value && typeof value === "object" && "status" in value && STATUSES.includes(String(value.status)))
const isCarrier = (value: unknown) => hasStatus(value) && "options" in value && Array.isArray(value.options)
const isLocal = (value: unknown) => hasStatus(value) && "price" in value && (value.status === "quoted" ? typeof value.price === "number" && Number.isFinite(value.price) && value.price >= 0 : value.price === null)

export function parseCentralQuote(value: unknown): CentralQuoteResponse | null {
  if (!value || typeof value !== "object" || !("ok" in value) || value.ok !== true) return null
  if (!("andreani" in value) || !isCarrier(value.andreani) || !("correoArgentino" in value) || !isCarrier(value.correoArgentino)) return null
  if (!("beyonix" in value) || !isLocal(value.beyonix)) return null
  if (!("serverNow" in value) || typeof value.serverNow !== "string" || !Number.isFinite(Date.parse(value.serverNow))) return null
  return value as CentralQuoteResponse
}

const TEMPORARY: readonly CarrierQuoteStatus[] = ["timeout", "unavailable", "error"]

export interface CentralQuoteNotice { tone: "info" | "error"; message: string; canRetry: boolean }

/** Aviso del checkout según lo que respondió cada operador; null si no hay nada que decir. */
export function centralQuoteNotice(statuses: readonly CarrierQuoteStatus[]): CentralQuoteNotice | null {
  const has = (...wanted: CarrierQuoteStatus[]) => statuses.some((status) => wanted.includes(status))
  if (has("quoted")) {
    return has(...TEMPORARY) ? { tone: "info", message: "Algunas opciones de envío no respondieron. Podés elegir entre las disponibles o volver a consultar.", canRetry: true } : null
  }
  const failure = (message: string, canRetry = false): CentralQuoteNotice => ({ tone: "error", message, canRetry })
  if (has("invalid_cart")) return failure("El carrito cambió. Actualizá la página para volver a consultar los envíos.")
  if (has("invalid_destination")) return failure("Revisá la provincia, la localidad y el código postal: no coinciden entre sí.")
  if (has(...TEMPORARY)) return failure("No pudimos consultar los envíos en este momento. Volvé a intentarlo.", true)
  if (has("product_data", "packaging")) return failure("No podemos calcular el envío de este carrito automáticamente. Escribinos para coordinarlo.")
  if (has("configuration")) return failure("Los envíos no están disponibles temporalmente. Volvé a intentarlo más tarde.", true)
  return failure("No encontramos envíos disponibles para este destino. Revisá la localidad y el código postal.")
}

/** Espera del navegador: supera los 25 s que el servidor le da a cada operador. */
export const CENTRAL_QUOTE_TIMEOUT_MS = 35_000

export class CentralQuoteError extends Error {}

/**
 * Consulta UN operador: el checkout pide cada uno por separado, así el más
 * lento no demora a los que ya respondieron. Se cancela con `signal`.
 */
export async function fetchCentralQuote(payload: object, carrier: CheckoutShippingProvider, signal: AbortSignal): Promise<CentralQuoteResponse> {
  const response = await fetch("/api/shipping/quote", { method: "POST", cache: "no-store", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...payload, carriers: [carrier] }), signal })
  const quote = response.ok ? parseCentralQuote(await response.json().catch(() => null)) : null
  if (!quote) throw new CentralQuoteError("CENTRAL_QUOTE_FAILED")
  return quote
}
