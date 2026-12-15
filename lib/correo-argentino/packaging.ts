/**
 * Bulto único de Correo Argentino (API MiCorreo) a partir de las unidades de
 * empaque de BEYONIX (lib/shipping/package-estimator.ts: medidas y peso
 * finales, ya con su embalaje).
 *
 * `/shipping/import` recibe un solo objeto `shipping` con peso y medidas: no
 * admite varios bultos por envío. Para que la cotización y la importación
 * describan exactamente el mismo paquete, el checkout sólo ofrece Correo
 * Argentino cuando el carrito entra en UN bulto que cumple los límites
 * oficiales de cotización (1 a 50.000 g, lados hasta 200 cm, suma de lados
 * hasta 300 cm) y se cotiza ese mismo bulto.
 */

import {
  estimatePackages,
  PackageEstimateError,
  type PackageEstimate,
  type PackingUnit,
} from "../shipping/package-estimator.ts"
import type { CorreoArgentinoPackageDimensions } from "./types.ts"

/** Límites oficiales de /rates (documento MiCorreo 2026-05-18). */
export const CORREO_ARGENTINO_PACKAGE_LIMITS = {
  minWeightGrams: 1,
  maxWeightGrams: 50_000,
  maxSideCm: 200,
  maxSidesSumCm: 300,
} as const

export type CorreoArgentinoPackagingErrorCode =
  | "EMPTY_CART"
  | "UNIT_TOO_LARGE"
  | "NEEDS_MULTIPLE_PACKAGES"
  | "SIDES_SUM_EXCEEDED"
  | "INVALID_UNITS"

export class CorreoArgentinoPackagingError extends Error {
  readonly code: CorreoArgentinoPackagingErrorCode

  constructor(code: CorreoArgentinoPackagingErrorCode, message: string) {
    super(message)
    this.name = "CorreoArgentinoPackagingError"
    this.code = code
  }
}

export interface CorreoArgentinoSinglePackage {
  /** Gramos y centímetros enteros (redondeo hacia arriba), como exige la API. */
  dimensions: CorreoArgentinoPackageDimensions
  /** Estimación de BEYONIX (un solo bulto) para el snapshot de la orden. */
  estimate: PackageEstimate
}

/** kg → g enteros, hacia arriba: nunca se declara menos peso que el real. */
export function kilogramsToCorreoArgentinoGrams(weightKg: number) {
  return Math.max(CORREO_ARGENTINO_PACKAGE_LIMITS.minWeightGrams, Math.ceil(Math.round(weightKg * 1_000_000) / 1000))
}

/** cm decimales → cm enteros hacia arriba: nunca se declara un lado menor. */
export function toCorreoArgentinoCentimeters(sideCm: number) {
  return Math.max(1, Math.ceil(Math.round(sideCm * 1000) / 1000))
}

export function buildCorreoArgentinoSinglePackage(units: readonly PackingUnit[]): CorreoArgentinoSinglePackage {
  if (units.length === 0) throw new CorreoArgentinoPackagingError("EMPTY_CART", "El carrito no tiene productos para cotizar.")
  const limits = CORREO_ARGENTINO_PACKAGE_LIMITS
  let estimate: PackageEstimate
  try {
    estimate = estimatePackages(units, { maxWeightKg: limits.maxWeightGrams / 1000, maxSideCm: limits.maxSideCm })
  } catch (error) {
    if (error instanceof PackageEstimateError) {
      throw new CorreoArgentinoPackagingError(
        error.code === "UNIT_TOO_HEAVY" || error.code === "UNIT_TOO_LARGE" ? "UNIT_TOO_LARGE" : "INVALID_UNITS",
        "Un producto del carrito supera, embalado, el tamaño o el peso que admite este servicio de envío.",
      )
    }
    throw error
  }
  if (estimate.parcels.length !== 1) {
    throw new CorreoArgentinoPackagingError(
      "NEEDS_MULTIPLE_PACKAGES",
      "El carrito necesita más de un bulto y este servicio de envío admite uno por envío.",
    )
  }
  const parcel = estimate.parcels[0]
  const dimensions: CorreoArgentinoPackageDimensions = {
    weightGrams: kilogramsToCorreoArgentinoGrams(parcel.weightKg),
    heightCm: toCorreoArgentinoCentimeters(parcel.heightCm),
    widthCm: toCorreoArgentinoCentimeters(parcel.widthCm),
    lengthCm: toCorreoArgentinoCentimeters(parcel.lengthCm),
  }
  if (
    dimensions.weightGrams > limits.maxWeightGrams ||
    Math.max(dimensions.heightCm, dimensions.widthCm, dimensions.lengthCm) > limits.maxSideCm
  ) {
    throw new CorreoArgentinoPackagingError(
      "UNIT_TOO_LARGE",
      "El paquete supera el tamaño o el peso que admite este servicio de envío.",
    )
  }
  if (dimensions.heightCm + dimensions.widthCm + dimensions.lengthCm > limits.maxSidesSumCm) {
    throw new CorreoArgentinoPackagingError(
      "SIDES_SUM_EXCEEDED",
      "El paquete supera la suma de lados que admite este servicio de envío.",
    )
  }
  return { dimensions, estimate }
}
