/**
 * Datos SÓLO para pruebas. Los importes son ficticios y no representan
 * tarifas reales de Correo Argentino: nunca se precargan en la base.
 */

import { EMPTY_POLICY, type EngineTariff } from "./engine.ts"
import type { QuoteInput, RateRule, SimItemInput, TariffDocument } from "./types.ts"
import { createEmptyTariffDocument } from "./validation.ts"

export function rate(overrides: Partial<RateRule> & Pick<RateRule, "id" | "zoneCode" | "minWeightG" | "maxWeightG" | "baseCents">): RateRule {
  return {
    service: "paqar_clasico",
    deliveryMode: "home",
    minVolumeCm3: null,
    maxVolumeCm3: null,
    extraPerKgCents: 0,
    extraFromWeightG: null,
    fixedSurchargeCents: 0,
    percentSurchargeBp: 0,
    additionalCostCents: 0,
    minDays: 2,
    maxDays: 5,
    active: true,
    notes: null,
    ...overrides,
  }
}

export function testDocument(overrides: Partial<TariffDocument> = {}): TariffDocument {
  const base = createEmptyTariffDocument()
  return {
    ...base,
    origin: { code: "ros-17", label: "Sucursal Rosario 17", postalCode: "2000", provinceCode: "S" },
    zones: [
      { code: "Z1", name: "Zona 1", description: null },
      { code: "Z2", name: "Zona 2", description: null },
      { code: "Z3", name: "Zona 3", description: null },
      { code: "Z4", name: "Zona 4", description: null },
    ],
    geoRules: [
      { id: "g-caba", kind: "province", effect: "include", zoneCode: "Z2", provinceCode: "C", locality: null, postalCode: null, postalFrom: null, postalTo: null, originCode: null, notes: null },
      { id: "g-sf", kind: "province", effect: "include", zoneCode: "Z1", provinceCode: "S", locality: null, postalCode: null, postalFrom: null, postalTo: null, originCode: null, notes: null },
      { id: "g-ba", kind: "province", effect: "include", zoneCode: "Z3", provinceCode: "B", locality: null, postalCode: null, postalFrom: null, postalTo: null, originCode: null, notes: null },
    ],
    rates: [
      rate({ id: "r1", zoneCode: "Z2", minWeightG: 0, maxWeightG: 1000, baseCents: 800_000 }),
      rate({ id: "r2", zoneCode: "Z2", minWeightG: 1000, maxWeightG: 5000, baseCents: 1_000_000 }),
      rate({ id: "r3", zoneCode: "Z2", minWeightG: 5000, maxWeightG: 10_000, baseCents: 1_400_000 }),
      rate({ id: "r4", zoneCode: "Z2", minWeightG: 0, maxWeightG: 5000, baseCents: 1_500_000, service: "paqar_expreso", minDays: 1, maxDays: 3 }),
      rate({ id: "r5", zoneCode: "Z1", minWeightG: 0, maxWeightG: 5000, baseCents: 600_000 }),
    ],
    packaging: { ...base.packaging, volumetricDivisor: 5000, roundingMethod: "none", roundingStepG: 1 },
    ...overrides,
  }
}

export function testTariff(document: TariffDocument = testDocument(), overrides: Partial<EngineTariff> = {}): EngineTariff {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    name: "Tarifa de prueba",
    versionNumber: 1,
    status: "published",
    validFrom: "2026-01-01",
    validUntil: null,
    document,
    ...overrides,
  }
}

export function item(overrides: Partial<SimItemInput> = {}): SimItemInput {
  return {
    productId: 1,
    variantId: null,
    name: "Producto",
    quantity: 1,
    unitPriceCents: 1_000_000,
    weightG: 500,
    lengthCm: 20,
    widthCm: 15,
    heightCm: 10,
    unitCostCents: null,
    ...overrides,
  }
}

export function quoteInput(overrides: Partial<QuoteInput> = {}): QuoteInput {
  return {
    originCode: "ros-17",
    destination: { provinceCode: "C", locality: "CABA", postalCode: "1193" },
    service: "paqar_clasico",
    deliveryMode: "home",
    items: [item()],
    simulationMode: "automatic",
    overrides: null,
    policy: { ...EMPTY_POLICY },
    quoteDate: "2026-12-21",
    ...overrides,
  }
}

/** Caso real observado en MiCorreo el 21/12/2026 (Rosario 17 → CABA 1193, domicilio). */
export const ROSARIO_CABA_CASE = {
  items: [
    item({ productId: 101, name: "Auriculares", unitPriceCents: 2_500_000, lengthCm: 21, widthCm: 19, heightCm: 9, weightG: 320 }),
    item({ productId: 102, name: "Botella", unitPriceCents: 1_200_000, lengthCm: 25, widthCm: 8, heightCm: 8, weightG: 270 }),
    item({ productId: 103, name: "Balanza digital Bluetooth", unitPriceCents: 2_200_000, lengthCm: 28, widthCm: 28, heightCm: 4, weightG: 1000 }),
  ],
  manual: { lengthCm: 30, widthCm: 30, heightCm: 16, weightG: 1800, declaredValueCents: 5_900_000, parcels: 1 },
  observed: { paqar_clasico: 1_178_500, paqar_expreso: 1_621_100 },
  observedEta: { paqar_clasico: [2, 5], paqar_expreso: [1, 3] },
} as const
