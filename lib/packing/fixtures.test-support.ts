/**
 * Datos SÓLO para pruebas.
 * REAL: medidas y pesos leídos del catálogo de producción el 22/12/2026 (consulta de sólo lectura).
 * FIXTURE: productos inventados para cubrir casos que el catálogo no tiene.
 */
import { defaultPackingConfig, EMPTY_RULE } from "./config.ts"
import { runSync } from "./solver.ts"
import { planPacking } from "./plan.ts"
import type { PackedPackage, PackingConfig, PackingItemInput, PackingRequest, PackingRuleValues, WeightMeasurement } from "./types.ts"

const product = (productId: number, name: string, weightG: number | null, lengthCm: number | null, widthCm: number | null, heightCm: number | null, categoryId = 3): PackingItemInput =>
  ({ productId, variantId: null, name, categoryId, imageUrl: null, quantity: 1, weightG, lengthCm, widthCm, heightCm, simulationRule: null })

export const REAL = {
  auricular: product(12, "AURICULAR INALAMBRICO LEGATUS", 320, 21, 19, 9, 2),
  botella: product(32, "BOTELLA TERMICA SMART", 270, 25, 8, 8),
  balanza: product(24, "BALANZA DE BAÑO DIGITAL BLUETOOTH", 900, 28, 28, 4),
  encendedor: product(1, "ENCENDEDOR ELECTRICO CON CARGA USB", 100, 34, 7, 3.5, 2),
  termo: product(35, "TERMO ACERO 1L C/MATE+BOMBILLA VIOLETA", 830, 38, 11, 11),
  compresor: product(25, "COMPRESOR DE AIRE DIGITAL RECARGABLE", 550, 19, 10, 8, 2),
  cargador: product(22, "CARGADOR USB-A A USB-C", 100, 13, 8, 4, 2),
  espejo: product(26, "ESPEJO LED TRIPLE PANELES CON ZOOM", 830, 28, 19, 8),
  marcadores: product(27, "MARCADORES DOBLE PUNTA X 80", 1200, 17, 18, 15, 2),
  parlante: product(23, "PARLANTE BLUETOOTH BARRIL RGB", 620, 16, 13, 13, 1),
  mate: product(4, "MATE TERMICO 236ML DE ALUMINIO CON BOMBILLA", 250, 14, 10, 10),
} as const

export const FIXTURE = {
  pesado: product(9001, "FIXTURE pesa rusa", 18_000, 25, 20, 20),
  sinMedidas: product(9002, "FIXTURE sin medidas", 500, null, 10, null),
  sinPeso: product(9003, "FIXTURE sin peso", null, 10, 10, 10),
  gigante: product(9004, "FIXTURE barral", 3000, 240, 10, 10),
  imposible: product(9005, "FIXTURE dato imposible", 90_000, 10, 10, 5),
  voluminoso: product(9006, "FIXTURE caja grande", 4000, 90, 60, 50),
  copa: product(9007, "FIXTURE copa", 200, 12, 12, 20),
} as const

export const LIMITS = { maxWeightG: 50_000, maxSideCm: 200, maxSidesSumCm: 300, source: "MiCorreo" }
export const qty = (item: PackingItemInput, quantity: number, simulationRule: Partial<PackingRuleValues> | null = null): PackingItemInput =>
  ({ ...item, quantity, simulationRule: simulationRule ? { ...EMPTY_RULE, ...simulationRule } : null })

export function packingRequest(items: PackingItemInput[], overrides: Partial<PackingRequest> = {}, config: Partial<PackingConfig> = {}): PackingRequest {
  return { items, mode: "optimized", boxId: null, extraProtectionCm: 0, manual: null, limits: LIMITS, config: { ...defaultPackingConfig(), ...config }, ...overrides }
}
export const solve = (items: PackingItemInput[], overrides: Partial<PackingRequest> = {}, config: Partial<PackingConfig> = {}) => runSync(planPacking(packingRequest(items, overrides, config)))

/** Medición tal como la firma el servidor. */
export const measurementOf = (pack: PackedPackage, weightG: number, overrides: Partial<WeightMeasurement> = {}): WeightMeasurement => ({
  id: `m-${pack.signature}-${weightG}`, signature: pack.signature, composition: pack.composition, label: "prueba", weightG, outer: null, boxLabel: null, materials: null, method: "declared", origin: "server", active: true,
  recordedAt: "2026-12-22T12:00:00.000Z", recordedBy: "admin", estimate: null, ...overrides,
})
