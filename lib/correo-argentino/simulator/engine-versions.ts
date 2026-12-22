/**
 * Registro de versiones del motor del simulador (observación CA-02).
 *
 * Política de compatibilidad:
 *   1. Toda simulación guarda la versión del motor con la que se calculó y su
 *      resultado original, que es inmutable (trigger en la base).
 *   2. Antes de recalcular una simulación histórica se verifica que el motor
 *      actual pueda reproducir esa versión (`reproducibleBy`). Sólo entonces el
 *      recálculo puede presentarse como reproducción.
 *   3. Si la versión histórica no está disponible (versión anterior cuyas
 *      reglas ya no existen, versión desconocida o snapshot sin versión), NO se
 *      recalcula como reproducción: se muestra el resultado original guardado y
 *      se indica que no es una reproducción exacta.
 *   4. Calcular el mismo escenario con el motor actual es otra operación
 *      (comparación): se guarda como registro aparte enlazado al original, nunca
 *      sobrescribe el original ni se presenta como reproducción exacta.
 *
 * No se mantienen motores históricos múltiples: cuando una versión nueva
 * cambie reglas, se agrega aquí y la anterior queda sin `reproducibleBy`
 * salvo que se conserve su implementación.
 */

import { CORREO_SIM_ENGINE_VERSION } from "./types.ts"

export interface EngineVersionInfo {
  version: number
  summary: string
  /** Versiones del motor (implementaciones presentes) que reproducen exactamente esta versión. */
  reproducibleBy: readonly number[]
}

export const CORREO_SIM_ENGINE_REGISTRY: Readonly<Record<number, EngineVersionInfo>> = {
  1: {
    version: 1,
    summary: "Versión inicial: las correcciones manuales podían reemplazar validaciones físicas.",
    reproducibleBy: [],
  },
  2: {
    version: 2,
    summary: "Validaciones físicas independientes de las correcciones manuales; paquete físico medido.",
    // El motor actual conserva las reglas v2 (medidas sin normalizar) para reproducir simulaciones guardadas.
    reproducibleBy: [2, 3],
  },
  3: {
    version: 3,
    summary: "Límites, volumen, peso volumétrico y tarifa sobre medidas declarables enteras, iguales a las de MiCorreo.",
    reproducibleBy: [3],
  },
}

export type EngineCompatibilityStatus = "compatible" | "unavailable" | "unknown" | "missing"

export interface EngineCompatibility {
  status: EngineCompatibilityStatus
  original: number | null
  current: number
  /** true sólo si el motor actual puede presentar un recálculo como reproducción. */
  reproducible: boolean
  /** Motivo neutro (sirve también para comparaciones). */
  reason: string
  /** Texto para la pantalla de reproducción. */
  message: string
}

const ORIGINAL_ONLY = "Se muestra el resultado original guardado; no es una reproducción exacta."

export function engineCompatibility(original: number | null, current: number = CORREO_SIM_ENGINE_VERSION): EngineCompatibility {
  if (original == null) {
    const reason = "El snapshot no indica la versión del motor con la que se calculó: no se puede verificar la compatibilidad."
    return { status: "missing", original, current, reproducible: false, reason, message: `${reason} ${ORIGINAL_ONLY}` }
  }
  const info = CORREO_SIM_ENGINE_REGISTRY[original]
  if (!info) {
    const reason = `La simulación indica el motor v${original}, que este sistema no conoce.`
    return { status: "unknown", original, current, reproducible: false, reason, message: `${reason} ${ORIGINAL_ONLY}` }
  }
  if (!info.reproducibleBy.includes(current)) {
    const reason = `La simulación se calculó con las reglas del motor v${original} y hoy rige la v${current}: las reglas originales no están disponibles para recalcular.`
    return { status: "unavailable", original, current, reproducible: false, reason, message: `${reason} ${ORIGINAL_ONLY} Para ver el resultado con las reglas actuales usá «Comparar».` }
  }
  const reason = original === current ? `Motor v${current}.` : `El motor v${current} reproduce exactamente la v${original}.`
  return { status: "compatible", original, current, reproducible: true, reason, message: reason }
}
