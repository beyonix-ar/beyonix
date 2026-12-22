/**
 * Geometría de la vista 3D: proyección ortográfica y orden de dibujo exacto.
 * Sin dependencias ni DOM: la usan la vista interactiva (SVG) y la impresión.
 *
 * Los productos se dibujan de atrás hacia adelante con un árbol BSP de planos
 * alineados a los ejes. Si tres cajas se tapan en círculo, el árbol parte una
 * de ellas, así que el orden siempre es correcto.
 */

import type { Dims } from "./types.ts"

export interface Camera { yaw: number; pitch: number }
export const DEFAULT_CAMERA: Camera = { yaw: -0.6, pitch: 0.5 }

export interface Cuboid { id: number; min: Dims; max: Dims }
export interface Face { id: number; axis: 0 | 1 | 2; points: Array<[number, number]>; edges: Array<[[number, number], [number, number]]> }

type Tree = { axis: 0 | 1 | 2; at: number; low: Tree; high: Tree } | { leaf: Cuboid | null }

export function project([x, y, z]: readonly number[], camera: Camera): [number, number] {
  const right = x * Math.cos(camera.yaw) - y * Math.sin(camera.yaw)
  const back = x * Math.sin(camera.yaw) + y * Math.cos(camera.yaw)
  return [right, -(z * Math.cos(camera.pitch) + back * Math.sin(camera.pitch))]
}
/** Dirección en la que mira la cámara: una cara se ve si su normal apunta en contra. */
export function viewDirection(camera: Camera): Dims {
  return [Math.sin(camera.yaw) * Math.cos(camera.pitch), Math.cos(camera.yaw) * Math.cos(camera.pitch), -Math.sin(camera.pitch)]
}

const withSide = (cuboid: Cuboid, side: "min" | "max", axis: number, value: number): Cuboid => {
  const next = [...cuboid[side]] as Dims
  next[axis] = value
  return { ...cuboid, [side]: next }
}

export function buildTree(cuboids: readonly Cuboid[]): Tree {
  if (cuboids.length <= 1) return { leaf: cuboids[0] ?? null }
  let best: { axis: 0 | 1 | 2; at: number; cuts: number; balance: number } | null = null
  for (const axis of [0, 1, 2] as const) {
    for (const at of new Set(cuboids.flatMap((item) => [item.min[axis], item.max[axis]]))) {
      let low = 0
      let high = 0
      let cuts = 0
      for (const item of cuboids) {
        if (item.max[axis] <= at) low += 1
        else if (item.min[axis] >= at) high += 1
        else cuts += 1
      }
      if (low + cuts === 0 || high + cuts === 0 || (low === 0 && high === 0)) continue
      const balance = Math.abs(low - high)
      if (!best || cuts < best.cuts || (cuts === best.cuts && balance < best.balance)) best = { axis, at, cuts, balance }
    }
  }
  if (!best) return { leaf: cuboids[0] }
  const { axis, at } = best
  const low: Cuboid[] = []
  const high: Cuboid[] = []
  for (const item of cuboids) {
    if (item.max[axis] <= at) low.push(item)
    else if (item.min[axis] >= at) high.push(item)
    else { low.push(withSide(item, "max", axis, at)); high.push(withSide(item, "min", axis, at)) }
  }
  return { axis, at, low: buildTree(low), high: buildTree(high) }
}

export function backToFront(tree: Tree, direction: Dims): Cuboid[] {
  if ("leaf" in tree) return tree.leaf ? [tree.leaf] : []
  const [far, near] = direction[tree.axis] > 0 ? [tree.high, tree.low] : [tree.low, tree.high]
  return [...backToFront(far, direction), ...backToFront(near, direction)]
}

/** Caras visibles (o las del fondo) de un cuerpo. `whole` = cuerpo sin partir: sólo sus aristas reales llevan línea. */
export function facesOf(cuboid: Cuboid, camera: Camera, whole: Cuboid = cuboid, side: "front" | "back" = "front"): Face[] {
  const direction = viewDirection(camera)
  const faces: Face[] = []
  for (const axis of [0, 1, 2] as const) {
    if (Math.abs(direction[axis]) < 1e-9) continue
    const useMax = (direction[axis] < 0) === (side === "front")
    const at = useMax ? cuboid.max[axis] : cuboid.min[axis]
    if (at !== (useMax ? whole.max[axis] : whole.min[axis])) continue
    const [u, v] = [0, 1, 2].filter((other) => other !== axis)
    const corner = (cu: number, cv: number) => { const point: Dims = [0, 0, 0]; point[axis] = at; point[u] = cu; point[v] = cv; return project(point, camera) }
    const points = [corner(cuboid.min[u], cuboid.min[v]), corner(cuboid.max[u], cuboid.min[v]), corner(cuboid.max[u], cuboid.max[v]), corner(cuboid.min[u], cuboid.max[v])]
    const real = [cuboid.min[v] === whole.min[v], cuboid.max[u] === whole.max[u], cuboid.max[v] === whole.max[v], cuboid.min[u] === whole.min[u]]
    faces.push({ id: cuboid.id, axis, points, edges: real.flatMap((isEdge, index) => (isEdge ? [[points[index], points[(index + 1) % 4]] as [[number, number], [number, number]]] : [])) })
  }
  return faces
}

/** Encuadre que contiene la caja en cualquier rotación, para que la escala no salte al girar. */
export function sceneRadius(size: Dims) {
  return Math.hypot(...size) / 2
}

/**
 * Medio ancho del recuadro para una vista apaisada (alto = ratio × ancho). No
 * depende del giro horizontal, y deja lugar a los rótulos: 24 % del medio ancho
 * a los costados y 14 % arriba y abajo.
 */
export function frameRadius([length, width, height]: Dims, { pitch }: Camera, ratio: number) {
  const across = Math.hypot(length, width) / 2
  const upright = across * Math.sin(pitch) + (height / 2) * Math.cos(pitch)
  return Math.max(across / 0.76, upright / (ratio - 0.14))
}

/** Colores distinguibles entre sí en modo claro y oscuro, a partir del azul de marca. */
export const ITEM_COLORS = ["#4A90B8", "#E0A030", "#5BAA7C", "#C8655A", "#8C78C9", "#3FA7A3", "#D07FA8", "#9A8B5C", "#6C8FD6", "#B0703C"] as const
export const itemColor = (index: number) => ITEM_COLORS[index % ITEM_COLORS.length]

/** Tono de una cara: arriba más claro, costados más oscuros. */
export function shade(hex: string, axis: 0 | 1 | 2) {
  const factor = axis === 2 ? 1.12 : axis === 0 ? 0.86 : 0.72
  const channel = (start: number) => Math.min(255, Math.round(parseInt(hex.slice(start, start + 2), 16) * factor)).toString(16).padStart(2, "0")
  return `#${channel(1)}${channel(3)}${channel(5)}`
}

/**
 * Espacio libre del paquete (lo que se completa con relleno), como cuerpos
 * rectangulares sin superponer, de mayor a menor. Grilla de las caras de los
 * productos con unión voraz. Lista vacía si hay demasiadas caras para dibujar.
 */
export function freeSpaces(occupied: readonly Cuboid[], inner: Dims, limit = 12): Cuboid[] {
  const cuts = [0, 1, 2].map((axis) => [...new Set([0, inner[axis], ...occupied.flatMap((item) => [item.min[axis], item.max[axis]])])].sort((a, b) => a - b))
  const [nx, ny, nz] = cuts.map((values) => values.length - 1)
  if (nx * ny * nz > 20_000) return []
  const at = (x: number, y: number, z: number) => x + nx * (y + ny * z)
  const taken = new Uint8Array(nx * ny * nz)
  const from = (axis: number, value: number) => cuts[axis].indexOf(value)
  for (const item of occupied) {
    for (let z = from(2, item.min[2]); z < from(2, item.max[2]); z += 1) for (let y = from(1, item.min[1]); y < from(1, item.max[1]); y += 1) for (let x = from(0, item.min[0]); x < from(0, item.max[0]); x += 1) taken[at(x, y, z)] = 1
  }
  const free = (x0: number, x1: number, y0: number, y1: number, z0: number, z1: number) => {
    for (let z = z0; z < z1; z += 1) for (let y = y0; y < y1; y += 1) for (let x = x0; x < x1; x += 1) if (taken[at(x, y, z)]) return false
    return true
  }
  const result: Cuboid[] = []
  for (let z = 0; z < nz; z += 1) for (let y = 0; y < ny; y += 1) for (let x = 0; x < nx; x += 1) {
    if (taken[at(x, y, z)]) continue
    let [x1, y1, z1] = [x + 1, y + 1, z + 1]
    while (x1 < nx && free(x1, x1 + 1, y, y1, z, z1)) x1 += 1
    while (y1 < ny && free(x, x1, y1, y1 + 1, z, z1)) y1 += 1
    while (z1 < nz && free(x, x1, y, y1, z1, z1 + 1)) z1 += 1
    for (let c = z; c < z1; c += 1) for (let b = y; b < y1; b += 1) for (let a = x; a < x1; a += 1) taken[at(a, b, c)] = 1
    result.push({ id: -1 - result.length, min: [cuts[0][x], cuts[1][y], cuts[2][z]], max: [cuts[0][x1], cuts[1][y1], cuts[2][z1]] })
  }
  const volume = (item: Cuboid) => (item.max[0] - item.min[0]) * (item.max[1] - item.min[1]) * (item.max[2] - item.min[2])
  return result.sort((a, b) => volume(b) - volume(a)).slice(0, limit)
}
