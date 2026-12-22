/**
 * Estática de apoyos para el acomodo. Cada unidad es un cuerpo rígido que
 * descansa sobre las superficies que toca. La presión se supone lineal
 * (p = a + b·x + c·y) y cumple equilibrio de FUERZA y de MOMENTO, de modo que
 * una carga descentrada recarga más el lado hacia el que está corrida: el
 * reparto por área solo no lo ve.
 *
 * Es un modelo estático de cajas rígidas: no representa golpes, vibración,
 * humedad ni deformación. Sirve para descartar armados malos, no para
 * demostrar que uno es seguro.
 */

/** Fuerza vertical y sus momentos respecto del origen: (N, N·x, N·y). Se suman linealmente. */
export type Wrench = [number, number, number]
export interface Rect { x0: number; y0: number; x1: number; y1: number }

export interface PhysicsRules {
  /** Fracción mínima de la base apoyada. */
  minSupport: number
  /** Margen del centro de masa al borde del apoyo, como fracción del lado menor. */
  comMargin: number
  contactFactor: number
  /** Plancha separadora: espesor (centésimas de cm) y gramaje (g/m²). */
  separator: { thickness: number; gsm: number }
}
/** Los frágiles exigen apoyo casi completo, cualquiera sea la configuración. */
export const FRAGILE_MIN_SUPPORT = 0.95

interface Contact { area: number; sx: number; sy: number; ixx: number; ixy: number; iyy: number }
export interface Base {
  /** Centro de la superficie de contacto. */
  cx: number
  cy: number
  area: number
  /** Inversa de los momentos de inercia. */
  inverse: [number, number, number]
  contacts: Contact[]
  /** Bordes del polígono de apoyo: normal interior y distancia. */
  edges: Array<[number, number, number]>
  margin: number
}

const cross = (o: readonly number[], a: readonly number[], b: readonly number[]) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])

/** Contorno convexo de los puntos, en sentido antihorario. */
export function convexHull(points: ReadonlyArray<readonly [number, number]>): Array<readonly [number, number]> {
  const sorted = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const half = (list: typeof sorted) => {
    const chain: typeof sorted = []
    for (const point of list) {
      while (chain.length >= 2 && cross(chain[chain.length - 2], chain[chain.length - 1], point) <= 0) chain.pop()
      chain.push(point)
    }
    chain.pop()
    return chain
  }
  return [...half(sorted), ...half([...sorted].reverse())]
}

export function buildBase(rects: readonly Rect[], minSide: number, comMargin: number): Base {
  const areas = rects.map((rect) => (rect.x1 - rect.x0) * (rect.y1 - rect.y0))
  const area = areas.reduce((sum, value) => sum + value, 0)
  const cx = rects.reduce((sum, rect, index) => sum + areas[index] * (rect.x0 + rect.x1) / 2, 0) / area
  const cy = rects.reduce((sum, rect, index) => sum + areas[index] * (rect.y0 + rect.y1) / 2, 0) / area
  const contacts = rects.map((rect, index): Contact => {
    const [w, h] = [rect.x1 - rect.x0, rect.y1 - rect.y0]
    const [mx, my] = [(rect.x0 + rect.x1) / 2 - cx, (rect.y0 + rect.y1) / 2 - cy]
    return { area: areas[index], sx: areas[index] * mx, sy: areas[index] * my, ixx: areas[index] * (mx * mx + (w * w) / 12), iyy: areas[index] * (my * my + (h * h) / 12), ixy: areas[index] * mx * my }
  })
  const total = (field: "ixx" | "ixy" | "iyy") => contacts.reduce((sum, contact) => sum + contact[field], 0)
  const [ixx, ixy, iyy] = [total("ixx"), total("ixy"), total("iyy")]
  const det = ixx * iyy - ixy * ixy
  const hull = rects.length === 1
    ? [[rects[0].x0, rects[0].y0], [rects[0].x1, rects[0].y0], [rects[0].x1, rects[0].y1], [rects[0].x0, rects[0].y1]] as const
    : convexHull(rects.flatMap((rect) => [[rect.x0, rect.y0], [rect.x1, rect.y0], [rect.x1, rect.y1], [rect.x0, rect.y1]] as Array<[number, number]>))
  const edges = hull.map((from, index): [number, number, number] => {
    const to = hull[(index + 1) % hull.length]
    const length = Math.hypot(to[0] - from[0], to[1] - from[1])
    const [nx, ny] = [-(to[1] - from[1]) / length, (to[0] - from[0]) / length]
    return [nx, ny, nx * from[0] + ny * from[1]]
  })
  return { cx, cy, area, inverse: [iyy / det, -ixy / det, ixx / det], contacts, edges, margin: comMargin * minSide }
}

/** El centro de masa cae dentro del polígono de apoyo, con margen. */
export function isBalanced(base: Base, wrench: Wrench) {
  const x = wrench[1] / wrench[0]
  const y = wrench[2] / wrench[0]
  return base.edges.every(([nx, ny, offset]) => nx * x + ny * y - offset >= base.margin - 1e-6)
}

/** Lo que transmite cada superficie de contacto para sostener `wrench`. */
export function reactions(base: Base, wrench: Wrench): Wrench[] {
  const mean = wrench[0] / base.area
  const mx = wrench[1] - wrench[0] * base.cx
  const my = wrench[2] - wrench[0] * base.cy
  const b = base.inverse[0] * mx + base.inverse[1] * my
  const c = base.inverse[1] * mx + base.inverse[2] * my
  return base.contacts.map((contact): Wrench => {
    const force = mean * contact.area + b * contact.sx + c * contact.sy
    return [force, force * base.cx + mean * contact.sx + b * contact.ixx + c * contact.ixy, force * base.cy + mean * contact.sy + b * contact.ixy + c * contact.iyy]
  })
}
