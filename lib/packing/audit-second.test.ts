import assert from "node:assert/strict"
import test from "node:test"

import { assertPhysical } from "./assert-physical.test-support.ts"
import { calibrate } from "./calibration.ts"
import { defaultPackingConfig, MAX_MEASUREMENTS, parsePackingConfig, trimHistory } from "./config.ts"
import { FIXTURE, measurementOf, qty, REAL, solve } from "./fixtures.test-support.ts"
import { buildAssemblyDocument, separatorCuboids } from "./print.ts"
import type { Dims, PackedPackage, PackingConfig, PackingItemInput, PackingParams, PackingPlan, Separator } from "./types.ts"
import { verifyPackage } from "./verify.ts"

// Segunda auditoría independiente: N1 separadores, N2 mediciones, N3 volumen.

const CONFIG = defaultPackingConfig()
const chosen = (plan: PackingPlan) => {
  const alternative = plan.alternatives.find((item) => item.id === plan.recommendedId)
  assert.ok(alternative, JSON.stringify(plan.issues))
  return alternative
}
const packOf = (items: PackingItemInput[], overrides = {}, config: Partial<PackingConfig> = {}) => chosen(solve(items, { mode: "auto", ...overrides }, config)).packages[0]
const params = (change: Partial<PackingParams>) => ({ params: { ...CONFIG.params, ...change } })
const problems = (pack: PackedPackage, plan: PackingPlan) => verifyPackage(pack, plan.items, CONFIG).map((problem) => problem.message).join("\n")

// --- N1 ---------------------------------------------------------------------

/** Dos pesas apiladas: perfil reforzado, con plancha entre una y otra. */
const stacked = () => {
  const plan = solve([qty(FIXTURE.pesado, 2, { maxTopLoadG: 40_000 })], { manual: { lengthCm: 32, widthCm: 28, heightCm: 56, weightG: null } })
  assertPhysical(plan)
  const [pack] = chosen(plan).packages
  assert.equal(pack.separators.length, 1, JSON.stringify(plan.issues))
  return { plan, pack }
}

test("N1 balanza + 8 cargadores: ningún separador atraviesa productos y el armado original se rechaza", () => {
  const plan = solve([REAL.balanza, qty(REAL.cargador, 8)], { mode: "auto" })
  assertPhysical(plan)
  const [pack] = chosen(plan).packages
  // La plancha completa de la auditoría: a media altura de la balanza, de lado a lado.
  const { padding, inner } = pack
  const sheet: Separator = {
    id: 1, position: [padding.sideCm, padding.sideCm, 5.5], size: [inner[0] - 2 * padding.sideCm, inner[1] - 2 * padding.sideCm, 0.3], material: "cartón", weightG: 69, under: 2, supports: [1], supportedPct: 100, loadG: 0,
  }
  const text = problems({ ...pack, separators: [sheet] }, plan)
  assert.match(text, /separador 1 atraviesa a BALANZA/)
  assert.match(text, /separador 1 atraviesa a CARGADOR/)
  assert.match(text, /no sostiene a ninguna unidad/)
  assert.match(text, /peso de los separadores no coincide/)
})

test("N1 el separador es un cuerpo real: espesor reservado, apoyo, peso, vista, guía e impresión con la misma geometría", () => {
  const { plan, pack } = stacked()
  const [separator] = pack.separators
  const [below, above] = pack.placements
  const top = (item: { position: Dims; size: Dims }) => Math.round((item.position[2] + item.size[2]) * 100) / 100
  assert.equal(separator.position[2], top(below), "apoya sobre la unidad de abajo")
  assert.equal(above.position[2], top(separator), "la de arriba empieza donde termina la plancha")
  assert.equal(separator.size[2], CONFIG.params.separatorMm / 10)
  assert.deepEqual([separator.under, separator.supports, separator.supportedPct], [above.step, [below.step], 100])
  assert.equal(separator.weightG, Math.ceil((separator.size[0] * separator.size[1] * CONFIG.params.cardboardGsm) / 10_000))
  assert.equal(pack.weight.separatorsG, separator.weightG)
  assert.equal(below.loadG, 18_000 + separator.weightG, "el de abajo carga también la plancha")
  assert.deepEqual(separatorCuboids(pack).map((item) => [item.min, item.max.map((value) => Math.round(value * 100) / 100)]), [[separator.position, separator.position.map((value, axis) => Math.round((value + separator.size[axis]) * 100) / 100)]])
  assert.equal(separatorCuboids(pack, 1).length, 0, "aparece recién con la unidad que sostiene")
  const guide = pack.assembly.filter((step) => step.separator)
  assert.equal(guide.length, 1)
  assert.match(guide[0].separator!, /una plancha de cartón de .* × .* cm \(3 mm de espesor\)/)
  assert.match(guide[0].text, /sobre “FIXTURE pesa rusa”/)
  assert.match(buildAssemblyDocument(plan, chosen(plan), "hoy"), /Separadores: 1 de /)
})

test("N1 el verificador detecta separadores sin espesor, sin apoyo, faltantes, superpuestos, contra la caja o con otro peso", () => {
  const { plan, pack } = stacked()
  assert.equal(problems(pack, plan), "")
  const mutate = (change: (copy: PackedPackage) => void) => { const copy = structuredClone(pack); change(copy); return problems(copy, plan) }
  assert.match(mutate((copy) => { copy.separators[0].size[2] = 0 }), /sin medidas/)
  assert.match(mutate((copy) => { copy.separators[0].size[2] = 0.1 }), /espesor no es el del material/)
  assert.match(mutate((copy) => { copy.separators = [] }), /sin apoyo/)
  assert.match(mutate((copy) => { copy.separators[0].position[2] += 1 }), /atraviesa|sin apoyo/)
  assert.match(mutate((copy) => { copy.separators.push({ ...copy.separators[0], id: 2 }) }), /atraviesa a separador 2/)
  assert.match(mutate((copy) => { copy.separators[0].position[0] = 0 }), /toca la caja/)
  assert.match(mutate((copy) => { copy.separators[0].weightG = 1 }), /peso incorrecto/)
  // Sin plancha y pegados: cierra geométricamente, pero falta el separador que pide el perfil.
  const glued = mutate((copy) => { copy.placements[1].position[2] = copy.separators[0].position[2]; copy.separators = [] })
  assert.match(glued, /falta el separador/)
})

test("N1 aleatorio con separadores: 120 pedidos frágiles y pesados apilables", () => {
  let seed = 77
  const random = () => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed / 2_147_483_648 }
  const between = (min: number, max: number) => min + Math.floor(random() * (max - min + 1))
  let panels = 0
  for (let run = 0; run < 120; run += 1) {
    const items = Array.from({ length: between(1, 3) }, (_, index) => qty({ ...REAL.cargador, productId: 200 + index, name: `Sep ${index}`, weightG: between(200, 3000), lengthCm: between(60, 300) / 10, widthCm: between(60, 250) / 10, heightCm: between(40, 150) / 10 }, between(1, 5), {
      profile: random() < 0.7 ? (["fragile", "reinforced"] as const)[between(0, 1)] : null, maxTopLoadG: between(2000, 20_000), maxStackLevels: 5, individualPackaging: random() < 0.5 ? "factory_box" : null,
    }))
    const plan = solve(items, { mode: random() < 0.5 ? "auto" : "boxes" }, params({ separatorMm: between(1, 6) }))
    if (plan.issues[0]?.code === "IMPOSSIBLE_DATA") continue
    assertPhysical(plan)
    panels += plan.alternatives.reduce((sum, item) => sum + item.packages.reduce((count, pack) => count + pack.separators.length, 0), 0)
  }
  assert.ok(panels > 100, `sólo ${panels} separadores ejercitados`)
})

// --- N2 ---------------------------------------------------------------------

const PAIR = [REAL.balanza, REAL.encendedor]

test("N2 caso reproducido: cambian medidas y peso del cargador y los 150 g dejan de usarse", () => {
  const before = packOf([REAL.cargador])
  const measurements = [measurementOf(before, 150)]
  assert.equal(packOf([REAL.cargador], {}, { measurements }).weightG, 150)
  const plan = solve([{ ...REAL.cargador, lengthCm: 20, widthCm: 12, heightCm: 5, weightG: 120 }], {}, { measurements })
  assertPhysical(plan)
  const [pack] = chosen(plan).packages
  assert.deepEqual([pack.weightG, pack.weight.measured], [120, null], "vuelve al peso calculado")
  const warning = plan.warnings.find((item) => item.code === "MEASUREMENT_OBSOLETE")
  assert.match(warning?.message ?? "", /150 g .* ya no se usa: cambió las medidas, el peso o el envase de los productos/)
})

test("N2 cualquier cambio físico invalida; los cambios comerciales y el orden del pedido no", () => {
  const box = { id: "real-1", label: "Caja real", inner: [45, 40, 15] as Dims, outer: [45.6, 40.6, 16.2] as Dims, tareG: 400, maxContentG: null, status: "confirmed" as const, active: true }
  const base = packOf(PAIR)
  const measurements = [measurementOf(base, base.weightG + 40)]
  const source = (items: PackingItemInput[], overrides = {}, config: Partial<PackingConfig> = {}) => packOf(items, overrides, { measurements, ...config }).packagingWeightSource
  assert.equal(source(PAIR), "measured")

  const changes: Array<[string, string]> = [
    ["peso de catálogo", source([{ ...REAL.balanza, weightG: 910 }, REAL.encendedor])],
    ["medida de catálogo", source([{ ...REAL.balanza, heightCm: 4.1 }, REAL.encendedor])],
    ["cantidad", source([REAL.balanza, qty(REAL.encendedor, 2)])],
    ["variante", source([{ ...REAL.balanza, variantId: 7 }, REAL.encendedor])],
    ["corrección manual", source(PAIR, {}, { corrections: [{ productId: REAL.balanza.productId, variantId: null, weightG: 950, lengthCm: null, widthCm: null, heightCm: null }] })],
    ["envase de fábrica", source([qty(REAL.balanza, 1, { individualPackaging: "inner_protection" }), REAL.encendedor])],
    ["orientación", source([REAL.balanza, qty(REAL.encendedor, 1, { verticalAxes: ["height"] })])],
    ["protección extra", source(PAIR, { extraProtectionCm: 0.5 })],
    ["perfil", source(PAIR, {}, { profiles: CONFIG.profiles.map((profile) => (profile.id === "fragile" ? { ...profile, sideCm: 2.5 } : profile)) })],
    ["caja", source(PAIR, {}, { boxes: [box] })],
    ...(["cardboardGsm", "cushionDensityGL", "fillerDensityGL", "tapeGPerM", "tapePasses", "closureCm", "wallMm", "flapLayers"] as const).map((field): [string, string] => [field, source(PAIR, {}, params({ [field]: CONFIG.params[field] + 1 }))]),
  ]
  assert.deepEqual(changes.filter(([, value]) => value === "measured"), [])

  assert.equal(source([{ ...REAL.balanza, name: "BALANZA PERSONAL BLUETOOTH NUEVA", imageUrl: "https://x/y.png", categoryId: 99 }, REAL.encendedor]), "measured", "nombre, imagen y categoría no son físicos")
  assert.equal(source([REAL.encendedor, REAL.balanza]), "measured", "el orden del pedido no cambia el armado")
  assert.equal(source(PAIR, {}, params({ separatorMm: 5 })), "measured", "sin separadores, su espesor no interviene")

  // Con una caja real, el cartón estimado no interviene; su tara y sus medidas sí.
  const inBox = packOf(PAIR, {}, { boxes: [box] })
  const boxed = [measurementOf(inBox, inBox.weightG + 20)]
  const inReal = (config: Partial<PackingConfig>) => packOf(PAIR, {}, { boxes: [box], measurements: boxed, ...config }).packagingWeightSource
  assert.equal(inReal({}), "measured")
  assert.equal(inReal(params({ cardboardGsm: 900 })), "measured")
  assert.equal(inReal(params({ tapeGPerM: 40 })), "estimated")
  assert.equal(inReal({ boxes: [{ ...box, tareG: 410 }] }), "estimated")
  assert.equal(inReal({ boxes: [{ ...box, label: "Otro nombre" }] }), "measured")
  // Un producto en su propio embalaje no usa materiales: la cinta no lo invalida.
  const alone = [measurementOf(packOf([REAL.cargador]), 150)]
  assert.equal(packOf([REAL.cargador], {}, { measurements: alone, ...params({ tapeGPerM: 40 }) }).weightG, 150)
})

test("N2 una distribución distinta con los mismos productos y la misma caja no reutiliza el peso", () => {
  const base = packOf(PAIR)
  const other = measurementOf({ ...base, signature: base.signature.replace(/\.[^.]+$/, ".000000000000000000000000") }, base.weightG + 40)
  const plan = solve(PAIR, { mode: "auto" }, { measurements: [other] })
  assert.equal(chosen(plan).packages[0].weight.measured, null)
  assert.match(plan.warnings.find((item) => item.code === "MEASUREMENT_OBSOLETE")?.message ?? "", /la distribución de los productos/)
})

test("N2 si el dato vuelve a ser el original, la medición se recupera; entre varias vale la más reciente; una anulada, no", () => {
  const base = packOf(PAIR)
  const measurements = [measurementOf(base, base.weightG + 40), measurementOf(base, base.weightG + 60, { recordedAt: "2026-12-23T12:00:00.000Z" }), measurementOf(base, base.weightG + 90, { recordedAt: "2026-12-24T12:00:00.000Z", active: false })]
  assert.equal(packOf([{ ...REAL.balanza, weightG: 950 }, REAL.encendedor], {}, { measurements }).packagingWeightSource, "estimated")
  assert.equal(packOf(PAIR, {}, { measurements }).weightG, base.weightG + 60)
})

test("N2 las mediciones del formato anterior y las importadas quedan como historial y no se aplican", () => {
  const base = packOf(PAIR)
  const legacy = { signature: "1:-x1+24:-x1|38.1x37.6x11.7", label: "vieja", weightG: 1700, recordedAt: "2026-12-20T00:00:00.000Z", recordedBy: "a" }
  const { measurements } = parsePackingConfig({ ...CONFIG, measurements: [legacy] })
  assert.deepEqual([measurements[0].origin, measurements[0].composition, measurements[0].weightG], ["imported", base.composition, 1700])
  for (const list of [measurements, [measurementOf(base, base.weightG + 40, { origin: "imported" })]]) {
    const plan = solve(PAIR, { mode: "auto" }, { measurements: list })
    assert.equal(chosen(plan).packages[0].packagingWeightSource, "estimated")
    assert.ok(plan.warnings.some((item) => item.code === "MEASUREMENT_OBSOLETE"))
  }
})

test("N2 medidas exteriores reales: se declaran las medidas, y se descartan si no pueden contener los productos", () => {
  const base = packOf(PAIR)
  const measure = (outer: Dims) => solve(PAIR, { mode: "auto" }, { measurements: [measurementOf(base, base.weightG + 10, { outer })] })
  const plan = measure([37.4, 36.2, 10.3])
  assertPhysicalMeasured(plan)
  assert.deepEqual(chosen(plan).packages[0].declared.dims, [38, 37, 11])
  assert.equal(chosen(measure([20, 20, 5])).packages[0].weight.measured, null)
})
function assertPhysicalMeasured(plan: PackingPlan) {
  assert.ok(!plan.warnings.some((warning) => warning.code === "ALTERNATIVE_REJECTED"))
  assert.ok(chosen(plan).packages[0].weight.measured)
}

test("N2 con el historial lleno salen primero las que ya no se aplican", () => {
  const base = packOf(PAIR)
  const list = Array.from({ length: MAX_MEASUREMENTS + 1 }, (_, index) => measurementOf(base, 1500, { id: `h-${index}`, active: index !== 200 }))
  assert.deepEqual(list.filter((item) => !trimHistory(list).includes(item)).map((item) => item.id), ["h-200"])
  assert.equal(parsePackingConfig({ ...CONFIG, measurements: trimHistory(list) }).measurements.length, MAX_MEASUREMENTS)
})

// --- N3 ---------------------------------------------------------------------

const HISTORIC: Array<[string, PackingItemInput[], number]> = [
  ["balanza + encendedor", PAIR, 17_784],
  ["balanza + botella + auricular", [REAL.balanza, REAL.botella, REAL.auricular], 29_400],
  ["balanza + termo + dos compresores", [REAL.balanza, REAL.termo, qty(REAL.compresor, 2)], 37_152],
  ["15 cargadores", [qty(REAL.cargador, 15)], 10_545],
]
for (const [name, items, previous] of HISTORIC) {
  test(`N3 ${name}: menos volumen que en la segunda auditoría, sin perder la distancia que pide cada perfil`, () => {
    const plan = solve(items, { mode: "auto" })
    assertPhysical(plan)
    const [pack] = chosen(plan).packages
    assert.ok(pack.declared.volumeCm3 < previous, `${pack.declared.volumeCm3} contra ${previous}`)
    for (const item of pack.placements) {
      const { profile } = plan.items[item.itemIndex].rule.values
      const required = CONFIG.profiles.find((entry) => entry.id === profile)!
      // Del producto a la pared, medido sobre las posiciones: la protección se cuenta una vez, pero completa.
      const distance = [0, 1].flatMap((axis) => [item.position[axis] + item.protectionCm, pack.inner[axis] - item.position[axis] - item.size[axis] + item.protectionCm])
      assert.ok(Math.min(...distance) >= required.sideCm - 1e-6, `${plan.items[item.itemIndex].name}: ${Math.min(...distance)}`)
      assert.ok(item.position[2] + item.protectionCm >= required.bottomCm - 1e-6)
      assert.ok(pack.inner[2] - item.position[2] - item.size[2] + item.protectionCm >= required.topCm - 1e-6)
    }
  })
}

test("N3 protección de fábrica: descuenta sólo lo confirmado, nunca duplica y nunca confirma resistencia", () => {
  const items = [REAL.balanza, REAL.botella, REAL.auricular]
  const volume = (packaging: Parameters<typeof qty>[2]) => packOf(items.map((item) => qty(item, 1, packaging))).declared.volumeCm3
  const unknown = volume(null)
  assert.equal(volume({ individualPackaging: "bag" }), unknown, "una bolsa no amortigua")
  assert.equal(volume({ individualPackaging: "blister" }), unknown)
  assert.ok(volume({ individualPackaging: "factory_box" }) < unknown)
  assert.ok(volume({ individualPackaging: "inner_protection" }) < volume({ individualPackaging: "factory_box" }))
  const plan = solve([qty(REAL.balanza, 1, { individualPackaging: "ready" }), qty(REAL.termo, 1, { individualPackaging: "factory_box" })], { mode: "auto" })
  assertPhysical(plan)
  assert.deepEqual(plan.items.map((item) => item.rule.values.maxTopLoadG), [0, 0], "la caja de fábrica no autoriza a apoyar peso")
  assert.equal(plan.items[0].rule.values.protectionCm, 0)
  assert.equal(chosen(plan).packages[0].padding.sideCm, 0.5, "la caja conserva la protección mínima")
})

test("N3 embalaje desconocido: criterio conservador, sugerencia sin aplicar y aviso de posible exceso", () => {
  const plan = solve([REAL.balanza, REAL.encendedor], { mode: "auto" })
  const [balanza] = plan.items
  assert.deepEqual([balanza.rule.values.individualPackaging, balanza.rule.values.factoryProtectionCm, balanza.rule.values.protectionCm], [null, 0, 1])
  assert.deepEqual(balanza.suggestions.filter((item) => item.field === "individualPackaging").map((item) => [item.value, item.applied]), [["factory_box", false]])
  assert.match(chosen(plan).packages[0].excessNotes.join(), /Puede sobrar protección en “BALANZA/)
  assert.equal(chosen(plan).assessment.level, "estimated")
  assert.deepEqual(packOf([qty(REAL.balanza, 1, { individualPackaging: "factory_box" }), REAL.encendedor]).excessNotes, [])
})

test("N3 la protección extra pedida a mano se suma, no se descuenta de la caja", () => {
  const extra = packOf(PAIR, { extraProtectionCm: 1 })
  assert.equal(extra.padding.sideCm, packOf(PAIR).padding.sideCm)
  assert.ok(extra.volumeCm3 > packOf(PAIR).volumeCm3)
})

test("N3 entre alternativas con el mismo respaldo se recomienda la de menor volumen declarado", () => {
  for (const [, items] of HISTORIC) {
    const plan = solve(items)
    const best = chosen(plan)
    for (const other of plan.alternatives) if (other.kind === "optimized" && other.assessment.level === best.assessment.level && other.packages.length === best.packages.length) assert.ok(best.packages[0].declared.volumeCm3 <= other.packages[0].declared.volumeCm3)
  }
})

// --- Calibración --------------------------------------------------------------

test("calibración: sugiere sólo con observaciones suficientes y coherentes, no toca seguridad y aplicarla dos veces no acumula", () => {
  const { cardboardGsm, cushionDensityGL, fillerDensityGL, tapeGPerM, closureCm } = CONFIG.params
  const observe = (index: number, ratio: number, signature = `p3:${index}`) => ({
    ...measurementOf(packOf(PAIR), 1000 + Math.round(400 * ratio)), id: `obs-${index}`, signature, outer: [37, 36, 11] as Dims,
    estimate: { container: "estimated_box" as const, outer: [36, 35.5, 10] as Dims, weight: { productsG: 1000, boxG: 300, protectionG: 60, separatorsG: 0, fillerG: 30, tapeG: 10 }, materials: { cardboardGsm, cushionDensityGL, fillerDensityGL, tapeGPerM, closureCm } },
  })
  const report = (measurements: PackingConfig["measurements"], change: Partial<PackingParams> = {}) => calibrate({ ...CONFIG, measurements, ...params(change) })
  assert.deepEqual(report([observe(1, 1.5)]).suggestions, [], "una sola medición no alcanza")
  assert.deepEqual(report([1, 2, 3, 4, 5].map((index) => observe(index, 1.5, "p3:igual"))).suggestions, [], "el mismo armado repetido tampoco")
  const good = [1.18, 1.2, 1.2, 1.21, 1.22].map((ratio, index) => observe(index, ratio))
  const { suggestions, outerDeltaCm, packagingRatio } = report(good)
  assert.equal(packagingRatio, 1.2)
  assert.deepEqual(outerDeltaCm, [1, 0.5, 1])
  assert.deepEqual(suggestions.map((item) => [item.field, item.suggested]), [["cardboardGsm", 600], ["cushionDensityGL", 30], ["fillerDensityGL", 18], ["tapeGPerM", 6], ["closureCm", 1.5]])
  assert.deepEqual(report(good, Object.fromEntries(suggestions.map((item) => [item.field, item.suggested]))).suggestions, [])
  const mixed = report([0.4, 0.7, 1.2, 2, 3].map((ratio, index) => observe(index, ratio)))
  assert.ok(mixed.inconsistent)
  assert.ok(!mixed.suggestions.some((item) => item.field !== "closureCm"))
  assert.equal(report(good.map((item) => ({ ...item, origin: "imported" as const }))).observations, 0)
  assert.equal(report(good.map((item) => ({ ...item, active: false }))).observations, 0)
})

test("rendimiento: balanza + 8 cargadores y 11 productos distintos, con esfuerzo acotado", () => {
  assert.ok(solve([REAL.balanza, qty(REAL.cargador, 8)], { mode: "auto" }).stats.operations < 5_000_000)
  assert.ok(solve(Object.values(REAL).map((item) => qty(item, 1)), { mode: "auto" }).stats.operations < 15_000_000)
})
