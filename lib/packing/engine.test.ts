import assert from "node:assert/strict"
import test from "node:test"

import { compareAlternatives, estimateTareG, MAX_PACKING_UNITS, planPacking } from "./plan.ts"
import { FIXTURE, LIMITS, packingRequest, qty, REAL, solve } from "./fixtures.test-support.ts"
import { assertPhysical } from "./assert-physical.test-support.ts"
import { runCooperatively, runSync } from "./solver.ts"
import type { PackingItemInput, PackingPlan, StockBox } from "./types.ts"
import { defaultPackingConfig } from "./config.ts"
import { verifyConservation, verifyPackage } from "./verify.ts"

const recommended = (plan: PackingPlan) => {
  const alternative = plan.alternatives.find((item) => item.id === plan.recommendedId)
  assert.ok(alternative, JSON.stringify(plan.issues))
  return alternative
}

for (const [name, item] of [["auricular", REAL.auricular], ["botella", REAL.botella], ["balanza", REAL.balanza]] as const) {
  test(`una unidad (${name}): medidas y peso exactos del catálogo, sin embalar dos veces`, () => {
    const plan = solve([item])
    assertPhysical(plan)
    const [pack] = recommended(plan).packages
    assert.equal(pack.container, "own_packaging")
    assert.deepEqual([...pack.outer].sort(), [item.lengthCm, item.widthCm, item.heightCm].sort())
    assert.equal(pack.weightG, item.weightG)
    assert.equal(pack.packagingWeightG, 0)
  })
}

const combos: Array<[string, PackingItemInput[]]> = [
  ["balanza y encendedor", [REAL.balanza, REAL.encendedor]],
  ["balanza, botella y auricular", [REAL.balanza, REAL.botella, REAL.auricular]],
  ["balanza, termo y dos compresores", [REAL.balanza, REAL.termo, qty(REAL.compresor, 2)]],
  ["productos repetidos", [qty(REAL.cargador, 15)]],
  ["productos frágiles", [qty(REAL.espejo, 2), qty(FIXTURE.copa, 4), REAL.marcadores]],
]
for (const [name, items] of combos) {
  test(`${name}: un solo paquete físicamente válido`, () => {
    const plan = solve(items)
    assertPhysical(plan)
    const [pack, ...others] = recommended(plan).packages
    assert.equal(others.length, 0)
    const products = plan.knownTotals.productsVolumeCm3!
    // Con protección, holgura y sin apilar sobre frágiles, el volumen crece; se acota para detectar armados absurdos.
    assert.ok(pack.volumeCm3 >= products && pack.volumeCm3 < products * 5, `volumen ${pack.volumeCm3} para ${products}`)
    assertPhysical(solve(items, { mode: "boxes" }))
  })
}

test("15 iguales se acomodan compactos, nunca en fila", () => {
  const [pack] = recommended(solve([qty(REAL.cargador, 15)])).packages
  assert.ok(Math.max(...pack.outer) < 40)
  assert.ok(pack.fillBp > 6500)
})

test("la balanza no recibe carga pesada encima, aunque la regla sea sólo sugerida", () => {
  const plan = solve([REAL.balanza, qty(REAL.marcadores, 2)])
  assertPhysical(plan)
  assert.equal(plan.items[0].rule.sources.fragile, "suggested")
  assert.equal(plan.items[0].rule.values.protectionCm, 1, "un posible frágil se protege aunque falte confirmarlo")
  assert.ok(plan.warnings.some((warning) => warning.code === "UNCONFIRMED_RULES"))
  for (const alternative of plan.alternatives) for (const pack of alternative.packages) for (const item of pack.placements) if (item.itemIndex === 0) assert.equal(item.loadG, 0)
})

test("reglas: orientación, sólo en el fondo, nada encima, protección y viaja solo", () => {
  const upright = solve([qty(REAL.botella, 4, { verticalAxes: ["length"] }), REAL.balanza])
  assertPhysical(upright)
  assert.ok(upright.alternatives.every((item) => item.packages.every((pack) => pack.placements.every((entry) => entry.itemIndex !== 0 || entry.axes[2] === "length"))))

  const bottom = solve([qty(REAL.cargador, 6), qty(REAL.parlante, 2, { bottomOnly: true })])
  assertPhysical(bottom)
  assert.ok(bottom.alternatives.every((item) => item.packages.every((pack) => pack.placements.every((entry) => entry.itemIndex !== 1 || entry.position[2] === pack.padding.bottomCm))))

  const noLoad = solve([qty(REAL.mate, 3, { maxTopLoadG: 0 }), qty(REAL.cargador, 5)])
  assertPhysical(noLoad)
  assert.ok(noLoad.alternatives.every((item) => item.packages.every((pack) => pack.placements.every((entry) => entry.itemIndex !== 0 || entry.loadG === 0))))

  const padded = solve([qty(FIXTURE.copa, 2, { fragile: true })])
  assertPhysical(padded)
  assert.ok(recommended(padded).packages[0].placements.every((entry) => entry.protectionCm === 1))
  assert.match(recommended(padded).packages[0].assembly[0].protection ?? "", /1 cm de protección/)

  const alone = solve([qty(REAL.termo, 1, { shipAlone: true }), REAL.auricular, REAL.botella])
  assertPhysical(alone)
  assert.equal(recommended(alone).packages.length, 2)
  assert.ok(recommended(alone).packages.some((pack) => pack.units === 1 && pack.placements[0].itemIndex === 0))
})

test("los pesados van abajo", () => {
  const plan = solve([qty(REAL.auricular, 3), qty(REAL.marcadores, 2)])
  assertPhysical(plan)
  assert.ok(recommended(plan).packages[0].placements.filter((entry) => entry.itemIndex === 1).every((entry) => entry.position[2] === recommended(plan).packages[0].padding.bottomCm))
})

test("varios bultos por peso y por tamaño, sin perder unidades", () => {
  const heavy = solve([qty(FIXTURE.pesado, 8)])
  assertPhysical(heavy)
  assert.equal(recommended(heavy).packages.length, 4, "18 kg × 8: entran 2 por bulto de 50 kg")
  assert.ok(heavy.warnings.some((warning) => warning.code === "MULTIPLE_PACKAGES"))
  const bulky = solve([qty(FIXTURE.voluminoso, 6)])
  assertPhysical(bulky)
  assert.equal(recommended(bulky).packages.length, 3)
})

test("datos faltantes o imposibles: se informan y no se inventan; una corrección los resuelve", () => {
  const missing = solve([FIXTURE.sinMedidas, FIXTURE.sinPeso])
  assert.equal(missing.status, "needs_data")
  assert.equal(missing.alternatives.length, 0)
  assert.deepEqual(missing.items.map((item) => item.missing), [["lengthCm", "heightCm"], ["weightG"]])
  assert.equal(solve([FIXTURE.imposible]).issues[0].code, "IMPOSSIBLE_DATA")

  const fixed = solve([FIXTURE.sinMedidas], {}, { corrections: [{ productId: 9002, variantId: null, weightG: null, lengthCm: 20, widthCm: null, heightCm: 5 }] })
  assertPhysical(fixed)
  assert.deepEqual(fixed.items[0].dims, [20, 10, 5])
  assert.deepEqual(fixed.items[0].corrected, ["lengthCm", "heightCm"])
})

test("un producto fuera de los límites del transporte se rechaza con su motivo", () => {
  const plan = solve([FIXTURE.gigante, REAL.botella])
  assert.equal(plan.status, "impossible")
  assert.match(plan.issues[0].message, /240 cm y el máximo es 200/)
})

test("cajas: elige la más chica que alcanza, respeta carga, tara y caja elegida", () => {
  const items = [qty(REAL.cargador, 15)]
  const plan = solve(items, { mode: "boxes" })
  assertPhysical(plan)
  const chosen = recommended(plan)
  assert.equal(chosen.boxId, "ejemplo-30x30x15")
  assert.ok(chosen.usesExampleBox)
  assert.equal(chosen.packages[0].weightG, chosen.packages[0].weight.estimatedTotalG)
  assert.equal(chosen.packages[0].weight.boxG, 270)
  assert.equal(recommended(solve(items, { mode: "boxes", boxId: "ejemplo-50x40x40" })).boxId, "ejemplo-50x40x40")

  const weak: StockBox = { id: "debil", label: "Débil", inner: [40, 40, 40], outer: [41, 41, 41], tareG: 100, maxContentG: 3500, status: "confirmed", active: true }
  assert.equal(recommended(solve([qty(REAL.balanza, 3)], { mode: "boxes" }, { boxes: [weak] })).packages.length, 3)

  const none = solve([qty(FIXTURE.voluminoso, 2)], { mode: "boxes" })
  assert.equal(recommended(none).kind, "optimized")
  assert.ok(none.warnings.some((warning) => warning.code === "NO_BOX_FITS"))
  assertPhysical(solve(items, { mode: "boxes" }, { boxes: [] }))
})

test("edición manual: se valida contra el acomodo real", () => {
  const items = [REAL.balanza, REAL.botella, REAL.auricular]
  const ok = solve(items, { manual: { lengthCm: 60, widthCm: 40, heightCm: 20, weightG: 2600 } })
  assertPhysical(ok)
  assert.equal(recommended(ok).id, "manual")
  assert.equal(recommended(ok).packages[0].weightG, 2600)
  // Mismo volumen que sobra, pero la balanza de 28 × 28 no entra en 27 de ancho.
  const cases = [
    [{ lengthCm: 60, widthCm: 20, heightCm: 20, weightG: null }, "MANUAL_DOES_NOT_FIT"],
    [{ lengthCm: 40, widthCm: null, heightCm: 20, weightG: null }, "MANUAL_INCOMPLETE"],
    [{ lengthCm: null, widthCm: null, heightCm: null, weightG: 1000 }, "MANUAL_WEIGHT_TOO_LOW"],
    [{ lengthCm: 190, widthCm: 60, heightCm: 60, weightG: null }, "MANUAL_EXCEEDS_LIMITS"],
  ] as const
  for (const [manual, code] of cases) {
    const plan = solve(items, { manual })
    assert.ok(plan.issues.some((issue) => issue.code === code), `${code}: ${JSON.stringify(plan.issues)}`)
    assert.notEqual(plan.recommendedId, "manual", "se conserva el cálculo automático")
  }
})

test("determinista: mismo pedido, mismo resultado, también por tramos en el servidor", async () => {
  const items = [qty(REAL.balanza, 2), qty(REAL.termo, 3), qty(REAL.compresor, 4), qty(REAL.auricular, 3)]
  const first = JSON.stringify(solve(items))
  assert.equal(JSON.stringify(solve(items)), first)
  assert.equal(JSON.stringify(await runCooperatively(planPacking(packingRequest(items)), undefined, 1)), first)
})

test("no bloquea: cede el control y se cancela", async () => {
  const items = Object.values(REAL).map((item) => qty(item, 9))
  let ticks = 0
  const timer = setInterval(() => { ticks += 1 }, 1)
  await runCooperatively(planPacking(packingRequest(items)))
  clearInterval(timer)
  assert.ok(ticks >= 3, `sólo ${ticks} turnos para otras tareas`)
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 5)
  await assert.rejects(runCooperatively(planPacking(packingRequest(items)), controller.signal))
})

test("carritos complejos: esfuerzo acotado y salida segura por encima del tope", () => {
  const plan = solve(Object.values(REAL).slice(0, 10).map((item) => qty(item, MAX_PACKING_UNITS / 10)))
  assertPhysical(plan)
  assert.ok(plan.stats.operations < 150_000_000, `${plan.stats.operations} operaciones`)
  const over = solve([qty(REAL.cargador, MAX_PACKING_UNITS + 1)])
  assert.equal(over.status, "too_complex")
  assert.equal(over.knownTotals.productsWeightG, 30_100)
  assert.equal(over.alternatives.length, 0)
})

test("el verificador detecta cada tipo de error físico", () => {
  const plan = solve([REAL.balanza, REAL.botella, REAL.auricular], { mode: "boxes" })
  const [pack] = recommended(plan).packages
  const config = defaultPackingConfig()
  assert.deepEqual(verifyPackage(pack, plan.items, config), [])
  const mutate = (change: (copy: typeof pack) => void) => { const copy = structuredClone(pack); change(copy); return verifyPackage(copy, plan.items, config).map((problem) => problem.message).join(" | ") }
  assert.match(mutate((copy) => { copy.placements[1].position = [...copy.placements[0].position] }), /superpone/)
  assert.match(mutate((copy) => { copy.placements[0].position[0] = 200 }), /fuera del paquete/)
  assert.match(mutate((copy) => { copy.placements[0].size[0] += 1 }), /medida alterada/)
  assert.match(mutate((copy) => { copy.placements[0].position[2] += 0.5 }), /sin apoyo|apoyo insuficiente|superpone/)
  assert.match(mutate((copy) => { copy.weightG += 1 }), /peso total/)
  assert.equal(verifyConservation([{ ...pack, placements: pack.placements.slice(1) }], plan.items).length > 0, true)
})

test("tara estimada y orden de alternativas", () => {
  assert.equal(estimateTareG([30, 30, 16], 500), 286)
  assert.equal(estimateTareG([30, 30, 16], 0), 0)
  const { alternatives } = solve([qty(REAL.cargador, 15)])
  assert.ok(compareAlternatives(alternatives[0], alternatives.at(-1)!) < 0)
  assert.equal(runSync(planPacking(packingRequest([]))).status, "empty")
  assert.equal(LIMITS.maxWeightG, 50_000)
})
