import "server-only"

import { declaredValueOf, loadCheckoutItems, normalizeCheckoutQuoteRequest, quoteAndreaniCheckout, type LoadedCheckoutQuoteItem } from "../../andreani/checkout-quote.ts"
import { formatAndreaniBranchAddress } from "../../andreani/branch-address.ts"
import { calculateTransferDiscount } from "../../payments/transfer.ts"
import { toCorreoArgentinoProvinceCode } from "../../correo-argentino/provinces.ts"
import { loadPackingConfig, runPacking } from "../../correo-argentino/simulator/packing-server.ts"
import { loadSettings, loadTariffs, type SupabaseAdmin } from "../../correo-argentino/simulator/server.ts"
import { getSiteSettings } from "../../site-settings.ts"
import { createAdminClient } from "../../supabase/admin.ts"
import { calculateCustomerShippingCost, hasShippingBonus, type ShippingBonusSettings } from "../../store-config.ts"
import { quoteLocalDeliveryForDestination, type LocalDeliverySettings } from "../local-delivery.ts"
import { getLocalDeliverySettings } from "../local-delivery-settings.ts"
import { canStillArriveToday, deliveryWindow, formatDeliveryWindow, isCalendarDate, isSuspendedOn, localDeliveryPromise, parseLocalSchedule, toLocalClock } from "../local-delivery-schedule.ts"
import { buildShippingPriceBreakdown, fromCents, markupPercentToBasisPoints } from "../shipping-pricing.ts"
import { getShippingQuoteSettings } from "../shipping-quote-settings.ts"
import type { PreviewBranch, PreviewCarrier, PreviewRequest, PreviewResponse } from "./admin-types.ts"
import { classifyCarrierFailure, withTimeout, CARRIER_QUOTE_TIMEOUT_MS } from "./central-quote.ts"
import type { CarrierQuoteFailure } from "./central-quote-types.ts"
import { parseCarrierRules } from "./modalities.ts"
import { invalidConfig, strictBoolean, strictRecord, strictText } from "./parse.ts"
import type { ShippingOptionInput } from "./option-cards.ts"

/**
 * Vista previa del checkout: cotiza con las mismas reglas y sin efectos. No
 * crea pedidos ni reservas, no inicia pagos, no genera envíos y no registra
 * la consulta a Andreani en el historial de cotizaciones.
 */
export function parseArgentinaDateTime(value: unknown, label: string): Date {
  if (typeof value !== "string" || !isCalendarDate(value.slice(0, 10)) || !/^T([01]\d|2[0-3]):[0-5]\d$/.test(value.slice(10))) invalidConfig(`${label}: completá fecha y hora.`)
  // Argentina no tiene horario de verano: UTC-3 todo el año.
  return new Date(`${value}:00-03:00`)
}

export function parsePreviewRequest(value: unknown): PreviewRequest {
  const source = strictRecord(value, ["items", "destination", "carriers", "now", "accreditedAt", "payment", "rules", "schedule"], "Vista previa")
  if (!Array.isArray(source.items) || source.items.length === 0 || source.items.length > 30) invalidConfig("Elegí entre 1 y 30 productos.")
  const id = (raw: unknown): raw is number => typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0
  const items = source.items.map((raw) => {
    const item = strictRecord(raw, ["productId", "variantId", "quantity"], "Producto")
    if (!id(item.productId) || (item.variantId !== null && !id(item.variantId)) || !id(item.quantity) || item.quantity > 99) invalidConfig("Revisá los productos y cantidades.")
    return { productId: item.productId, variantId: item.variantId, quantity: item.quantity }
  })
  const destination = strictRecord(source.destination, ["provincia", "localidad", "cpDestino"], "Destino")
  const cpDestino = strictText(destination.cpDestino, "Código postal", 8)
  if (!/^\d{4}$/.test(cpDestino)) invalidConfig("El código postal tiene que tener 4 números.")
  const provincia = strictText(destination.provincia, "Provincia", 80), localidad = strictText(destination.localidad, "Localidad", 120)
  if (!provincia || !localidad) invalidConfig("Completá provincia y localidad.")
  const carriers = strictRecord(source.carriers, ["beyonix", "correo_argentino", "andreani"], "Transportistas")
  if (source.payment !== "mercadopago" && source.payment !== "transferencia") invalidConfig("Elegí un medio de pago.")
  parseArgentinaDateTime(source.now, "Fecha simulada")
  if (source.accreditedAt !== null) parseArgentinaDateTime(source.accreditedAt, "Acreditación")
  return {
    items, destination: { provincia, localidad, cpDestino },
    carriers: { beyonix: strictBoolean(carriers.beyonix, "Envío BEYONIX"), correo_argentino: strictBoolean(carriers.correo_argentino, "Correo Argentino"), andreani: strictBoolean(carriers.andreani, "Andreani") },
    now: source.now as string, accreditedAt: source.accreditedAt as string | null, payment: source.payment,
    rules: parseCarrierRules(source.rules), schedule: parseLocalSchedule(source.schedule),
  }
}

interface CarrierResult { options: ShippingOptionInput[]; branches?: Record<string, PreviewBranch[]>; carrier: PreviewCarrier }

/** Transportistas: tarifa cotizada → precio al cliente con la bonificación nacional vigente. */
function priced(productsTotal: number, price: number, shipping: ShippingBonusSettings) {
  return { finalPrice: calculateCustomerShippingCost(productsTotal, price, shipping), previousPrice: hasShippingBonus(productsTotal, shipping) ? price : null }
}

async function previewAndreani(request: PreviewRequest, items: LoadedCheckoutQuoteItem[], productsTotal: number, shipping: ShippingBonusSettings, signal: AbortSignal): Promise<CarrierResult> {
  const quoted = await quoteAndreaniCheckout({ ...request.destination, items: request.items }, {
    // Se puede probar aunque hoy esté desactivado para la venta.
    getAndreaniCommercialSettings: async () => ({ enabled: true }),
    recordQuote: async () => {},
    // Caché y consultas en curso propias: no se mezcla con las cotizaciones de clientes.
    scope: "preview",
    // Lo que ya leyó esta vista previa; forma parte de la clave de su caché.
    getShippingSettings: async () => shipping,
    loadItems: async () => items,
    pricingContext: JSON.stringify([shipping, items]),
    signal,
  })
  const allowed = quoted.filter((option) => (option.type === "domicilio" ? request.rules.andreani.home : request.rules.andreani.branch))
  const branches = allowed.find((option) => option.type === "sucursal")?.branches ?? []
  return {
    options: allowed.map((option) => ({ key: `andreani:${option.type}`, provider: "andreani", modality: option.type, eta: null, ...priced(productsTotal, option.price, shipping) })),
    branches: { "andreani:sucursal": branches.map((branch) => ({ id: String(branch.id), nombre: branch.descripcion, direccion: formatAndreaniBranchAddress(branch.direccion), localidad: branch.direccion.localidad, codigoPostal: branch.direccion.codigoPostal || null, quoteToken: "" })) },
    carrier: allowed.length
      ? { provider: "andreani", status: "quoted", message: "Cotizado con la API de Andreani." }
      : { provider: "andreani", status: "disabled", message: "No quedan modalidades habilitadas para este destino." },
  }
}

/** Correo Argentino: motor 3D + tarifario propio experimental. Sólo domicilio y un único bulto. */
async function previewCorreo(admin: SupabaseAdmin, adminId: string, request: PreviewRequest, productsTotal: number, shipping: ShippingBonusSettings, signal?: AbortSignal): Promise<CarrierResult> {
  const without = (status: PreviewCarrier["status"], message: string): CarrierResult => ({ options: [], carrier: { provider: "correo_argentino", status, message } })
  if (!request.rules.correoArgentino.home) return without("disabled", "Domicilio está deshabilitado. La sucursal todavía no tiene tarifa verificada.")
  const provinceCode = toCorreoArgentinoProvinceCode(request.destination.provincia)
  if (!provinceCode) return without("no_coverage", "La provincia no está en el tarifario.")
  const [settings, tariffs, packing, quoteSettings] = await Promise.all([loadSettings(admin), loadTariffs(admin), loadPackingConfig(admin, adminId), getShippingQuoteSettings()])
  if (settings.mode !== "simulation") return without("disabled", "El simulador de Correo Argentino está desactivado en su Configuración.")
  const tariff = tariffs.find((item) => item.id === settings.activeTariffVersionId) ?? tariffs.find((item) => item.status === "published") ?? tariffs.find((item) => item.status === "draft")
  if (!tariff) return without("disabled", "Falta un tarifario: generalo desde el simulador de Correo Argentino.")
  const result = await runPacking(admin, {
    items: request.items.map((item) => ({ ...item, simulationRule: null })), mode: "auto", boxId: null, extraProtectionCm: 0, manual: null, config: packing.config,
    quote: { tariffId: tariff.id, service: "paqar_clasico", deliveryMode: "home", destination: { postalCode: request.destination.cpDestino, provinceCode, locality: request.destination.localidad } },
  }, signal)
  const chosen = result.plan.recommendedId ? result.logistics[result.plan.recommendedId] : null
  if (!chosen?.quote || chosen.quote.status !== "quoted" || chosen.quote.carrierCostCents === null) {
    return without("no_coverage", chosen?.quote?.message ?? result.quoteNotice?.message ?? "No hay un importe del tarifario para este envío.")
  }
  const { logisticsCents } = buildShippingPriceBreakdown(fromCents(chosen.quote.carrierCostCents), markupPercentToBasisPoints(quoteSettings.logisticsMarkupPercent))
  const eta = chosen.quote.eta?.maxDays ? { minDays: chosen.quote.eta.minDays, maxDays: chosen.quote.eta.maxDays, businessDays: true } : null
  return {
    options: [{ key: "correo_argentino:clasico:domicilio", provider: "correo_argentino", modality: "domicilio", service: "Envío clásico", eta, experimental: true, ...priced(productsTotal, fromCents(logisticsCents), shipping) }],
    carrier: { provider: "correo_argentino", status: "quoted", message: `Tarifario experimental “${tariff.name}”${tariff.status === "draft" ? " (borrador)" : ""}. ${chosen.quote.evidence?.message ?? ""}`.trim() },
  }
}

function previewLocal(request: PreviewRequest, settings: LocalDeliverySettings, productsTotal: number, now: Date): CarrierResult {
  const without = (status: PreviewCarrier["status"], message: string): CarrierResult => ({ options: [], carrier: { provider: "beyonix", status, message } })
  if (isSuspendedOn(request.schedule, toLocalClock(now).date)) return without("disabled", "La cadetería está suspendida en la fecha simulada.")
  const quote = quoteLocalDeliveryForDestination({ ...settings, enabled: true }, request.destination, productsTotal)
  if (!quote) return without("no_coverage", "Sólo se ofrece en Rosario, Santa Fe, con un código postal habilitado: el cliente no ve esta opción.")
  const promise = localDeliveryPromise(request.schedule, now)
  return {
    options: [{
      key: "beyonix:domicilio", provider: "beyonix", modality: "domicilio", finalPrice: quote.costCharged, previousPrice: quote.freeShipping ? settings.customerPrice : null,
      eta: promise && !promise.shifted ? { minDays: promise.minBusinessDays, maxDays: promise.maxBusinessDays, businessDays: true } : null,
      etaLabel: promise?.shifted ? promise.usual : null, note: promise?.sameDay ?? null,
    }],
    carrier: { provider: "beyonix", status: "quoted", message: "Código postal habilitado." },
  }
}

const FAILURE_TEXT: Record<CarrierQuoteFailure, string> = {
  no_coverage: "No ofrece envíos para este destino.", disabled: "La integración no está disponible.",
  invalid_destination: "La provincia, la localidad y el código postal no coinciden.", invalid_cart: "El carrito no es válido para cotizar.",
  product_data: "Falta el peso o las medidas de un producto.", packaging: "El paquete supera los límites del operador.",
  configuration: "Falta configurar la integración.", timeout: "Tardó demasiado en responder.",
  unavailable: "El operador informó una falla temporal.", error: "No respondió correctamente.",
}

export async function previewCheckout(admin: SupabaseAdmin, adminId: string, request: PreviewRequest, signal?: AbortSignal): Promise<PreviewResponse> {
  const now = parseArgentinaDateTime(request.now, "Fecha simulada")
  const reader = createAdminClient({ signal })
  const [items, settings, local] = await Promise.all([
    loadCheckoutItems(normalizeCheckoutQuoteRequest({ ...request.destination, items: request.items }), reader), getSiteSettings({ fresh: true, admin: reader }), getLocalDeliverySettings(reader),
  ])
  const productsTotal = declaredValueOf(items)
  const run = async (provider: "andreani" | "correo_argentino", work: (signal: AbortSignal) => Promise<CarrierResult>): Promise<CarrierResult | null> => {
    if (!request.carriers[provider]) return null
    try {
      return await withTimeout(work, CARRIER_QUOTE_TIMEOUT_MS, signal)
    } catch (error) {
      if (signal?.aborted) throw error
      const status = classifyCarrierFailure(provider, error)
      return { options: [], carrier: { provider, status, message: FAILURE_TEXT[status] } }
    }
  }
  const [andreani, correo] = await Promise.all([
    run("andreani", (expired) => previewAndreani(request, items, productsTotal, settings.shipping, expired)),
    run("correo_argentino", (expired) => previewCorreo(admin, adminId, request, productsTotal, settings.shipping, expired)),
  ])
  const results = [request.carriers.beyonix ? previewLocal(request, local, productsTotal, now) : null, correo, andreani].filter((item) => item !== null)
  const promise = localDeliveryPromise(request.schedule, now)
  const window = request.accreditedAt ? deliveryWindow(request.schedule, parseArgentinaDateTime(request.accreditedAt, "Acreditación")) : null
  return {
    productsTotal,
    paymentDiscount: request.payment === "transferencia" ? calculateTransferDiscount(productsTotal, settings.pricing.transferDiscountPercent) : 0,
    options: results.flatMap((item) => item.options),
    branches: Object.assign({}, ...results.map((item) => item.branches ?? {})) as PreviewResponse["branches"],
    carriers: results.map((item) => item.carrier),
    local: promise ? { usual: promise.usual, sameDay: promise.sameDay } : null,
    delivery: request.accreditedAt ? { text: window ? formatDeliveryWindow(window, canStillArriveToday(request.schedule, window, now)) : "Sin reparto previsible: no se informa una fecha.", sameDayPossible: window?.sameDayPossible ?? false } : null,
  }
}
