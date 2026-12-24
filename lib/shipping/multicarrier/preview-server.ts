import "server-only"

import { declaredValueOf, loadCheckoutItems, normalizeCheckoutQuoteRequest, quoteAndreaniCheckout, type LoadedCheckoutQuoteItem } from "../../andreani/checkout-quote.ts"
import { formatAndreaniBranchAddress } from "../../andreani/branch-address.ts"
import { calculateTransferDiscount } from "../../payments/transfer.ts"
import { toCorreoArgentinoProvinceCode } from "../../correo-argentino/provinces.ts"
import { loadPackingConfig, runPacking } from "../../correo-argentino/simulator/packing-server.ts"
import { argentinaToday, loadSettings, loadTariffs, type SupabaseAdmin } from "../../correo-argentino/simulator/server.ts"
import { analyzeTariffDocument, hasBlockingIssues } from "../../correo-argentino/simulator/validation.ts"
import { getSiteSettings } from "../../site-settings.ts"
import { createAdminClient } from "../../supabase/admin.ts"
import type { ShippingBonusSettings } from "../../store-config.ts"
import { quoteLocalDeliveryForDestination, type LocalDeliverySettings } from "../local-delivery.ts"
import { getLocalDeliverySettings } from "../local-delivery-settings.ts"
import { canStillArriveToday, deliveryWindow, formatDeliveryWindow, isCalendarDate, isSuspendedOn, localDeliveryPromise, parseLocalSchedule, toLocalClock } from "../local-delivery-schedule.ts"
import { priceBreakdown, type PriceBreakdown, type ShippingBreakdown } from "../shipping-breakdown.ts"
import { markupPercentToBasisPoints } from "../shipping-pricing.ts"
import { getShippingQuoteSettings } from "../shipping-quote-settings.ts"
import type { PreviewBranch, PreviewCarrier, PreviewRequest, PreviewResponse } from "./admin-types.ts"
import type { CarrierIssue } from "./carrier-issues.ts"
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

interface CarrierResult { options: ShippingOptionInput[]; breakdowns?: Record<string, ShippingBreakdown>; branches?: Record<string, PreviewBranch[]>; carrier: PreviewCarrier }

const failed = (provider: PreviewCarrier["provider"], status: PreviewCarrier["status"], issue: CarrierIssue, message: string): CarrierResult => ({ options: [], carrier: { provider, status, message, issue } })
/** Lo que paga el cliente sale del mismo desglose que se muestra. */
const priced = (price: PriceBreakdown) => ({ finalPrice: price.finalAmount, previousPrice: price.bonusKind === "purchase" ? price.logisticsAmount : null })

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
  const breakdowns = Object.fromEntries(allowed.map((option): [string, ShippingBreakdown] => [`andreani:${option.type}`, {
    carrier: "Andreani", modality: option.type === "domicilio" ? "A domicilio" : "Retiro en sucursal",
    price: priceBreakdown({ providerAmount: option.pricing.providerAmount, markupBasisPoints: markupPercentToBasisPoints(option.pricing.markupPercent), productsTotal, shipping }),
    // Andreani informa el peso facturable del envío completo: sólo se asigna si hay un bulto.
    // Uno menor que el peso físico no es posible (otra unidad): no se muestra.
    parcels: option.estimate.parcels.map((parcel, _, all) => {
      const realWeightG = Math.round(parcel.weightKg * 1000), charged = option.chargeableWeightG
      return { dims: [parcel.lengthCm, parcel.widthCm, parcel.heightCm], realWeightG, volumetricWeightG: null, billableWeightG: all.length === 1 && charged !== null && charged >= realWeightG ? charged : null }
    }),
    source: "API de tarifas de Andreani, en el momento", evidence: null, zone: null, weightRange: null, referenceDate: null, freeThreshold: null,
    warnings: ["Andreani no informa zona, escalón ni plazo al cotizar."],
  }]))
  return {
    options: allowed.map((option) => ({ key: `andreani:${option.type}`, provider: "andreani", modality: option.type, eta: null, ...priced(breakdowns[`andreani:${option.type}`].price) })),
    breakdowns,
    branches: { "andreani:sucursal": branches.map((branch) => ({ id: String(branch.id), nombre: branch.descripcion, direccion: formatAndreaniBranchAddress(branch.direccion), localidad: branch.direccion.localidad, codigoPostal: branch.direccion.codigoPostal || null, quoteToken: "" })) },
    carrier: allowed.length
      ? { provider: "andreani", status: "quoted", message: "Cotizado con la API de Andreani.", issue: null }
      : { provider: "andreani", status: "disabled", message: "No quedan modalidades habilitadas para este destino.", issue: "modality_unavailable" },
  }
}

/** Correo Argentino: motor 3D + tarifario propio experimental. Sólo domicilio y un único bulto. */
async function previewCorreo(admin: SupabaseAdmin, adminId: string, request: PreviewRequest, productsTotal: number, shipping: ShippingBonusSettings, signal?: AbortSignal): Promise<CarrierResult> {
  const without = (status: PreviewCarrier["status"], issue: CarrierIssue, message: string) => failed("correo_argentino", status, issue, message)
  if (!request.rules.correoArgentino.home) return without("disabled", "modality_unavailable", "La entrega a domicilio está deshabilitada. La sucursal todavía no tiene tarifa verificada.")
  const provinceCode = toCorreoArgentinoProvinceCode(request.destination.provincia)
  if (!provinceCode) return without("no_coverage", "no_coverage", "La provincia no está en el tarifario.")
  const [settings, tariffs, packing, quoteSettings] = await Promise.all([loadSettings(admin), loadTariffs(admin), loadPackingConfig(admin, adminId), getShippingQuoteSettings()])
  if (settings.mode !== "simulation") return without("disabled", "simulator_disabled", "Activá el simulador para comparar sus precios. La tienda no cambia.")
  const tariff = tariffs.find((item) => item.id === settings.activeTariffVersionId) ?? tariffs.find((item) => item.status === "published") ?? tariffs.find((item) => item.status === "draft")
  if (!tariff) return without("disabled", "no_tariff", "Todavía no hay un tarifario para cotizar.")
  if (hasBlockingIssues(analyzeTariffDocument(tariff.document, tariff, argentinaToday()))) return without("configuration", "invalid_tariff", `“${tariff.name}”, versión ${tariff.versionNumber}, tiene errores que impiden cotizar.`)
  const result = await runPacking(admin, {
    items: request.items.map((item) => ({ ...item, simulationRule: null })), mode: "auto", boxId: null, extraProtectionCm: 0, manual: null, config: packing.config,
    quote: { tariffId: tariff.id, service: "paqar_clasico", deliveryMode: "home", destination: { postalCode: request.destination.cpDestino, provinceCode, locality: request.destination.localidad } },
  }, signal, { markupBasisPoints: markupPercentToBasisPoints(quoteSettings.logisticsMarkupPercent), productsTotal, shipping })
  const chosen = result.plan.recommendedId ? result.logistics[result.plan.recommendedId] : null
  if (!chosen?.quote || !chosen.breakdown) {
    const issue = chosen?.quote?.issue ?? (result.plan.partial || !chosen ? "product_data" : "no_coverage")
    const message = chosen?.quote?.message ?? result.quoteNotice?.message ?? result.plan.issues[0]?.message ?? "No hay un importe del tarifario para este envío."
    return without(issue === "product_data" || issue === "packaging" ? issue : issue === "invalid_tariff" ? "configuration" : "no_coverage", issue, message)
  }
  const { breakdown } = chosen
  if (settings.activeTariffVersionId !== tariff.id) breakdown.warnings.unshift("No hay un tarifario vigente elegido: se usó el más reciente.")
  const eta = chosen.quote.eta?.maxDays ? { minDays: chosen.quote.eta.minDays, maxDays: chosen.quote.eta.maxDays, businessDays: true } : null
  const key = "correo_argentino:clasico:domicilio"
  return {
    options: [{ key, provider: "correo_argentino", modality: "domicilio", service: "Envío clásico", eta, experimental: true, ...priced(breakdown.price) }],
    breakdowns: { [key]: breakdown },
    carrier: { provider: "correo_argentino", status: "quoted", message: `Tarifario experimental “${tariff.name}”${tariff.status === "draft" ? " (borrador)" : ""}. ${chosen.quote.evidence?.message ?? ""}`.trim(), issue: null },
  }
}

function previewLocal(request: PreviewRequest, settings: LocalDeliverySettings, productsTotal: number, now: Date): CarrierResult {
  if (isSuspendedOn(request.schedule, toLocalClock(now).date)) return failed("beyonix", "disabled", "local_suspended", "La cadetería está suspendida en la fecha simulada.")
  const quote = quoteLocalDeliveryForDestination({ ...settings, enabled: true }, request.destination, productsTotal)
  if (!quote) return failed("beyonix", "no_coverage", "no_coverage", "Sólo se ofrece en Rosario, Santa Fe, con un código postal habilitado: el cliente no ve esta opción.")
  const promise = localDeliveryPromise(request.schedule, now)
  const bonusAmount = settings.customerPrice - quote.costCharged
  return {
    breakdowns: { "beyonix:domicilio": {
      carrier: "Envío BEYONIX", modality: "A domicilio",
      // Tarifa propia: sin recargo logístico ni redondeo.
      price: { baseAmount: settings.customerPrice, markupPercent: null, markupAmount: 0, roundingAmount: 0, logisticsAmount: settings.customerPrice, bonusAmount, bonusKind: bonusAmount > 0 ? "purchase" : null, finalAmount: quote.costCharged },
      parcels: [], source: "Tarifa configurada en Admin", evidence: null, zone: null, weightRange: null, referenceDate: null, freeThreshold: settings.freeThreshold, warnings: [],
    } },
    options: [{
      key: "beyonix:domicilio", provider: "beyonix", modality: "domicilio", finalPrice: quote.costCharged, previousPrice: quote.freeShipping ? settings.customerPrice : null,
      eta: promise && !promise.shifted ? { minDays: promise.minBusinessDays, maxDays: promise.maxBusinessDays, businessDays: true } : null,
      etaLabel: promise?.shifted ? promise.usual : null, note: promise?.sameDay ?? null,
    }],
    carrier: { provider: "beyonix", status: "quoted", message: "Código postal habilitado.", issue: null },
  }
}

const FAILURE_TEXT: Record<CarrierQuoteFailure, string> = {
  no_coverage: "No ofrece envíos para este destino.", disabled: "La integración no está disponible.",
  invalid_destination: "La provincia, la localidad y el código postal no coinciden.", invalid_cart: "El carrito no es válido para cotizar.",
  product_data: "Falta el peso o las medidas de un producto.", packaging: "El paquete supera los límites del operador.",
  configuration: "Falta configurar la integración.", timeout: "Tardó demasiado en responder.",
  unavailable: "El operador informó una falla temporal.", error: "No respondió correctamente.",
}

const FAILURE_ISSUE: Record<CarrierQuoteFailure, CarrierIssue> = {
  no_coverage: "no_coverage", disabled: "integration", invalid_destination: "destination", invalid_cart: "product_data", product_data: "product_data",
  packaging: "packaging", configuration: "integration", timeout: "temporary", unavailable: "temporary", error: "temporary",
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
      return failed(provider, status, FAILURE_ISSUE[status], FAILURE_TEXT[status])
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
    breakdowns: Object.assign({}, ...results.map((item) => item.breakdowns ?? {})) as PreviewResponse["breakdowns"],
    branches: Object.assign({}, ...results.map((item) => item.branches ?? {})) as PreviewResponse["branches"],
    carriers: results.map((item) => item.carrier),
    local: promise ? { usual: promise.usual, sameDay: promise.sameDay } : null,
    delivery: request.accreditedAt ? { text: window ? formatDeliveryWindow(window, canStillArriveToday(request.schedule, window, now)) : "Sin reparto previsible: no se informa una fecha.", sameDayPossible: window?.sameDayPossible ?? false } : null,
  }
}
