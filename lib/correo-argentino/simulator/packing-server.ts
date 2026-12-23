import "server-only"

import type { AlternativeLogistics, AlternativeQuote, MeasurementResponse, PackingConfigFailure, PackingConfigResponse, PackingResponse } from "@/lib/packing/api-types"
import { defaultPackingConfig, isObject, PackingValidationError, parsePackingConfig, trimHistory } from "@/lib/packing/config"
import { isPlausibleMeasurement, isPlausibleOuter } from "@/lib/packing/summary"
import { planPacking, recommend } from "@/lib/packing/plan"
import type { MeasurementRequest, PackingApiRequest } from "@/lib/packing/request"
import { toMiCorreoPackage, toPhysicalShipment } from "@/lib/packing/shipment"
import { runCooperatively } from "@/lib/packing/solver"
import type { CarrierLimits, PackingAlternative, PackingConfig, PackingItemInput, PackingNotice, PackingPlan, WeightMeasurement } from "@/lib/packing/types"
import { CORREO_ARGENTINO_PACKAGE_LIMITS } from "../packaging"
import { EMPTY_POLICY, quoteCorreoSimulation } from "./engine"
import { coverageNotice, quoteEvidence } from "./evidence"
import { effectiveLimits, isValidVolumetricDivisor, roundBillableWeight, volumetricWeightGrams } from "./parcel"
import { parseQuoteRequest, parseUuid, type QuoteRequest } from "./request"
import { argentinaToday, lineName, loadCatalogLines, loadSettings, loadTariff, NO_STORE, type SupabaseAdmin } from "./server"
import { CORREO_SIM_SERVICES, type CorreoSimService, type SimItemInput, type TariffVersionRow } from "./types"

export function packingBadRequest(error: unknown) {
  return error instanceof PackingValidationError
    ? Response.json({ error: `Datos inválidos — ${error.message}`, field: error.path }, { status: 400, headers: NO_STORE })
    : null
}

const DEFAULT_LIMITS: CarrierLimits = {
  maxWeightG: CORREO_ARGENTINO_PACKAGE_LIMITS.maxWeightGrams,
  maxSideCm: CORREO_ARGENTINO_PACKAGE_LIMITS.maxSideCm,
  maxSidesSumCm: CORREO_ARGENTINO_PACKAGE_LIMITS.maxSidesSumCm,
  source: "Límites de MiCorreo",
}

interface QuoteContext { tariff: TariffVersionRow | null; service: CorreoSimService; request: QuoteRequest | null; notice: PackingNotice | null }

/** La tarifa es opcional: cualquier faltante deja un aviso y el cálculo físico sigue. */
async function loadQuoteContext(admin: SupabaseAdmin, raw: unknown): Promise<QuoteContext> {
  const service = isObject(raw) ? CORREO_SIM_SERVICES.find((value) => value === raw.service) ?? CORREO_SIM_SERVICES[0] : CORREO_SIM_SERVICES[0]
  const without = (code: string, message: string, tariff: TariffVersionRow | null = null): QuoteContext => ({ tariff, service, request: null, notice: { code, message } })
  if (!isObject(raw) || !raw.tariffId) return without("NO_TARIFF", "Sin tarifa elegida: se muestra sólo el cálculo físico.")
  const tariff = await loadTariff(admin, parseUuid(raw.tariffId, "quote.tariffId"))
  if (!tariff) return without("NO_TARIFF", "No se encontró la tarifa elegida: se muestra sólo el cálculo físico.")
  if ((await loadSettings(admin)).mode !== "simulation") return without("SIMULATOR_DISABLED", "La cotización está desactivada en Configuración: se muestra sólo el cálculo físico.", tariff)
  const destination = isObject(raw.destination) ? raw.destination : {}
  if (!destination.postalCode || !destination.provinceCode) return without("NO_DESTINATION", "Completá código postal y provincia para estimar el costo.", tariff)
  // Se valida con el mismo parser estricto del simulador; productos y medidas se completan después.
  const request = parseQuoteRequest({ tariffId: raw.tariffId, destination, service: raw.service, deliveryMode: raw.deliveryMode, items: [], simulationMode: "manual", overrides: { lengthCm: 1, widthCm: 1, heightCm: 1, weightG: 1 }, policy: null })
  return { tariff, service, request, notice: null }
}

function quoteAlternative(alternative: PackingAlternative, partial: boolean, items: SimItemInput[], context: QuoteContext): AlternativeQuote | null {
  if (!context.tariff || !context.request) return null
  const unavailable = (message: string): AlternativeQuote => ({ status: "unavailable", carrierCostCents: null, zoneName: null, eta: null, message })
  if (alternative.assessment.level === "geometric") return unavailable("No se cotiza un armado que no cumple las reglas físicas.")
  if (partial) return unavailable("No se cotiza un cálculo parcial: completá los datos que faltan.")
  if (alternative.packages.length !== 1) return unavailable("Cotización pendiente de compatibilidad: el tarifario todavía no admite varios bultos.")
  const [pack] = alternative.packages
  const result = quoteCorreoSimulation(context.tariff, {
    originCode: context.tariff.document.origin.code,
    destination: context.request.destination,
    service: context.request.service,
    deliveryMode: context.request.deliveryMode,
    items,
    simulationMode: "manual",
    overrides: { lengthCm: pack.declared.dims[0], widthCm: pack.declared.dims[1], heightCm: pack.declared.dims[2], weightG: pack.declared.weightG, declaredValueCents: null, parcels: 1 },
    policy: { ...EMPTY_POLICY },
    quoteDate: argentinaToday(),
  })
  if (result.status !== "quoted" || !result.price) return { ...unavailable(coverageNotice(result) ?? result.errors[0]?.message ?? "La tarifa no cubre este paquete."), zoneName: result.zone?.name ?? null }
  const rate = context.tariff.document.rates.find((item) => item.id === result.rateRuleId)
  return {
    status: "quoted", carrierCostCents: result.price.carrierCostCents, zoneName: result.zone?.name ?? null, eta: result.eta, message: null,
    detail: rate ? { rateId: rate.id, minWeightG: rate.minWeightG, maxWeightG: rate.maxWeightG } : null,
    evidence: quoteEvidence(context.tariff.document, context.request.destination, result),
  }
}

function billingOf(alternative: PackingAlternative, tariff: TariffVersionRow | null): AlternativeLogistics["billing"] {
  const packaging = tariff?.document.packaging
  if (!packaging || packaging.billableWeightMethod !== "max_real_volumetric" || !isValidVolumetricDivisor(packaging.volumetricDivisor)) return null
  const divisor = packaging.volumetricDivisor
  return alternative.packages.map((pack) => {
    const volumetricWeightG = volumetricWeightGrams(pack.declared.dims, divisor, packaging.volumetricAdjustmentBp)
    return { volumetricWeightG, billableWeightG: roundBillableWeight(Math.max(pack.declared.weightG, volumetricWeightG, packaging.minBillableWeightG), packaging.roundingMethod, packaging.roundingStepG) }
  })
}

/**
 * Costo y, a igualdad, peso facturable: deciden sólo entre alternativas de un
 * bulto con el MISMO respaldo físico y sin más apoyos dudosos, si TODAS tienen
 * el dato y la tarifa está verificada. Sin eso rige el orden físico del motor
 * (compareAlternatives): no se elige por un costo que nadie comprobó. Una
 * alternativa que ya se midió no se reemplaza por otra estimada.
 */
export function cheapestRecommendation(plan: PackingPlan, logistics: Record<string, AlternativeLogistics>, verifiedTariff: boolean): string | null {
  if (!verifiedTariff) return null
  const current = plan.alternatives.find((item) => item.id === plan.recommendedId)
  if (!current || current.packages.some((pack) => pack.weight.measured) || current.kind === "manual" || current.kind === "geometric" || current.packages.length !== 1) return null
  const peers = plan.alternatives.filter((item) => item.kind === current.kind && item.packages.length === 1 && item.assessment.level === current.assessment.level && item.unconfirmedSupports <= current.unconfirmedSupports)
  const cost = (item: PackingAlternative) => logistics[item.id]?.quote?.carrierCostCents ?? null
  if (peers.length < 2 || peers.some((item) => cost(item) === null)) return null
  const billable = (item: PackingAlternative) => logistics[item.id]?.billing?.[0]?.billableWeightG ?? 0
  return peers.reduce((best, item) => (cost(item)! < cost(best)! || (cost(item) === cost(best) && billable(item) < billable(best)) ? item : best), current).id
}

export async function runPacking(admin: SupabaseAdmin, request: PackingApiRequest, signal?: AbortSignal): Promise<PackingResponse> {
  const [lines, context, measurements] = await Promise.all([loadCatalogLines(admin, request.items), loadQuoteContext(admin, request.quote), storedMeasurements(admin)])
  // Las mediciones salen de la base, nunca de la solicitud. Sólo si la tabla todavía no existe se usan las del navegador.
  const config = { ...request.config, measurements: measurements ?? request.config.measurements }
  const items = lines.map(({ request: line, product, variant, source }): PackingItemInput => ({
    productId: product.id, variantId: variant?.id ?? null, name: lineName(product, variant), categoryId: product.categoryId, imageUrl: source.imageUrl,
    quantity: line.quantity, weightG: source.weightG, lengthCm: source.lengthCm, widthCm: source.widthCm, heightCm: source.heightCm, simulationRule: line.simulationRule,
  }))
  const limits = context.tariff ? { ...effectiveLimits(context.tariff.document.packaging, context.service), source: `Tarifa “${context.tariff.name}”` } : DEFAULT_LIMITS
  const plan = await runCooperatively(planPacking({ items, mode: request.mode, boxId: request.boxId, extraProtectionCm: request.extraProtectionCm, manual: request.manual, limits, config }), signal)

  // Se cotiza con los datos corregidos en el simulador, los mismos del cálculo físico.
  const quoteItems = plan.items.map((item, index): SimItemInput => ({
    productId: item.productId, variantId: item.variantId, name: item.name, quantity: item.quantity, unitPriceCents: lines[index].product.priceCents,
    weightG: item.weightG, lengthCm: item.dims?.[0] ?? null, widthCm: item.dims?.[1] ?? null, heightCm: item.dims?.[2] ?? null, unitCostCents: null,
  }))
  const logistics = Object.fromEntries(plan.alternatives.map((alternative): [string, AlternativeLogistics] => {
    const shipment = toPhysicalShipment(alternative)
    return [alternative.id, {
      shipment, miCorreo: toMiCorreoPackage(shipment), billing: billingOf(alternative, context.tariff), quote: quoteAlternative(alternative, plan.partial, quoteItems, context),
      experimental: context.tariff?.status === "draft" || plan.partial || alternative.assessment.level !== "confirmed" || alternative.packages.some((pack) => pack.packagingWeightSource === "local" || (pack.container !== "own_packaging" && pack.packagingWeightSource !== "measured")),
    }]
  }))
  const cheapest = cheapestRecommendation(plan, logistics, context.tariff?.status === "published" && context.tariff.verifiedOn !== null)
  return { plan: cheapest ? recommend(plan, cheapest) : plan, logistics, quoteNotice: context.notice }
}

// ---------------------------------------------------------------------------
// Configuración persistente
// ---------------------------------------------------------------------------

/** Tabla o función inexistente: la migración 20261222120000 todavía no se aplicó. */
export const isMissingPackingSchema = (code: string | undefined) => code === "42P01" || code === "42883" || code === "PGRST205" || code === "PGRST202"

/** La configuración guardada no se pudo usar. `reason` distingue qué hacer; nunca se confunde con "tabla inexistente". */
export class PackingConfigError extends Error {
  readonly reason: PackingConfigFailure
  constructor(reason: PackingConfigFailure) {
    super(`PACKING_CONFIG_${reason.toUpperCase()}`)
    this.name = "PackingConfigError"
    this.reason = reason
  }
}

export function classifyDatabaseFailure(error: { code?: string; message?: string }): PackingConfigFailure {
  const code = error.code ?? ""
  if (isMissingPackingSchema(code)) return "missing_table"
  if (/PACKING_VERSION_CONFLICT/.test(error.message ?? "")) return "conflict"
  if (code === "42501" || /^PGRST30[1-3]$/.test(code) || /FORBIDDEN|permission denied/i.test(error.message ?? "")) return "permission"
  if (/^08/.test(code) || /^57P/.test(code) || code === "53300" || /^PGRST00[0-3]$/.test(code) || (code === "" && /fetch failed|network|timeout|aborted|ECONN|ENOTFOUND/i.test(error.message ?? ""))) return "connection"
  return "unexpected"
}

const FAILURES: Record<PackingConfigFailure, { status: number; error: string }> = {
  connection: { status: 503, error: "No se pudo conectar con la base. Tus cambios no se guardaron: probá de nuevo en unos segundos." },
  permission: { status: 403, error: "La base rechazó el acceso a la configuración de embalaje. Avisá a quien administra el sistema." },
  invalid_document: { status: 500, error: "La configuración guardada está dañada. No se modificó: hay que revisarla antes de seguir." },
  conflict: { status: 409, error: "Otra persona modificó la configuración de embalaje. Recargá antes de guardar." },
  missing_table: { status: 503, error: "Falta aplicar la migración de embalaje: los cambios quedan en este navegador." },
  unexpected: { status: 500, error: "Ocurrió un error inesperado con la configuración de embalaje." },
}
export function packingConfigFailure(error: unknown, action: "GET" | "PUT" | "POST") {
  const reason = error instanceof PackingConfigError ? error.reason : error instanceof Error ? classifyDatabaseFailure({ message: error.message }) : "unexpected"
  if (reason !== "conflict") console.error("PACKING_CONFIG_FAILED", { action, reason })
  return Response.json({ error: FAILURES[reason].error, reason }, { status: FAILURES[reason].status, headers: NO_STORE })
}

const packingContext = () => { try { return new URL(process.env.NEXT_PUBLIC_SUPABASE_URL ?? "").hostname.split(".")[0] } catch { return "local" } }

export async function savePackingConfig(admin: SupabaseAdmin, actor: { id: string; email?: string | null }, rowVersion: number, submitted: PackingConfig): Promise<PackingConfigResponse> {
  const current = await loadPackingConfig(admin, actor.id)
  if (current.storage === "browser") throw new PackingConfigError("missing_table")
  // De una medición ya registrada sólo se puede cambiar si está vigente. Una que trae el navegador entra como historial, sin aplicarse.
  const sent = new Map(submitted.measurements.map((item) => [item.id, item]))
  const known = new Set(current.config.measurements.map((item) => item.id))
  const recordedAt = new Date().toISOString()
  const measurements = [
    ...current.config.measurements.map((item) => ({ ...item, active: sent.get(item.id)?.active ?? item.active })),
    ...submitted.measurements.filter((item) => !known.has(item.id)).map((item): WeightMeasurement => ({ ...item, origin: "imported", method: "declared", recordedAt, recordedBy: actor.email ?? actor.id })),
  ]
  return persistConfig(admin, actor, current, rowVersion, { ...submitted, measurements: trimHistory(measurements) })
}

async function persistConfig(admin: SupabaseAdmin, actor: { id: string }, current: PackingConfigResponse, rowVersion: number, config: PackingConfig): Promise<PackingConfigResponse> {
  const { data, error } = await admin.rpc("packing_sim_save_config", { p_actor_id: actor.id, p_expected_row_version: rowVersion, p_document: config })
  if (error) throw new PackingConfigError(classifyDatabaseFailure(error))
  return { ...current, config, rowVersion: data as number }
}

/** null: la tabla no existe todavía. Un error de lectura no habilita las del navegador: se calcula sin mediciones. */
async function storedMeasurements(admin: SupabaseAdmin): Promise<WeightMeasurement[] | null> {
  try {
    const stored = await loadPackingConfig(admin, "")
    return stored.storage === "browser" ? null : stored.config.measurements
  } catch {
    return []
  }
}

export class StalePackageError extends Error {}

/** Registra un armado real. Rehace el cálculo acá: la firma sale de esa geometría, no de lo que mandó el navegador. */
export async function recordMeasurement(admin: SupabaseAdmin, actor: { id: string; email?: string | null }, body: MeasurementRequest, signal?: AbortSignal): Promise<MeasurementResponse> {
  const current = await loadPackingConfig(admin, actor.id)
  const config = current.storage === "browser" ? body.request.config : current.config
  if (current.storage === "database" && current.rowVersion !== body.rowVersion) throw new PackingConfigError("conflict")
  const { plan } = await runPacking(admin, { ...body.request, config }, signal)
  const alternative = plan.alternatives.find((item) => item.id === body.alternativeId && item.kind !== "geometric")
  const pack = alternative?.packages[body.packageIndex - 1]
  if (!alternative || !pack || plan.partial || pack.signature !== body.signature) throw new StalePackageError()
  const products = pack.placements.map((item) => plan.items[item.itemIndex].dims!)
  if (!isPlausibleMeasurement(body.weightG, pack.productsWeightG, pack.container !== "own_packaging")) throw new PackingValidationError("weightG", "el peso no alcanza para los productos y su embalaje")
  if (body.outer && !isPlausibleOuter(body.outer, products)) throw new PackingValidationError("outer", "los productos no entran en esas medidas")
  const { cardboardGsm, cushionDensityGL, fillerDensityGL, tapeGPerM, closureCm } = config.params
  const { productsG, boxG, protectionG, separatorsG, fillerG, tapeG } = pack.weight
  const measurement: WeightMeasurement = {
    id: crypto.randomUUID(), signature: pack.signature, composition: pack.composition,
    label: `${[...new Set(pack.placements.map((item) => plan.items[item.itemIndex].name))].join(", ")} · ${pack.containerLabel}`.slice(0, 300),
    weightG: body.weightG, outer: body.outer, boxLabel: pack.containerLabel.slice(0, 120), materials: body.materials,
    method: "declared", origin: current.storage === "database" ? "server" : "local", active: true, recordedAt: new Date().toISOString(), recordedBy: actor.email ?? actor.id,
    estimate: { container: pack.container, outer: pack.outer, weight: { productsG, boxG, protectionG, separatorsG, fillerG, tapeG }, materials: { cardboardGsm, cushionDensityGL, fillerDensityGL, tapeGPerM, closureCm } },
  }
  if (current.storage === "browser") return { saved: null, measurement }
  return { measurement, saved: await persistConfig(admin, actor, current, body.rowVersion!, { ...config, measurements: trimHistory([...config.measurements, measurement]) }) }
}

export async function loadPackingConfig(admin: SupabaseAdmin, adminId: string): Promise<PackingConfigResponse> {
  const owner = { adminId, context: packingContext() }
  const { data, error } = await admin.from("packing_sim_config").select("document, row_version").eq("id", 1).maybeSingle()
  if (error) {
    const reason = classifyDatabaseFailure(error)
    if (reason === "missing_table") return { config: defaultPackingConfig(), rowVersion: null, storage: "browser", owner }
    throw new PackingConfigError(reason)
  }
  if (!data) throw new PackingConfigError("unexpected")
  // Documento vacío = sin personalizar: valores iniciales del motor.
  const document: unknown = data.document
  if (isObject(document) && Object.keys(document).length === 0) return { config: defaultPackingConfig(), rowVersion: data.row_version, storage: "database", owner }
  try {
    return { config: parsePackingConfig(document, "database"), rowVersion: data.row_version, storage: "database", owner }
  } catch {
    throw new PackingConfigError("invalid_document")
  }
}
