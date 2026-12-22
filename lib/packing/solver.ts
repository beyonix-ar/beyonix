/**
 * Acomodo 3D: heurística constructiva de puntos extremos (Crainic, Perboli y
 * Tadei, 2008) con varios órdenes de carga y varias bases candidatas.
 *
 * Cada colocación cumple SIEMPRE, por construcción:
 *   - dentro del contenedor y sin superposición;
 *   - inserción vertical posible: todo lo que comparte su planta ya quedó
 *     completamente debajo (el orden de armado es realizable);
 *   - estabilidad: superficie mínima apoyada Y centro de masa (propio más lo
 *     que lleva encima) dentro del polígono de apoyo, con margen;
 *   - carga: fuerzas y momentos se transmiten hasta el fondo (statics.ts);
 *     ninguna unidad supera su peso máximo, su cantidad de niveles ni la
 *     capacidad de la superficie realmente tocada;
 *   - separadores: donde hacen falta, la unidad se apoya sobre una plancha de su
 *     mismo tamaño, con el espesor reservado y el peso sumado a la carga. Como
 *     ocupa sólo la planta de esa unidad, no puede atravesar a otra.
 *
 * Determinista: enteros, órdenes totales y un presupuesto de OPERACIONES (no
 * de tiempo). Es un generador: cede el control en cada colocación para que el
 * servidor pueda atender otras solicitudes (ver runCooperatively).
 */

import { buildBase, FRAGILE_MIN_SUPPORT, isBalanced, reactions, type Base, type PhysicsRules, type Wrench } from "./statics.ts"
import type { ProductAxis } from "./types.ts"

/** Unidad con su protección incluida. Medidas en centésimas de cm. */
export interface SolverUnit {
  id: number
  /** Línea del pedido. */
  item: number
  /** Unidades con el mismo tipo son intercambiables. No depende del orden del pedido. */
  type: number
  /** Largo, ancho y alto de la celda. */
  dims: readonly [number, number, number]
  verticalAxes: readonly ProductAxis[] | null
  weightG: number
  maxTopLoadG: number
  maxStackLevels: number
  fragile: boolean
  bottomOnly: boolean
  /** Entre esta unidad y la que tenga debajo o encima va una plancha separadora. */
  separator: boolean
  /** Se carga primero y siempre en la posición más baja posible. */
  heavy: boolean
}

export interface SolverPlacement {
  unit: SolverUnit
  x: number
  y: number
  z: number
  dx: number
  dy: number
  dz: number
  axes: [ProductAxis, ProductAxis, ProductAxis]
  /** Peso que recibe encima (g). */
  loadG: number
  /** Plancha separadora justo debajo: espesor y peso (0 si no lleva). */
  pad: number
  padG: number
}

export interface Layout {
  placements: SolverPlacement[]
  leftover: SolverUnit[]
  /** Envolvente de lo colocado. */
  size: [number, number, number]
}

export interface SolverStats { layoutsTried: number; operations: number; physics: PhysicsRules }
export type Solve<T> = Generator<void, T, void>

interface Orientation { dx: number; dy: number; dz: number; axes: [ProductAxis, ProductAxis, ProductAxis] }

const AXES: readonly ProductAxis[] = ["length", "width", "height"]
// [x, y, z]: primero el alto del catálogo en vertical (posición natural de la ficha).
const PERMUTATIONS: ReadonlyArray<readonly [number, number, number]> = [[0, 1, 2], [1, 0, 2], [0, 2, 1], [2, 0, 1], [1, 2, 0], [2, 1, 0]]

export function orientationsOf(unit: Pick<SolverUnit, "dims" | "verticalAxes">): Orientation[] {
  const seen = new Set<string>()
  const result: Orientation[] = []
  for (const [a, b, c] of PERMUTATIONS) {
    if (unit.verticalAxes && !unit.verticalAxes.includes(AXES[c])) continue
    const key = `${unit.dims[a]}x${unit.dims[b]}x${unit.dims[c]}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push({ dx: unit.dims[a], dy: unit.dims[b], dz: unit.dims[c], axes: [AXES[a], AXES[b], AXES[c]] })
  }
  return result
}

interface Placed extends SolverPlacement {
  /** Carga que recibe encima. */
  load: Wrench
  levels: number
  base: Base
  supports: Array<{ index: number; force: number; limit: number }>
}
interface Update { index: number; load: Wrench; levels: number; forces: number[] }
/** low: menor altura. compact: menor volumen. upright: menor planta, para que compitan las posiciones de canto o paradas. */
type Scoring = "low" | "compact" | "upright" | "first"

const overlapLength = (a: number, aSize: number, b: number, bSize: number) => Math.min(a + aSize, b + bSize) - Math.max(a, b)
const plus = (a: Wrench, b: Wrench): Wrench => [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
/** Peso propio, con su plancha si lleva: ambos comparten planta, así que también el centro. */
const own = (weightG: number, x: number, y: number, dx: number, dy: number): Wrench => [weightG, weightG * (x + dx / 2), weightG * (y + dy / 2)]
/** Peso de una plancha (g enteros, hacia arriba). Lados en centésimas de cm. */
export const separatorWeightG = (dx: number, dy: number, gsm: number) => Math.ceil((dx * dy * gsm) / 1e8 - 1e-9)

/**
 * Transmite el peso de una unidad nueva hasta el fondo; null si algún apoyo se
 * sobrecarga, se desequilibra o supera sus niveles. Los apoyos siempre se
 * colocaron antes (índice menor): de mayor a menor, cada uno se procesa una vez.
 */
function transmit(placed: readonly Placed[], base: Base, supports: Placed["supports"], weight: Wrench, stats: SolverStats): Update[] | null {
  const pending = new Map<number, { load: Wrench; levels: number }>()
  let highest = -1
  const push = (on: Placed["supports"], forces: readonly Wrench[], levels: number) => {
    for (const [position, support] of on.entries()) {
      const before = pending.get(support.index)
      pending.set(support.index, before ? { load: plus(before.load, forces[position]), levels: Math.max(before.levels, levels) } : { load: forces[position], levels })
      highest = Math.max(highest, support.index)
    }
  }
  const accepts = (on: Placed["supports"], forces: readonly Wrench[]) => on.every((support, position) => {
    const total = support.force + forces[position][0]
    return total >= -1e-6 && total <= support.limit + 1e-6
  })
  const first = reactions(base, weight)
  if (!accepts(supports, first)) return null
  push(supports, first, 1)
  const updates: Update[] = []
  for (let index = highest; index >= 0; index -= 1) {
    const received = pending.get(index)
    if (!received) continue
    stats.operations += 1
    const item = placed[index]
    const load = plus(item.load, received.load)
    const levels = Math.max(item.levels, received.levels)
    if (load[0] > item.unit.maxTopLoadG + 1e-6 || levels > item.unit.maxStackLevels) return null
    if (!isBalanced(item.base, plus(load, own(item.unit.weightG + item.padG, item.x, item.y, item.dx, item.dy)))) return null
    let forces: Wrench[] = []
    if (item.supports.length > 0) {
      forces = reactions(item.base, received.load)
      if (!accepts(item.supports, forces)) return null
      push(item.supports, forces, received.levels + 1)
    }
    updates.push({ index, load, levels, forces: forces.map((force) => force[0]) })
  }
  return updates
}

function* construct(
  units: readonly SolverUnit[],
  container: readonly [number, number, number],
  maxWeightG: number,
  scoring: Scoring,
  stats: SolverStats,
  orientationCache: Map<number, Orientation[]>,
): Solve<Layout> {
  stats.layoutsTried += 1
  const [W, D, H] = container
  const placed: Placed[] = []
  const leftover: SolverUnit[] = []
  let points: Array<[number, number, number]> = [[0, 0, 0]]
  let weight = 0
  let maxX = 0
  let maxY = 0
  let maxZ = 0
  const { physics } = stats
  // Pedidos grandes: un tipo que no entró no se vuelve a intentar (acota el tiempo).
  const rejected = new Set<number>()

  for (const unit of units) {
    if (rejected.has(unit.type) || weight + unit.weightG > maxWeightG) { leftover.push(unit); continue }
    const orientations = orientationCache.get(unit.type)!
    let best: { x: number; y: number; z: number; orientation: Orientation; pad: number; padG: number; base: Base; supports: Placed["supports"]; updates: Update[] } | null = null
    let bestScore: [number, number, number, number, number] | null = null

    search: for (const [x, y, z] of points) {
      if (unit.bottomOnly && z > 0) continue
      for (const orientation of orientations) {
        const { dx, dy, dz } = orientation
        if (x + dx > W || y + dy > D || z + dz > H) continue
        const newX = Math.max(maxX, x + dx)
        const newY = Math.max(maxY, y + dy)
        const scoreAt = (top: number): [number, number, number, number, number] => {
          const newZ = Math.max(maxZ, top)
          if (scoring === "upright") return [z, newX * newY, top, y, x]
          return scoring === "compact" && !unit.heavy ? [newX * newY * newZ, newX * newY + newX * newZ + newY * newZ, top, y, x] : [top, newX * newY, z, y, x]
        }
        let score = scoreAt(z + dz)
        if (bestScore && compareScores(score, bestScore) >= 0) continue

        let blocked = false
        let supportedArea = 0
        const contacts: Array<{ index: number; area: number }> = []
        for (let index = 0; index < placed.length; index += 1) {
          const other = placed[index]
          stats.operations += 1
          if (x >= other.x + other.dx || other.x >= x + dx || y >= other.y + other.dy || other.y >= y + dy) continue
          const top = other.z + other.dz
          if (top > z) { blocked = true; break }
          if (top === z) {
            const area = overlapLength(x, dx, other.x, other.dx) * overlapLength(y, dy, other.y, other.dy)
            supportedArea += area
            contacts.push({ index, area })
          }
        }
        if (blocked) continue
        const minSide = Math.min(dx, dy)
        let base: Base
        let supports: Placed["supports"] = []
        let updates: Update[] = []
        let pad = 0
        let padG = 0
        if (z > 0) {
          if (supportedArea < dx * dy * Math.max(physics.minSupport, unit.fragile ? FRAGILE_MIN_SUPPORT : 0)) continue
          if (contacts.some(({ index }) => placed[index].unit.maxTopLoadG <= 0)) continue
          if (unit.separator || contacts.some(({ index }) => placed[index].unit.separator)) {
            pad = physics.separator.thickness
            padG = separatorWeightG(dx, dy, physics.separator.gsm)
            if (z + pad + dz > H) continue
            score = scoreAt(z + pad + dz)
            if (bestScore && compareScores(score, bestScore) >= 0) continue
          }
          const rects = contacts.map(({ index }) => {
            const other = placed[index]
            return { x0: Math.max(x, other.x), y0: Math.max(y, other.y), x1: Math.min(x + dx, other.x + other.dx), y1: Math.min(y + dy, other.y + other.dy) }
          })
          base = buildBase(rects, minSide, physics.comMargin)
          const weightHere = own(unit.weightG + padG, x, y, dx, dy)
          if (!isBalanced(base, weightHere)) continue
          supports = contacts.map(({ index, area }) => {
            const other = placed[index]
            return { index, force: 0, limit: other.unit.maxTopLoadG * Math.min(1, (physics.contactFactor * area) / (other.dx * other.dy)) }
          })
          const transmitted = transmit(placed, base, supports, weightHere, stats)
          if (!transmitted) continue
          updates = transmitted
        } else {
          base = buildBase([{ x0: x, y0: y, x1: x + dx, y1: y + dy }], minSide, physics.comMargin)
        }
        best = { x, y, z, orientation, pad, padG, base, supports, updates }
        bestScore = score
        if (scoring === "first") break search
      }
    }

    if (!best) { leftover.push(unit); if (scoring === "first") rejected.add(unit.type); continue }
    const { x, y, z, orientation, pad, padG, base, supports, updates } = best
    const { dx, dy, dz, axes } = orientation
    if (supports.length > 0) reactions(base, own(unit.weightG + padG, x, y, dx, dy)).forEach((force, position) => { supports[position].force = force[0] })
    for (const update of updates) {
      const item = placed[update.index]
      item.load = update.load
      item.levels = update.levels
      update.forces.forEach((force, position) => { item.supports[position].force += force })
    }
    placed.push({ unit, x, y, z: z + pad, dx, dy, dz, axes, pad, padG, loadG: 0, load: [0, 0, 0], levels: 0, base, supports })
    weight += unit.weightG + padG
    maxX = Math.max(maxX, x + dx)
    maxY = Math.max(maxY, y + dy)
    maxZ = Math.max(maxZ, z + pad + dz)
    points = nextPoints(points, placed, x, y, z, dx, dy, pad + dz)
    stats.operations += points.length
    yield
  }
  return { placements: placed.map(({ unit, x, y, z, dx, dy, dz, axes, pad, padG, load }) => ({ unit, x, y, z, dx, dy, dz, axes, pad, padG, loadG: load[0] })), leftover, size: [maxX, maxY, maxZ] }
}

function compareScores(a: readonly number[], b: readonly number[]) {
  for (let index = 0; index < a.length; index += 1) if (a[index] !== b[index]) return a[index] - b[index]
  return 0
}

/** Puntos extremos: aristas de la nueva unidad proyectadas hacia el origen y hacia abajo. */
function nextPoints(current: Array<[number, number, number]>, placed: readonly Placed[], x: number, y: number, z: number, dx: number, dy: number, dz: number) {
  const projectX = (py: number, pz: number, from: number) => placed.reduce((best, item) =>
    item.x + item.dx <= from && item.y <= py && py < item.y + item.dy && item.z - item.pad <= pz && pz < item.z + item.dz ? Math.max(best, item.x + item.dx) : best, 0)
  const projectY = (px: number, pz: number, from: number) => placed.reduce((best, item) =>
    item.y + item.dy <= from && item.x <= px && px < item.x + item.dx && item.z - item.pad <= pz && pz < item.z + item.dz ? Math.max(best, item.y + item.dy) : best, 0)
  const projectZ = (px: number, py: number, from: number) => placed.reduce((best, item) =>
    item.z + item.dz <= from && item.x <= px && px < item.x + item.dx && item.y <= py && py < item.y + item.dy ? Math.max(best, item.z + item.dz) : best, 0)
  const candidates: Array<[number, number, number]> = [
    [x + dx, y, z], [x, y + dy, z], [x, y, z + dz],
    [x + dx, projectY(x + dx, z, y), z], [x + dx, y, projectZ(x + dx, y, z)],
    [projectX(y + dy, z, x), y + dy, z], [x, y + dy, projectZ(x, y + dy, z)],
    [projectX(y, z + dz, x), y, z + dz], [x, projectY(x, z + dz, y), z + dz],
  ]
  const seen = new Set<string>()
  const result: Array<[number, number, number]> = []
  for (const point of [...current, ...candidates]) {
    // Un punto tapado por la nueva unidad (o por debajo de ella) ya no sirve.
    if (point[0] >= x && point[0] < x + dx && point[1] >= y && point[1] < y + dy && point[2] < z + dz) continue
    const key = `${point[0]},${point[1]},${point[2]}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push(point)
  }
  return result.sort((a, b) => a[2] - b[2] || a[1] - b[1] || a[0] - b[0])
}

const footprint = (unit: SolverUnit) => { const [a, , c] = [...unit.dims].sort((x, y) => y - x); return (unit.dims[0] * unit.dims[1] * unit.dims[2]) / c + a / 1e6 }
const volumeOf = (unit: SolverUnit) => unit.dims[0] * unit.dims[1] * unit.dims[2]
const longest = (unit: SolverUnit) => Math.max(...unit.dims)

/** Órdenes de carga: sólo-fondo primero, después los pesados; siempre desempata tipo e id. */
function loadingOrders(units: readonly SolverUnit[]): SolverUnit[][] {
  const by = (...keys: Array<(unit: SolverUnit) => number>) => [...units].sort((a, b) => {
    if (a.bottomOnly !== b.bottomOnly) return a.bottomOnly ? -1 : 1
    if (a.heavy !== b.heavy) return a.heavy ? -1 : 1
    for (const key of keys) { const delta = key(b) - key(a); if (delta !== 0) return delta }
    return a.type - b.type || a.id - b.id
  })
  const orders = [
    // Primero lo que puede sostener: lo que no admite carga termina arriba o en el fondo libre.
    by((unit) => unit.maxTopLoadG, footprint),
    by((unit) => unit.weightG, footprint),
    by(footprint, (unit) => unit.weightG),
    by(volumeOf, (unit) => unit.weightG),
    by(longest, footprint),
  ]
  const seen = new Set<string>()
  return orders.filter((order) => {
    const key = order.map((unit) => unit.type).join(",")
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function cacheOrientations(units: readonly SolverUnit[]) {
  const cache = new Map<number, Orientation[]>()
  for (const unit of units) if (!cache.has(unit.type)) cache.set(unit.type, orientationsOf(unit))
  return cache
}

const scoringFor = (count: number): Scoring[] => (count <= LARGE_ORDER ? ["low", "compact", "upright"] : count <= 60 ? ["low", "compact"] : count <= 150 ? ["low"] : ["first"])

/** Desde acá se prueban menos combinaciones, repartidas por tamaño de base. */
export const LARGE_ORDER = 40

/** Mayor carga posible en un contenedor fijo: menos unidades afuera y, luego, más volumen adentro. */
export function* fillContainer(units: readonly SolverUnit[], container: readonly [number, number, number], maxWeightG: number, stats: SolverStats): Solve<Layout> {
  const cache = cacheOrientations(units)
  let best: Layout | null = null
  let bestVolume = -1
  const orders = loadingOrders(units)
  for (const order of units.length > LARGE_ORDER ? orders.slice(0, 2) : orders) {
    for (const scoring of scoringFor(units.length)) {
      const layout = yield* construct(order, container, maxWeightG, scoring, stats, cache)
      const volume = layout.placements.reduce((sum, item) => sum + volumeOf(item.unit), 0)
      if (!best || layout.leftover.length < best.leftover.length || (layout.leftover.length === best.leftover.length && volume > bestVolume)) {
        best = layout
        bestVolume = volume
      }
      if (best.leftover.length === 0) return best
    }
  }
  return best!
}

/** extra: lo que la caja le suma al contenido en cada eje (protección, holgura, cierre y cartón). */
export interface OuterLimits { maxSide: number; maxSidesSum: number; extra: readonly [number, number, number] }

/** Volumen penalizado por forma alargada (1 = cubo). Sólo raíces cuadradas: resultado idéntico en todo motor JS. */
export function shapeScore([a, b, c]: readonly number[]) {
  const volume = a * b * c
  const surface = 2 * (a * b + a * c + b * c)
  return volume * Math.sqrt(Math.sqrt((surface * surface * surface) / (216 * volume * volume)))
}

/** Volumen que se declararía: cada lado exterior a centímetros enteros, hacia arriba (cm³). */
const declaredVolume = (size: readonly number[], extra: OuterLimits["extra"]) => size.reduce((total, side, axis) => total * Math.ceil((side + extra[axis]) / 100), 1)

const LARGE_EXTRA_BASES = 4
const MAX_BASE_LENGTHS = 160

/** Largos de base posibles: sumas de lados de unidades, las más cercanas a la forma cúbica. */
function baseLengths(units: readonly SolverUnit[], cache: Map<number, Orientation[]>, maxSide: number, minShort: number, totalVolume: number) {
  const cube = Math.cbrt(totalVolume)
  const nearCube = (a: number, b: number) => Math.abs(a - cube) - Math.abs(b - cube) || a - b
  const reach = Math.min(maxSide, Math.max(3 * cube, ...units.map(longest)))
  const counts = new Map<number, number>()
  for (const unit of units) counts.set(unit.type, (counts.get(unit.type) ?? 0) + 1)
  let sums = new Set<number>([0])
  for (const [type, count] of counts) {
    const sides = [...new Set(cache.get(type)!.flatMap((orientation) => [orientation.dx, orientation.dy]))]
    const next = new Set(sums)
    for (const base of sums) {
      for (const side of sides) {
        for (let n = 1; n <= count && base + n * side <= reach; n += 1) next.add(base + n * side)
      }
    }
    sums = next.size <= 2000 ? next : new Set([...next].sort(nearCube).slice(0, 2000)).add(0)
  }
  return [...sums].filter((length) => length >= minShort).sort(nearCube).slice(0, MAX_BASE_LENGTHS)
}

/** Bases a probar y tope de operaciones según el tamaño del pedido. */
export function searchEffort(count: number) {
  if (count <= 12) return { bases: 160, operations: 3_000_000 }
  if (count <= LARGE_ORDER) return { bases: 70, operations: 3_000_000 }
  return { bases: 24, operations: 10_000_000 }
}

/**
 * Con muchas unidades la carga máxima obliga a apilar menos: en vez de insistir
 * con bases casi cúbicas se recorren superficies crecientes.
 */
function spreadBases<T extends { w: number; d: number }>(bases: readonly T[], totalVolume: number): T[] {
  const cube = Math.cbrt(totalVolume)
  const picked = new Set<T>()
  for (const factor of [0.9, 1.05, 1.2, 1.4, 1.65, 2, 2.4, 3, 4, 5.5, 8]) {
    const target = cube * cube * factor
    const nearest = bases
      .filter((base) => base.w <= base.d * 1.8)
      .reduce<T | null>((best, base) => (!best || Math.abs(base.w * base.d - target) < Math.abs(best.w * best.d - target) ? base : best), null)
    if (nearest) picked.add(nearest)
  }
  return [...picked]
}

/**
 * Paquete de menor volumen declarable que contiene TODAS las unidades dentro de los límites, y
 * hasta dos distribuciones alternativas (la más baja y la de menor lado mayor).
 * Lista vacía si no entran en un solo paquete.
 */
export function* findTightLayouts(units: readonly SolverUnit[], limits: OuterLimits, maxWeightG: number, stats: SolverStats): Solve<Layout[]> {
  if (units.length === 0 || units.reduce((sum, unit) => sum + unit.weightG, 0) > maxWeightG) return []
  const cache = cacheOrientations(units)
  const totalVolume = units.reduce((sum, unit) => sum + volumeOf(unit), 0)
  const minHeight = Math.max(...units.map((unit) => Math.min(...cache.get(unit.type)!.map((item) => item.dz))))
  const minShort = Math.max(...units.map((unit) => Math.min(...cache.get(unit.type)!.map((item) => Math.min(item.dx, item.dy)))))
  const lengths = baseLengths(units, cache, limits.maxSide, minShort, totalVolume)
  const effort = searchEffort(units.length)

  const bases: Array<{ w: number; d: number; bound: number }> = []
  for (const w of lengths) {
    for (const d of lengths) {
      if (d > w) continue
      const height = Math.max(minHeight, Math.ceil(totalVolume / (w * d)))
      if (height > limits.maxSide || w + d + height > limits.maxSidesSum) continue
      bases.push({ w, d, bound: shapeScore([w, d, height]) })
    }
  }
  bases.sort((a, b) => a.bound - b.bound || a.w - b.w || a.d - b.d)
  const large = units.length > LARGE_ORDER
  const candidates = large ? spreadBases(bases, totalVolume) : bases

  const allOrders = loadingOrders(units)
  const orders = large ? allOrders.slice(0, 3) : allOrders
  const found = new Map<string, { layout: Layout; volume: number; score: number; gravity: number }>()
  let bestScore = Infinity
  const start = stats.operations
  let tried = 0
  let extraTries = LARGE_EXTRA_BASES
  for (const base of candidates) {
    // Pedido grande: las bases van de menor a mayor. Tras la primera que alcanza se prueban algunas más, que pueden aprovechar mejor la altura.
    if (large && found.size > 0 && (extraTries -= 1) < 0) break
    if (tried >= effort.bases && found.size > 0) break
    // Sin solución todavía se sigue probando, hasta 4 veces el esfuerzo previsto.
    if (tried >= effort.bases * 4 || (stats.operations - start > effort.operations && (found.size > 0 || tried >= effort.bases))) break
    if (base.bound > bestScore * 1.3) { if (large) continue; break }
    tried += 1
    const height = Math.min(limits.maxSide, limits.maxSidesSum - base.w - base.d)
    for (const order of orders) {
      for (const scoring of scoringFor(units.length)) {
        const layout = yield* construct(order, [base.w, base.d, height], maxWeightG, scoring, stats, cache)
        if (layout.leftover.length > 0) continue
        const score = shapeScore(layout.size)
        const gravity = layout.placements.reduce((sum, item) => sum + item.unit.weightG * (2 * item.z + item.dz), 0)
        const key = [...layout.size].sort((a, b) => b - a).join("x")
        const known = found.get(key)
        // Mismas medidas: se prefiere el centro de gravedad más bajo.
        if (!known || gravity < known.gravity) found.set(key, { layout, volume: declaredVolume(layout.size, limits.extra), score, gravity })
        bestScore = Math.min(bestScore, score)
      }
    }
  }
  if (found.size === 0) return []
  // Se factura lo declarado: primero el menor volumen declarable; a igualdad, la forma más compacta.
  const all = [...found.values()].sort((a, b) => a.volume - b.volume || a.score - b.score || a.gravity - b.gravity)
  const near = all.filter((item) => item.score <= bestScore * 1.3)
  const lowest = [...near].sort((a, b) => a.layout.size[2] - b.layout.size[2] || a.score - b.score)[0]
  const shortest = [...near].sort((a, b) => Math.max(...a.layout.size) - Math.max(...b.layout.size) || a.score - b.score)[0]
  return [...new Set([all[0], lowest, shortest])].map((item) => item.layout)
}

export function runSync<T>(solve: Solve<T>): T {
  for (;;) {
    const step = solve.next()
    if (step.done) return step.value
  }
}

/** Ejecuta por tramos de ~10 ms y devuelve el control al servidor entre tramos. El resultado no depende del tiempo. */
export async function runCooperatively<T>(solve: Solve<T>, signal?: AbortSignal, sliceMs = 10): Promise<T> {
  let sliceStart = performance.now()
  for (;;) {
    const step = solve.next()
    if (step.done) return step.value
    if (performance.now() - sliceStart >= sliceMs) {
      await new Promise<void>((resolve) => setImmediate(resolve))
      signal?.throwIfAborted()
      sliceStart = performance.now()
    }
  }
}
