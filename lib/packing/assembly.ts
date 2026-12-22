/** Guía de armado en texto, a partir de las posiciones calculadas. */

import type { AssemblyStep, Dims, Placement, ProductAxis, ResolvedItem, Separator } from "./types.ts"
import { formatNumber } from "./units.ts"

export const AXIS_LABELS: Record<ProductAxis, string> = { length: "largo", width: "ancho", height: "alto" }

/** Cómo queda apoyado el producto, en lenguaje de depósito. */
export function describeOrientation(axes: Placement["axes"], dims: Dims) {
  const vertical = axes[2]
  const side = formatNumber(dims[vertical === "length" ? 0 : vertical === "width" ? 1 : 2])
  if (new Set(dims).size === 1) return "en cualquier posición (es un cubo)"
  if (vertical === "height") return `en su posición normal, con el alto (${side} cm) hacia arriba`
  return vertical === "length" ? `parado, con el largo (${side} cm) hacia arriba` : `de canto, con el ancho (${side} cm) hacia arriba`
}

const third = (center: number, size: number, labels: [string, string, string]) => labels[center < size / 3 + 1e-9 ? 0 : center <= (size * 2) / 3 + 1e-9 ? 1 : 2]

function describePosition(group: readonly Placement[], inner: Dims) {
  const from = [0, 1].map((axis) => Math.min(...group.map((item) => item.position[axis])))
  const to = [0, 1].map((axis) => Math.max(...group.map((item) => item.position[axis] + item.size[axis])))
  if ([0, 1].every((axis) => to[axis] - from[axis] >= inner[axis] * 0.8)) return "ocupando todo el ancho"
  const x = third((from[0] + to[0]) / 2, inner[0], ["a la izquierda", "al centro", "a la derecha"])
  const y = third((from[1] + to[1]) / 2, inner[1], ["adelante", "", "atrás"])
  return [x, y].filter(Boolean).join(" y ")
}

const joinNames = (names: string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} y ${names.at(-1)}`)

export function buildAssembly(placements: readonly Placement[], items: readonly ResolvedItem[], inner: Dims, floorCm: number, separators: readonly Separator[]): AssemblyStep[] {
  const padOf = new Map(separators.map((item) => [item.under, item]))
  /** Cara inferior del conjunto unidad + plancha: ahí toca lo de abajo. */
  const bottomOf = (placement: Placement) => padOf.get(placement.step)?.position[2] ?? placement.position[2]
  const groups: Placement[][] = []
  for (const placement of [...placements].sort((a, b) => a.step - b.step)) {
    const last = groups.at(-1)?.[0]
    if (last && last.itemIndex === placement.itemIndex && last.position[2] === placement.position[2] && last.axes.join() === placement.axes.join() && padOf.has(last.step) === padOf.has(placement.step)) groups.at(-1)!.push(placement)
    else groups.push([placement])
  }
  return groups.map((group, index) => {
    const [first] = group
    const item = items[first.itemIndex]
    const below = Math.abs(first.position[2] - floorCm) < 1e-9 ? [] : [...new Set(placements.filter((other) =>
      Math.round((other.position[2] + other.size[2]) * 100) === Math.round(bottomOf(first) * 100) &&
      group.some((mine) => [0, 1].every((axis) => mine.position[axis] < other.position[axis] + other.size[axis] - 1e-9 && other.position[axis] < mine.position[axis] + mine.size[axis] - 1e-9)),
    ).map((other) => `“${items[other.itemIndex].name}”`))]
    const pad = padOf.get(first.step)
    const orientation = describeOrientation(first.axes, item.dims!)
    const where = below.length === 0 ? "en el fondo" : `sobre ${joinNames(below)}`
    return {
      step: index + 1,
      itemIndex: first.itemIndex,
      quantity: group.length,
      placements: [first.step, group.at(-1)!.step],
      text: `Colocá ${group.length > 1 ? `${group.length} unidades de ` : ""}“${item.name}” ${where}, ${describePosition(group, inner)}.`,
      orientation: `${orientation.charAt(0).toUpperCase()}${orientation.slice(1)}.`,
      protection: first.protectionCm > 0 ? `Envolvelo con ${formatNumber(first.protectionCm)} cm de protección por lado.` : null,
      separator: pad ? `Antes, apoyá ${group.length === 1 ? "una plancha" : `${group.length} planchas`} de cartón de ${formatNumber(pad.size[0])} × ${formatNumber(pad.size[1])} cm (${formatNumber(pad.size[2] * 10)} mm de espesor)${group.length === 1 ? "" : ", una debajo de cada unidad"}.` : null,
    }
  })
}
