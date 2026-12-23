import "server-only"

import { normalizeAndreaniError, AndreaniError } from "../../andreani/client.ts"
import { declaredValueOf, loadCheckoutItems, normalizeCheckoutQuoteRequest, quoteAndreaniCheckout } from "../../andreani/checkout-quote.ts"
import { getPublicCheckoutCarriers, quoteCorreoArgentinoCheckout } from "../../correo-argentino/checkout-quote.ts"
import { CorreoArgentinoError, normalizeCorreoArgentinoError } from "../../correo-argentino/client.ts"
import { getSiteSettings } from "../../site-settings.ts"
import { createAdminClient } from "../../supabase/admin.ts"
import type { CheckoutCarrierProvider, CheckoutShippingProvider } from "../checkout-shipping-options.ts"
import { quoteLocalDeliveryForDestination } from "../local-delivery.ts"
import { getLocalDeliverySettings } from "../local-delivery-settings.ts"
import type { QuoteFailureReason } from "../quote-failure.ts"
import { loadLogisticsDocument, type LogisticsSection } from "./config-server.ts"
import { ALL_QUOTE_CARRIERS, type CarrierQuoteFailure, type CentralQuoteResponse, type LocalQuote } from "./central-quote-types.ts"
import { toPublicAndreaniOptions, toPublicCorreoOptions } from "./public-options.ts"
import { filterEnabledModalities, loadLocalAvailability } from "./storefront.ts"

/**
 * Cotización centralizada del checkout: consulta a cada operador por separado,
 * con un tiempo máximo que incluye TODOS sus pasos (disponibilidad,
 * configuración, cobertura y tarifa). Que uno falle o tarde no afecta al
 * resto, y "sin cobertura" sólo se informa cuando el operador realmente no
 * cubre el destino. No calcula tarifas: reutiliza las integraciones, sus
 * precios y sus tokens firmados.
 */
export const CARRIER_QUOTE_TIMEOUT_MS = 25_000

export interface CentralQuoteDependencies {
  andreani?: (payload: never, signal: AbortSignal) => Promise<ReturnType<typeof toPublicAndreaniOptions>>
  correo?: (payload: never, signal: AbortSignal) => Promise<ReturnType<typeof toPublicCorreoOptions>>
  correoEnabled?: (signal: AbortSignal) => Promise<boolean>
  local?: (payload: unknown, signal: AbortSignal) => Promise<LocalQuote | null>
  timeoutMs?: number
}

export class CarrierTimeoutError extends Error {}

/**
 * `signal` se cancela al vencer o cuando se cancela `parent` (se fue quien
 * preguntó): corta las solicitudes en curso y una respuesta tardía se descarta.
 */
export async function withTimeout<T>(work: (signal: AbortSignal) => Promise<T>, timeoutMs: number, parent?: AbortSignal): Promise<T> {
  const controller = new AbortController()
  if (parent?.aborted) controller.abort()
  controller.signal.throwIfAborted()
  let timer: ReturnType<typeof setTimeout> | undefined
  let cancel = () => {}
  try {
    return await Promise.race([
      work(controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new CarrierTimeoutError("CARRIER_TIMEOUT")) }, timeoutMs)
        cancel = () => { controller.abort(); reject(controller.signal.reason) }
        parent?.addEventListener("abort", cancel, { once: true })
      }),
    ])
  } finally {
    clearTimeout(timer)
    parent?.removeEventListener("abort", cancel)
  }
}

const REASON_STATUS: Record<QuoteFailureReason, CarrierQuoteFailure> = {
  destination: "invalid_destination", cart: "invalid_cart", product_data: "product_data", packaging: "packaging",
}

/** Error del proveedor → motivo que entiende la interfaz. */
export function classifyCarrierFailure(provider: CheckoutShippingProvider, error: unknown): CarrierQuoteFailure {
  if (error instanceof CarrierTimeoutError) return "timeout"
  if ((error instanceof AndreaniError || error instanceof CorreoArgentinoError) && error.reason) return REASON_STATUS[error.reason]
  const { code } = provider === "correo_argentino" ? normalizeCorreoArgentinoError(error) : normalizeAndreaniError(error)
  switch (code) {
    case "VALIDATION_ERROR": return "no_coverage"
    case "PROVIDER_DISABLED": return "disabled"
    case "CONFIGURATION_ERROR":
    case "PRODUCTION_BLOCKED": return "configuration"
    case "TIMEOUT": return "timeout"
    case "SERVICE_UNAVAILABLE":
    case "RATE_LIMITED": return "unavailable"
    default: return "error"
  }
}

/** Esperable (no es una falla que haya que revisar en los registros). */
const EXPECTED: ReadonlySet<CarrierQuoteFailure> = new Set(["no_coverage", "disabled", "invalid_destination", "invalid_cart"])

/** Lecturas de Transportistas con el cliente de esta consulta: se cancelan con ella. */
const documentsFrom = (admin: ReturnType<typeof createAdminClient>) => ({ loadDocument: <K extends LogisticsSection>(section: K) => loadLogisticsDocument(section, admin) })

async function quoteLocal(payload: unknown, signal: AbortSignal): Promise<LocalQuote | null> {
  const request = normalizeCheckoutQuoteRequest(payload)
  const now = new Date()
  const admin = createAdminClient({ signal })
  const [settings, items] = await Promise.all([getLocalDeliverySettings(admin), loadCheckoutItems(request, admin)])
  const available = await loadLocalAvailability(settings, now, documentsFrom(admin))
  if (!available) return null
  // El subtotal sale del catálogo: el navegador no manda importes.
  const quote = quoteLocalDeliveryForDestination(available.settings, request, declaredValueOf(items))
  return quote ? { price: quote.costCharged, listPrice: settings.customerPrice, freeThreshold: settings.freeThreshold, promise: available.promise } : null
}

/**
 * Productos y configuración se leen una vez, acá, y el cotizador los reutiliza:
 * valen sólo para esta solicitud. Forman parte de la clave de lo ya cotizado:
 * si cambian, no sirve. Crear el pedido y pagar vuelven a leer y validar todo.
 */
async function quoteAndreani(payload: never, signal: AbortSignal) {
  const request = normalizeCheckoutQuoteRequest(payload)
  const admin = createAdminClient({ signal })
  const [settings, items] = await Promise.all([getSiteSettings({ fresh: true, admin }), loadCheckoutItems(request, admin)])
  signal.throwIfAborted()
  const quoted = await quoteAndreaniCheckout(payload, {
    signal,
    getAndreaniCommercialSettings: async () => settings.andreaniCommercial,
    getShippingSettings: async () => settings.shipping,
    loadItems: async () => items,
    pricingContext: JSON.stringify([settings.shipping, items]),
  })
  return toPublicAndreaniOptions(payload, await filterEnabledModalities("andreani", quoted, documentsFrom(admin)))
}

async function quoteCorreo(payload: never, signal: AbortSignal) {
  const quoted = await quoteCorreoArgentinoCheckout(payload, { signal })
  return toPublicCorreoOptions(payload, await filterEnabledModalities("correo_argentino", quoted, documentsFrom(createAdminClient({ signal }))))
}

/** Con `signal` cancelada (quien preguntó se fue) rechaza en lugar de responder. */
export async function quoteAllCarriers(
  payload: never, dependencies: CentralQuoteDependencies = {}, carriers: readonly CheckoutShippingProvider[] = ALL_QUOTE_CARRIERS, signal?: AbortSignal,
): Promise<CentralQuoteResponse> {
  const timeoutMs = dependencies.timeoutMs ?? CARRIER_QUOTE_TIMEOUT_MS
  const correoEnabled = dependencies.correoEnabled ?? (async (expired: AbortSignal) => (await getPublicCheckoutCarriers({ signal: expired })).correoArgentino)
  const failed = (provider: CheckoutShippingProvider, error: unknown) => {
    const status = classifyCarrierFailure(provider, error)
    if (!EXPECTED.has(status)) console.warn("CENTRAL_QUOTE_CARRIER_FAILED", { provider, status })
    return status
  }
  /** `null` = deshabilitado. */
  const run = async <T>(provider: CheckoutCarrierProvider, work: (signal: AbortSignal) => Promise<T[] | null>) => {
    if (!carriers.includes(provider)) return { status: "not_requested" as const, options: [] }
    try {
      const options = await withTimeout(work, timeoutMs, signal)
      if (options === null) return { status: "disabled" as const, options: [] }
      return options.length ? { status: "quoted" as const, options } : { status: "no_coverage" as const, options: [] }
    } catch (error) {
      if (signal?.aborted) throw error
      return { status: failed(provider, error), options: [] }
    }
  }
  const runLocal = async (): Promise<CentralQuoteResponse["beyonix"]> => {
    const without = { price: null, listPrice: null, freeThreshold: null, promise: null }
    if (!carriers.includes("beyonix")) return { status: "not_requested", ...without }
    try {
      const quote = await withTimeout((expired) => (dependencies.local ?? quoteLocal)(payload, expired), timeoutMs, signal)
      return quote ? { status: "quoted", ...quote } : { status: "no_coverage", ...without }
    } catch (error) {
      if (signal?.aborted) throw error
      return { status: failed("beyonix", error), ...without }
    }
  }
  const [andreani, correoArgentino, beyonix] = await Promise.all([
    run("andreani", (expired) => (dependencies.andreani ?? quoteAndreani)(payload, expired)),
    run("correo_argentino", async (expired) => {
      if (!(await correoEnabled(expired))) return null
      expired.throwIfAborted()
      return (dependencies.correo ?? quoteCorreo)(payload, expired)
    }),
    runLocal(),
  ])
  return { ok: true, serverNow: new Date().toISOString(), andreani, correoArgentino, beyonix }
}
