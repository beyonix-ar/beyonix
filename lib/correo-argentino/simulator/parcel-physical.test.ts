import assert from "node:assert/strict"
import test from "node:test"

import { quoteCorreoSimulation } from "./engine.ts"
import { buildSimParcel, fitsInSomeOrientation } from "./parcel.ts"
import { item, quoteInput, testDocument, testTariff } from "./fixtures.test-support.ts"
import type { SimItemInput, SimManualOverrides } from "./types.ts"

// CA-01: las correcciones manuales nunca anulan las validaciones físicas.

const packaging = testDocument().packaging
const manual = (overrides: Partial<SimManualOverrides> = {}): SimManualOverrides => ({
  lengthCm: null, widthCm: null, heightCm: null, weightG: null, declaredValueCents: null, parcels: 1, ...overrides,
})
const heavy = [item({ weightG: 20_000, quantity: 3 })] // 60 kg en total: el estimador necesita 2 bultos de ≤ 50 kg
const code = (outcome: ReturnType<typeof buildSimParcel>) => (outcome.ok ? "OK" : outcome.issue.code)

test("múltiples bultos automáticos: no se cotiza", () => {
  assert.equal(code(buildSimParcel(heavy, null, packaging, "paqar_clasico")), "MULTIPLE_PARCELS_UNSUPPORTED")
})

test("múltiples bultos con peso manual: sigue bloqueado", () => {
  assert.equal(code(buildSimParcel(heavy, manual({ weightG: 1000 }), packaging, "paqar_clasico")), "MULTIPLE_PARCELS_UNSUPPORTED")
})

test("múltiples bultos con medidas manuales: sigue bloqueado", () => {
  assert.equal(code(buildSimParcel(heavy, manual({ lengthCm: 60, widthCm: 60, heightCm: 60 }), packaging, "paqar_clasico")), "MULTIPLE_PARCELS_UNSUPPORTED")
})

test("múltiples bultos con peso y medidas manuales: sigue bloqueado y el motor no devuelve importe", () => {
  const overrides = manual({ lengthCm: 60, widthCm: 60, heightCm: 60, weightG: 1000 })
  assert.equal(code(buildSimParcel(heavy, overrides, packaging, "paqar_clasico")), "MULTIPLE_PARCELS_UNSUPPORTED")
  const result = quoteCorreoSimulation(testTariff(), quoteInput({ items: heavy, simulationMode: "manual", overrides }))
  assert.equal(result.status, "unsupported")
  assert.equal(result.price, null)
  assert.match(result.errors[0].message, /no habilitan cotizarlos como un único bulto/)
})

test("producto individual fuera de límite: bloqueado aunque se carguen peso y medidas manuales chicas", () => {
  const overrides = manual({ lengthCm: 30, widthCm: 30, heightCm: 30, weightG: 1000 })
  assert.equal(code(buildSimParcel([item({ weightG: 60_000 })], overrides, packaging, "paqar_clasico")), "PRODUCT_EXCEEDS_MAX_WEIGHT")
  assert.equal(code(buildSimParcel([item({ lengthCm: 210, widthCm: 5, heightCm: 5 })], overrides, packaging, "paqar_clasico")), "PRODUCT_EXCEEDS_MAX_SIDE")
  assert.equal(code(buildSimParcel([item({ lengthCm: 150, widthCm: 100, heightCm: 60 })], overrides, packaging, "paqar_clasico")), "PRODUCT_EXCEEDS_SIDES_SUM")
})

test("orientaciones: un producto que entra rotado se acepta; uno que no entra en ninguna orientación se rechaza", () => {
  assert.equal(fitsInSomeOrientation([10, 50, 10], [20, 20, 55]), true)
  assert.equal(fitsInSomeOrientation([50, 10, 10], [20, 20, 20]), false)
  const rotated = buildSimParcel([item({ lengthCm: 10, widthCm: 50, heightCm: 10, weightG: 500 })], manual({ lengthCm: 20, widthCm: 20, heightCm: 55, weightG: 600 }), packaging, "paqar_clasico")
  assert.equal(code(rotated), "OK")
  const tooLong = buildSimParcel([item({ lengthCm: 50, widthCm: 10, heightCm: 10 })], manual({ lengthCm: 20, widthCm: 20, heightCm: 20, weightG: 600 }), packaging, "paqar_clasico")
  assert.equal(code(tooLong), "MANUAL_BOX_TOO_SMALL_FOR_PRODUCT")
})

test("caja manual con volumen insuficiente para las unidades", () => {
  // 4 unidades de 20×15×10 = 12.000 cm³; cada una entra en 21×16×11 (3.696 cm³) pero no todas juntas.
  const outcome = buildSimParcel([item({ quantity: 4 })], manual({ lengthCm: 21, widthCm: 16, heightCm: 11, weightG: 2500 }), packaging, "paqar_clasico")
  assert.equal(code(outcome), "MANUAL_BOX_VOLUME_INSUFFICIENT")
})

test("peso manual inferior al peso de los productos: rechazado", () => {
  const outcome = buildSimParcel([item({ weightG: 500, quantity: 2 })], manual({ weightG: 999 }), packaging, "paqar_clasico")
  assert.equal(code(outcome), "MANUAL_WEIGHT_BELOW_PRODUCTS")
  if (!outcome.ok) assert.match(outcome.issue.message, /1\.000 g/)
  assert.equal(code(buildSimParcel([item({ weightG: 500, quantity: 2 })], manual({ weightG: 1000 }), packaging, "paqar_clasico")), "OK")
})

test("peso manual muy superior al de los productos: se cotiza con advertencia", () => {
  const outcome = buildSimParcel([item({ weightG: 500 })], manual({ weightG: 900 }), packaging, "paqar_clasico")
  assert.ok(outcome.ok)
  assert.ok(outcome.warnings.some((warning) => warning.code === "MANUAL_WEIGHT_HIGH"))
})

test("paquete manual válido (caso MiCorreo): peso de productos, embalaje implícito y peso final diferenciados", () => {
  const items = [
    item({ productId: 1, name: "Auriculares", lengthCm: 21, widthCm: 19, heightCm: 9, weightG: 320 }),
    item({ productId: 2, name: "Botella", lengthCm: 25, widthCm: 8, heightCm: 8, weightG: 270 }),
    item({ productId: 3, name: "Balanza", lengthCm: 28, widthCm: 28, heightCm: 4, weightG: 1000 }),
  ]
  const outcome = buildSimParcel(items, manual({ lengthCm: 30, widthCm: 30, heightCm: 16, weightG: 1800 }), packaging, "paqar_clasico")
  assert.ok(outcome.ok)
  assert.equal(outcome.parcel.basis, "products")
  assert.equal(outcome.parcel.productsWeightG, 1590)
  assert.equal(outcome.parcel.packagingWeightG, 210)
  assert.equal(outcome.parcel.realWeightG, 1800)
  assert.equal(outcome.parcel.weightSource, "manual")
  assert.equal(outcome.parcel.source, "manual")
  assert.ok(outcome.warnings.some((warning) => warning.code === "PHYSICAL_FIT_NOT_GUARANTEED"))
})

test("paquete físico medido sin productos: modalidad diferenciada", () => {
  const outcome = buildSimParcel([], manual({ lengthCm: 30, widthCm: 30, heightCm: 16, weightG: 1800 }), packaging, "paqar_clasico")
  assert.ok(outcome.ok)
  assert.equal(outcome.parcel.basis, "physical_package")
  assert.equal(outcome.parcel.productsWeightG, 0)
  assert.ok(outcome.warnings.some((warning) => warning.code === "PHYSICAL_PACKAGE_MODE"))
  // Sin productos hacen falta medidas y peso.
  assert.equal(code(buildSimParcel([], manual({ weightG: 1800 }), packaging, "paqar_clasico")), "EMPTY")
  // Pero el paquete físico respeta los límites.
  assert.equal(code(buildSimParcel([], manual({ lengthCm: 30, widthCm: 30, heightCm: 16, weightG: 60_000 }), packaging, "paqar_clasico")), "EXCEEDS_MAX_WEIGHT")
})

test("productos sin datos logísticos: no se completan con medidas manuales, se sugiere el paquete físico", () => {
  const outcome = buildSimParcel([item({ weightG: null })], manual({ lengthCm: 30, widthCm: 30, heightCm: 16, weightG: 1800 }), packaging, "paqar_clasico")
  assert.equal(code(outcome), "CATALOG_LOGISTICS_INCOMPLETE")
  if (!outcome.ok) assert.match(outcome.issue.message, /paquete físico medido/)
})

test("restablecer valores automáticos: modo manual sin correcciones equivale al automático", () => {
  const items = [item({ quantity: 2 })]
  const automatic = quoteCorreoSimulation(testTariff(), quoteInput({ items }))
  const resetManual = quoteCorreoSimulation(testTariff(), quoteInput({ items, simulationMode: "manual", overrides: manual() }))
  assert.deepEqual(resetManual.parcel, automatic.parcel)
  assert.deepEqual(resetManual.price, automatic.price)
})

test("advertencia de aproximación: se conserva con peso manual y medidas estimadas; no con medidas medidas", () => {
  const items = [item({ quantity: 3 })]
  const weightOnly = buildSimParcel(items, manual({ weightG: 1600 }), packaging, "paqar_clasico")
  assert.ok(weightOnly.ok)
  assert.equal(weightOnly.parcel.approximate, true)
  assert.ok(weightOnly.warnings.some((warning) => warning.code === "APPROXIMATE_PARCEL"))
  const auto = buildSimParcel(items, null, packaging, "paqar_clasico")
  assert.ok(auto.ok && auto.warnings.some((warning) => warning.code === "APPROXIMATE_PARCEL"))
  const measured = buildSimParcel(items, manual({ lengthCm: 30, widthCm: 20, heightCm: 16 }), packaging, "paqar_clasico")
  assert.ok(measured.ok)
  assert.equal(measured.parcel.approximate, false)
  assert.ok(measured.warnings.some((warning) => warning.code === "PHYSICAL_FIT_NOT_GUARANTEED"))
})

test("caja configurada: la elegida contiene el bulto y el volumen de las unidades; la tara se separa del peso de productos", () => {
  const doc = testDocument()
  doc.packaging = {
    ...doc.packaging,
    boxSelection: "smallest_fitting",
    boxes: [
      { code: "chica", label: "Chica", lengthCm: 21, widthCm: 16, heightCm: 11, tareWeightG: 50 },
      { code: "mediana", label: "Mediana", lengthCm: 40, widthCm: 30, heightCm: 20, tareWeightG: 150 },
    ],
  }
  const outcome = buildSimParcel([item()], null, doc.packaging, "paqar_clasico")
  assert.ok(outcome.ok)
  assert.equal(outcome.parcel.boxCode, "chica")
  assert.equal(outcome.parcel.packagingWeightG, 50)
  assert.equal(outcome.parcel.realWeightG, 550)
})

test("los productos de entrada no se modifican", () => {
  const items: SimItemInput[] = [item({ quantity: 2 }), item({ productId: 2, lengthCm: 5, widthCm: 30, heightCm: 12 })]
  const snapshot = structuredClone(items)
  const frozen = items.map((value) => Object.freeze({ ...value }))
  const overrides = Object.freeze(manual({ lengthCm: 40, widthCm: 30, heightCm: 20, weightG: 2000 }))
  buildSimParcel(frozen, overrides, packaging, "paqar_clasico")
  quoteCorreoSimulation(testTariff(), quoteInput({ items: frozen, simulationMode: "manual", overrides }))
  assert.deepEqual(frozen, snapshot)
})
