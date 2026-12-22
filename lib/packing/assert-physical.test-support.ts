import assert from "node:assert/strict"

import type { PackingAlternative, PackingPlan } from "./types.ts"
import { toUnits } from "./units.ts"

type Box = { from: number[]; to: number[] }
const overlap = (a: Box, b: Box, axis: number) => Math.min(a.to[axis], b.to[axis]) - Math.max(a.from[axis], b.from[axis])

/** ¿El centro de masa cae dentro de la envolvente del apoyo? Barrido de direcciones: no comparte código con el motor. */
function centerInside(body: Box, supports: Box[]) {
  const center = [0, 1].map((axis) => (body.from[axis] + body.to[axis]) / 2)
  const corners = supports.flatMap((below) => {
    const [x0, x1, y0, y1] = [Math.max(body.from[0], below.from[0]), Math.min(body.to[0], below.to[0]), Math.max(body.from[1], below.from[1]), Math.min(body.to[1], below.to[1])]
    return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]
  })
  return Array.from({ length: 72 }, (_, index) => (index * Math.PI) / 36).every((angle) => {
    const along = ([x, y]: number[]) => x * Math.cos(angle) + y * Math.sin(angle)
    return along(center) < Math.max(...corners.map(along)) + 1e-6
  })
}

export function assertAlternative(plan: PackingPlan, alternative: PackingAlternative) {
  const counts = plan.items.map(() => 0)
  for (const pack of alternative.packages) {
    const boxes = pack.placements.map((item) => ({ item, from: item.position.map(toUnits), to: item.position.map((value, axis) => toUnits(value) + toUnits(item.size[axis])) }))
    const own = pack.container === "own_packaging"
    // Planchas separadoras: cuerpos con espesor, que no tocan nada salvo lo que las sostiene y lo que sostienen.
    const panels = pack.separators.map((item) => ({ item, from: item.position.map(toUnits), to: item.position.map((value, axis) => toUnits(value) + toUnits(item.size[axis])) }))
    for (const [index, panel] of panels.entries()) {
      assert.ok(panel.item.size.every((side) => side > 0) && panel.item.weightG > 0, "separador sin espesor o sin peso")
      for (const other of [...boxes, ...panels.slice(index + 1)]) assert.ok([0, 1, 2].some((axis) => overlap(panel, other, axis) <= 0), "separador atravesado")
      for (let axis = 0; axis < 3; axis += 1) assert.ok(panel.from[axis] >= 0 && panel.to[axis] <= toUnits(pack.inner[axis]), "separador fuera de la caja")
      const area = boxes.filter((box) => box.to[2] === panel.from[2]).reduce((sum, box) => sum + Math.max(0, overlap(panel, box, 0)) * Math.max(0, overlap(panel, box, 1)), 0)
      assert.ok(area >= 0.8 * (panel.to[0] - panel.from[0]) * (panel.to[1] - panel.from[1]) - 1, "separador sin apoyo")
      assert.ok(boxes.some((box) => box.from[2] === panel.to[2] && box.item.step === panel.item.under), "separador que no sostiene nada")
    }
    const floor = own ? 0 : toUnits(pack.padding.bottomCm)
    let floorLoad = 0
    for (const [index, box] of boxes.entries()) {
      const item = plan.items[box.item.itemIndex]
      const rule = item.rule.values
      counts[item.index] += 1
      for (let axis = 0; axis < 3; axis += 1) {
        const margin = own ? [0, 0] : axis === 2 ? [pack.padding.bottomCm, pack.padding.topCm] : [pack.padding.sideCm, pack.padding.sideCm]
        assert.ok(box.from[axis] >= toUnits(margin[0]) - 1 && box.to[axis] <= toUnits(pack.inner[axis]) - toUnits(margin[1]) + 1, "fuera de la caja o sin su protección")
      }
      const dims = item.dims!.map((side) => toUnits(side) + 2 * toUnits(box.item.protectionCm)).sort((a, b) => a - b)
      assert.deepEqual(box.item.size.map(toUnits).sort((a, b) => a - b), dims, "medidas alteradas")
      if (!own) assert.ok(rule.verticalAxes === null || rule.verticalAxes.includes(box.item.axes[2]), "orientación no permitida")
      for (const other of boxes.slice(index + 1)) assert.ok([0, 1, 2].some((axis) => overlap(box, other, axis) <= 0), "superposición")
      const above = [...boxes, ...panels].filter((other) => other.from[2] === box.to[2] && overlap(box, other, 0) > 0 && overlap(box, other, 1) > 0)
      if (rule.maxTopLoadG === 0) assert.equal(above.length, 0, `“${item.name}” no admite nada encima`)
      assert.ok(box.item.loadG <= rule.maxTopLoadG + 1, "carga acumulada excesiva")
      if (box.from[2] === floor) { floorLoad += box.item.loadG + item.weightG!; continue }
      assert.ok(!rule.bottomOnly, "debía ir en el fondo")
      const panel = panels.find((entry) => entry.item.under === box.item.step)
      const base = panel ? panel.from[2] : box.from[2]
      if (panel) assert.equal(panel.to[2], box.from[2])
      const supports = boxes.filter((other) => other.to[2] === base && overlap(box, other, 0) > 0 && overlap(box, other, 1) > 0)
      const area = supports.reduce((sum, other) => sum + overlap(box, other, 0) * overlap(box, other, 1), 0)
      assert.ok(area >= (rule.fragile ? 0.95 : 0.8) * (box.to[0] - box.from[0]) * (box.to[1] - box.from[1]) - 1, "sin apoyo suficiente")
      assert.ok(centerInside(box, supports), "el centro de masa cae fuera del apoyo")
    }
    const products = pack.placements.reduce((sum, item) => sum + plan.items[item.itemIndex].weightG!, 0)
    const panelsG = panels.reduce((sum, panel) => sum + panel.item.weightG, 0)
    assert.ok(Math.abs(floorLoad - products - panelsG) <= boxes.length, `el fondo recibe ${floorLoad} g de ${products + panelsG} g`)
    const { weight } = pack
    assert.equal(weight.productsG, products)
    assert.equal(weight.separatorsG, panelsG)
    assert.ok(Math.abs(Object.values(pack.volume).reduce((sum, part) => sum + part, 0) - pack.outer.reduce((total, side) => total * Math.ceil(side - 1e-9), 1)) < 0.1, "el desglose de volumen no suma")
    assert.ok(Object.values(pack.volume).every((part) => part >= -0.01), JSON.stringify(pack.volume))
    assert.equal(weight.estimatedTotalG, products + weight.boxG + weight.protectionG + weight.separatorsG + weight.fillerG + weight.tapeG)
    assert.equal(pack.weightG, weight.measured?.weightG ?? weight.manualTotalG ?? weight.estimatedTotalG)
    assert.equal(pack.packagingWeightG, pack.weightG - products)
    assert.ok(own || (weight.boxG > 0 && pack.weightG > products), "la caja exterior pesa")
    const { dims } = pack.declared
    assert.deepEqual(dims, pack.outer.map((side) => Math.ceil(side - 1e-9)).sort((a, b) => b - a))
    assert.ok(pack.declared.weightG <= plan.limits.maxWeightG && dims[0] <= plan.limits.maxSideCm && dims[0] + dims[1] + dims[2] <= plan.limits.maxSidesSumCm, "supera límites")
    assert.ok(pack.fillBp > 0 && pack.fillBp <= 10_000)
    assert.deepEqual(pack.placements.map((item) => item.step), pack.placements.map((_, index) => index + 1))
    assert.equal(pack.assembly.reduce((sum, step) => sum + step.quantity, 0), pack.units)
  }
  assert.deepEqual(counts, plan.items.map((item) => (item.missing.length > 0 ? 0 : item.quantity)), "no se conservan las cantidades")
}

/** Comprobación escrita aparte del motor y del verificador de producción. */
export function assertPhysical(plan: PackingPlan) {
  assert.equal(plan.status, "ok", JSON.stringify(plan.issues))
  assert.ok(!plan.warnings.some((warning) => warning.code === "ALTERNATIVE_REJECTED"), "el motor propuso algo que el verificador rechazó")
  for (const alternative of plan.alternatives) if (alternative.kind !== "geometric") assertAlternative(plan, alternative)
}
