import type { Dims } from "./types.ts"

/** Centésimas de cm: la precisión con la que el catálogo guarda las medidas. */
export const toUnits = (cm: number) => Math.round(cm * 100)
export const toCm = (units: number) => units / 100
export const dimsToCm = (dims: readonly number[]): Dims => [toCm(dims[0]), toCm(dims[1]), toCm(dims[2])]
/** Hacia arriba al milímetro: nunca se declara un lado menor. */
export const ceilToMillimeter = (units: number) => Math.ceil(units / 10) * 10
export const volumeCm3 = (dims: readonly number[]) => Math.round(dims[0] * dims[1] * dims[2] * 100) / 100

const NUMBER = new Intl.NumberFormat("es-AR", { maximumFractionDigits: 2 })
export const formatNumber = (value: number) => NUMBER.format(value)
export const formatDims = (dims: readonly number[]) => `${dims.map(formatNumber).join(" × ")} cm`
const KILOS = new Intl.NumberFormat("es-AR", { maximumFractionDigits: 3 })
export const formatWeight = (grams: number) => (grams >= 1000 ? `${KILOS.format(grams / 1000)} kg` : `${NUMBER.format(grams)} g`)
