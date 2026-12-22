/**
 * Firma física de un paquete armado. Dos armados con la misma firma son
 * físicamente equivalentes: una medición real sólo se reutiliza entre ellos.
 *
 * Cubre lo que cambia el peso o el tamaño: productos (medidas, pesos y envase
 * realmente usados, con correcciones), caja, materiales y distribución. NO
 * incluye nombre, precio, imagen ni el orden en que se cargó el pedido.
 *
 * Se calcula en el servidor sobre el armado final. El navegador nunca la aporta.
 */

import { createHash } from "node:crypto"

import { PACKING_ENGINE_VERSION, type PackedPackage, type PackingParams, type ResolvedItem } from "./types.ts"

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 24)
const sorted = (rows: readonly unknown[]) => rows.map((row) => JSON.stringify(row)).sort()

export type SignablePackage = Pick<PackedPackage, "container" | "boxId" | "inner" | "outer" | "padding" | "separators" | "placements"> & { weight: Pick<PackedPackage["weight"], "boxG"> }

/** Productos y cantidades, sin datos físicos. */
export function compositionOf(placements: SignablePackage["placements"], items: readonly ResolvedItem[]) {
  const counts = new Map<string, number>()
  for (const { itemIndex } of placements) {
    const key = `${items[itemIndex].productId}:${items[itemIndex].variantId ?? "-"}`
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  return [...counts].map(([key, count]) => `${key}x${count}`).sort().join("+")
}

export function physicalSignature(pack: SignablePackage, items: readonly ResolvedItem[], params: PackingParams) {
  const own = pack.container === "own_packaging"
  // El cartón sólo pesa en la caja estimada o en los separadores: con una caja real no interviene.
  const usesCardboard = pack.container === "estimated_box" || pack.container === "manual_box" || pack.separators.length > 0
  const products = sorted(pack.placements.map(({ itemIndex }) => {
    const { productId, variantId, dims, weightG, rule: { values } } = items[itemIndex]
    return [productId, variantId, dims, weightG, values.individualPackaging, values.fragile]
  }))
  const box = [pack.container, pack.boxId, pack.inner, pack.outer, pack.weight.boxG]
  // En su propio embalaje no se agrega ningún material.
  const materials = own ? [] : [
    pack.padding.profile, pack.padding.sideCm, pack.padding.bottomCm, pack.padding.topCm, pack.padding.clearanceCm, params.closureCm,
    params.cushionDensityGL, params.fillerDensityGL, params.tapeGPerM, params.tapePasses,
    usesCardboard ? [params.cardboardGsm, params.wallMm, params.flapLayers] : null, pack.separators.length > 0 ? params.separatorMm : null,
    sorted(pack.placements.map((item) => [items[item.itemIndex].productId, items[item.itemIndex].variantId, item.protectionCm])),
  ]
  const layout = [
    sorted(pack.placements.map((item) => [items[item.itemIndex].productId, items[item.itemIndex].variantId, item.position, item.axes])),
    sorted(pack.separators.map((item) => [item.position, item.size])),
  ]
  return `p${PACKING_ENGINE_VERSION}:${[products, box, materials, layout].map(digest).join(".")}`
}

/** Por qué una medición no corresponde a este armado, en palabras. Vacío si es el mismo. */
export function signatureChanges(before: string, now: string): string[] {
  if (before === now) return []
  const [oldRules, oldParts] = before.split(":")
  const [rules, parts] = now.split(":")
  if (!/^p\d+$/.test(oldRules) || oldRules !== rules || !oldParts) return ["se registró con una versión anterior del cálculo"]
  const changed = oldParts.split(".").map((part, index) => part !== parts.split(".")[index])
  const causes = [changed[0] && "las medidas, el peso o el envase de los productos", changed[2] && "la protección o los materiales"].filter((cause) => cause !== false)
  // Caja y distribución suelen cambiar por arrastre: se nombran sólo si son el origen.
  if (causes.length === 0 && changed[1]) causes.push("la caja")
  if (causes.length === 0) causes.push("la distribución de los productos")
  return [`cambió ${causes.join(" y ")}`]
}
