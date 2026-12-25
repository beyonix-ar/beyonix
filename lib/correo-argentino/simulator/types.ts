/**
 * Simulador administrativo de tarifas de Correo Argentino (PAQ.AR) — Etapa 1.
 *
 * Módulo independiente del checkout, de Andreani y de la integración MiCorreo
 * existente: nada de lo que se configura acá cambia lo que ve o paga un
 * cliente. Todos los importes son centavos enteros; pesos en gramos enteros.
 */

/**
 * Modos previstos. En esta etapa sólo `disabled` y `simulation` pueden
 * guardarse (servidor y restricción SQL). `manual` y `api` quedan reservados
 * para etapas futuras y se rechazan siempre.
 */
/**
 * Importe máximo admitido en TODAS las capas (interfaz, validación, motor,
 * API y restricciones SQL): $ 100.000.000 = 10.000.000.000 centavos.
 * Con este tope, diferencias y desvíos en puntos básicos entran en enteros
 * seguros de JavaScript (< 2^53) y en bigint de PostgreSQL sin redondeos.
 */
export const CORREO_SIM_MAX_AMOUNT_CENTS = 10_000_000_000

/**
 * Versión de las reglas de cálculo del motor. Se guarda con cada simulación:
 * si cambia, una reproducción histórica deja de considerarse exacta.
 * 2 = validaciones físicas independientes de las correcciones manuales (CA-01).
 * 3 = límites, volumen y peso se evalúan sobre medidas DECLARABLES (enteras, hacia arriba), las mismas del adaptador de MiCorreo.
 */
export const CORREO_SIM_ENGINE_VERSION = 3

export const CORREO_SIM_MODES = ["disabled", "simulation", "manual", "api"] as const
export type CorreoSimMode = (typeof CORREO_SIM_MODES)[number]
export const CORREO_SIM_ENABLED_MODES = ["disabled", "simulation"] as const satisfies readonly CorreoSimMode[]
export type CorreoSimEnabledMode = (typeof CORREO_SIM_ENABLED_MODES)[number]

export const CORREO_SIM_MODE_LABELS: Record<CorreoSimMode, string> = {
  disabled: "Desactivado",
  simulation: "Simulación administrativa",
  manual: "Manual (bloqueado en esta etapa)",
  api: "API oficial (bloqueado en esta etapa)",
}

export const CORREO_SIM_SERVICES = ["paqar_clasico", "paqar_expreso"] as const
export type CorreoSimService = (typeof CORREO_SIM_SERVICES)[number]
export const CORREO_SIM_SERVICE_LABELS: Record<CorreoSimService, string> = {
  paqar_clasico: "PAQ.AR Clásico",
  paqar_expreso: "PAQ.AR Expreso",
}

export const CORREO_SIM_DELIVERY_MODES = ["home", "branch"] as const
export type CorreoSimDeliveryMode = (typeof CORREO_SIM_DELIVERY_MODES)[number]
export const CORREO_SIM_DELIVERY_MODE_LABELS: Record<CorreoSimDeliveryMode, string> = {
  home: "Entrega a domicilio",
  branch: "Entrega en sucursal",
}

export const CORREO_SIM_TARIFF_STATUSES = ["draft", "published", "archived"] as const
export type CorreoSimTariffStatus = (typeof CORREO_SIM_TARIFF_STATUSES)[number]
export const CORREO_SIM_TARIFF_STATUS_LABELS: Record<CorreoSimTariffStatus, string> = {
  draft: "Borrador",
  published: "Publicada",
  archived: "Archivada",
}

/** Letras de provincia del CPA (coinciden con lib/correo-argentino/provinces.ts). */
export type ProvinceCode = string

export interface SimZone {
  code: string
  name: string
  description: string | null
}

export const GEO_RULE_KINDS = ["province", "locality", "postal_range", "postal_code"] as const
export type GeoRuleKind = (typeof GEO_RULE_KINDS)[number]
export const GEO_RULE_KIND_LABELS: Record<GeoRuleKind, string> = {
  province: "Provincia completa",
  locality: "Localidad",
  postal_range: "Rango de códigos postales",
  postal_code: "Código postal",
}

/**
 * Regla geográfica. `effect: "exclude"` deja al destino SIN cobertura en ese
 * nivel (no se cotiza). Ver la precedencia en zones.ts.
 */
export interface GeoRule {
  id: string
  kind: GeoRuleKind
  effect: "include" | "exclude"
  /** Zona destino (obligatoria con `include`, ignorada con `exclude`). */
  zoneCode: string | null
  provinceCode: ProvinceCode | null
  locality: string | null
  postalCode: string | null
  postalFrom: string | null
  postalTo: string | null
  /** Si se indica, la regla sólo aplica para ese origen. */
  originCode: string | null
  notes: string | null
}

export interface RateRule {
  id: string
  zoneCode: string
  service: CorreoSimService
  deliveryMode: CorreoSimDeliveryMode
  /** Rango (min, max]: el mínimo es exclusivo salvo 0; el máximo, inclusivo. */
  minWeightG: number
  maxWeightG: number
  minVolumeCm3: number | null
  maxVolumeCm3: number | null
  baseCents: number
  /** Importe por kg o fracción por encima de `extraFromWeightG`. */
  extraPerKgCents: number
  extraFromWeightG: number | null
  fixedSurchargeCents: number
  /** Puntos básicos (100 = 1 %). */
  percentSurchargeBp: number
  additionalCostCents: number
  minDays: number | null
  maxDays: number | null
  active: boolean
  notes: string | null
}

export const BILLABLE_WEIGHT_METHODS = ["max_real_volumetric", "real_only"] as const
export type BillableWeightMethod = (typeof BILLABLE_WEIGHT_METHODS)[number]
export const BILLABLE_WEIGHT_METHOD_LABELS: Record<BillableWeightMethod, string> = {
  max_real_volumetric: "Mayor entre peso real y volumétrico",
  real_only: "Sólo peso real",
}

export const ROUNDING_METHODS = ["ceil", "round", "none"] as const
export type RoundingMethod = (typeof ROUNDING_METHODS)[number]
export const ROUNDING_METHOD_LABELS: Record<RoundingMethod, string> = {
  ceil: "Hacia arriba a la fracción",
  round: "Al más cercano",
  none: "Sin redondeo",
}

export interface ServiceLimits {
  maxWeightG: number | null
  maxSideCm: number | null
  maxSidesSumCm: number | null
}

export interface PackagingBox {
  code: string
  label: string
  lengthCm: number
  widthCm: number
  heightCm: number
  tareWeightG: number
}

export interface PackagingParams {
  /** cm³ por kg. null = no configurado: el método volumétrico no puede aplicarse. */
  volumetricDivisor: number | null
  billableWeightMethod: BillableWeightMethod
  /**
   * Los datos logísticos del catálogo ya son la UNIDAD LISTA PARA DESPACHO
   * (package-estimator.ts). `never` (predeterminado) evita sumar embalaje dos
   * veces; `always` agrega márgenes y peso sólo al bulto estimado sin caja.
   */
  extraPackaging: "never" | "always"
  extraPackagingWeightG: number
  extraLengthCm: number
  extraWidthCm: number
  extraHeightCm: number
  /** 10000 = factor 1,00. */
  volumetricAdjustmentBp: number
  roundingMethod: RoundingMethod
  /** Fracción mínima facturable en gramos (1000 = por kg; 500 = medio kg). */
  roundingStepG: number
  minBillableWeightG: number
  maxWeightG: number
  maxSideCm: number
  maxSidesSumCm: number
  serviceLimits: Partial<Record<CorreoSimService, ServiceLimits>>
  boxSelection: "none" | "smallest_fitting"
  boxes: PackagingBox[]
}

export interface InsuranceParams {
  mode: "none" | "percent"
  percentBp: number
  minCents: number
  maxCents: number | null
}

export interface TariffOrigin {
  code: string
  label: string
  postalCode: string | null
  provinceCode: ProvinceCode | null
}

/**
 * Para qué se usa una cotización observada:
 * construction = con ella se armó (o corrigió) la tarifa: que coincida no prueba nada nuevo.
 * validation   = llegó después: mide si la tarifa predice bien.
 * reference    = se conserva como dato, sin armar la tarifa con ella.
 */
export const EVIDENCE_ROLES = ["construction", "validation", "reference"] as const
export type EvidenceRole = (typeof EVIDENCE_ROLES)[number]

/** Cotización leída a mano en MiCorreo. */
export interface EvidenceCase {
  id: string
  role: EvidenceRole
  service: CorreoSimService
  deliveryMode: CorreoSimDeliveryMode
  postalCode: string
  provinceCode: ProvinceCode
  locality: string | null
  dims: [number, number, number]
  weightG: number
  /** "Valor del contenido" de MiCorreo: el propio formulario aclara que no es un seguro. */
  contentValueCents: number | null
  observedCents: number
  observedOn: string
  source: string
  notes: string | null
  /** Lo que estimaba la tarifa al registrarla; null si no había cobertura. */
  estimatedCents: number | null
  recordedAt: string | null
  recordedBy: string | null
  /** Condiciones al registrarla. Ausente en las cotizaciones de origen. */
  cost?: RecordedCost
}

/** Zona, pesos e importes comerciales vigentes al registrar un costo real. No cambian aunque después cambie la tarifa. */
export interface RecordedCost {
  /** Los calcula el servidor con la tarifa y el recargo de ese momento. */
  zoneCode: string | null
  volumetricWeightG: number | null
  billableWeightG: number | null
  markupBp: number | null
  /** Tarifa estimada + recargo + redondeo, antes de bonificar. */
  commercialCents: number | null
  /** Los informa quien registra, si corresponde a un envío. */
  orderRef: string | null
  chargedCents: number | null
  bonusCents: number | null
}

/** Respaldo de la tarifa. Lo escribe sólo el servidor; el editor de tarifas no puede cambiarlo. */
export interface TariffEvidence {
  schemaVersion: 1
  /** Generador automático que creó el tarifario, si corresponde. */
  baseline: string | null
  cases: EvidenceCase[]
}

/**
 * Cobertura nacional según la zonificación documentada por Correo Argentino.
 * Su presencia activa las reglas nacionales (zones.ts): exclusiones primero,
 * código postal igual al del origen y asignación por provincia. Una tarifa sin
 * esto se resuelve como siempre, así que lo ya simulado se reproduce igual.
 */
export interface TariffCoverage {
  schemaVersion: 1
  /** Documento del que salió la asignación (national-coverage.ts). */
  matrix: string
  /** Origen para el que vale. Con otro origen, las reglas documentadas no se aplican. */
  origin: { code: string; postalCode: string; provinceCode: ProvinceCode }
  /** Zona de un destino con el mismo código postal que el origen. */
  sameOriginZoneCode: string
}

/** Contenido versionado de una tarifa (snapshot completo e inmutable al publicar). */
export interface TariffDocument {
  schemaVersion: 1
  origin: TariffOrigin
  zones: SimZone[]
  geoRules: GeoRule[]
  rates: RateRule[]
  packaging: PackagingParams
  insurance: InsuranceParams
  /** Única política admitida en esta etapa: varios bultos no se cotizan. */
  multiParcelPolicy: "unsupported"
  /** Ausente en las tarifas cargadas a mano sin cotizaciones registradas. */
  evidence?: TariffEvidence
  /** Ausente si la tarifa sólo cubre lo que se le asignó a mano. */
  coverage?: TariffCoverage
}

export interface TariffMetadata {
  name: string
  validFrom: string
  validUntil: string | null
  source: string | null
  verifiedOn: string | null
  notes: string | null
}

export interface TariffVersionRow extends TariffMetadata {
  id: string
  familyId: string
  versionNumber: number
  status: CorreoSimTariffStatus
  rowVersion: number
  document: TariffDocument
  basedOnVersionId: string | null
  restoredFromVersionId: string | null
  createdAt: string
  updatedAt: string
  publishedAt: string | null
}

// ---------------------------------------------------------------------------
// Entrada y salida del motor
// ---------------------------------------------------------------------------

export interface SimItemInput {
  productId: number
  variantId: number | null
  name: string
  quantity: number
  unitPriceCents: number
  /** Datos logísticos del catálogo (unidad lista para despacho). */
  weightG: number | null
  lengthCm: number | null
  widthCm: number | null
  heightCm: number | null
  /** Costo de adquisición unitario, si se conoce (sólo rentabilidad). */
  unitCostCents: number | null
}

export interface SimManualOverrides {
  lengthCm: number | null
  widthCm: number | null
  heightCm: number | null
  weightG: number | null
  declaredValueCents: number | null
  parcels: number | null
}

export interface CommercialPolicyInput {
  fixedBonusCents: number
  percentBonusBp: number
  maxBonusCents: number | null
  freeShippingThresholdCents: number | null
  safetyMarginBp: number
  minCustomerChargeCents: number
  /** Porción máxima del margen bruto disponible para absorber el envío. */
  maxProfitShareBp: number | null
  knownCommissionsCents: number | null
  packagingCostCents: number | null
  discountsCents: number
}

export interface SimDestination {
  provinceCode: ProvinceCode
  locality: string | null
  postalCode: string
}

export interface QuoteInput {
  originCode: string
  destination: SimDestination
  service: CorreoSimService
  deliveryMode: CorreoSimDeliveryMode
  items: SimItemInput[]
  simulationMode: "automatic" | "manual"
  overrides: SimManualOverrides | null
  policy: CommercialPolicyInput
  /** Fecha de evaluación (YYYY-MM-DD) para la vigencia de la tarifa. */
  quoteDate: string
}

export type QuoteStatus = "quoted" | "insufficient_configuration" | "unsupported" | "invalid_input"

export interface QuoteIssue {
  code: string
  message: string
}

export interface ParcelBreakdown {
  /**
   * products: bulto armado con productos reales del catálogo (validación física
   * obligatoria). physical_package: paquete medido directamente, sin productos.
   */
  basis: "products" | "physical_package"
  /** Origen de las medidas finales. */
  source: "catalog_estimate" | "box" | "manual" | "physical_package"
  /** Origen del peso final. */
  weightSource: "catalog" | "manual"
  approximate: boolean
  /** Peso de los productos según el catálogo (0 en paquete físico). */
  productsWeightG: number
  /** Peso atribuido al embalaje: tara de caja, embalaje adicional o la diferencia implícita del peso manual. */
  packagingWeightG: number
  /** Medidas del bulto estimado a partir del catálogo (antes de caja/márgenes). */
  estimatedDims: [number, number, number] | null
  boxCode: string | null
  extraPackagingApplied: boolean
  /** Medidas finales consideradas (cm, mayor a menor). Desde el motor v3 son las declarables. */
  dims: [number, number, number]
  /** Medidas físicas antes de redondear; ausente en simulaciones anteriores al motor v3. */
  physicalDims?: [number, number, number]
  realWeightG: number
  volumeCm3: number
  volumetricWeightG: number | null
  billableWeightRawG: number
  billableWeightG: number
  parcels: number
}

export interface PriceBreakdown {
  baseCents: number
  extraWeightCents: number
  fixedSurchargeCents: number
  percentSurchargeCents: number
  additionalCostCents: number
  insuranceCents: number
  /** Estimación de lo que cobraría Correo (comparable con MiCorreo). */
  carrierCostCents: number
  safetyMarginCents: number
  /** Costo logístico estimado para BEYONIX (con margen de seguridad). */
  logisticCostCents: number
  bonusCents: number
  bonusReason: "none" | "fixed" | "percent" | "free_shipping_threshold"
  customerAmountCents: number
}

export interface ProfitabilityBreakdown {
  status: "complete" | "incomplete"
  missing: string[]
  salesSubtotalCents: number
  acquisitionCostCents: number | null
  grossMarginCents: number | null
  discountsCents: number
  commissionsCents: number | null
  packagingCents: number | null
  shippingBonusCents: number
  remainingMarginCents: number | null
}

export interface QuoteResult {
  status: QuoteStatus
  errors: QuoteIssue[]
  warnings: QuoteIssue[]
  tariff: { id: string | null; name: string; versionNumber: number | null }
  zone: {
    code: string
    name: string
    ruleId: string
    ruleKind: GeoRuleKind
    /** El destino tiene el mismo código postal que el origen (cobertura nacional). */
    sameOrigin?: true
    /** Por qué ganó esa regla y qué reglas coincidentes se descartaron. */
    explanation: string
    discarded: Array<{ rule: string; reason: string }>
  } | null
  rateRuleId: string | null
  service: CorreoSimService
  deliveryMode: CorreoSimDeliveryMode
  declaredValueCents: number
  subtotalCents: number
  parcel: ParcelBreakdown | null
  price: PriceBreakdown | null
  profitability: ProfitabilityBreakdown | null
  eta: { minDays: number | null; maxDays: number | null } | null
  steps: string[]
}
