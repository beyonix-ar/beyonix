/**
 * Reglas físicas por producto. Prioridad, campo por campo:
 *   simulación > producto > categoría > sugerencia sin confirmar > criterio general.
 *
 * Criterio conservador mientras nadie confirme los datos:
 *   - posible frágil: acostado sobre su cara más grande, protegido y sin nada encima;
 *   - forma posiblemente cilíndrica: no se usa de apoyo, salvo que se confirmen
 *     una caja individual rígida Y el peso que soporta;
 *   - resto: soporta poco peso, pocos niveles y nunca en posición esbelta.
 *
 * El nombre sólo SUGIERE. La forma del producto y el embalaje de fábrica son
 * datos distintos: un termo puede venir en una caja rectangular. Y son
 * distintos también de la resistencia: ninguna caja de fábrica confirma cuánto
 * peso soporta; sólo descuenta la protección que ya trae.
 */

import {
  PRODUCT_AXES,
  RULE_FIELDS,
  type Dims,
  type IndividualPackaging,
  type LogisticsCorrection,
  type PackingConfig,
  type PackingItemInput,
  type PackingParams,
  type PackingRuleValues,
  type ProductAxis,
  type ProfileId,
  type ResolvedItem,
  type ResolvedRule,
  type RuleField,
  type RuleSource,
  type RuleSuggestion,
} from "./types.ts"

const plain = (value: string) => value.normalize("NFD").replace(/\p{M}/gu, "").toLocaleLowerCase("es-AR")
const FRAGILE_NAME = /\b(balanza|vidrio|cristal|espejo|ceramica|porcelana|copa|lampara)s?\b/
const ROUND_NAME = /\b(botella|termo|frasco|vaso|mate|jarra|lata|barril|cilindro|tubo)s?\b/

export const looksFragile = (name: string) => FRAGILE_NAME.test(plain(name))
export const looksRound = (name: string) => ROUND_NAME.test(plain(name))

export function suggestRules(item: Pick<PackingItemInput, "name">): RuleSuggestion[] {
  const suggestions: RuleSuggestion[] = []
  if (looksFragile(item.name)) suggestions.push({ field: "fragile", value: true, applied: true, reason: "El nombre sugiere que es frágil: va acostado, protegido y sin peso encima." })
  if (looksRound(item.name)) suggestions.push({ field: "maxTopLoadG", value: 0, applied: true, reason: "Puede ser cilíndrico: no se apoya nada encima hasta confirmar que viene en una caja rígida y cuánto soporta." })
  return suggestions
}

/** Embalajes con forma de caja: el producto de adentro ya no puede rodar. */
const BOXED: readonly IndividualPackaging[] = ["factory_box", "rigid_box", "inner_protection", "ready"]

/** Protección que el producto ya trae. Bolsa y blister no amortiguan; sin confirmar, no se descuenta nada. */
function factoryProtection(packaging: IndividualPackaging | null, params: PackingParams) {
  if (packaging === "factory_box" || packaging === "rigid_box") return params.factoryBoxCm
  if (packaging === "inner_protection") return params.innerProtectionCm
  return packaging === "ready" ? params.readyCm : 0
}

/** El catálogo guarda peso y medidas del producto YA empaquetado: si están cargados, trae algún envase. No se aplica hasta confirmarlo. */
export function suggestPackaging(name: string, hasDims: boolean): RuleSuggestion | null {
  const suggest = (value: IndividualPackaging, reason: string): RuleSuggestion => ({ field: "individualPackaging", value, applied: false, reason })
  if (/\bblister\b/.test(plain(name))) return suggest("blister", "El nombre indica que viene en blister.")
  if (/\ben bolsa\b/.test(plain(name))) return suggest("bag", "El nombre indica que viene en bolsa.")
  return hasDims ? suggest("factory_box", "El catálogo guarda sus medidas ya empaquetado: probablemente viene en caja de fábrica.") : null
}

/** Lados que dejan la unidad apoyada sobre su cara más grande. */
function flatAxes(dims: Dims): ProductAxis[] {
  const lowest = Math.min(...dims)
  return PRODUCT_AXES.filter((_, index) => dims[index] === lowest)
}
/** Lados que se pueden poner en vertical sin que la unidad quede esbelta. */
function stableAxes(dims: Dims, maxSlenderness: number): ProductAxis[] {
  const stable = PRODUCT_AXES.filter((_, index) => dims[index] <= maxSlenderness * Math.min(...dims.filter((_side, other) => other !== index)))
  return stable.length > 0 ? stable : flatAxes(dims)
}

const PENDING_LABELS: ReadonlyArray<[RuleField, string]> = [["fragile", "si es frágil"], ["individualPackaging", "cómo viene embalado"], ["maxTopLoadG", "cuánto peso soporta encima"]]

export function resolveRule(item: PackingItemInput, dims: Dims | null, config: PackingConfig, extraProtectionCm: number): { rule: ResolvedRule; suggestions: RuleSuggestion[]; pending: string[] } {
  const product = config.rules.find((rule) => rule.scope === "product" && rule.targetId === item.productId)
  const category = item.categoryId == null ? undefined : config.rules.find((rule) => rule.scope === "category" && rule.targetId === item.categoryId)
  const levels: Array<[RuleSource, PackingRuleValues | null | undefined]> = [["simulation", item.simulationRule], ["product", product?.values], ["category", category?.values]]
  const sources = Object.fromEntries(RULE_FIELDS.map((field) => [field, levels.find(([, values]) => values?.[field] != null)?.[0] ?? "default"])) as Record<RuleField, RuleSource>
  const confirmed = <K extends RuleField>(field: K): PackingRuleValues[K] | null => levels.find(([, values]) => values?.[field] != null)?.[1]?.[field] ?? null
  const { params } = config

  const fragileRule = confirmed("fragile")
  const packaging = confirmed("individualPackaging")
  const load = confirmed("maxTopLoadG")
  const fragile = fragileRule ?? looksFragile(item.name)
  if (fragileRule === null && fragile) sources.fragile = "suggested"
  // La forma sólo deja de importar con una caja confirmada, y aun así hay que confirmar la carga.
  const mayRoll = looksRound(item.name) && (packaging === null || !BOXED.includes(packaging))
  const weak = packaging === "bag" || packaging === "blister" || packaging === "none"

  let maxTopLoadG: number
  if (mayRoll || (looksRound(item.name) && load === null)) { maxTopLoadG = 0; sources.maxTopLoadG = "suggested" }
  else if (load !== null) maxTopLoadG = load
  else if (fragile) { maxTopLoadG = params.fragileTopLoadG; sources.maxTopLoadG = sources.fragile }
  else if (weak) { maxTopLoadG = 0; sources.maxTopLoadG = sources.individualPackaging }
  else maxTopLoadG = Math.round((item.weightG ?? 0) * params.defaultLoadFactor)

  const axes = confirmed("verticalAxes")
  if (axes === null && fragile) sources.verticalAxes = sources.fragile
  const verticalAxes = axes ?? (dims ? (fragile ? flatAxes(dims) : stableAxes(dims, params.maxSlenderness)) : [...PRODUCT_AXES])

  const profileRule = confirmed("profile")
  const profile: ProfileId = profileRule ?? ((item.weightG ?? 0) >= params.reinforcedUnitG ? "reinforced" : fragile ? "fragile" : "standard")
  if (profileRule === null && profile === "fragile") sources.profile = sources.fragile
  const factoryProtectionCm = factoryProtection(packaging, params)
  const protection = confirmed("protectionCm") ?? Math.max(0, config.profiles.find((entry) => entry.id === profile)!.betweenCm - factoryProtectionCm)

  const suggestions = suggestRules(item).filter((entry) => (entry.field === "fragile" ? fragileRule === null : sources.maxTopLoadG === "suggested"))
  const packagingSuggestion = packaging === null ? suggestPackaging(item.name, dims !== null) : null
  if (packagingSuggestion) suggestions.push(packagingSuggestion)
  const pending = PENDING_LABELS.filter(([field]) => (field === "maxTopLoadG" ? load === null && !fragile && !weak : confirmed(field) === null)).map(([, label]) => label)
  return {
    suggestions, pending,
    rule: {
      sources,
      values: {
        fragile, maxTopLoadG, verticalAxes, profile,
        bottomOnly: confirmed("bottomOnly") ?? false,
        protectionCm: Math.round((protection + extraProtectionCm) * 100) / 100,
        factoryProtectionCm,
        shipAlone: confirmed("shipAlone") ?? false,
        individualPackaging: packaging,
        maxStackLevels: maxTopLoadG === 0 ? 0 : confirmed("maxStackLevels") ?? params.maxStackLevels,
        // Una regla de categoría puede nombrar a uno de sus propios productos: nadie es incompatible consigo mismo.
        incompatibleWith: (confirmed("incompatibleWith") ?? []).filter((id) => id !== item.productId),
      },
    },
  }
}

const LOGISTIC_FIELDS = ["weightG", "lengthCm", "widthCm", "heightCm"] as const

/** Datos del catálogo con las correcciones del simulador. Lo que falta queda como faltante: nunca se inventa. */
export function resolveItem(item: PackingItemInput, index: number, config: PackingConfig, extraProtectionCm: number): ResolvedItem {
  const find = (variantId: number | null): LogisticsCorrection | undefined =>
    config.corrections.find((entry) => entry.productId === item.productId && entry.variantId === variantId)
  const specific = find(item.variantId)
  const general = item.variantId == null ? undefined : find(null)
  const corrected: ResolvedItem["corrected"] = []
  const missing: ResolvedItem["missing"] = []
  const values = { weightG: 0, lengthCm: 0, widthCm: 0, heightCm: 0 }
  for (const field of LOGISTIC_FIELDS) {
    const correction = specific?.[field] ?? general?.[field] ?? null
    const value = correction ?? item[field]
    if (correction != null) corrected.push(field)
    if (value == null || !Number.isFinite(value) || value <= 0) missing.push(field)
    else values[field] = value
  }
  const weightG = missing.includes("weightG") ? null : Math.max(1, Math.round(values.weightG))
  const dims: Dims | null = missing.some((field) => field !== "weightG") ? null : [values.lengthCm, values.widthCm, values.heightCm]
  const { rule, suggestions, pending } = resolveRule({ ...item, weightG }, dims, config, extraProtectionCm)
  return {
    index, productId: item.productId, variantId: item.variantId, name: item.name, imageUrl: item.imageUrl, categoryId: item.categoryId, quantity: item.quantity,
    weightG,
    dims,
    corrected, missing, rule, suggestions, pending,
  }
}

/** Densidades fuera de este rango casi siempre son un error de unidad (kg por g, mm por cm). */
const MIN_DENSITY = 0.01
const MAX_DENSITY = 8

export function dataWarnings(item: ResolvedItem): string[] {
  if (!item.dims || item.weightG == null) return []
  const density = item.weightG / (item.dims[0] * item.dims[1] * item.dims[2])
  const warnings: string[] = []
  if (density > MAX_DENSITY) warnings.push(`“${item.name}” pesa demasiado para su tamaño: revisá el peso o las medidas.`)
  if (density < MIN_DENSITY) warnings.push(`“${item.name}” pesa muy poco para su tamaño: revisá el peso o las medidas.`)
  if (Math.min(...item.dims) < 0.5) warnings.push(`“${item.name}” tiene un lado menor a 0,5 cm: revisá las medidas.`)
  return warnings
}
/** Más denso que cualquier material corriente (el osmio ronda 22,6 g/cm³): el dato no puede ser real. */
export const isPhysicallyImpossible = (item: ResolvedItem) =>
  item.dims != null && item.weightG != null && item.weightG / (item.dims[0] * item.dims[1] * item.dims[2]) > 23
