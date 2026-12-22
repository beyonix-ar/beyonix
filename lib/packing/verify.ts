/**
 * Verificador independiente: recalcula todo desde las posiciones finales, sin
 * reutilizar nada del acomodo (ni su estática). Un paquete con problemas
 * geométricos o de peso nunca se muestra; uno que sólo incumple reglas físicas
 * se puede mostrar como "geométricamente posible", nunca recomendar.
 */

import { declareCorreoArgentinoParcel } from "../correo-argentino/declarable.ts"
import { PROFILE_IDS, type PackedPackage, type PackingConfig, type ResolvedItem } from "./types.ts"
import { toUnits } from "./units.ts"

export type ProblemKind = "geometry" | "physics" | "weight"
export interface Problem { kind: ProblemKind; message: string }
export type VerifiablePackage = Pick<PackedPackage, "container" | "inner" | "outer" | "finalOuter" | "declared" | "padding" | "separators" | "weight" | "stability" | "productsWeightG" | "packagingWeightG" | "weightG" | "placements">

const AXIS_INDEX: Record<string, number> = { length: 0, width: 1, height: 2 }
const FRAGILE_SUPPORT = 0.95
const close = (a: number, b: number, tolerance: number) => Math.abs(a - b) <= tolerance

interface Solid { label: string; weightG: number; step: number; min: number[]; max: number[] }
interface Body extends Solid {
  item: ResolvedItem
  placement: VerifiablePackage["placements"][number]
}
interface Panel extends Solid { separator: VerifiablePackage["separators"][number] }
const isBody = (solid: Body | Panel): solid is Body => "item" in solid
const crosses = (a: Solid, b: Solid) => [0, 1, 2].every((axis) => a.min[axis] < b.max[axis] && b.min[axis] < a.max[axis])
interface Force { x: number; y: number; g: number }

/** Reparto lineal de una fuerza entre superficies: resuelve el equilibrio por mínimos cuadrados ponderados (Cramer). */
function shareForce(rects: ReadonlyArray<readonly [number, number, number, number]>, force: Force): Force[] {
  // Momentos exactos de 1, x, y sobre cada rectángulo, relativos al punto de carga.
  const parts = rects.map(([x0, y0, x1, y1]) => {
    const [a0, a1, b0, b1] = [x0 - force.x, x1 - force.x, y0 - force.y, y1 - force.y]
    const area = (a1 - a0) * (b1 - b0)
    const sx = ((a1 * a1 - a0 * a0) / 2) * (b1 - b0)
    const sy = ((b1 * b1 - b0 * b0) / 2) * (a1 - a0)
    return { area, sx, sy, xx: ((a1 ** 3 - a0 ** 3) / 3) * (b1 - b0), yy: ((b1 ** 3 - b0 ** 3) / 3) * (a1 - a0), xy: ((a1 * a1 - a0 * a0) / 2) * ((b1 * b1 - b0 * b0) / 2) }
  })
  const add = (field: "area" | "sx" | "sy" | "xx" | "yy" | "xy") => parts.reduce((sum, part) => sum + part[field], 0)
  const [A, X, Y, XX, YY, XY] = [add("area"), add("sx"), add("sy"), add("xx"), add("yy"), add("xy")]
  // [A X Y; X XX XY; Y XY YY] · (p, q, r) = (g, 0, 0)
  const det = A * (XX * YY - XY * XY) - X * (X * YY - XY * Y) + Y * (X * XY - XX * Y)
  const p = (force.g * (XX * YY - XY * XY)) / det
  const q = (-force.g * (X * YY - XY * Y)) / det
  const r = (force.g * (X * XY - XX * Y)) / det
  return parts.map((part) => {
    const g = p * part.area + q * part.sx + r * part.sy
    if (Math.abs(g) < 1e-9) return { x: force.x, y: force.y, g: 0 }
    return { g, x: force.x + (p * part.sx + q * part.xx + r * part.xy) / g, y: force.y + (p * part.sy + q * part.xy + r * part.yy) / g }
  })
}

/** Distancia del punto al borde de la zona de apoyo (negativa = afuera), barriendo direcciones de los vértices. */
function distanceInside(rects: ReadonlyArray<readonly [number, number, number, number]>, x: number, y: number) {
  const points = rects.flatMap(([x0, y0, x1, y1]) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]])
  let nearest = Infinity
  for (const from of points) for (const to of points) {
    const length = Math.hypot(to[0] - from[0], to[1] - from[1])
    if (length === 0) continue
    const side = (point: readonly number[]) => ((to[0] - from[0]) * (point[1] - from[1]) - (to[1] - from[1]) * (point[0] - from[0])) / length
    // Es un borde del contorno sólo si todos los puntos quedan del mismo lado.
    if (points.every((point) => side(point) >= -1e-6)) nearest = Math.min(nearest, side([x, y]))
  }
  return nearest
}

export function verifyPackage(pack: VerifiablePackage, items: readonly ResolvedItem[], config: Pick<PackingConfig, "params" | "profiles">): Problem[] {
  const problems: Problem[] = []
  const add = (kind: ProblemKind, message: string) => problems.push({ kind, message })
  const { params } = config
  const own = pack.container === "own_packaging"
  const inner = pack.inner.map(toUnits)
  const wall = pack.container === "estimated_box" ? params.wallMm / 10 : 0
  if (pack.outer.some((side, axis) => toUnits(side) < toUnits(pack.inner[axis] + 2 * wall * (axis === 2 ? params.flapLayers : 1)) - 1)) add("geometry", "exterior menor que el interior más el cartón")
  const { padding } = pack
  const floor = toUnits(padding.bottomCm)
  const side = toUnits(padding.sideCm)

  const bodies: Body[] = []
  for (const placement of pack.placements) {
    const item = items[placement.itemIndex]
    const label = `${item?.name ?? "?"} #${placement.unit}`
    if (!item?.dims || item.weightG == null) { add("geometry", `${label}: sin datos`); continue }
    bodies.push({ label, item, placement, weightG: item.weightG, step: placement.step, min: placement.position.map(toUnits), max: placement.position.map((value, axis) => toUnits(value) + toUnits(placement.size[axis])) })
  }

  // Separadores: cuerpos rígidos con la misma exigencia que un producto. Nada los puede atravesar.
  const panels = pack.separators.map((separator): Panel => ({
    separator, label: `separador ${separator.id}`, weightG: separator.weightG, step: separator.under,
    min: separator.position.map(toUnits), max: separator.position.map((value, axis) => toUnits(value) + toUnits(separator.size[axis])),
  }))
  const solids = [...bodies, ...panels]
  const panelThickness = toUnits(params.separatorMm / 10)
  for (const [index, panel] of panels.entries()) {
    const { label, separator } = panel
    if (panel.max.some((value, axis) => value <= panel.min[axis])) add("geometry", `${label}: sin medidas`)
    if (panel.max[2] - panel.min[2] !== panelThickness) add("geometry", `${label}: el espesor no es el del material`)
    if (panel.min[2] < floor || panel.max[2] > inner[2] - toUnits(padding.topCm) || [0, 1].some((axis) => panel.min[axis] < side || panel.max[axis] > inner[axis] - side)) add("geometry", `${label}: toca la caja o su protección`)
    for (const other of [...bodies, ...panels.slice(index + 1)]) if (crosses(panel, other)) add("geometry", `${label} atraviesa a ${other.label}`)
    const above = bodies.find((body) => body.step === separator.under)
    if (!above || above.min[2] !== panel.max[2] || [0, 1].some((axis) => above.min[axis] !== panel.min[axis] || above.max[axis] !== panel.max[axis])) add("geometry", `${label}: no sostiene a ninguna unidad`)
    const cm2 = ((panel.max[0] - panel.min[0]) / 100) * ((panel.max[1] - panel.min[1]) / 100)
    if (separator.weightG !== Math.ceil((cm2 * params.cardboardGsm) / 10_000 - 1e-6)) add("weight", `${label}: peso incorrecto`)
  }
  const needsPanel = (body: Body) => !own && config.profiles.some((profile) => profile.id === body.item.rule.values.profile && profile.separators)

  for (const [index, body] of bodies.entries()) {
    const { label, item, placement } = body
    const rule = item.rule.values
    if (body.min.some((value) => value < 0) || body.max.some((value, axis) => value > inner[axis])) add("geometry", `${label}: fuera del paquete`)
    if (new Set(placement.axes).size !== 3) add("geometry", `${label}: orientación inválida`)
    for (let axis = 0; axis < 3; axis += 1) {
      const expected = toUnits(item.dims![AXIS_INDEX[placement.axes[axis]]]) + 2 * toUnits(placement.protectionCm)
      if (body.max[axis] - body.min[axis] !== expected) add("geometry", `${label}: medida alterada en el eje ${axis}`)
    }
    if (body.min[2] < floor || body.max[2] > inner[2] - toUnits(padding.topCm) || [0, 1].some((axis) => body.min[axis] < side || body.max[axis] > inner[axis] - side)) add("physics", `${label}: invade la protección contra la caja`)
    if (!own && placement.protectionCm < rule.protectionCm) add("physics", `${label}: le falta protección`)
    if (!own && !rule.verticalAxes.some((axis) => axis === placement.axes[2])) add("physics", `${label}: orientación no permitida`)
    if (rule.bottomOnly && body.min[2] !== floor) add("physics", `${label}: debe ir en el fondo`)
    if (rule.shipAlone && bodies.length > 1) add("physics", `${label}: debe viajar solo`)
    if (!own && rule.profile !== "ready") {
      const required = config.profiles.find((profile) => profile.id === rule.profile)!
      if (PROFILE_IDS.indexOf(padding.profile) < PROFILE_IDS.indexOf(rule.profile)) add("physics", `${label}: el perfil de embalaje es menor que el que necesita`)
      // Distancia real entre el producto y la caja: envoltura y protección compartida, más lo que trae de fábrica.
      const gap = placement.protectionCm + rule.factoryProtectionCm
      const distance = [Math.min(body.min[0], body.min[1], inner[0] - body.max[0], inner[1] - body.max[1]), body.min[2], inner[2] - body.max[2]].map((units) => units / 100 + gap)
      if ([required.sideCm, required.bottomCm, required.topCm].some((needed, position) => distance[position] < needed - 0.001)) add("physics", `${label}: la protección de la caja no alcanza`)
    }
    if (!own) {
      const minimum = config.profiles.find((profile) => profile.id === "standard")!
      if (padding.sideCm < minimum.sideCm || padding.bottomCm < minimum.bottomCm || padding.topCm < minimum.topCm) add("physics", `${label}: la caja no tiene la protección mínima`)
    }
    for (const next of bodies.slice(index + 1)) {
      if (crosses(body, next)) add("geometry", `${label} se superpone con ${next.label}`)
      if (rule.incompatibleWith.includes(next.item.productId) || next.item.rule.values.incompatibleWith.includes(item.productId)) add("physics", `${label} no puede viajar con ${next.label}`)
    }
  }

  // Estática, de arriba hacia abajo: cuando se llega a un cuerpo ya se conoce todo lo que recibe.
  const received = new Map<Solid, Force[]>(solids.map((solid) => [solid, []]))
  const levels = new Map<Solid, number>(solids.map((solid) => [solid, 0]))
  for (const body of [...solids].sort((a, b) => b.min[2] - a.min[2])) {
    const { label, weightG: ownG } = body
    // Una plancha exige el mismo apoyo que la unidad que lleva encima.
    const carried = isBody(body) ? body : bodies.find((other) => other.step === body.step)
    const fragile = carried?.item.rule.values.fragile === true
    const forces = received.get(body)!
    const load = forces.reduce((sum, force) => sum + force.g, 0)
    const total = load + ownG
    const x = (forces.reduce((sum, force) => sum + force.g * force.x, 0) + (ownG * (body.min[0] + body.max[0])) / 2) / total
    const y = (forces.reduce((sum, force) => sum + force.g * force.y, 0) + (ownG * (body.min[1] + body.max[1])) / 2) / total
    if (isBody(body)) {
      const rule = body.item.rule.values
      if (load > rule.maxTopLoadG + 0.01) add("physics", `${label}: carga excesiva encima`)
      if (levels.get(body)! > rule.maxStackLevels) add("physics", `${label}: demasiados niveles encima`)
    }
    if (!close(load, isBody(body) ? body.placement.loadG : body.separator.loadG, 1)) add("weight", `${label}: carga informada incorrecta`)
    const width = body.max[0] - body.min[0]
    const depth = body.max[1] - body.min[1]
    const onFloor = body.min[2] === floor
    const touching = onFloor ? [] : solids.flatMap((below) => {
      if (below.max[2] !== body.min[2]) return []
      const rect = [Math.max(body.min[0], below.min[0]), Math.max(body.min[1], below.min[1]), Math.min(body.max[0], below.max[0]), Math.min(body.max[1], below.max[1])] as const
      return rect[2] > rect[0] && rect[3] > rect[1] ? [{ below, rect }] : []
    })
    for (const other of solids) {
      if (other !== body && other.min[2] < body.min[2] && other.step > body.step && other.min[0] < body.max[0] && body.min[0] < other.max[0] && other.min[1] < body.max[1] && body.min[1] < other.max[1]) add("physics", `${label}: orden de armado imposible`)
    }
    if (!onFloor && touching.length === 0) { add("physics", `${label}: sin apoyo`); continue }
    const rects = onFloor ? [[body.min[0], body.min[1], body.max[0], body.max[1]] as const] : touching.map((entry) => entry.rect)
    const area = rects.reduce((sum, [x0, y0, x1, y1]) => sum + (x1 - x0) * (y1 - y0), 0)
    if (area < width * depth * Math.max(params.minSupportPct / 100, fragile ? FRAGILE_SUPPORT : 0) - 1e-6) add("physics", `${label}: apoyo insuficiente`)
    if (distanceInside(rects, x, y) < (params.comMarginPct / 100) * Math.min(width, depth) - 0.01) add("physics", `${label}: centro de masa fuera de la zona de apoyo`)
    if (onFloor) continue
    if (isBody(body) && touching.some(({ below }) => isBody(below) && (needsPanel(body) || needsPanel(below)))) add("physics", `${label}: falta el separador`)
    const shares = shareForce(rects, { x, y, g: total })
    for (const [position, { below, rect }] of touching.entries()) {
      const surface = (below.max[0] - below.min[0]) * (below.max[1] - below.min[1])
      const contact = (rect[2] - rect[0]) * (rect[3] - rect[1])
      const capacity = isBody(below) ? below.item.rule.values.maxTopLoadG : Infinity
      const limit = capacity * Math.min(1, (params.contactFactor * contact) / surface)
      if (shares[position].g < -0.01) add("physics", `${label}: tiende a levantarse sobre ${below.label}`)
      if (capacity <= 0 || shares[position].g > limit + 0.01) add("physics", `${below.label}: la superficie de apoyo no soporta a ${label}`)
      received.get(below)!.push(shares[position])
      levels.set(below, Math.max(levels.get(below)!, levels.get(body)! + (isBody(body) ? 1 : 0)))
    }
  }

  const { weight } = pack
  if (weight.separatorsG !== panels.reduce((sum, panel) => sum + panel.weightG, 0)) add("weight", "el peso de los separadores no coincide")
  const products = bodies.reduce((sum, body) => sum + body.item.weightG!, 0)
  if (products !== pack.productsWeightG || products !== weight.productsG) add("weight", "el peso de los productos no coincide")
  const parts = [weight.productsG, weight.boxG, weight.protectionG, weight.separatorsG, weight.fillerG, weight.tapeG]
  if (parts.some((part) => part < 0) || parts.reduce((sum, part) => sum + part, 0) !== weight.estimatedTotalG) add("weight", "el desglose del peso no suma")
  if (pack.weightG !== (weight.measured?.weightG ?? weight.manualTotalG ?? weight.estimatedTotalG)) add("weight", "el peso total no coincide con su origen")
  if (pack.weightG !== products + pack.packagingWeightG) add("weight", "el peso total no coincide")
  if (pack.packagingWeightG < 0 || (!own && weight.boxG > 0 && pack.packagingWeightG === 0)) add("weight", "falta el peso del embalaje")
  if (weight.manualTotalG !== null && weight.measured === null && pack.weightG < products + weight.boxG) add("weight", "el peso estimado a mano no incluye la caja")

  const finalOuter = weight.measured?.outer ?? pack.outer
  if (finalOuter.some((value, axis) => value !== pack.finalOuter[axis])) add("weight", "las medidas finales no coinciden con su origen")
  const declared = declareCorreoArgentinoParcel({ dims: finalOuter, weightG: pack.weightG })
  if (declared.weightG !== pack.declared.weightG || declared.dims.some((value, axis) => value !== pack.declared.dims[axis])) add("weight", "las medidas declarables no corresponden a las físicas")
  if (bodies.length > 0) {
    const mass = [0, 1, 2].map((axis) => bodies.reduce((sum, body) => sum + (body.item.weightG! * (body.min[axis] + body.max[axis])) / 2, 0) / products / 100)
    if (mass.some((value, axis) => !close(value, pack.stability.centerOfMass[axis], 0.02))) add("weight", "el centro de masa informado no coincide")
  }
  return problems
}

/** Cada unidad del pedido está exactamente una vez en los paquetes. */
export function verifyConservation(packages: ReadonlyArray<Pick<PackedPackage, "placements">>, items: readonly ResolvedItem[]): Problem[] {
  const seen = new Map<string, number>()
  for (const pack of packages) for (const placement of pack.placements) {
    const key = `${placement.itemIndex}:${placement.unit}`
    seen.set(key, (seen.get(key) ?? 0) + 1)
  }
  const problems: Problem[] = []
  for (const item of items) for (let unit = 1; unit <= item.quantity; unit += 1) {
    const count = seen.get(`${item.index}:${unit}`) ?? 0
    if (count !== 1) problems.push({ kind: "geometry", message: `${item.name} #${unit}: aparece ${count} veces` })
  }
  if (seen.size !== items.reduce((sum, item) => sum + item.quantity, 0)) problems.push({ kind: "geometry", message: "hay unidades de más" })
  return problems
}
