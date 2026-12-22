/** Hoja imprimible de armado (HTML autónomo, sin datos del cliente). */

import { PROFILE_LABELS } from "./config.ts"
import type { PackedPackage, PackingAlternative, PackingPlan } from "./types.ts"
import { WEIGHT_PARTS } from "./summary.ts"
import { formatDims, formatNumber, formatWeight } from "./units.ts"
import { ASSESSMENT_LABELS } from "./summary.ts"
import { backToFront, buildTree, DEFAULT_CAMERA, facesOf, itemColor, project, sceneRadius, shade, viewDirection, type Cuboid } from "./view3d.ts"

export const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`)

export const placementCuboids = (pack: PackedPackage, maxStep = Infinity): Cuboid[] => pack.placements.filter((item) => item.step <= maxStep).map((item) => ({
  id: item.step,
  min: item.position.map((value) => value + item.protectionCm) as Cuboid["min"],
  max: item.position.map((value, axis) => value + item.size[axis] - item.protectionCm) as Cuboid["max"],
}))

/** Celdas con la protección incluida: lo que ocupa cada unidad ya envuelta. */
export const cellCuboids = (pack: PackedPackage, maxStep = Infinity): Cuboid[] => pack.placements.filter((item) => item.step <= maxStep).map((item) => ({
  id: item.step, min: [...item.position], max: item.position.map((value, axis) => value + item.size[axis]) as Cuboid["max"],
}))
/** Planchas separadoras: el mismo cuerpo que calculó y verificó el motor. Ids propios, lejos de los de productos. */
export const SEPARATOR_ID = 100_000
export const separatorCuboids = (pack: PackedPackage, maxStep = Infinity): Cuboid[] => pack.separators.filter((item) => item.under <= maxStep).map((item) => ({
  id: SEPARATOR_ID + item.id, min: [...item.position], max: item.position.map((value, axis) => value + item.size[axis]) as Cuboid["max"],
}))
export const SEPARATOR_COLOR = "#C9A063"

/** Caja exterior en las coordenadas del interior. */
export const outerCuboid = (pack: PackedPackage): Cuboid => {
  const wall = pack.outer.map((side, axis) => (side - pack.inner[axis]) / 2)
  return { id: 0, min: wall.map((value) => -value) as Cuboid["min"], max: pack.inner.map((side, axis) => side + wall[axis]) as Cuboid["max"] }
}

/** Vista isométrica fija del paquete terminado. */
export function packageSvg(pack: PackedPackage) {
  const camera = DEFAULT_CAMERA
  const cuboids = [...placementCuboids(pack), ...separatorCuboids(pack)]
  const whole = new Map(cuboids.map((item) => [item.id, item]))
  const items = new Map(pack.placements.map((item) => [item.step, item.itemIndex]))
  const box: Cuboid = { id: 0, min: [0, 0, 0], max: pack.inner }
  const [cx, cy] = project(pack.inner.map((side) => side / 2), camera)
  const outer = outerCuboid(pack)
  const radius = sceneRadius(pack.outer) * 1.05
  const width = radius / 180
  const polygon = (points: Array<[number, number]>, attributes: string) => `<polygon points="${points.map((point) => point.map((value) => value.toFixed(2)).join(",")).join(" ")}" ${attributes}/>`
  const back = facesOf(box, camera, box, "back").map((face) => polygon(face.points, `fill="#f3f6f9" stroke="#8aa0b4" stroke-width="${width}"`))
  const shell = facesOf(outer, camera).flatMap((face) => face.edges.map(([from, to]) => `<line x1="${from[0].toFixed(2)}" y1="${from[1].toFixed(2)}" x2="${to[0].toFixed(2)}" y2="${to[1].toFixed(2)}" stroke="#8aa0b4" stroke-width="${width}" stroke-dasharray="${width * 4}"/>`))
  const products = backToFront(buildTree(cuboids), viewDirection(camera)).flatMap((piece) => facesOf(piece, camera, whole.get(piece.id)).flatMap((face) => [
    polygon(face.points, `fill="${shade(piece.id >= SEPARATOR_ID ? SEPARATOR_COLOR : itemColor(items.get(piece.id)!), face.axis)}"`),
    ...face.edges.map(([from, to]) => `<line x1="${from[0].toFixed(2)}" y1="${from[1].toFixed(2)}" x2="${to[0].toFixed(2)}" y2="${to[1].toFixed(2)}" stroke="#112A43" stroke-width="${width}"/>`),
  ]))
  return `<svg viewBox="${[cx - radius, cy - radius, radius * 2, radius * 2].map((value) => value.toFixed(2)).join(" ")}" role="img" aria-label="Distribución del paquete ${pack.index}">${back.join("")}${products.join("")}${shell.join("")}</svg>`
}

/** Planchas a cortar, agrupadas por medida. */
export function separatorList(separators: PackedPackage["separators"]) {
  const counts = new Map<string, number>()
  for (const { size, material } of separators) { const key = `${formatNumber(size[0])} × ${formatNumber(size[1])} cm, ${material}`; counts.set(key, (counts.get(key) ?? 0) + 1) }
  return [...counts].map(([key, count]) => `${count} de ${key}`).join("; ")
}

/** Materiales y pesos, para que quien arma sepa qué usar. */
function materials(pack: PackedPackage) {
  if (pack.container === "own_packaging") return ""
  const cells = WEIGHT_PARTS.filter(([field]) => pack.weight[field] > 0).map(([field, label]) => `<td>${label}<br><b>${formatWeight(pack.weight[field])}</b></td>`).join("")
  const separators = pack.separators.length > 0 ? ` Separadores: ${separatorList(pack.separators)}.` : ""
  return `<p>Perfil ${PROFILE_LABELS[pack.padding.profile]}.${separators}</p><table><tr>${cells}</tr></table>`
}

export function buildAssemblyDocument(plan: PackingPlan, alternative: PackingAlternative, printedAt: string) {
  const packages = alternative.packages.map((pack) => {
    const counts = new Map<number, number>()
    for (const item of pack.placements) counts.set(item.itemIndex, (counts.get(item.itemIndex) ?? 0) + 1)
    const legend = [...counts].map(([index, count]) => `<li><i style="background:${itemColor(index)}"></i>${count} × ${escapeHtml(plan.items[index].name)}</li>`).join("")
    const steps = pack.assembly.map((step) => `<li>${step.separator ? `${escapeHtml(step.separator)}<br>` : ""}<b>${escapeHtml(step.text)}</b><br>${escapeHtml(step.orientation)}${step.protection ? ` <em>${escapeHtml(step.protection)}</em>` : ""}</li>`).join("")
    return `<section><h2>Paquete ${pack.index} de ${alternative.packages.length}: ${escapeHtml(pack.containerLabel)}</h2>
<p><b>Exterior ${formatDims(pack.finalOuter)} · ${formatWeight(pack.weightG)} ${pack.packagingWeightSource === "measured" ? "(pesado)" : pack.packagingWeightSource === "local" ? "(medición local, sin registrar)" : pack.packagingWeightSource === "none" ? "" : "(estimado)"}</b><br>A declarar: ${formatDims(pack.declared.dims)}, ${formatWeight(pack.declared.weightG)} · Aprovechamiento ${formatNumber(pack.fillBp / 100)} %</p>
${materials(pack)}
<div class="grid"><div>${packageSvg(pack)}<ul class="legend">${legend}</ul></div><ol>${pack.container === "own_packaging" ? "" : `<li><b>Cubrí la base con ${formatNumber(pack.padding.bottomCm)} cm de protección y dejá ${formatNumber(pack.padding.sideCm)} cm contra los costados.</b></li>`}${steps}${pack.container === "own_packaging" ? "" : `<li><b>Completá los huecos con relleno (unos ${formatWeight(pack.weight.fillerG)}) y poné ${formatNumber(pack.padding.topCm)} cm de protección arriba.</b></li><li><b>Cerrá las solapas con cinta. Pesá el paquete y anotá: ____________ g</b></li>`}</ol></div></section>`
  }).join("")
  const state = `<p class="state"><b>${ASSESSMENT_LABELS[alternative.assessment.level]}.</b> ${escapeHtml(alternative.assessment.reasons.join(" "))}</p>`
  const warnings = plan.warnings.map((warning) => `<li>${escapeHtml(warning.message)}</li>`).join("")
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Guía de armado</title><style>
@page{size:A4;margin:14mm}*{box-sizing:border-box}body{font-family:Montserrat,Arial,sans-serif;color:#112A43;font-size:12px;margin:0;-webkit-print-color-adjust:exact;print-color-adjust:exact}
h1{font-size:18px;margin:0}h2{font-size:14px;margin:0 0 4px}header{border-bottom:2px solid #112A43;padding-bottom:6px;margin-bottom:12px}p{margin:0 0 8px}
section{margin-bottom:16px}section+section{break-before:page}.grid{display:grid;grid-template-columns:75mm 1fr;gap:8mm}svg{width:100%;height:auto;max-height:80mm}
ol{margin:0;padding-left:18px}ol li{margin-bottom:8px;break-inside:avoid}.state{border:1px solid #112A43;padding:6px}table{border-collapse:collapse;margin:0 0 8px}td{border:1px solid #8aa0b4;padding:2px 8px}.legend{list-style:none;padding:0;margin:4px 0}.legend i{display:inline-block;width:10px;height:10px;margin-right:6px}aside{border-top:1px solid #8aa0b4;padding-top:6px}</style></head>
<body><header><h1>BEYONIX · Guía de armado</h1><p>Simulación administrativa del ${escapeHtml(printedAt)}. No corresponde a un pedido.</p>${state}</header>${packages}${warnings ? `<aside><b>Antes de armar</b><ul>${warnings}</ul></aside>` : ""}</body></html>`
}
