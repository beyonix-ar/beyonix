/**
 * Única normalización de medidas y pesos DECLARABLES a Correo Argentino:
 * centímetros y gramos enteros, siempre hacia arriba. La usan el simulador
 * tarifario, el motor de embalaje y el adaptador de MiCorreo, de modo que se
 * cotice exactamente lo que se declara. Se aplica una sola vez, sobre la medida
 * física final; límites, volumen, bandas y tarifas se evalúan después.
 *
 * No la usa Andreani ni el estimador compartido del checkout.
 */
import { CORREO_ARGENTINO_PACKAGE_LIMITS, kilogramsToCorreoArgentinoGrams, toCorreoArgentinoCentimeters } from "./packaging.ts"

export interface DeclarableParcel {
  /** De mayor a menor, en cm enteros. */
  dims: [number, number, number]
  weightG: number
  volumeCm3: number
}

export function declareCorreoArgentinoParcel(physical: { dims: readonly number[]; weightG: number }): DeclarableParcel {
  const dims = physical.dims.map(toCorreoArgentinoCentimeters).sort((a, b) => b - a) as [number, number, number]
  return { dims, weightG: kilogramsToCorreoArgentinoGrams(physical.weightG / 1000), volumeCm3: dims[0] * dims[1] * dims[2] }
}

export { CORREO_ARGENTINO_PACKAGE_LIMITS }
