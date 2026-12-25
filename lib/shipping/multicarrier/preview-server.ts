import "server-only"

import { declaredValueOf, loadCheckoutItems, normalizeCheckoutQuoteRequest, quoteAndreaniCheckout, type LoadedCheckoutQuoteItem } from "../../andreani/checkout-quote.ts"
import { formatAndreaniBranchAddress } from "../../andreani/branch-address.ts"
import { calculateTransferDiscount } from "../../payments/transfer.ts"
import { toCorreoArgentinoProvinceCode } from "../../correo-argentino/provinces.ts"
import { loadPackingConfig, runPacking } from "../../correo-argentino/simulator/packing-server.ts"
import { argentinaToday, loadSettings, loadTariffs, type SupabaseAdmin } from "../../correo-argentino/simulator/server.ts"
import { analyzeTariffDocument, hasBlockingIssues } from "../../correo-argentino/simulator/validation.ts"
import { zoneAssignment } from "../../correo-argentino/simulator/national-coverage.ts"
import type { SimDestination, TariffDocument } from "../../correo-argentino/simulator/types.ts"
import { resolveZone } from "../../correo-argentino/simulator/zones.ts"
import { getSiteSettings } from "../../site-settings.ts"
import { createAdminClient } from "../../supabase/admin.ts"
import type { ShippingBonusSettings } from "../../store-config.ts"
import { quoteLocalDeliveryForDestination, type LocalDeliverySettings } from "../local-delivery.ts"
import { getLocalDeliverySettings } from "../local-delivery-settings.ts"
import { canStillArriveToday, deliveryWindow, formatDeliveryWindow, isCalendarDate, isSuspendedOn, localDeliveryPromise, parseLocalSchedule, toLocalClock, type LocalDeliverySchedule } from "../local-delivery-schedule.ts"
import { priceBreakdown, type PriceBreakdown, type ShippingBreakdown } from "../shipping-breakdown.ts"
import { markupPercentToBasisPoints } from "../shipping-pricing.ts"
import { getShippingQuoteSettings } from "../shipping-quote-settings.ts"
import type { DestinationCheck, PreviewBranch, PreviewCarrier, PreviewRequest, PreviewResponse } from "./admin-types.ts"
import type { AlternativeQuote, DestinationAddress } from "../../packing/api-types.ts"
import { getPublicCheckoutCarriers, quoteCorreoArgentinoCheckout } from "../../correo-argentino/checkout-quote.ts"
import { loadLogisticsDocument } from "./config-server.ts"
import { getStorefrontFlags } from "./flags.ts"
import type { CarrierIssue } from "./carrier-issues.ts"
import { classifyCarrierFailure, withTimeout, CARRIER_QUOTE_TIMEOUT_MS } from "./central-quote.ts"
import type { CarrierQuoteFailure } from "./central-quote-types.ts"
import { DEFAULT_CARRIER_RULES, parseCarrierRules, type CarrierRules } from "./modalities.ts"
import { invalidConfig, strictBoolean, strictRecord, strictText } from "./parse.ts"
import { etaFromCarrierDays, type ShippingOptionInput } from "./option-cards.ts"

/**
 * Vista previa del checkout: cotiza con las mismas reglas y sin efectos. No
 * crea pedidos ni reservas, no inicia pagos, no genera envíos y no registra
 * la consulta a Andreani en el historial de cotizaciones.
 *
 * Dos modos: "store" responde qué encontraría un cliente AHORA (ventas
 * encendidas, banderas del servidor y documentos guardados, sin borradores) y
 * "experimental" prueba los borradores, otras fechas y Correo Argentino.
 */
export function parseArgentinaDateTime(value: unknown, label: string): Date {
  if (typeof value !== "string" || !isCalendarDate(value.slice(0, 10)) || !/^T([01]\d|2[0-3]):[0-5]\d$/.test(value.slice(10))) invalidConfig(`${label}: completá fecha y hora.`)
  // Argentina no tiene horario de verano: UTC-3 todo el año.
  return new Date(`${value}:00-03:00`)
}

export function parsePreviewRequest(value: unknown): PreviewRequest {
  const source = strictRecord(value, ["mode", "items", "destination", "carriers", "now", "accreditedAt", "payment", "rules", "schedule"], "Vista previa")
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
  if (source.mode !== "store" && source.mode !== "experimental") invalidConfig("Elegí qué simular.")
  parseArgentinaDateTime(source.now, "Fecha simulada")
  if (source.accreditedAt !== null) parseArgentinaDateTime(source.accreditedAt, "Acreditación")
  return {
    mode: source.mode, items, destination: { provincia, localidad, cpDestino },
    carriers: { beyonix: strictBoolean(carriers.beyonix, "Envío BEYONIX"), correo_argentino: strictBoolean(carriers.correo_argentino, "Correo Argentino"), andreani: strictBoolean(carriers.andreani, "Andreani") },
    now: source.now as string, accreditedAt: source.accreditedAt as string | null, payment: source.payment,
    rules: parseCarrierRules(source.rules), schedule: parseLocalSchedule(source.schedule),
  }
}

interface CarrierResult { options: ShippingOptionInput[]; breakdowns?: Record<string, ShippingBreakdown>; branches?: Record<string, PreviewBranch[]>; carrier: PreviewCarrier; packing?: PreviewResponse["packing"]; destination?: DestinationCheck[] }

/** Reglas con las que se responde: las guardadas en la tienda o los borradores. */
interface Rules { modalities: CarrierRules; /** null = la tienda todavía no usa el calendario: ni suspende ni promete un plazo. */ schedule: LocalDeliverySchedule | null }

const failed = (provider: PreviewCarrier["provider"], status: PreviewCarrier["status"], issue: CarrierIssue, message: string): CarrierResult => ({ options: [], carrier: { provider, status, message, issue } })
/** Lo que paga el cliente sale del mismo desglose que se muestra. */
const priced = (price: PriceBreakdown) => ({ finalPrice: price.finalAmount, previousPrice: price.bonusKind === "purchase" ? price.logisticsAmount : null })

async function previewAndreani(request: PreviewRequest, rules: CarrierRules, items: LoadedCheckoutQuoteItem[], productsTotal: number, shipping: ShippingBonusSettings, signal: AbortSignal): Promise<CarrierResult> {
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
  const allowed = quoted.filter((option) => (option.type === "domicilio" ? rules.andreani.home : rules.andreani.branch))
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
  let known: Pick<CarrierResult, "packing" | "destination"> = {}
  const without = (status: PreviewCarrier["status"], issue: CarrierIssue, message: string): CarrierResult => ({ ...failed("correo_argentino", status, issue, message), ...known })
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
  known = { packing: { plan: result.plan, logistics: result.logistics, forCorreo: true }, destination: correoDestination(tariff.document, { postalCode: request.destination.cpDestino, provinceCode, locality: request.destination.localidad }, result.address ?? null, chosen?.quote?.evidence ?? null) }
  if (!chosen?.quote || !chosen.breakdown) {
    const issue: CarrierIssue = chosen?.quote?.issue === "destination" && result.address?.status === "insufficient" ? "geography" : chosen?.quote?.issue ?? (result.plan.partial || !chosen ? "product_data" : "no_coverage")
    const message = chosen?.quote?.message ?? result.quoteNotice?.message ?? result.plan.issues[0]?.message ?? "No hay un importe del tarifario para este envío."
    return without(issue === "product_data" || issue === "packaging" ? issue : issue === "destination" || issue === "geography" ? "invalid_destination" : issue === "invalid_tariff" ? "configuration" : "no_coverage", issue, message)
  }
  const { breakdown } = chosen
  if (settings.activeTariffVersionId !== tariff.id) breakdown.warnings.unshift("No hay un tarifario vigente elegido: se usó el más reciente.")
  const eta = chosen.quote.eta?.maxDays ? { minDays: chosen.quote.eta.minDays, maxDays: chosen.quote.eta.maxDays, businessDays: true } : null
  const key = "correo_argentino:clasico:domicilio"
  return {
    options: [{ key, provider: "correo_argentino", modality: "domicilio", service: "Envío clásico", eta, experimental: true, ...priced(breakdown.price) }],
    breakdowns: { [key]: breakdown },
    carrier: { provider: "correo_argentino", status: "quoted", message: `Tarifario experimental “${tariff.name}”${tariff.status === "draft" ? " (borrador)" : ""}. ${chosen.quote.evidence?.message ?? ""}`.trim(), issue: null },
    ...known,
  }
}

const ADDRESS_ANSWERS: Record<DestinationAddress["status"], Pick<DestinationCheck, "state"> & { answer: string }> = {
  verified: { state: "yes", answer: "Compatible" },
  conflict: { state: "no", answer: "Incompatible" },
  unverified: { state: "unknown", answer: "Sin información suficiente" },
  insufficient: { state: "unknown", answer: "Sin información suficiente" },
  unavailable: { state: "unknown", answer: "Catálogo temporalmente indisponible" },
}
const EVIDENCE_STATES = { observed: "yes", deduced: "yes", inferred: "unknown", pending: "no", conflict: "no" } as const

function correoDestination(document: TariffDocument, destination: SimDestination, address: DestinationAddress | null, evidence: AlternativeQuote["evidence"] | null): DestinationCheck[] {
  const zone = resolveZone(document, destination, document.origin.code)
  const assigned = zone.ok ? zoneAssignment(document, { postalCode: destination.postalCode, provinceCode: destination.provinceCode }, { ruleId: zone.rule.id, name: zone.zone.name, sameOrigin: zone.sameOrigin }) : null
  return [
    { id: "address", label: "Coherencia de la dirección", ...(address ? ADDRESS_ANSWERS[address.status] : ADDRESS_ANSWERS.unverified), detail: address ? `${address.message}${address.source ? ` Fuente: ${address.source}.` : ""}` : "No se llegó a comprobar." },
    { id: "zone", label: "Zona tarifaria asignada", state: zone.ok ? "yes" : "no", detail: zone.ok ? `${zone.zone.name}. ${assigned?.detail ?? ""}`.trim() : zone.message },
    { id: "evidence", label: "Tarifa respaldada por una cotización", state: evidence ? EVIDENCE_STATES[evidence.level] : "unknown", detail: evidence?.message ?? "Sin un importe calculado no hay qué respaldar." },
    { id: "delivery", label: "Entrega efectiva en el domicilio", state: "unknown", detail: "Una tarifa no confirma que Correo entregue en ese domicilio." },
    { id: "commercial", label: "Disponible para la venta", state: "no", detail: "Es una simulación con el tarifario propio, no una cotización oficial de Correo Argentino." },
  ]
}

/** Correo Argentino habilitado para vender: la misma cotización oficial del checkout, con su propia caché. */
async function previewCommercialCorreo(request: PreviewRequest, rules: CarrierRules | null, items: LoadedCheckoutQuoteItem[], productsTotal: number, shipping: ShippingBonusSettings, signal: AbortSignal): Promise<CarrierResult> {
  const quoted = await quoteCorreoArgentinoCheckout({ ...request.destination, items: request.items }, { signal, scope: "preview", loadItems: async () => items, getShippingSettings: async () => shipping })
  const allowed = quoted.filter((option) => !rules || (option.type === "domicilio" ? rules.correoArgentino.home : rules.correoArgentino.branch))
  if (!allowed.length) return failed("correo_argentino", "disabled", "modality_unavailable", "No quedan modalidades habilitadas para este destino.")
  const rows = allowed.map((option) => {
    const service = option.service === "expreso" ? "Envío expreso" : "Envío clásico"
    const price = priceBreakdown({ providerAmount: option.pricing.providerAmount, markupBasisPoints: markupPercentToBasisPoints(option.pricing.markupPercent), productsTotal, shipping })
    return { key: `correo_argentino:${option.service}:${option.type}` as const, option, service, price }
  })
  return {
    options: rows.map(({ key, option, service, price }) => ({ key, provider: "correo_argentino", modality: option.type, service, eta: etaFromCarrierDays(option.deliveryDays), ...priced(price) })),
    breakdowns: Object.fromEntries(rows.map(({ key, option, service, price }): [string, ShippingBreakdown] => [key, {
      carrier: "Correo Argentino", modality: `${service} · ${option.type === "domicilio" ? "A domicilio" : "Retiro en sucursal"}`, price,
      parcels: option.estimate.parcels.map((parcel) => ({ dims: [parcel.lengthCm, parcel.widthCm, parcel.heightCm], realWeightG: Math.round(parcel.weightKg * 1000), volumetricWeightG: null, billableWeightG: null })),
      source: "API de Correo Argentino, en el momento", evidence: null, zone: null, weightRange: null, referenceDate: null, freeThreshold: null, warnings: [],
    }])),
    branches: Object.fromEntries(rows.flatMap(({ key, option }) => (option.branches ? [[key, option.branches.map((branch) => ({ ...branch, quoteToken: "" }))]] : []))),
    carrier: { provider: "correo_argentino", status: "quoted", message: "Cotizado con la integración comercial.", issue: null },
  }
}

/** Armado físico sin tarifa, para mostrarlo cuando Correo Argentino no participa. Nunca frena la simulación. */
async function previewPacking(admin: SupabaseAdmin, adminId: string, request: PreviewRequest, signal?: AbortSignal): Promise<PreviewResponse["packing"]> {
  try {
    const { config } = await loadPackingConfig(admin, adminId)
    const { plan, logistics } = await runPacking(admin, { items: request.items.map((item) => ({ ...item, simulationRule: null })), mode: "auto", boxId: null, extraProtectionCm: 0, manual: null, config, quote: null }, signal)
    return { plan, logistics, forCorreo: false }
  } catch (error) {
    if (signal?.aborted) throw error
    return null
  }
}

function previewLocal(request: PreviewRequest, schedule: LocalDeliverySchedule | null, settings: LocalDeliverySettings, productsTotal: number, now: Date): CarrierResult {
  if (schedule && isSuspendedOn(schedule, toLocalClock(now).date)) return failed("beyonix", "disabled", "local_suspended", `La cadetería está suspendida ${request.mode === "store" ? "hoy" : "en la fecha simulada"}.`)
  const quote = quoteLocalDeliveryForDestination({ ...settings, enabled: true }, request.destination, productsTotal)
  if (!quote) return failed("beyonix", "no_coverage", "no_coverage", "Sólo se ofrece en Rosario, Santa Fe, con un código postal habilitado: el cliente no ve esta opción.")
  const promise = schedule && localDeliveryPromise(schedule, now)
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

const NOT_SOLD = "La venta está desactivada: el cliente no ve esta opción."

/** Tienda actual: con la base multitransporte apagada la tienda no lee modalidades ni calendario. */
async function storeRules(admin: SupabaseAdmin): Promise<Rules> {
  if (!getStorefrontFlags().multicarrier) return { modalities: DEFAULT_CARRIER_RULES, schedule: null }
  const [carriers, schedule] = await Promise.all([loadLogisticsDocument("carriers", admin), loadLogisticsDocument("local_schedule", admin)])
  return { modalities: carriers.document, schedule: schedule.document }
}

export async function previewCheckout(admin: SupabaseAdmin, adminId: string, request: PreviewRequest, signal?: AbortSignal): Promise<PreviewResponse> {
  const store = request.mode === "store"
  const now = store ? new Date() : parseArgentinaDateTime(request.now, "Fecha simulada")
  const reader = createAdminClient({ signal })
  const [items, settings, local, rules, correoCommercial] = await Promise.all([
    loadCheckoutItems(normalizeCheckoutQuoteRequest({ ...request.destination, items: request.items }), reader), getSiteSettings({ fresh: true, admin: reader }), getLocalDeliverySettings(reader),
    // Sin leer lo guardado no se puede afirmar qué ve un cliente: la simulación falla entera, como la tienda.
    store ? storeRules(reader) : { modalities: request.rules, schedule: request.schedule },
    store ? getPublicCheckoutCarriers({ signal }).then((carriers) => carriers.correoArgentino) : false,
  ])
  const productsTotal = declaredValueOf(items)
  const run = async (provider: "andreani" | "correo_argentino", work: (signal: AbortSignal) => Promise<CarrierResult>): Promise<CarrierResult | null> => {
    if (!store && !request.carriers[provider]) return null
    try {
      return await withTimeout(work, CARRIER_QUOTE_TIMEOUT_MS, signal)
    } catch (error) {
      if (signal?.aborted) throw error
      const status = classifyCarrierFailure(provider, error)
      return failed(provider, status, FAILURE_ISSUE[status], FAILURE_TEXT[status])
    }
  }
  const [andreani, correo] = await Promise.all([
    run("andreani", async (expired) => (store && !settings.andreaniCommercial.enabled ? failed("andreani", "disabled", "not_sold", NOT_SOLD) : previewAndreani(request, rules.modalities, items, productsTotal, settings.shipping, expired))),
    run("correo_argentino", async (expired) => {
      if (!store) return previewCorreo(admin, adminId, request, productsTotal, settings.shipping, expired)
      return correoCommercial
        ? previewCommercialCorreo(request, getStorefrontFlags().multicarrier ? rules.modalities : null, items, productsTotal, settings.shipping, expired)
        : failed("correo_argentino", "disabled", "not_sold", "Todavía no se vende: la integración comercial está pendiente.")
    }),
  ])
  const beyonix = store && !local.enabled ? failed("beyonix", "disabled", "not_sold", NOT_SOLD) : store || request.carriers.beyonix ? previewLocal(request, rules.schedule, local, productsTotal, now) : null
  const results = [beyonix, correo, andreani].filter((item) => item !== null)
  const promise = rules.schedule && localDeliveryPromise(rules.schedule, now)
  const accreditedAt = store ? null : request.accreditedAt
  const window = accreditedAt ? deliveryWindow(request.schedule, parseArgentinaDateTime(accreditedAt, "Acreditación")) : null
  return {
    mode: request.mode,
    productsTotal,
    paymentDiscount: request.payment === "transferencia" ? calculateTransferDiscount(productsTotal, settings.pricing.transferDiscountPercent) : 0,
    options: results.flatMap((item) => item.options),
    breakdowns: Object.assign({}, ...results.map((item) => item.breakdowns ?? {})) as PreviewResponse["breakdowns"],
    branches: Object.assign({}, ...results.map((item) => item.branches ?? {})) as PreviewResponse["branches"],
    carriers: results.map((item) => item.carrier),
    destination: correo?.destination ?? null,
    packing: correo?.packing ?? await previewPacking(admin, adminId, request, signal),
    local: promise ? { usual: promise.usual, sameDay: promise.sameDay } : null,
    delivery: accreditedAt ? { text: window ? formatDeliveryWindow(window, canStillArriveToday(request.schedule, window, now)) : "Sin reparto previsible: no se informa una fecha.", sameDayPossible: window?.sameDayPossible ?? false } : null,
  }
}
