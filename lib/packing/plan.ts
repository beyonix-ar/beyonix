/** Orquesta el armado: datos → reglas → acomodo → caja con protección y pesos → verificación → evaluación. */

import { declareCorreoArgentinoParcel } from "../correo-argentino/declarable.ts"
import { buildAssembly } from "./assembly.ts"
import { dataWarnings, isPhysicallyImpossible, resolveItem } from "./rules.ts"
import { fillContainer, findTightLayouts, LARGE_ORDER, orientationsOf, shapeScore, type Layout, type Solve, type SolverStats, type SolverUnit } from "./solver.ts"
import {
  PACKING_ENGINE_VERSION,
  PROFILE_IDS,
  type Assessment,
  type AssessmentLevel,
  type CarrierLimits,
  type ContainerKind,
  type Dims,
  type PackagingProfile,
  type PackedPackage,
  type PackingAlternative,
  type PackingConfig,
  type PackingNotice,
  type PackingPlan,
  type PackingRequest,
  type Placement,
  type ProfileId,
  type ResolvedItem,
  type RuleField,
  type Separator,
  type StockBox,
  type VolumeBreakdown,
  type WeightBreakdown,
} from "./types.ts"
import { compositionOf, physicalSignature, signatureChanges } from "./signature.ts"
import { isPlausibleMeasurement, isPlausibleOuter } from "./summary.ts"
import { ceilToMillimeter, dimsToCm, formatDims, formatNumber, formatWeight, toUnits, volumeCm3 } from "./units.ts"
import { verifyConservation, verifyPackage } from "./verify.ts"

/** Tope de unidades con acomodo exacto. Por encima se informan sólo los totales. */
export const MAX_PACKING_UNITS = 300
export const MAX_PACKAGES = 20

interface Context {
  items: ResolvedItem[]
  limits: CarrierLimits
  config: PackingConfig
  extraProtectionCm: number
  stats: SolverStats
}
type Pack = Omit<PackedPackage, "index">
type Built = Pack[]

/** Cartón de una caja con solapas (2 × (largo + ancho) + pestaña) × (ancho + alto), en gramos. */
export function estimateTareG(outer: Dims, gsm: number) {
  const [length, width, height] = outer
  return Math.ceil(((2 * (length + width) + 4) * (width + height) * gsm) / 10_000)
}

const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0)
const itemOf = (context: Context, unit: SolverUnit) => context.items[unit.item]
/** unit.id = posición global; la unidad de la línea se recupera restando el inicio de la línea. */
const unitNumber = (context: Context, unit: SolverUnit) => unit.id - sum(context.items.slice(0, unit.item).map((item) => item.quantity)) + 1

function expandUnits(items: readonly ResolvedItem[], config: PackingConfig): SolverUnit[] {
  // El tipo sale del producto, no de su lugar en el pedido: cargar lo mismo en otro orden da el mismo armado.
  const canonical = [...items].sort((a, b) => a.productId - b.productId || (a.variantId ?? 0) - (b.variantId ?? 0) || a.index - b.index)
  const rank = new Map(canonical.map((item, index) => [item.index, index]))
  const separated = new Set(config.profiles.filter((profile) => profile.separators).map((profile) => profile.id))
  let id = 0
  return items.flatMap((item) => {
    // Sin datos: no se acomoda, pero conserva su numeración.
    if (!item.dims || item.weightG == null || isPhysicallyImpossible(item)) { id += item.quantity; return [] }
    const { values } = item.rule
    const cell = item.dims!.map((side) => toUnits(side) + 2 * toUnits(values.protectionCm)) as Dims
    return Array.from({ length: item.quantity }, (): SolverUnit => ({
      id: id++, item: item.index, type: rank.get(item.index)!, dims: cell, verticalAxes: values.verticalAxes, weightG: item.weightG!, maxTopLoadG: values.maxTopLoadG, maxStackLevels: values.maxStackLevels,
      fragile: values.fragile, bottomOnly: values.bottomOnly, separator: separated.has(values.profile), heavy: item.weightG! >= config.params.heavyUnitG,
    }))
  }).sort((a, b) => a.type - b.type || a.id - b.id)
}

/** Una regla vale como confirmada si la fijó una persona, no el nombre ni el criterio general. */
const isConfirmed = (item: ResolvedItem, field: RuleField) => item.rule.sources[field] !== "suggested" && item.rule.sources[field] !== "default"

function toPlacements(layout: Layout, offset: Dims, context: Context, protection: number | null): Placement[] {
  // De abajo hacia arriba: respeta que nada se coloque debajo de algo ya puesto.
  const ordered = [...layout.placements].sort((a, b) => a.z - b.z || a.y - b.y || a.x - b.x)
  return ordered.map((placed, index) => ({
    itemIndex: placed.unit.item,
    unit: unitNumber(context, placed.unit),
    step: index + 1,
    position: dimsToCm([placed.x + offset[0], placed.y + offset[1], placed.z + offset[2]]),
    size: dimsToCm([placed.dx, placed.dy, placed.dz]),
    axes: placed.axes,
    protectionCm: protection ?? itemOf(context, placed.unit).rule.values.protectionCm,
    loadG: Math.round(placed.loadG),
    maxTopLoadG: itemOf(context, placed.unit).rule.values.maxTopLoadG,
    unconfirmedSupport: placed.z > 0 && ordered.some((below) => below.z + below.dz === placed.z - placed.pad && below.unit.type !== placed.unit.type && !isConfirmed(itemOf(context, below.unit), "maxTopLoadG") &&
      below.x < placed.x + placed.dx && placed.x < below.x + below.dx && below.y < placed.y + placed.dy && placed.y < below.y + below.dy),
  }))
}

/** Las planchas que reservó el acomodo, con la geometría exacta con la que se calculó. */
function toSeparators(layout: Layout, offset: Dims, placements: readonly Placement[], context: Context): Separator[] {
  const { params } = context.config
  const stepOf = new Map(placements.map((item) => [`${item.itemIndex}:${item.unit}`, item.step]))
  const step = (unit: SolverUnit) => stepOf.get(`${unit.item}:${unitNumber(context, unit)}`)!
  return layout.placements.filter((placed) => placed.pad > 0).map((placed) => {
    const bottom = placed.z - placed.pad
    const contacts = layout.placements.flatMap((other) => {
      const area = other.z + other.dz === bottom ? Math.max(0, Math.min(placed.x + placed.dx, other.x + other.dx) - Math.max(placed.x, other.x)) * Math.max(0, Math.min(placed.y + placed.dy, other.y + other.dy) - Math.max(placed.y, other.y)) : 0
      return area > 0 ? [{ step: step(other.unit), area }] : []
    })
    return {
      id: 0, position: dimsToCm([placed.x + offset[0], placed.y + offset[1], bottom + offset[2]]), size: dimsToCm([placed.dx, placed.dy, placed.pad]),
      material: `cartón corrugado de ${formatNumber(params.separatorMm)} mm`, weightG: placed.padG, under: step(placed.unit), supports: contacts.map((contact) => contact.step).sort((a, b) => a - b),
      supportedPct: Math.floor((sum(contacts.map((contact) => contact.area)) / (placed.dx * placed.dy)) * 100), loadG: Math.round(placed.loadG + placed.unit.weightG),
    }
  }).sort((a, b) => a.under - b.under).map((item, index) => ({ ...item, id: index + 1 }))
}

const profileOf = (context: Context, id: ProfileId) => context.config.profiles.find((profile) => profile.id === id)!
const round2 = (value: number) => Math.round(value * 100) / 100
/**
 * Protección contra la caja, compartida por todo el contenido. Cada producto
 * exige la distancia a la pared que pide SU perfil, y ahí cuentan su envoltura
 * y la protección que trae de fábrica: la distancia se cumple una vez, no dos.
 * Con caja exterior nunca es menor que la del perfil estándar.
 */
function shellFor(units: readonly SolverUnit[], context: Context): PackagingProfile {
  const base = profileOf(context, "standard")
  const shell = { ...base, betweenCm: 0, separators: false }
  for (const itemIndex of new Set(units.map((unit) => unit.item))) {
    const { profile: id, protectionCm, factoryProtectionCm } = context.items[itemIndex].rule.values
    if (id === "ready") continue
    const profile = profileOf(context, id)
    // La protección extra que pidió el administrador se suma: no se descuenta.
    const covered = protectionCm - context.extraProtectionCm + factoryProtectionCm
    for (const field of ["sideCm", "bottomCm", "topCm"] as const) shell[field] = Math.max(shell[field], round2(profile[field] - covered))
    shell.clearanceCm = Math.max(shell.clearanceCm, profile.clearanceCm)
    if (PROFILE_IDS.indexOf(id) > PROFILE_IDS.indexOf(shell.id)) shell.id = id
  }
  return shell
}
/** Margen entre el contenido y la caja (centésimas de cm): protección, holgura y espacio de cierre. */
function margins(profile: PackagingProfile, closureCm: number) {
  return { side: toUnits(profile.sideCm + profile.clearanceCm / 2), bottom: toUnits(profile.bottomCm), top: toUnits(profile.topCm + closureCm) }
}
const contentSpace = (inner: Dims, profile: PackagingProfile, closureCm: number): Dims => {
  const margin = margins(profile, closureCm)
  return [inner[0] - 2 * margin.side, inner[1] - 2 * margin.side, inner[2] - margin.bottom - margin.top]
}
const discrepancy = (total: number, estimated: number) => (estimated === 0 ? 0 : Math.round(((total - estimated) / estimated) * 10_000))

interface ContainerSpec {
  kind: ContainerKind
  label: string
  /** Identifica la caja en la medición: id o medidas exteriores. */
  boxId: string | null
  inner: Dims
  outer: Dims
  boxG: number
  /** Protección contra la caja, ya resuelta (shellFor). */
  profile: PackagingProfile
}

function stabilityOf(placements: readonly Placement[], context: Context, inner: Dims, outer: Dims) {
  const weights = placements.map((item) => context.items[item.itemIndex].weightG!)
  const total = sum(weights)
  const mass = [0, 1, 2].map((axis) => sum(placements.map((item, index) => weights[index] * (item.position[axis] + item.size[axis] / 2))) / total) as Dims
  const wall = outer.map((side, axis) => (side - inner[axis]) / 2)
  const toEdge = Math.min(...[0, 1].flatMap((axis) => [mass[axis] + wall[axis], outer[axis] - mass[axis] - wall[axis]]))
  return {
    centerOfMass: mass.map((value) => Math.round(value * 100) / 100) as Dims,
    offsetPct: Math.round(Math.max(...[0, 1].map((axis) => (Math.abs(mass[axis] - inner[axis] / 2) / inner[axis]) * 100))),
    tipAngleDeg: Math.round((Math.atan(toEdge / (mass[2] + wall[2])) * 180) / Math.PI),
  }
}

/** Desglose estimado: caja, protección, separadores, relleno y cinta. Todas las densidades son supuestos editables. */
function estimateWeight(layout: Layout, spec: ContainerSpec, productsG: number, context: Context): WeightBreakdown {
  const { params } = context.config
  const { profile } = spec
  const liters = (cm3: number) => Math.max(0, cm3) / 1000
  const size = dimsToCm(layout.size)
  const content = size[0] * size[1] * size[2]
  const shell = (size[0] + 2 * profile.sideCm) * (size[1] + 2 * profile.sideCm) * (size[2] + profile.bottomCm + profile.topCm)
  const cells = sum(layout.placements.map((item) => (item.dx * item.dy * item.dz) / 1e6))
  const products = sum(layout.placements.map((item) => volumeCm3(itemOf(context, item.unit).dims!)))
  const pads = sum(layout.placements.map((item) => (item.dx * item.dy * item.pad) / 1e6))
  const innerVolume = spec.inner[0] * spec.inner[1] * spec.inner[2]
  const parts = {
    productsG,
    boxG: spec.boxG,
    protectionG: Math.ceil(liters(shell - content + cells - products) * params.cushionDensityGL - 1e-6),
    separatorsG: sum(layout.placements.map((item) => item.padG)),
    fillerG: Math.ceil(liters(innerVolume - shell + content - cells - pads) * params.fillerDensityGL - 1e-6),
    tapeG: Math.ceil((params.tapePasses * 2 * (Math.max(spec.outer[0], spec.outer[1]) + 10) * params.tapeGPerM) / 100),
  }
  return { ...parts, estimatedTotalG: sum(Object.values(parts)), manualTotalG: null, measured: null, discrepancyBp: 0 }
}

/** Cambia el total usado (medición o corrección) sin perder el desglose estimado. */
function withTotal(pack: Pack, change: Partial<Pick<WeightBreakdown, "manualTotalG" | "measured">>): Pack {
  const weight = { ...pack.weight, ...change }
  const total = weight.measured?.weightG ?? weight.manualTotalG ?? weight.estimatedTotalG
  const finalOuter = weight.measured?.outer ?? pack.outer
  return {
    ...pack, finalOuter, volumeCm3: volumeCm3(finalOuter),
    weight: { ...weight, discrepancyBp: discrepancy(total, weight.estimatedTotalG) },
    weightG: total,
    packagingWeightG: total - pack.productsWeightG,
    packagingWeightSource: weight.measured ? (weight.measured.origin === "server" ? "measured" : "local") : weight.manualTotalG != null ? "manual" : pack.packagingWeightSource,
    declared: declareCorreoArgentinoParcel({ dims: finalOuter, weightG: total }),
  }
}

/** Reparte el volumen declarable entre sus causas: muestra qué parte es producto y qué parte, embalaje. */
function volumeBreakdown(layout: Layout, spec: ContainerSpec, declaredCm3: number, context: Context): VolumeBreakdown {
  const size = dimsToCm(layout.size)
  const products = sum(layout.placements.map((item) => { const [length, width, height] = itemOf(context, item.unit).dims!; return length * width * height }))
  const cells = sum(layout.placements.map((item) => (item.dx * item.dy * item.dz) / 1e6))
  const pads = sum(layout.placements.map((item) => (item.dx * item.dy * item.pad) / 1e6))
  const content = size[0] * size[1] * size[2]
  const inner = spec.inner[0] * spec.inner[1] * spec.inner[2]
  const outer = spec.outer[0] * spec.outer[1] * spec.outer[2]
  return {
    productsCm3: round2(products), individualCm3: round2(cells - products), separatorsCm3: round2(pads), gapsCm3: round2(content - cells - pads),
    shellCm3: round2(inner - content), wallsCm3: round2(outer - inner), roundingCm3: round2(declaredCm3 - outer),
  }
}

/** Protección que se está sumando sólo porque falta un dato. */
function excessNotes(layout: Layout, context: Context): string[] {
  const names = [...new Set(layout.placements.map((item) => itemOf(context, item.unit)))]
    .filter(({ rule: { values, sources } }) => values.protectionCm > 0 && values.individualPackaging === null && !["simulation", "product", "category"].includes(sources.protectionCm))
    .map((item) => `“${item.name}”`)
  return names.length === 0 ? [] : [`Puede sobrar protección en ${names.join(", ")}: no está confirmado cómo viene embalado. Si ya trae protección de fábrica, confirmalo y el paquete puede achicarse.`]
}

function finishPackage(layout: Layout, spec: ContainerSpec, context: Context): Pack {
  const own = spec.kind === "own_packaging"
  const { profile } = spec
  const margin = margins(profile, own ? 0 : context.config.params.closureCm)
  const inner = spec.inner.map(toUnits)
  // El contenido va centrado: reparte la protección y baja el desvío del centro de masa.
  const offset: Dims = own ? [0, 0, 0] : [Math.floor((inner[0] - layout.size[0]) / 2), Math.floor((inner[1] - layout.size[1]) / 2), margin.bottom]
  const placements = toPlacements(layout, offset, context, own ? 0 : null)
  const productsWeightG = sum(layout.placements.map((item) => item.unit.weightG))
  const productsVolume = sum(layout.placements.map((item) => volumeCm3(itemOf(context, item.unit).dims!)))
  const separators = own ? [] : toSeparators(layout, offset, placements, context)
  const weight: WeightBreakdown = own
    ? { productsG: productsWeightG, boxG: 0, protectionG: 0, separatorsG: 0, fillerG: 0, tapeG: 0, estimatedTotalG: productsWeightG, manualTotalG: null, measured: null, discrepancyBp: 0 }
    : estimateWeight(layout, spec, productsWeightG, context)
  const declared = declareCorreoArgentinoParcel({ dims: spec.outer, weightG: weight.estimatedTotalG })
  const padding = { sideCm: profile.sideCm, bottomCm: profile.bottomCm, topCm: profile.topCm, clearanceCm: profile.clearanceCm, profile: profile.id }
  const signature = physicalSignature({ container: spec.kind, boxId: spec.boxId, inner: spec.inner, outer: spec.outer, padding, separators, placements, weight }, context.items, context.config.params)
  const pack: Pack = {
    container: spec.kind, containerLabel: spec.label, boxId: spec.boxId, inner: spec.inner, outer: spec.outer, finalOuter: spec.outer,
    volumeCm3: volumeCm3(spec.outer),
    declared, padding, separators,
    volume: volumeBreakdown(layout, spec, declared.volumeCm3, context),
    composition: compositionOf(placements, context.items), obsoleteMeasurement: null, excessNotes: own ? [] : excessNotes(layout, context),
    weight, stability: stabilityOf(placements, context, spec.inner, spec.outer), signature,
    productsWeightG, packagingWeightG: weight.estimatedTotalG - productsWeightG, packagingWeightSource: own ? "none" : "estimated",
    weightG: weight.estimatedTotalG,
    fillBp: Math.round((productsVolume / volumeCm3(spec.inner)) * 10_000),
    units: placements.length,
    placements,
    assembly: own
      ? [{ step: 1, itemIndex: placements[0].itemIndex, quantity: 1, placements: [1, 1], text: `“${context.items[placements[0].itemIndex].name}” se despacha en su propio embalaje.`, orientation: "No necesita otra caja: las medidas del catálogo ya son las de la unidad lista para despacho.", protection: null, separator: null }]
      : buildAssembly(placements, context.items, spec.inner, profile.bottomCm, separators),
  }
  const measured = latestMeasurement(context.config, (entry) => entry.origin !== "imported" && entry.signature === signature)
  return measured && measured.origin !== "imported" && isPlausibleMeasurement(measured.weightG, productsWeightG, !own) && (measured.outer === null || isPlausibleOuter(measured.outer, placements.map((item) => context.items[item.itemIndex].dims!)))
    ? withTotal(pack, { measured: { id: measured.id, weightG: measured.weightG, outer: measured.outer, method: measured.method, origin: measured.origin, recordedAt: measured.recordedAt, recordedBy: measured.recordedBy } })
    : pack
}

/** La medición vigente más reciente que cumple la condición. */
function latestMeasurement(config: PackingConfig, matches: (entry: PackingConfig["measurements"][number]) => boolean) {
  return config.measurements.filter((entry) => entry.active && matches(entry)).reduce<PackingConfig["measurements"][number] | null>((best, entry) => (!best || entry.recordedAt > best.recordedAt ? entry : best), null)
}

/** Avisa cuando había un peso medido para estos productos y ya no corresponde a ningún armado propuesto. */
function flagObsolete(alternatives: PackingAlternative[], config: PackingConfig): PackingAlternative[] {
  const applied = new Set(alternatives.flatMap((item) => item.packages.flatMap((pack) => (pack.weight.measured ? [pack.composition] : []))))
  return alternatives.map((item) => ({
    ...item, packages: item.packages.map((pack) => {
      const old = applied.has(pack.composition) || item.kind === "geometric" ? null : latestMeasurement(config, (entry) => entry.composition === pack.composition)
      if (!old) return pack
      const reasons = old.origin === "imported" ? ["llegó de un navegador o de un archivo y no se registró en este sistema"] : signatureChanges(old.signature, pack.signature)
      return { ...pack, obsoleteMeasurement: { weightG: old.weightG, recordedAt: old.recordedAt, reasons } }
    }),
  }))
}

const looseLayout = (unit: SolverUnit): Layout => {
  const { dx, dy, dz, axes } = orientationsOf(unit)[0]
  return { placements: [{ unit, x: 0, y: 0, z: 0, dx, dy, dz, axes, loadG: 0, pad: 0, padG: 0 }], leftover: [], size: [dx, dy, dz] }
}

/** Unidad sola: el catálogo ya guarda la medida y el peso listos para despacho, no se embala dos veces. */
function ownPackaging(unit: SolverUnit, context: Context, outer: Dims | null = null): Pack {
  const bare: SolverUnit = { ...unit, dims: itemOf(context, unit).dims!.map(toUnits) as Dims }
  const layout = looseLayout(bare)
  const size = outer ?? dimsToCm(layout.size)
  return finishPackage(layout, { kind: "own_packaging", label: "Embalaje propio del producto", boxId: null, inner: size, outer: size, boxG: 0, profile: { id: "ready", sideCm: 0, bottomCm: 0, topCm: 0, betweenCm: 0, clearanceCm: 0, separators: false } }, context)
}
/** Una unidad sola lleva caja exterior únicamente si alguien pidió protección extra o un perfil distinto. */
const needsOuterBox = (unit: SolverUnit, context: Context) => context.extraProtectionCm > 0 || (isConfirmed(itemOf(context, unit), "profile") && itemOf(context, unit).rule.values.profile !== "ready")

/** Espesor total por eje: paredes simples a los costados y solapas superpuestas arriba y abajo. */
const walls = (context: Context): Dims => { const wall = toUnits(context.config.params.wallMm / 10); return [2 * wall, 2 * wall, 2 * wall * context.config.params.flapLayers] }

/** Caja estimada a medida: contenido + protección + holgura + cierre + cartón, al milímetro hacia arriba. */
function estimatedBox(layout: Layout, context: Context): Pack {
  const profile = shellFor(layout.placements.map((item) => item.unit), context)
  const margin = margins(profile, context.config.params.closureCm)
  const wall = walls(context)
  const outer = [layout.size[0] + 2 * margin.side, layout.size[1] + 2 * margin.side, layout.size[2] + margin.bottom + margin.top].map((side, axis) => ceilToMillimeter(side + wall[axis]))
  const inner = dimsToCm(outer.map((side, axis) => side - wall[axis]))
  return finishPackage(layout, { kind: "estimated_box", label: "Caja a medida (estimada)", boxId: null, inner, outer: dimsToCm(outer), boxG: estimateTareG(dimsToCm(outer), context.config.params.cardboardGsm), profile }, context)
}

/** Los límites se controlan sobre lo DECLARABLE (enteros hacia arriba), que es lo que mira el transportista. */
function exceedsLimits(physical: Dims, physicalWeightG: number, limits: CarrierLimits): string | null {
  const { dims: outer, weightG } = declareCorreoArgentinoParcel({ dims: physical, weightG: physicalWeightG })
  if (weightG > limits.maxWeightG) return `pesa ${formatWeight(weightG)} y el máximo es ${formatWeight(limits.maxWeightG)}`
  if (Math.max(...outer) > limits.maxSideCm) return `tiene un lado de ${formatNumber(Math.max(...outer))} cm y el máximo es ${formatNumber(limits.maxSideCm)} cm`
  if (Math.round(sum(outer) * 100) / 100 > limits.maxSidesSumCm) return `suma ${formatNumber(sum(outer))} cm de lados y el máximo es ${formatNumber(limits.maxSidesSumCm)} cm`
  return null
}

/** Formas de tope para un pedido que se divide: generales y según el producto más grande, dentro de los límites. */
function splitShapes(units: readonly SolverUnit[], maxSide: number, maxSidesSum: number): Dims[] {
  const shapes = [[1, 1, 1], [4, 3, 2], [2, 1, 1], [5, 2, 1]].map((ratio) => ratio.map((part) => Math.min(maxSide, Math.floor((maxSidesSum * part) / sum(ratio)))) as Dims)
  const volume = (unit: SolverUnit) => unit.dims[0] * unit.dims[1] * unit.dims[2]
  const largest = units.reduce((best, unit) => (volume(unit) > volume(best) ? unit : best))
  if (units.length > LARGE_ORDER) return shapes
  for (const { dx, dy } of orientationsOf(largest)) for (const nx of [1, 2, 3]) for (const ny of [1, 2, 3]) {
    const [w, d] = [dx * nx, dy * ny]
    const height = Math.min(maxSide, maxSidesSum - w - d)
    if (w <= maxSide && d <= maxSide && height > 0) shapes.push([w, d, height])
  }
  return shapes
}

/** Todas las unidades en cajas a medida: una si se puede; si no, las menos posibles. */
function* packOptimized(units: readonly SolverUnit[], context: Context): Solve<Built[]> {
  const { limits, stats } = context
  const margin = margins(shellFor(units, context), context.config.params.closureCm)
  const wall = walls(context)
  const extra: Dims = [wall[0] + 2 * margin.side + 10, wall[1] + 2 * margin.side + 10, wall[2] + margin.bottom + margin.top + 10]
  // La suma se declara con cada lado redondeado: se reserva hasta 1 cm por lado.
  const outerLimits = { maxSide: toUnits(limits.maxSideCm) - Math.max(...extra), maxSidesSum: toUnits(limits.maxSidesSumCm - 3) - sum(extra), extra: extra.map((side) => side - 10) as Dims }
  const fits = (pack: Pack) => exceedsLimits(pack.finalOuter, pack.weightG, limits) === null
  const alone = (unit: SolverUnit) => (needsOuterBox(unit, context) ? estimatedBox(looseLayout(unit), context) : ownPackaging(unit, context))

  if (units.length === 1) { const pack = alone(units[0]); return fits(pack) ? [[pack]] : [] }
  const single = (yield* findTightLayouts(units, outerLimits, limits.maxWeightG, stats)).map((layout) => estimatedBox(layout, context)).filter(fits)
  if (single.length > 0) return single.map((pack) => [pack])

  const packages: Built = []
  let remaining = [...units]
  while (remaining.length > 0) {
    if (packages.length >= MAX_PACKAGES) return []
    if (remaining.length === 1) { const pack = alone(remaining[0]); if (!fits(pack)) return []; packages.push(pack); break }
    const shapes = splitShapes(remaining, outerLimits.maxSide, outerLimits.maxSidesSum)
    let chosen: Layout | null = null
    let capacity = limits.maxWeightG
    let packed: Pack | null = null
    // El embalaje pesa según la caja: si el total se pasa del máximo, se reserva y se repite.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      chosen = null
      let chosenScore = Infinity
      for (const shape of shapes) {
        const layout = yield* fillContainer(remaining, shape, capacity, stats)
        if (layout.placements.length === 0) continue
        const score = shapeScore(layout.size)
        // Se llevan más unidades; a igualdad, la forma más compacta.
        if (!chosen || layout.leftover.length < chosen.leftover.length || (layout.leftover.length === chosen.leftover.length && score < chosenScore)) { chosen = layout; chosenScore = score }
      }
      if (!chosen) break
      const members: SolverUnit[] = chosen.placements.map((item) => item.unit)
      if (members.length === 1) { packed = alone(members[0]); break }
      const tight = (yield* findTightLayouts(members, outerLimits, limits.maxWeightG, stats))[0]
      packed = estimatedBox(tight ?? chosen, context)
      if (fits(packed)) break
      capacity -= Math.max(packed.packagingWeightG, packed.weightG - limits.maxWeightG)
      packed = null
      if (capacity <= 0) break
    }
    // Nada entra con caja exterior: la unidad más grande sale en su propio embalaje.
    if (!packed || !fits(packed)) {
      const largest = remaining.reduce((best, unit) => (Math.max(...unit.dims) > Math.max(...best.dims) ? unit : best))
      packed = alone(largest)
      if (!fits(packed)) return []
      chosen = { placements: looseLayout(largest).placements, leftover: [], size: [0, 0, 0] }
    }
    packages.push(packed)
    const taken = new Set(chosen!.placements.map((item) => item.unit.id))
    remaining = remaining.filter((unit) => !taken.has(unit.id))
  }
  return [packages]
}

const boxInner = (box: StockBox) => box.inner.map(toUnits) as Dims
const boxSpec = (box: StockBox, profile: PackagingProfile): ContainerSpec => ({ kind: "stock_box", label: box.label, boxId: box.id, inner: box.inner, outer: box.outer, boxG: box.tareG, profile })
/** Lo que puede pesar el contenido, reservando el embalaje más pesado posible para esa caja. */
function boxCapacity(box: StockBox, context: Context) {
  const { params } = context.config
  const reserve = Math.ceil((volumeCm3(box.inner) / 1000) * Math.max(params.cushionDensityGL, params.fillerDensityGL)) + Math.ceil((params.tapePasses * 2 * (Math.max(...box.outer) + 10) * params.tapeGPerM) / 100)
    + Math.ceil((4 * box.inner[0] * box.inner[1] * params.cardboardGsm) / 10_000)
  return Math.min(context.limits.maxWeightG - box.tareG, box.maxContentG ?? Infinity) - reserve
}

/** Reparte en cajas disponibles: la más chica donde entra todo o, si no, la que más carga, y se repite. */
function* packInBoxes(units: readonly SolverUnit[], boxes: readonly StockBox[], context: Context): Solve<Built | null> {
  const bySize = [...boxes].sort((a, b) => volumeCm3(a.outer) - volumeCm3(b.outer) || a.tareG - b.tareG || a.id.localeCompare(b.id))
  const profile = shellFor(units, context)
  const packages: Built = []
  let remaining = [...units]
  while (remaining.length > 0) {
    if (packages.length >= MAX_PACKAGES) return null
    let chosen: { layout: Layout; box: StockBox; volume: number } | null = null
    const needed = sum(remaining.map((unit) => unit.dims[0] * unit.dims[1] * unit.dims[2]))
    for (const box of bySize) {
      const inner = contentSpace(boxInner(box), profile, context.config.params.closureCm)
      if (inner.some((side) => side <= 0) || boxCapacity(box, context) <= 0) continue
      // Si ya hay una caja que se lleva N, una donde no puede entrar más volumen no mejora.
      if (chosen && Math.min(needed, inner[0] * inner[1] * inner[2]) <= chosen.volume) continue
      const layout = yield* fillContainer(remaining, inner, boxCapacity(box, context), context.stats)
      const volume = sum(layout.placements.map((item) => item.unit.dims[0] * item.unit.dims[1] * item.unit.dims[2]))
      if (volume > (chosen?.volume ?? 0)) chosen = { layout, box, volume }
      if (layout.leftover.length === 0) break
    }
    if (!chosen) return null
    packages.push(finishPackage(chosen.layout, boxSpec(chosen.box, profile), context))
    remaining = [...chosen.layout.leftover].sort((a, b) => a.id - b.id)
  }
  return packages
}

type Draft = Omit<PackingAlternative, "assessment">
function alternative(base: Pick<PackingAlternative, "id" | "kind" | "label" | "detail" | "boxId" | "usesExampleBox">, built: Built): Draft {
  const packages = built.map((pack, index) => ({ ...pack, index: index + 1 }))
  const productsVolume = sum(packages.map((pack) => (pack.fillBp / 10_000) * volumeCm3(pack.inner)))
  return {
    ...base, packages,
    unconfirmedSupports: sum(packages.map((pack) => pack.placements.filter((item) => item.unconfirmedSupport).length)),
    totalWeightG: sum(packages.map((pack) => pack.weightG)),
    packagingWeightG: sum(packages.map((pack) => pack.packagingWeightG)),
    totalVolumeCm3: Math.round(sum(packages.map((pack) => pack.volumeCm3)) * 100) / 100,
    fillBp: Math.round((productsVolume / sum(packages.map((pack) => volumeCm3(pack.inner)))) * 10_000),
  }
}

/** Desde estos valores una persona tiene que mirar el armado antes de usarlo. */
const REVIEW_OFFSET_PCT = 20
const REVIEW_TIP_DEG = 20
export const REVIEW_DISCREPANCY_BP = 1500

/** Qué tan respaldado está el armado. Nunca afirma que sea seguro: sólo contra qué reglas se comprobó. */
function assess(draft: Draft, items: readonly ResolvedItem[], partial: boolean): Assessment {
  if (draft.kind === "geometric") return { level: "geometric", reasons: ["Los productos entran, pero no se cumplen las reglas de apoyo, orientación, carga o protección."] }
  const review: string[] = []
  const estimated: string[] = []
  if (partial) review.push("Faltan productos en el cálculo porque no tienen medidas o peso.")
  for (const pack of draft.packages) {
    const name = draft.packages.length > 1 ? `el paquete ${pack.index}` : "el paquete"
    if (pack.stability.offsetPct > REVIEW_OFFSET_PCT) review.push(`El peso queda corrido hacia un costado en ${name}.`)
    if (pack.stability.tipAngleDeg < REVIEW_TIP_DEG) review.push(`Hay riesgo de que ${name} se vuelque al apoyarlo.`)
    if (Math.abs(pack.weight.discrepancyBp) >= REVIEW_DISCREPANCY_BP) review.push(`El peso usado en ${name} difiere ${formatNumber(Math.abs(pack.weight.discrepancyBp) / 100)} % del estimado.`)
  }
  const used = items.filter((item) => draft.packages.some((pack) => pack.placements.some((entry) => entry.itemIndex === item.index)))
  if (used.some((item) => dataWarnings(item).length > 0)) review.push("Hay medidas o pesos que parecen equivocados.")
  const unconfirmed = used.filter((item) => {
    const mine = draft.packages.flatMap((pack) => pack.placements.filter((entry) => entry.itemIndex === item.index).map((entry) => ({ entry, own: pack.container === "own_packaging" })))
    if (!isConfirmed(item, "individualPackaging")) return true
    return mine.some(({ entry, own }) => !own && (!isConfirmed(item, "fragile") || (entry.loadG > 0 && !isConfirmed(item, "maxTopLoadG"))))
  })
  if (unconfirmed.length > 0) estimated.push(`Falta confirmar cómo es y qué soporta: ${unconfirmed.map((item) => `“${item.name}”`).join(", ")}.`)
  if (draft.packages.some((pack) => pack.container === "estimated_box" || pack.container === "manual_box")) estimated.push("La caja es una medida estimada, no una caja confirmada.")
  if (draft.usesExampleBox) estimated.push("La caja es una medida de ejemplo.")
  const level: AssessmentLevel = review.length > 0 ? "review" : estimated.length > 0 ? "estimated" : "confirmed"
  return { level, reasons: level === "confirmed" ? ["Cumple las reglas que confirmaste, en una caja o embalaje real. No reemplaza una prueba de armado."] : [...review, ...estimated] }
}

/** Volumen declarable de las medidas CALCULADAS: registrar una medición real no puede hacer ganar a otra alternativa que nadie midió. */
const calculatedVolume = (pack: PackedPackage) => pack.outer.reduce((total, side) => total * Math.ceil(side - 1e-9), 1)

const LEVEL_RANK: Record<AssessmentLevel, number> = { confirmed: 0, estimated: 1, review: 2, geometric: 9 }
/**
 * Orden de prioridad: respaldo físico, menos apoyos dudosos y menos bultos;
 * entre iguales, menor volumen declarado, menos material y armado más simple.
 * El costo y el peso facturable se aplican antes que el volumen, pero sólo con
 * una tarifa verificada (cheapestRecommendation).
 */
export function compareAlternatives(a: PackingAlternative, b: PackingAlternative) {
  const total = (item: PackingAlternative, value: (pack: PackedPackage) => number) => sum(item.packages.map(value))
  const by = (value: (pack: PackedPackage) => number) => total(a, value) - total(b, value)
  return LEVEL_RANK[a.assessment.level] - LEVEL_RANK[b.assessment.level] || a.unconfirmedSupports - b.unconfirmedSupports || a.packages.length - b.packages.length
    || by(calculatedVolume) || by((pack) => pack.weight.estimatedTotalG - pack.weight.productsG) || by((pack) => pack.assembly.length + pack.separators.length)
    || by((pack) => shapeScore(pack.outer)) || a.id.localeCompare(b.id)
}

/** Separa en grupos los productos que no pueden compartir caja (coloreo voraz, determinista). */
function compatibleGroups(units: readonly SolverUnit[], context: Context): SolverUnit[][] {
  const clash = (a: ResolvedItem, b: ResolvedItem) => a.rule.values.incompatibleWith.includes(b.productId) || b.rule.values.incompatibleWith.includes(a.productId)
  const groups: SolverUnit[][] = []
  const groupOf = new Map<number, SolverUnit[]>()
  for (const unit of units) {
    let group = groupOf.get(unit.type)
    if (!group) {
      group = groups.find((members) => !members.some((member) => clash(itemOf(context, member), itemOf(context, unit))))
      if (!group) groups.push((group = []))
      groupOf.set(unit.type, group)
    }
    group.push(unit)
  }
  return groups
}

/** Une los bultos obligados (unidades que viajan solas, grupos incompatibles) con cada variante del resto. */
function* solveOptimized(shared: readonly SolverUnit[], alone: readonly SolverUnit[], context: Context): Solve<Draft[]> {
  const fixed: Built = []
  const groups = compatibleGroups(shared, context)
  for (const unit of alone) {
    const packed = yield* packOptimized([unit], context)
    if (packed.length === 0) return []
    fixed.push(...packed[0])
  }
  for (const group of groups.slice(1)) {
    const packed = yield* packOptimized(group, context)
    if (packed.length === 0) return []
    fixed.push(...packed[0])
  }
  const variants = groups.length === 0 ? [[]] : yield* packOptimized(groups[0], context)
  const labels = ["Caja a medida", "Distribución más baja", "Distribución más corta"]
  const details = ["El menor volumen declarado que encontró el motor.", "Menos altura: más estable y con menos peso apilado.", "Reduce el lado más largo del paquete."]
  const names = new Set<number>()
  return variants
    .map((variant) => [...variant, ...fixed])
    .filter((built) => built.length > 0 && built.length <= MAX_PACKAGES)
    .map((built, index, all) => {
      // La segunda variante puede ser la más corta: se nombra por lo que realmente mejora.
      const height = (packs: Built) => Math.max(...packs.map((pack) => pack.outer[2]))
      const name = index === 0 ? 0 : height(built) < height(all[0]) && !names.has(1) ? 1 : 2
      names.add(name)
      const own = built.every((pack) => pack.container === "own_packaging")
      return alternative({
        id: `optimized-${index + 1}`, kind: "optimized", boxId: null, usesExampleBox: false,
        label: own ? "Embalaje propio" : labels[name],
        detail: own ? "Cada unidad ya está lista para despacho según el catálogo." : details[name],
      }, built)
    })
}

function* solveBoxes(units: readonly SolverUnit[], alone: readonly SolverUnit[], boxes: readonly StockBox[], context: Context): Solve<Draft[]> {
  const usable = boxes.filter((box) => exceedsLimits(box.outer, 0, context.limits) === null)
  const result: Draft[] = []
  const groups = compatibleGroups(units, context)
  const profile = shellFor(units, context)
  const space = (box: StockBox) => contentSpace(boxInner(box), profile, context.config.params.closureCm)
  const describe = (box: StockBox) => (box.status === "example" ? "Medida de ejemplo, sin confirmar." : "Caja confirmada.")
  // Cada caja que alcanza sola es una alternativa; se ofrecen las tres mejores.
  if (alone.length === 0 && groups.length === 1) {
    const volume = sum(units.map((unit) => unit.dims[0] * unit.dims[1] * unit.dims[2]))
    const weight = sum(units.map((unit) => unit.weightG))
    const candidates = usable
      .filter((box) => { const inner = space(box); return inner.every((side) => side > 0) && inner[0] * inner[1] * inner[2] >= volume && boxCapacity(box, context) >= weight })
      .sort((a, b) => volumeCm3(a.outer) - volumeCm3(b.outer) || a.id.localeCompare(b.id))
    for (const box of candidates) {
      if (result.length >= 3) break
      const layout = yield* fillContainer(units, space(box), boxCapacity(box, context), context.stats)
      if (layout.leftover.length > 0) continue
      result.push(alternative({ id: `box-${box.id}`, kind: "box", label: box.label, detail: describe(box), boxId: box.id, usesExampleBox: box.status === "example" }, [finishPackage(layout, boxSpec(box, profile), context)]))
    }
  }
  if (result.length === 0) {
    const built: Built = []
    for (const unit of alone) {
      const pack = yield* packInBoxes([unit], usable, context)
      if (!pack) return []
      built.push(...pack)
    }
    for (const group of groups) {
      const shared = yield* packInBoxes(group, usable, context)
      if (!shared) return []
      built.push(...shared)
    }
    if (built.length === 0 || built.length > MAX_PACKAGES) return []
    const used = usable.filter((box) => built.some((pack) => pack.boxId === box.id))
    result.push(alternative({
      id: "boxes-combined", kind: "box", label: built.length === 1 ? used[0].label : `${built.length} cajas disponibles`,
      detail: used.map((box) => `${box.label}: ${describe(box)}`).join(" "), boxId: used.length === 1 ? used[0].id : null, usesExampleBox: used.some((box) => box.status === "example"),
    }, built))
  }
  return result
}

/** Las tres caras posibles como base, dentro de un espacio dado. */
const TURNS = [[0, 1, 2], [0, 2, 1], [1, 2, 0]] as const

/** ¿Entra al menos geométricamente? Mismas medidas, sin reglas de apoyo, carga, orientación ni protección. */
function* geometricOnly(units: readonly SolverUnit[], outer: Dims, inner: Dims, spec: Pick<ContainerSpec, "label" | "boxId" | "boxG"> & { kind: ContainerKind }, context: Context): Solve<Draft | null> {
  const bare = units.map((unit): SolverUnit => ({ ...unit, dims: itemOf(context, unit).dims!.map(toUnits) as Dims, verticalAxes: null, maxTopLoadG: 1e9, maxStackLevels: 1e6, fragile: false, bottomOnly: false, separator: false }))
  const items = context.items.map((item): ResolvedItem => ({ ...item, rule: { ...item.rule, values: { ...item.rule.values, protectionCm: 0 } } }))
  const stats = { ...context.stats, physics: { ...context.stats.physics, minSupport: 0.5, comMargin: 0, contactFactor: 1e9 } }
  for (const turn of TURNS) {
    const turned = turn.map((axis) => inner[axis]) as Dims
    const layout = yield* fillContainer(bare, turned.map(toUnits) as Dims, context.limits.maxWeightG, stats)
    if (layout.leftover.length > 0) continue
    const pack = finishPackage(layout, { ...spec, inner: turned, outer: turn.map((axis) => outer[axis]) as Dims, profile: { id: "ready", sideCm: 0, bottomCm: 0, topCm: 0, betweenCm: 0, clearanceCm: 0, separators: false } }, { ...context, items, config: { ...context.config, params: { ...context.config.params, closureCm: 0 }, measurements: [] } })
    return alternative({ id: "geometric", kind: "geometric", label: "Sólo geométrico", detail: "Muestra que los productos entran, pero no conviene armarlo así.", boxId: spec.boxId, usesExampleBox: false }, [pack])
  }
  return null
}

interface ManualOutcome { result: Draft | null; issue: PackingNotice | null; geometric: Draft | null }

/** Medidas exteriores o peso estimado cargados a mano: se validan contra el acomodo real y el embalaje. */
function* solveManual(units: readonly SolverUnit[], request: PackingRequest, base: PackingAlternative | null, context: Context): Solve<ManualOutcome> {
  const manual = request.manual!
  const given = [manual.lengthCm, manual.widthCm, manual.heightCm]
  const fail = (code: string, message: string, geometric: Draft | null = null): ManualOutcome => ({ result: null, issue: { code, message }, geometric })
  const productsWeightG = sum(units.map((unit) => unit.weightG))
  let pack: Pack | null = null
  if (given.some((value) => value != null)) {
    if (given.some((value) => value == null)) return fail("MANUAL_INCOMPLETE", "Para corregir las medidas cargá largo, ancho y alto.")
    const outer = given as Dims
    const profile = shellFor(units, context)
    const wall = walls(context).map((side) => side / 100)
    const spec = { kind: "manual_box" as const, label: "Medidas corregidas a mano", boxId: null }
    for (const turn of TURNS) {
      const outerTurned = turn.map((axis) => outer[axis]) as Dims
      const inner = outerTurned.map((side, axis) => Math.round((side - wall[axis]) * 100) / 100) as Dims
      const space = contentSpace(inner.map(toUnits) as Dims, profile, context.config.params.closureCm)
      if (space.some((side) => side <= 0)) continue
      const layout = yield* fillContainer(units, space, context.limits.maxWeightG, context.stats)
      if (layout.leftover.length > 0) continue
      pack = finishPackage(layout, { ...spec, inner, outer: outerTurned, boxG: estimateTareG(outerTurned, context.config.params.cardboardGsm), profile }, context)
      break
    }
    // Una sola unidad puede tener mal medido su propio embalaje: no se le inventa una caja encima.
    if (!pack && units.length === 1 && !needsOuterBox(units[0], context)) {
      const sorted = (dims: readonly number[]) => [...dims].sort((a, b) => b - a)
      const product = sorted(itemOf(context, units[0]).dims!)
      const box = sorted(outer)
      if (product.every((side, index) => side <= box[index])) {
        const natural = dimsToCm(looseLayout({ ...units[0], dims: itemOf(context, units[0]).dims!.map(toUnits) as Dims }).size)
        const order = [0, 1, 2].sort((a, b) => natural[b] - natural[a])
        const fitted: Dims = [0, 0, 0]
        order.forEach((axis, index) => { fitted[axis] = box[index] })
        pack = ownPackaging(units[0], context, fitted)
      }
    }
    if (!pack) {
      const inner = outer.map((side) => Math.round((side - wall[0]) * 100) / 100) as Dims
      const geometric = inner.every((side) => side > 0) ? yield* geometricOnly(units, outer, inner, { ...spec, boxG: estimateTareG(outer, context.config.params.cardboardGsm) }, context) : null
      return geometric
        ? fail("MANUAL_ONLY_GEOMETRIC", `En ${formatDims(outer)} los productos entran, pero sin la protección, el apoyo o la orientación que necesitan.`, geometric)
        : fail("MANUAL_DOES_NOT_FIT", `No encontramos forma de ubicar todos los productos en ${formatDims(outer)}.`)
    }
  } else {
    if (!base) return fail("MANUAL_WITHOUT_BASE", "Primero tiene que haber un paquete calculado para corregir su peso.")
    if (base.packages.length > 1) return fail("MANUAL_MULTIPLE", "El peso manual sólo se puede corregir cuando hay un único paquete.")
    pack = base.packages[0]
  }
  if (manual.weightG != null) {
    if (manual.weightG < productsWeightG) return fail("MANUAL_WEIGHT_TOO_LOW", `El peso manual (${formatWeight(manual.weightG)}) es menor que el de los productos (${formatWeight(productsWeightG)}).`)
    const minimum = productsWeightG + pack.weight.boxG
    if (manual.weightG < minimum) return fail("MANUAL_WEIGHT_WITHOUT_PACKAGING", `El peso manual (${formatWeight(manual.weightG)}) no incluye la caja: productos y caja suman ${formatWeight(minimum)}. Si lo pesaste armado, registralo como peso medido.`)
    pack = withTotal(pack, { manualTotalG: manual.weightG, measured: null })
  }
  const excess = exceedsLimits(pack.finalOuter, pack.weightG, context.limits)
  if (excess) return fail("MANUAL_EXCEEDS_LIMITS", `El paquete corregido ${excess}.`)
  return {
    issue: null, geometric: null,
    result: alternative({ id: "manual", kind: "manual", label: "Paquete editado a mano", detail: "Estimación corregida por el administrador y comprobada por el motor.", boxId: pack.boxId, usesExampleBox: base?.usesExampleBox === true && pack.boxId != null }, [pack]),
  }
}

const RECOMMENDATION_WARNINGS = ["MEASUREMENT_OBSOLETE", "EXAMPLE_BOX", "ESTIMATED_TARE", "MULTIPLE_PACKAGES"]

/** Fija la alternativa recomendada y las advertencias que dependen de ella. */
export function recommend(plan: PackingPlan, id: string): PackingPlan {
  const chosen = plan.alternatives.find((item) => item.id === id && item.assessment.level !== "geometric")
  if (!chosen) return plan
  const warnings = plan.warnings.filter((warning) => !RECOMMENDATION_WARNINGS.includes(warning.code))
  for (const { obsoleteMeasurement: old } of chosen.packages) if (old) {
    warnings.push({ code: "MEASUREMENT_OBSOLETE", message: `El peso medido de ${formatWeight(old.weightG)} para estos productos ya no se usa: ${old.reasons.join(", ")}. Se volvió al peso calculado; pesá de nuevo el paquete armado.` })
  }
  if (chosen.usesExampleBox) warnings.push({ code: "EXAMPLE_BOX", message: "La caja recomendada es una medida de ejemplo: confirmá que la tengas disponible." })
  if (chosen.packages.some((pack) => pack.packagingWeightSource === "estimated")) warnings.push({ code: "ESTIMATED_TARE", message: "Caja, protección, relleno y cinta se pesan por estimación: registrá el peso real cuando lo armes." })
  if (chosen.packages.length > 1) warnings.push({ code: "MULTIPLE_PACKAGES", message: `El pedido necesita ${chosen.packages.length} bultos.` })
  return { ...plan, warnings, recommendedId: id }
}

export function* planPacking(request: PackingRequest): Solve<PackingPlan> {
  const { config } = request
  const stats: SolverStats = { layoutsTried: 0, operations: 0, physics: { minSupport: config.params.minSupportPct / 100, comMargin: config.params.comMarginPct / 100, contactFactor: config.params.contactFactor, separator: { thickness: toUnits(config.params.separatorMm / 10), gsm: config.params.cardboardGsm } } }
  const items = request.items.map((item, index) => resolveItem(item, index, config, request.extraProtectionCm))
  const usable = items.filter((item) => item.missing.length === 0 && !isPhysicallyImpossible(item))
  const units = sum(items.map((item) => item.quantity))
  const plan: PackingPlan = {
    engineVersion: PACKING_ENGINE_VERSION, status: "ok", issues: [], warnings: [], items, limits: request.limits, recommendedId: null, alternatives: [],
    partial: usable.length < items.length,
    knownTotals: {
      units,
      productsWeightG: items.every((item) => item.weightG != null) ? sum(items.map((item) => item.weightG! * item.quantity)) : null,
      productsVolumeCm3: items.every((item) => item.dims) ? Math.round(sum(items.map((item) => volumeCm3(item.dims!) * item.quantity)) * 100) / 100 : null,
    },
    stats,
  }
  const stop = (status: PackingPlan["status"], issue: PackingNotice): PackingPlan => ({ ...plan, status, issues: [...plan.issues, issue] })

  if (units === 0) return stop("empty", { code: "EMPTY", message: "Agregá productos para armar el paquete." })
  for (const item of items) for (const message of dataWarnings(item)) plan.warnings.push({ code: "SUSPICIOUS_DATA", message, itemIndex: item.index })
  const labels = { weightG: "peso", lengthCm: "largo", widthCm: "ancho", heightCm: "alto" }
  for (const item of items) {
    if (item.missing.length > 0) plan.issues.push({ code: "MISSING_DATA", itemIndex: item.index, message: `A “${item.name}” le falta: ${item.missing.map((field) => labels[field]).join(", ")}.` })
    else if (isPhysicallyImpossible(item)) plan.issues.push({ code: "IMPOSSIBLE_DATA", itemIndex: item.index, message: `Los datos de “${item.name}” son físicamente imposibles (${formatWeight(item.weightG!)} en ${formatDims(item.dims!)}). Corregilos para continuar.` })
  }
  // Lo que falta no se inventa: se simula el resto y queda marcado como parcial.
  if (usable.length === 0) return { ...plan, status: "needs_data" }
  if (plan.partial) plan.warnings.push({ code: "PARTIAL", message: "Cálculo parcial: los productos sin medidas o peso quedaron afuera." })
  const oversized = usable.flatMap((item): PackingNotice[] => {
    const excess = exceedsLimits(item.dims!, item.weightG!, request.limits)
    return excess ? [{ code: "UNIT_EXCEEDS_LIMITS", itemIndex: item.index, message: `“${item.name}” ${excess}: no se puede enviar por este servicio.` }] : []
  })
  if (oversized.length > 0) return { ...plan, status: "impossible", issues: [...plan.issues, ...oversized] }
  const usableUnits = sum(usable.map((item) => item.quantity))
  if (usableUnits > MAX_PACKING_UNITS) {
    const minimum = Math.ceil(sum(usable.map((item) => item.weightG! * item.quantity)) / request.limits.maxWeightG)
    return stop("too_complex", { code: "TOO_MANY_UNITS", message: `Son ${usableUnits} unidades y el acomodo se calcula hasta ${MAX_PACKING_UNITS}. Por peso harían falta al menos ${minimum} bulto(s): dividí el pedido para ver el detalle.` })
  }

  const context: Context = { items, limits: request.limits, config, extraProtectionCm: request.extraProtectionCm, stats }
  const all = expandUnits(items, config)
  const isAlone = (unit: SolverUnit) => items[unit.item].rule.values.shipAlone
  const alone = all.filter(isAlone)
  const shared = all.filter((unit) => !isAlone(unit))

  const activeBoxes = config.boxes.filter((box) => box.active)
  const forced = request.boxId ? activeBoxes.filter((box) => box.id === request.boxId) : null
  const optimized = yield* solveOptimized(shared, alone, context)
  const boxes = forced ?? activeBoxes
  const confirmedBoxes = boxes.filter((box) => box.status === "confirmed")
  // Las confirmadas se buscan aparte: una de ejemplo más chica no puede taparlas.
  const boxed = confirmedBoxes.length > 0 ? yield* solveBoxes(shared, alone, confirmedBoxes, context) : []
  if (confirmedBoxes.length < boxes.length && (request.mode !== "auto" || boxed.length === 0)) {
    for (const draft of yield* solveBoxes(shared, alone, boxes, context)) if (!boxed.some((known) => known.id === draft.id)) boxed.push(draft)
  }

  // Verificación independiente: lo que no la pasa se descarta y queda registrado.
  const verified = (drafts: Draft[]) => drafts.flatMap((draft): PackingAlternative[] => {
    const problems = [...verifyConservation(draft.packages, usable), ...draft.packages.flatMap((pack) => verifyPackage(pack, items, config))]
      .filter((problem) => draft.kind !== "geometric" || problem.kind === "geometry")
    const overLimits = draft.packages.some((pack) => exceedsLimits(pack.finalOuter, pack.weightG, request.limits) !== null)
    if (problems.length > 0 || overLimits) {
      plan.warnings.push({ code: "ALTERNATIVE_REJECTED", message: overLimits && problems.length === 0 ? `Se descartó “${draft.label}” porque supera los límites del transportista.` : `Se descartó “${draft.label}” porque no pasó la verificación.` })
      return []
    }
    return [{ ...draft, assessment: assess(draft, items, plan.partial) }]
  })
  const okOptimized = verified(optimized).sort(compareAlternatives)
  const okBoxed = verified(boxed).sort(compareAlternatives)
  plan.alternatives = [...okOptimized, ...okBoxed]
  const realBox = okBoxed.find((item) => !item.usesExampleBox)
  // Lo que ya está listo para despacho no se vuelve a embalar, salvo que se elija una caja a propósito.
  const ready = okOptimized.find((item) => item.packages.every((pack) => pack.container === "own_packaging"))
  const preferred = ready && !request.boxId ? ready
    : request.mode === "boxes" ? okBoxed[0] ?? okOptimized[0]
    : request.mode === "auto" && realBox && (okOptimized.length === 0 || realBox.packages.length <= okOptimized[0].packages.length) ? realBox
      : okOptimized[0] ?? okBoxed[0]

  if (request.mode === "boxes" && okBoxed.length === 0) {
    const box = forced?.[0]
    const geometric = box && alone.length === 0 ? yield* geometricOnly(shared, box.outer, box.inner, { kind: "stock_box", label: box.label, boxId: box.id, boxG: box.tareG }, context) : null
    if (geometric) plan.alternatives.push(...verified([geometric]))
    plan.warnings.push({
      code: "NO_BOX_FITS",
      message: activeBoxes.length === 0 ? "No hay cajas activas: se muestra la caja a medida estimada."
        : geometric ? "En la caja elegida los productos entran, pero sin la protección o el apoyo que necesitan: se recomienda la caja a medida estimada."
          : request.boxId ? "Los productos no entran en la caja elegida: se muestra la caja a medida estimada." : "Los productos no entran en las cajas disponibles: se muestra la caja a medida estimada.",
    })
  }
  if (request.manual && [request.manual.lengthCm, request.manual.widthCm, request.manual.heightCm, request.manual.weightG].some((value) => value != null)) {
    const outcome: ManualOutcome = (alone.length > 0 && all.length > 1) || compatibleGroups(shared, context).length > 1
      ? { result: null, geometric: null, issue: { code: "MANUAL_MULTIPLE", message: "Hay productos que no pueden viajar juntos: la edición manual sólo se aplica a un único paquete." } }
      : yield* solveManual(all, request, preferred ?? null, context)
    const accepted = outcome.result ? verified([outcome.result]) : []
    if (accepted.length > 0) plan.alternatives = [accepted[0], ...plan.alternatives]
    else plan.issues.push(outcome.issue ?? { code: "MANUAL_INVALID", message: "Los valores manuales no pasaron la verificación." })
    if (outcome.geometric) plan.alternatives.push(...verified([outcome.geometric]))
  }
  const manualChosen = plan.alternatives.find((item) => item.kind === "manual")
  const chosen = manualChosen ?? preferred
  if (!chosen) return stop("impossible", { code: "NO_LAYOUT", message: `No se encontró una forma de armar el pedido en hasta ${MAX_PACKAGES} bultos con las reglas actuales.` })

  plan.alternatives = flagObsolete(plan.alternatives, config)
  const pending = usable.filter((item) => item.pending.length > 0)
  if (pending.length > 0) plan.warnings.push({ code: "UNCONFIRMED_RULES", message: `Con datos sin confirmar se usó un criterio conservador en: ${pending.map((item) => `“${item.name}”`).join(", ")}.` })
  return recommend(plan, chosen.id)
}
