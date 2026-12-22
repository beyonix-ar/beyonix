/**
 * Motor de embalaje 3D de BEYONIX (uso administrativo). Independiente del
 * transportista: calcula cómo se arma físicamente un pedido. No conoce tarifas
 * ni políticas comerciales y no reemplaza a lib/shipping/package-estimator.ts,
 * que sigue siendo el estimador del checkout.
 *
 * Medidas públicas en cm y pesos en gramos. Internamente todo se calcula con
 * enteros en centésimas de cm (ver units.ts) para que el resultado sea exacto.
 */

/** 3: separadores con geometría propia, protección de fábrica descontada y mediciones firmadas por armado físico. */
export const PACKING_ENGINE_VERSION = 3

export type Dims = [number, number, number]
/** Lado del producto, según la ficha del catálogo. */
export type ProductAxis = "length" | "width" | "height"
export const PRODUCT_AXES: readonly ProductAxis[] = ["length", "width", "height"]

/**
 * Embalaje de fábrica de cada unidad. Es un dato distinto de la forma del
 * producto y de cuánto peso soporta: ninguno garantiza resistencia.
 */
export type IndividualPackaging = "none" | "bag" | "blister" | "factory_box" | "rigid_box" | "inner_protection" | "ready"
export const INDIVIDUAL_PACKAGING: readonly IndividualPackaging[] = ["none", "bag", "blister", "factory_box", "rigid_box", "inner_protection", "ready"]

/** Perfiles de menor a mayor protección. ready: la unidad se despacha en su propio embalaje. */
export type ProfileId = "ready" | "standard" | "fragile" | "reinforced"
export const PROFILE_IDS: readonly ProfileId[] = ["ready", "standard", "fragile", "reinforced"]

export interface PackagingProfile {
  id: ProfileId
  /** Protección contra las paredes, la base y la tapa de la caja (cm). */
  sideCm: number
  bottomCm: number
  topCm: number
  /** Protección alrededor de cada unidad (cm por lado): separa los productos entre sí. */
  betweenCm: number
  /** Holgura total por eje para poder armar (cm). */
  clearanceCm: number
  /** Plancha de cartón entre una unidad de este perfil y la que tiene debajo o encima. */
  separators: boolean
}

/** Reglas físicas de una unidad. null = sin definir (rige el siguiente nivel). */
export interface PackingRuleValues {
  fragile: boolean | null
  /** Peso máximo que soporta encima (g). 0 = no apoyar nada encima. */
  maxTopLoadG: number | null
  /** Lados que pueden quedar en vertical. null = cualquiera. */
  verticalAxes: ProductAxis[] | null
  /** Sólo apoyado en el fondo del paquete. */
  bottomOnly: boolean | null
  /** Espacio de protección por lado (cm), sumado al producto. */
  protectionCm: number | null
  /** No se combina con otros productos: cada unidad viaja en su bulto. */
  shipAlone: boolean | null
  individualPackaging: IndividualPackaging | null
  /** Cuántos niveles de productos admite encima. */
  maxStackLevels: number | null
  profile: ProfileId | null
  /** Productos con los que no puede compartir caja. */
  incompatibleWith: number[] | null
}
export type RuleField = keyof PackingRuleValues
export const RULE_FIELDS: readonly RuleField[] = ["fragile", "maxTopLoadG", "verticalAxes", "bottomOnly", "protectionCm", "shipAlone", "individualPackaging", "maxStackLevels", "profile", "incompatibleWith"]

/** simulation: corrección de esta simulación. suggested: inferida, sin confirmar. */
export type RuleSource = "simulation" | "product" | "category" | "suggested" | "default"

export interface PackingRule {
  scope: "product" | "category"
  targetId: number
  label: string
  values: PackingRuleValues
}

export interface StockBox {
  id: string
  label: string
  inner: Dims
  outer: Dims
  tareG: number
  /** Capacidad de carga de la caja (contenido, sin tara). null = sin límite propio. */
  maxContentG: number | null
  /** example: medida orientativa; confirmed: caja real disponible. */
  status: "example" | "confirmed"
  active: boolean
}

/** Corrección logística guardada en el simulador: nunca modifica el catálogo. */
export interface LogisticsCorrection {
  productId: number
  variantId: number | null
  weightG: number | null
  lengthCm: number | null
  widthCm: number | null
  heightCm: number | null
}

/** Supuestos del motor. Son experimentales: no salen de mediciones de BEYONIX. */
export interface PackingParams {
  /** Espesor de la caja estimada, por lado (mm). */
  wallMm: number
  /** Gramaje del cartón con el que se estima la tara (g/m²). */
  cardboardGsm: number
  /** Capas de cartón en cada tapa (solapas superpuestas). */
  flapLayers: number
  /** Espacio extra en altura para poder cerrar (cm). */
  closureCm: number
  /** Densidad de la protección y del relleno (gramos por litro). */
  cushionDensityGL: number
  fillerDensityGL: number
  tapeGPerM: number
  /** Espesor de las planchas separadoras (mm). */
  separatorMm: number
  /** Protección que se le reconoce a cada embalaje de fábrica CONFIRMADO (cm por lado). */
  factoryBoxCm: number
  innerProtectionCm: number
  readyCm: number
  /** Pasadas de cinta por tapa. */
  tapePasses: number
  /** Carga máxima sobre un producto frágil sin límite confirmado (g). */
  fragileTopLoadG: number
  /** Carga máxima sobre un producto sin regla: veces su propio peso. */
  defaultLoadFactor: number
  /** Desde este peso, un producto se considera pesado y va abajo (g). */
  heavyUnitG: number
  /** Desde este peso se usa el perfil reforzado (g). */
  reinforcedUnitG: number
  /** Niveles admitidos encima de un producto sin regla propia. */
  maxStackLevels: number
  /** Superficie mínima apoyada (% de la base). Los frágiles exigen al menos 95 %. */
  minSupportPct: number
  /** Margen entre el centro de masa y el borde de la zona de apoyo (% del lado menor). */
  comMarginPct: number
  /** Un apoyo parcial soporta la carga máxima × este factor × (superficie de contacto / superficie superior). */
  contactFactor: number
  /** Relación alto / lado menor desde la que una unidad se considera inestable. */
  maxSlenderness: number
}

/** Lo que el motor estimaba cuando se registró la medición: permite comparar y sugerir ajustes. */
export interface MeasurementEstimate {
  container: ContainerKind
  outer: Dims
  weight: Pick<WeightBreakdown, "productsG" | "boxG" | "protectionG" | "separatorsG" | "fillerG" | "tapeG">
  materials: Pick<PackingParams, "cardboardGsm" | "cushionDensityGL" | "fillerDensityGL" | "tapeGPerM" | "closureCm">
}

/** Armado real, medido. Nunca se borra al dejar de aplicar: queda como historial. */
export interface WeightMeasurement {
  id: string
  /** Firma física del armado, calculada en el servidor (signature.ts). */
  signature: string
  /** Productos y cantidades, sin datos físicos: relaciona mediciones de un mismo pedido. */
  composition: string
  label: string
  weightG: number
  /** Medidas exteriores reales; null si sólo se pesó. */
  outer: Dims | null
  boxLabel: string | null
  materials: string | null
  /** declared: la cargó un administrador. instrument: la informó un equipo conectado (todavía no hay ninguno). */
  method: "declared" | "instrument"
  /**
   * Procedencia: la decide quien lee el documento, nunca el documento (parsePackingConfig).
   * server: registrada y guardada en la base. local: guardada sólo en un navegador, sin
   * respaldo; se usa mientras no exista la tabla. imported: es sólo historial.
   */
  origin: "server" | "local" | "imported"
  active: boolean
  recordedAt: string
  /** Lo completa el servidor con la sesión que guarda. */
  recordedBy: string | null
  estimate: MeasurementEstimate | null
}

export interface PackingConfig {
  schemaVersion: 2
  boxes: StockBox[]
  rules: PackingRule[]
  corrections: LogisticsCorrection[]
  params: PackingParams
  profiles: PackagingProfile[]
  measurements: WeightMeasurement[]
}

export interface CarrierLimits {
  maxWeightG: number
  maxSideCm: number
  maxSidesSumCm: number
  source: string
}

/** Línea del pedido leída del catálogo (servidor). */
export interface PackingItemInput {
  productId: number
  variantId: number | null
  name: string
  categoryId: number | null
  imageUrl: string | null
  quantity: number
  weightG: number | null
  lengthCm: number | null
  widthCm: number | null
  heightCm: number | null
  /** Regla sólo para esta simulación. */
  simulationRule: PackingRuleValues | null
}

export interface ManualPackage {
  /** Medidas EXTERIORES finales. */
  lengthCm: number | null
  widthCm: number | null
  heightCm: number | null
  /** Peso final ESTIMADO del bulto, con embalaje. Una medición real se registra aparte (WeightMeasurement). */
  weightG: number | null
}

/** auto: primero las cajas confirmadas; si ninguna sirve, caja a medida estimada. */
export type PackingMode = "auto" | "optimized" | "boxes"

export interface PackingRequest {
  items: PackingItemInput[]
  mode: PackingMode
  /** Caja elegida a mano (modalidad cajas). */
  boxId: string | null
  /** Protección adicional por lado para todos los productos (cm). */
  extraProtectionCm: number
  manual: ManualPackage | null
  limits: CarrierLimits
  config: PackingConfig
}

export interface PackingNotice { code: string; message: string; itemIndex?: number }

export interface ResolvedRule {
  values: {
    fragile: boolean
    maxTopLoadG: number
    /** Siempre resuelto: nunca vacío. */
    verticalAxes: ProductAxis[]
    bottomOnly: boolean
    /** Protección ADICIONAL alrededor de la unidad (cm por lado). */
    protectionCm: number
    /** Protección que ya trae de fábrica, sólo si está confirmada (cm por lado). */
    factoryProtectionCm: number
    shipAlone: boolean
    /** null = nadie confirmó cómo viene embalada la unidad. */
    individualPackaging: IndividualPackaging | null
    maxStackLevels: number
    profile: ProfileId
    incompatibleWith: number[]
  }
  sources: Record<RuleField, RuleSource>
}

export interface RuleSuggestion {
  field: RuleField
  value: PackingRuleValues[RuleField]
  reason: string
  /** Se está aplicando de forma preventiva en este cálculo. */
  applied: boolean
}

export interface ResolvedItem {
  index: number
  productId: number
  variantId: number | null
  name: string
  imageUrl: string | null
  categoryId: number | null
  quantity: number
  weightG: number | null
  dims: Dims | null
  /** Campos corregidos en el simulador. */
  corrected: Array<"weightG" | "lengthCm" | "widthCm" | "heightCm">
  missing: Array<"weightG" | "lengthCm" | "widthCm" | "heightCm">
  rule: ResolvedRule
  suggestions: RuleSuggestion[]
  /** Datos físicos que todavía no confirmó una persona. */
  pending: string[]
}

export interface Placement {
  itemIndex: number
  /** Unidad dentro de la línea (1..cantidad). */
  unit: number
  /** Orden de armado (1..n). */
  step: number
  /** Celda ocupada, con protección (cm). Origen: esquina interior del fondo. */
  position: Dims
  size: Dims
  /** Lado del producto sobre cada eje (x, y, vertical). */
  axes: [ProductAxis, ProductAxis, ProductAxis]
  protectionCm: number
  loadG: number
  maxTopLoadG: number
  /** Apoya sobre otro producto cuya resistencia no está confirmada. */
  unconfirmedSupport: boolean
}

/**
 * Plancha de cartón apoyada sobre uno o más productos y debajo de otro. Es un
 * cuerpo real: ocupa su espesor, pesa y transmite carga. No es una estructura:
 * no salva vanos ni aumenta lo que soporta el producto de abajo.
 */
export interface Separator {
  id: number
  position: Dims
  /** Largo, ancho y espesor (cm). */
  size: Dims
  material: string
  weightG: number
  /** Orden de armado de la unidad que sostiene y de las que la sostienen. */
  under: number
  supports: number[]
  /** Superficie apoyada (%). */
  supportedPct: number
  /** Peso que recibe encima (g). */
  loadG: number
}

export type ContainerKind = "own_packaging" | "estimated_box" | "stock_box" | "manual_box"

export interface AssemblyStep {
  step: number
  itemIndex: number
  quantity: number
  /** Primer y último orden de colocación que agrupa este paso. */
  placements: [number, number]
  text: string
  orientation: string
  protection: string | null
  /** Planchas que se colocan antes que estas unidades. */
  separator: string | null
}

export interface WeightBreakdown {
  productsG: number
  boxG: number
  protectionG: number
  separatorsG: number
  fillerG: number
  tapeG: number
  /** Suma de todo lo anterior. */
  estimatedTotalG: number
  /** Corrección manual estimada del total; null si no se corrigió. */
  manualTotalG: number | null
  /** Medición aplicable a este armado exacto; null si no hay. */
  measured: (Pick<WeightMeasurement, "id" | "weightG" | "outer" | "method" | "recordedAt" | "recordedBy"> & { origin: Exclude<WeightMeasurement["origin"], "imported"> }) | null
  /** Diferencia del total usado contra el estimado, en puntos básicos. */
  discrepancyBp: number
}
export interface PackagePadding { sideCm: number; bottomCm: number; topCm: number; clearanceCm: number; profile: ProfileId }
/** En qué se va el volumen declarado (cm³). La suma es el volumen declarado del armado calculado. */
export interface VolumeBreakdown {
  productsCm3: number
  /** Envoltura de cada unidad. */
  individualCm3: number
  separatorsCm3: number
  /** Huecos entre productos. */
  gapsCm3: number
  /** Protección contra la caja, holgura, cierre y espacio sobrante. */
  shellCm3: number
  wallsCm3: number
  roundingCm3: number
}
export interface PackageStability {
  /** Centro de masa estimado, desde la esquina interior (cm). */
  centerOfMass: Dims
  /** Mayor desvío respecto del centro, en % del lado. */
  offsetPct: number
  /** Inclinación a la que volcaría el paquete apoyado (grados). */
  tipAngleDeg: number
}

/**
 * geometric: entra, pero no cumple las reglas físicas. estimated: cumple, con
 * datos sin confirmar. confirmed: cumple con reglas confirmadas y caja real.
 * review: hay algo que una persona tiene que mirar antes de usarlo.
 */
export type AssessmentLevel = "confirmed" | "estimated" | "review" | "geometric"
export interface Assessment { level: AssessmentLevel; reasons: string[] }

export interface PackedPackage {
  index: number
  container: ContainerKind
  containerLabel: string
  boxId: string | null
  /** Espacio interior y medidas exteriores (largo, ancho, alto) en cm. */
  inner: Dims
  outer: Dims
  /** Exterior que se declara: el medido si hay una medición aplicable; si no, el calculado. */
  finalOuter: Dims
  volumeCm3: number
  /** Lo que se le informa al transportista: única fuente para límites, tarifa y adaptadores. */
  declared: { dims: Dims; weightG: number; volumeCm3: number }
  padding: PackagePadding
  separators: Separator[]
  volume: VolumeBreakdown
  weight: WeightBreakdown
  stability: PackageStability
  signature: string
  composition: string
  /** Medición de estos mismos productos que dejó de aplicar, y por qué. */
  obsoleteMeasurement: { weightG: number; recordedAt: string; reasons: string[] } | null
  /** Protección que podría sobrar si se confirma un dato. */
  excessNotes: string[]
  productsWeightG: number
  packagingWeightG: number
  packagingWeightSource: "none" | "estimated" | "manual" | "local" | "measured"
  weightG: number
  /** Volumen real de los productos sobre el interior, en puntos básicos. */
  fillBp: number
  units: number
  placements: Placement[]
  assembly: AssemblyStep[]
}

export interface PackingAlternative {
  id: string
  kind: "optimized" | "box" | "manual" | "geometric"
  assessment: Assessment
  /** Unidades apoyadas sobre productos de resistencia sin confirmar. */
  unconfirmedSupports: number
  label: string
  /** Por qué se ofrece esta alternativa. */
  detail: string
  boxId: string | null
  usesExampleBox: boolean
  packages: PackedPackage[]
  totalWeightG: number
  packagingWeightG: number
  totalVolumeCm3: number
  fillBp: number
}

export type PackingStatus = "ok" | "empty" | "needs_data" | "impossible" | "too_complex"

export interface PackingPlan {
  engineVersion: number
  status: PackingStatus
  issues: PackingNotice[]
  warnings: PackingNotice[]
  items: ResolvedItem[]
  limits: CarrierLimits
  recommendedId: string | null
  /** Hay productos sin medidas o peso que quedaron afuera de este cálculo. */
  partial: boolean
  alternatives: PackingAlternative[]
  /** Datos que se conocen aunque no haya distribución. */
  knownTotals: { units: number; productsWeightG: number | null; productsVolumeCm3: number | null }
  stats: { layoutsTried: number; operations: number }
}
