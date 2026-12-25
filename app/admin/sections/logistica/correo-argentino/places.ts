// Sin "use client": la página (servidor) y el módulo (cliente) comparten estas definiciones.
export const TABS = [
  ["resumen", "Resumen"],
  ["tarifas", "Tarifas"],
  ["simulador", "Simulador"],
  ["avanzada", "Configuración avanzada"],
] as const
export type SimTab = (typeof TABS)[number][0]

export const SECTIONS = [
  ["zonas", "Cobertura y zonas"],
  ["embalaje", "Embalaje y parámetros"],
  ["motor", "Motor de armado"],
  ["calibracion", "Calibración e historial"],
  ["evidencias", "Evidencias"],
  ["integracion", "Integración"],
] as const
export type SimSection = (typeof SECTIONS)[number][0]
/** Nombre de cada herramienta cuando el simulador se abre desde Transportistas. */
export const placeLabel = (place: SimPlace) => (place === "simulador" ? "Simulador de armado y tarifa" : [...TABS, ...SECTIONS].find(([value]) => value === place)?.[1] ?? "")
export type SimPlace = Exclude<SimTab, "avanzada"> | SimSection
export type Navigate = (place: SimPlace) => void

export const isSection = (place: string): place is SimSection => SECTIONS.some(([value]) => value === place)
/** Lugares que editan el mismo borrador de tarifa: moverse entre ellos no pierde cambios. */
export const DRAFT_PLACES: readonly SimPlace[] = ["tarifas", "zonas", "embalaje"]

/** `?seccion=` de un enlace directo; cualquier otro valor abre el resumen. */
export function parsePlace(value: unknown): SimPlace {
  if (typeof value !== "string") return "resumen"
  if (value === "avanzada") return "zonas"
  return isSection(value) || value === "tarifas" || value === "simulador" ? value : "resumen"
}
