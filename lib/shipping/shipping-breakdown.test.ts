import assert from "node:assert/strict"
import test from "node:test"

import { priceBreakdown } from "./shipping-breakdown.ts"
import { DEFAULT_SHIPPING_SETTINGS } from "../store-config.ts"

const shipping = { ...DEFAULT_SHIPPING_SETTINGS, freeShippingMode: "full" as const, freeShippingMinAmount: 50_000, shippingBonusMax: 5_000, logisticsBaseSubsidy: 0 }
const at = (base: number, percent: number, subtotal = 10_000, settings = shipping) => priceBreakdown({ providerAmount: base, markupBasisPoints: percent * 100, productsTotal: subtotal, shipping: settings })

test("caso informado: $9.041 → $9.130 y $10.841 → $10.950 con 1 %", () => {
  // 9.041 + 90,41 = 9.131,41 → 9.130; 10.841 + 108,41 = 10.949,41 → 10.950.
  assert.deepEqual(at(9_041, 1), { baseAmount: 9_041, markupPercent: 1, markupAmount: 90.41, roundingAmount: -1.41, logisticsAmount: 9_130, bonusAmount: 0, bonusKind: null, finalAmount: 9_130 })
  assert.deepEqual(at(10_841, 1), { baseAmount: 10_841, markupPercent: 1, markupAmount: 108.41, roundingAmount: 0.59, logisticsAmount: 10_950, bonusAmount: 0, bonusKind: null, finalAmount: 10_950 })
})

test("recargos de 0, 1, 5 y 10 %: una sola vez y con un único redondeo al final", () => {
  const rows = [0, 1, 5, 10].map((percent) => { const row = at(9_041, percent); return [row.markupAmount, row.roundingAmount, row.finalAmount] })
  assert.deepEqual(rows, [[0, -1, 9_040], [90.41, -1.41, 9_130], [452.05, -3.05, 9_490], [904.1, 4.9, 9_950]])
  assert.deepEqual([0, 1, 5, 10].map((percent) => at(10_841, percent).finalAmount), [10_840, 10_950, 11_380, 11_930])
})

test("siempre cierra: tarifa + recargo + redondeo − bonificación = importe final", () => {
  for (const base of [1, 987.65, 9_041, 10_841, 123_456.78]) for (const percent of [0, 1, 5, 10, 12.34]) for (const subtotal of [0, 50_000]) {
    const row = at(base, percent, subtotal)
    const cents = (value: number) => Math.round(value * 100)
    assert.equal(cents(row.baseAmount) + cents(row.markupAmount) + cents(row.roundingAmount) - cents(row.bonusAmount), cents(row.finalAmount), `${base} ${percent} ${subtotal}`)
  }
})

test("la bonificación se aplica después del recargo y del redondeo: parcial, total y subsidio base", () => {
  const partial = at(9_041, 5, 50_000)
  assert.deepEqual([partial.logisticsAmount, partial.bonusAmount, partial.finalAmount, partial.bonusKind], [9_490, 5_000, 4_490, "purchase"])
  const total = at(9_041, 5, 50_000, { ...shipping, shippingBonusMax: 20_000 })
  assert.deepEqual([total.bonusAmount, total.finalAmount], [9_490, 0])
  const subsidy = at(9_041, 5, 10_000, { ...shipping, logisticsBaseSubsidy: 1_000 })
  assert.deepEqual([subsidy.finalAmount, subsidy.bonusAmount, subsidy.bonusKind], [7_900, 1_590, "subsidy"])
})
