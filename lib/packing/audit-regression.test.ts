import assert from "node:assert/strict"
import test from "node:test"

import { assertPhysical } from "./assert-physical.test-support.ts"
import { defaultPackingConfig } from "./config.ts"
import { FIXTURE, measurementOf, qty, REAL, solve } from "./fixtures.test-support.ts"
import { toMiCorreoPackage, toPhysicalShipment } from "./shipment.ts"
import type { Dims, PackedPackage, PackingItemInput, PackingPlan, Placement, ProductAxis } from "./types.ts"
import { verifyPackage } from "./verify.ts"

// Regresión de la auditoría independiente: cada caso reproduce el armado
// defectuoso original y exige que hoy se detecte y se resuelva de otra forma.

const CONFIG = defaultPackingConfig()
const chosen = (plan: PackingPlan) => {
  const alternative = plan.alternatives.find((item) => item.id === plan.recommendedId)
  assert.ok(alternative, JSON.stringify(plan.issues))
  return alternative
}
const below = (pack: PackedPackage, item: Placement) => pack.placements.filter((other) => Math.abs(other.position[2] + other.size[2] - item.position[2]) < 1e-6 &&
  [0, 1].every((axis) => other.position[axis] < item.position[axis] + item.size[axis] && item.position[axis] < other.position[axis] + other.size[axis]))

type Original = { inner: Dims; outer: Dims; placements: Array<[number, Dims, Dims, [ProductAxis, ProductAxis, ProductAxis]]> }
const CASES: Array<{ name: string; items: PackingItemInput[]; original: Original; detects: RegExp[] }> = [
  {
    name: "balanza + botella + auricular", items: [REAL.balanza, REAL.botella, REAL.auricular],
    original: { inner: [28, 13, 28], outer: [28.6, 13.6, 28.6], placements: [[0, [0, 0, 0], [28, 4, 28], ["length", "height", "width"]], [1, [0, 4, 0], [25, 8, 8], ["length", "width", "height"]], [2, [0, 4, 8], [21, 9, 19], ["length", "height", "width"]]] },
    detects: [/BALANZA.*orientación/i, /BOTELLA.*(carga|encima)/i],
  },
  {
    name: "balanza + termo + dos compresores", items: [REAL.balanza, REAL.termo, qty(REAL.compresor, 2)],
    original: { inner: [38, 15, 28], outer: [38.6, 15.6, 28.6], placements: [[0, [0, 0, 0], [28, 4, 28], ["length", "height", "width"]], [1, [0, 4, 0], [38, 11, 11], ["length", "width", "height"]], [2, [0, 4, 11], [19, 10, 8], ["length", "width", "height"]], [2, [19, 4, 11], [19, 10, 8], ["length", "width", "height"]]] },
    detects: [/BALANZA.*orientación/i, /TERMO.*(carga|encima)/i],
  },
]

for (const { name, items, original, detects } of CASES) {
  test(`P1-02 ${name}: el armado original se rechaza y el nuevo respeta fragilidad y apoyos`, () => {
    const plan = solve(items, { mode: "auto" })
    assertPhysical(plan)
    const [pack] = chosen(plan).packages
    const faulty: PackedPackage = {
      ...pack, inner: original.inner, outer: original.outer,
      placements: original.placements.map(([itemIndex, position, size, axes], index) => ({ ...pack.placements[index], itemIndex, position, size, axes, protectionCm: 0, step: index + 1 })),
    }
    const physics = verifyPackage(faulty, plan.items, CONFIG).map((problem) => problem.message).join("\n")
    for (const pattern of detects) assert.match(physics, pattern)

    for (const alternative of plan.alternatives) for (const packed of alternative.packages) for (const item of packed.placements) {
      const product = plan.items[item.itemIndex].name
      if (/BALANZA/.test(product)) { assert.equal(item.axes[2], "height", "la balanza va acostada"); assert.equal(item.loadG, 0); assert.ok(item.protectionCm > 0) }
      assert.ok(below(packed, item).every((support) => !/BOTELLA|TERMO|BALANZA/.test(plan.items[support.itemIndex].name)), `${product} apoyado sobre un producto que no puede sostenerlo`)
    }
    assert.equal(chosen(plan).assessment.level, "estimated", "sin reglas confirmadas nunca se presenta como confirmado")
  })
}

test("P1-02 embalaje individual y forma se evalúan por separado: un termo en caja rígida sólo sostiene si además se confirma cuánto soporta", () => {
  const loadOn = (rule: object | null) => {
    const plan = solve([qty(REAL.termo, 1, rule), REAL.compresor])
    assertPhysical(plan)
    return plan.items[0].rule.values.maxTopLoadG
  }
  assert.equal(loadOn(null), 0)
  assert.equal(loadOn({ individualPackaging: "rigid_box" }), 0)
  assert.equal(loadOn({ maxTopLoadG: 5000 }), 0)
  assert.equal(loadOn({ individualPackaging: "rigid_box", maxTopLoadG: 5000 }), 5000)
})

test("P1-02 cargas acumuladas y apoyos parciales: una torre respeta el límite del de abajo", () => {
  const plan = solve([qty(REAL.cargador, 30, { maxTopLoadG: 150 })])
  assertPhysical(plan)
  for (const alternative of plan.alternatives) for (const pack of alternative.packages) for (const item of pack.placements) assert.ok(item.loadG <= 151)
})

test("P1-02 incompatibles: viajan en bultos distintos", () => {
  const plan = solve([qty(REAL.balanza, 1, { incompatibleWith: [32] }), REAL.botella, REAL.auricular])
  assertPhysical(plan)
  for (const alternative of plan.alternatives) for (const pack of alternative.packages) assert.ok(!(pack.placements.some((item) => item.itemIndex === 0) && pack.placements.some((item) => item.itemIndex === 1)))
})

test("P1-02 una regla de categoría que nombra a un producto de esa categoría no lo separa de sí mismo", () => {
  const plan = solve([qty(REAL.balanza, 2, { incompatibleWith: [REAL.balanza.productId] })])
  assertPhysical(plan)
  assert.equal(chosen(plan).packages.length, 1)
})

test("P1-02 restricciones imposibles de cumplir juntas: se separa en bultos en vez de incumplirlas", () => {
  const plan = solve([qty(FIXTURE.voluminoso, 3, { maxTopLoadG: 0, bottomOnly: true })])
  assertPhysical(plan)
  assert.ok(chosen(plan).packages.length > 1)
})

test("P1-02 sólo entra incumpliendo reglas: se muestra como geométrico, nunca recomendado", () => {
  const plan = solve([REAL.balanza, REAL.termo, qty(REAL.compresor, 2)], { manual: { lengthCm: 38.6, widthCm: 15.6, heightCm: 29.2, weightG: null } })
  assert.ok(plan.issues.some((issue) => issue.code === "MANUAL_ONLY_GEOMETRIC"), JSON.stringify(plan.issues))
  const geometric = plan.alternatives.find((item) => item.kind === "geometric")!
  assert.equal(geometric.assessment.level, "geometric")
  assert.notEqual(plan.recommendedId, geometric.id)
})

test("P1-03 balanza + encendedor: el peso manual no puede borrar el embalaje", () => {
  const items = [REAL.balanza, REAL.encendedor]
  const manual = (weightG: number) => solve(items, { manual: { lengthCm: null, widthCm: null, heightCm: null, weightG } })
  assert.ok(manual(999).issues.some((issue) => issue.code === "MANUAL_WEIGHT_TOO_LOW"))
  const original = manual(1000)
  assert.ok(original.issues.some((issue) => issue.code === "MANUAL_WEIGHT_WITHOUT_PACKAGING"))
  assert.notEqual(original.recommendedId, "manual")
  const [automatic] = chosen(original).packages
  assert.ok(automatic.weight.boxG > 0 && automatic.packagingWeightG > 0)

  const accepted = manual(1700)
  assertPhysical(accepted)
  const [pack] = chosen(accepted).packages
  assert.deepEqual([pack.packagingWeightSource, pack.weightG, pack.weight.measured], ["manual", 1700, null])
  assert.equal(pack.weight.estimatedTotalG, automatic.weight.estimatedTotalG, "el desglose estimado se conserva")
})

test("P1-03 medición real: se reutiliza por armado, se distingue de la estimación y señala diferencias", () => {
  const items = [REAL.balanza, REAL.encendedor]
  const [base] = chosen(solve(items)).packages
  const measure = (weightG: number) => solve(items, {}, { measurements: [measurementOf(base, weightG)] })
  const plan = measure(base.weightG + 40)
  assertPhysical(plan)
  const [pack] = chosen(plan).packages
  assert.deepEqual([pack.packagingWeightSource, pack.weightG, pack.weight.measured?.recordedBy], ["measured", base.weightG + 40, "admin"])
  assert.equal(chosen(measure(1000)).packages[0].packagingWeightSource, "estimated", "una medición igual al contenido no es creíble")
  assert.equal(measure(base.weightG * 2).alternatives.find((item) => item.packages[0].weight.measured)?.assessment.level, "review")
})

test("P1-03 listo para despacho: una unidad no suma embalaje, y sí lo suma si se confirma otro perfil", () => {
  assert.equal(chosen(solve([REAL.balanza])).packages[0].packagingWeightG, 0)
  const boxed = solve([qty(REAL.balanza, 1, { profile: "reinforced" })])
  assertPhysical(boxed)
  assert.equal(chosen(boxed).packages[0].padding.profile, "reinforced")
  assert.ok(chosen(boxed).packages[0].packagingWeightG > 0)
})

test("P1-04 medidas declarables: MiCorreo, límites y paquete usan los mismos enteros, con un solo redondeo", () => {
  for (const items of [[REAL.balanza, REAL.encendedor], [qty(REAL.cargador, 15)], [REAL.encendedor], [qty(FIXTURE.pesado, 8)]]) {
    const plan = solve(items)
    for (const alternative of plan.alternatives) {
      const shipment = toPhysicalShipment(alternative)
      for (const [index, pack] of alternative.packages.entries()) {
        assert.deepEqual(shipment.parcels[index].declared, pack.declared)
        assert.equal(pack.declared.volumeCm3, pack.declared.dims.reduce((product, side) => product * side, 1))
        assert.ok(pack.declared.dims.every(Number.isInteger) && pack.declared.volumeCm3 >= pack.volumeCm3)
      }
      const target = toMiCorreoPackage(shipment)
      if (target.ok) assert.deepEqual([target.dimensions.lengthCm, target.dimensions.widthCm, target.dimensions.heightCm, target.dimensions.weightGrams], [...alternative.packages[0].declared.dims, alternative.packages[0].declared.weightG])
    }
  }
  // 199,2 cm físicos se declaran como 200: el límite se mira después de redondear.
  const limits = { maxWeightG: 50_000, maxSideCm: 199.5, maxSidesSumCm: 300, source: "prueba" }
  assert.equal(solve([{ ...REAL.cargador, lengthCm: 199.2 }], { limits }).status, "impossible")
})

test("P2-05 holgura, cartón, protección y cierre: el exterior alcanza para todo lo declarado en el perfil", () => {
  const plan = solve([REAL.balanza, REAL.encendedor])
  const [pack] = chosen(plan).packages
  const { params } = CONFIG
  assert.equal(pack.padding.profile, "fragile", "el más delicado define la caja")
  const top = Math.max(...pack.placements.map((item) => item.position[2] + item.size[2]))
  assert.ok(pack.inner[2] - top >= pack.padding.topCm + params.closureCm - 1e-6)
  assert.ok(pack.outer[2] - pack.inner[2] >= (2 * params.wallMm * params.flapLayers) / 10 - 1e-6)
  assert.ok(pack.outer[0] - pack.inner[0] >= (2 * params.wallMm) / 10 - 1e-6)
  for (const field of ["boxG", "protectionG", "fillerG", "tapeG"] as const) assert.ok(pack.weight[field] > 0, field)
  assert.equal(chosen(solve([qty(REAL.cargador, 3)])).packages[0].padding.profile, "standard")
  assert.equal(chosen(solve([qty(FIXTURE.pesado, 2)])).packages[0].padding.profile, "reinforced")
})

test("datos incompletos junto a completos: cálculo parcial, marcado para revisión", () => {
  const plan = solve([REAL.balanza, REAL.encendedor, FIXTURE.sinPeso])
  assertPhysical(plan)
  assert.ok(plan.partial)
  assert.equal(chosen(plan).assessment.level, "review")
  assert.ok(plan.issues.some((issue) => issue.code === "MISSING_DATA"))
})

test("nivel confirmado: exige reglas, caja real y embalaje confirmados", () => {
  const rule = { fragile: false, individualPackaging: "rigid_box" as const, maxTopLoadG: 3000 }
  const box = { id: "real-1", label: "Caja real", inner: [40, 30, 20] as Dims, outer: [40.6, 30.6, 21.2] as Dims, tareG: 400, maxContentG: null, status: "confirmed" as const, active: true }
  const plan = solve([qty(REAL.cargador, 20, rule)], { mode: "auto" }, { boxes: [box] })
  assertPhysical(plan)
  assert.equal(chosen(plan).boxId, "real-1", "automático usa primero la caja confirmada")
  assert.equal(chosen(plan).assessment.level, "confirmed", chosen(plan).assessment.reasons.join(" "))
})
