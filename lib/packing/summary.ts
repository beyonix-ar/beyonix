/** Textos compartidos por la pantalla y la guía impresa. */
import type { AssessmentLevel, Dims, VolumeBreakdown, WeightBreakdown, WeightMeasurement } from "./types.ts"

export const ASSESSMENT_LABELS: Record<AssessmentLevel, string> = {
  confirmed: "Cumple tus reglas confirmadas",
  estimated: "Estimado, falta validar",
  review: "Requiere revisión",
  geometric: "Sólo entra geométricamente",
}

export const WEIGHT_PARTS: ReadonlyArray<[keyof Pick<WeightBreakdown, "productsG" | "boxG" | "protectionG" | "separatorsG" | "fillerG" | "tapeG">, string]> = [
  ["productsG", "Productos"], ["boxG", "Caja"], ["protectionG", "Protección"], ["separatorsG", "Separadores"], ["fillerG", "Relleno"], ["tapeG", "Cinta"],
]

export const VOLUME_PARTS: ReadonlyArray<[keyof VolumeBreakdown, string]> = [
  ["productsCm3", "Productos"], ["individualCm3", "Envoltura de cada producto"], ["separatorsCm3", "Separadores"], ["gapsCm3", "Huecos entre productos"], ["shellCm3", "Protección contra la caja, holgura y cierre"], ["wallsCm3", "Cartón de la caja"], ["roundingCm3", "Redondeo a centímetros enteros"],
]
/** Quién respalda una medición. No hay equipos conectados: hoy todas las declara una persona. */
export const METHOD_LABELS: Record<WeightMeasurement["method"], string> = { declared: "declarado por un administrador", instrument: "comprobado con un equipo conectado" }

/** Un peso medido vale sólo si supera al contenido; con caja exterior, tiene que incluir algo de embalaje. */
export const isPlausibleMeasurement = (weightG: number, productsG: number, hasOuterBox: boolean) => (hasOuterBox ? weightG > productsG : weightG >= productsG)
/** Las medidas reales tienen que poder contener a cada producto y a la suma de sus volúmenes. */
export function isPlausibleOuter(outer: Dims, products: readonly Dims[]) {
  const sorted = (dims: Dims) => [...dims].sort((a, b) => b - a)
  const volume = (dims: Dims) => dims[0] * dims[1] * dims[2]
  const box = sorted(outer)
  return products.every((dims) => sorted(dims).every((side, axis) => side <= box[axis] + 0.01)) && volume(outer) >= products.reduce((total, dims) => total + volume(dims), 0) - 0.01
}
