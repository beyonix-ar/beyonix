/**
 * Salida neutral para cotizar: medidas exteriores y peso por bulto. No contiene
 * tarifas, divisores ni política comercial. Cada operador logístico adapta esta
 * estructura con sus propias reglas.
 */

import { CORREO_ARGENTINO_PACKAGE_LIMITS } from "../correo-argentino/declarable.ts"
import type { CorreoArgentinoPackageDimensions } from "../correo-argentino/types.ts"
import type { PackedPackage, PackingAlternative } from "./types.ts"

export interface ShipmentParcel {
  index: number
  /** Exterior, de mayor a menor (cm). */
  lengthCm: number
  widthCm: number
  heightCm: number
  weightG: number
  volumeCm3: number
  /** Normalizado para el transportista; se calcula una sola vez, en el motor. */
  declared: PackedPackage["declared"]
  /** El peso o las medidas incluyen embalaje estimado, sin medir. */
  estimated: boolean
}
export interface PhysicalShipment { schemaVersion: 1; parcels: ShipmentParcel[]; totalWeightG: number; totalVolumeCm3: number }

export function toPhysicalShipment(alternative: PackingAlternative): PhysicalShipment {
  return {
    schemaVersion: 1,
    parcels: alternative.packages.map((pack) => {
      const [lengthCm, widthCm, heightCm] = [...pack.finalOuter].sort((a, b) => b - a)
      return { index: pack.index, lengthCm, widthCm, heightCm, weightG: pack.weightG, volumeCm3: pack.volumeCm3, declared: pack.declared, estimated: (pack.container === "estimated_box" && !pack.weight.measured?.outer) || pack.packagingWeightSource === "estimated" || pack.packagingWeightSource === "manual" || pack.packagingWeightSource === "local" }
    }),
    totalWeightG: alternative.totalWeightG,
    totalVolumeCm3: alternative.totalVolumeCm3,
  }
}

export type MiCorreoCompatibility =
  | { ok: true; dimensions: CorreoArgentinoPackageDimensions }
  | { ok: false; code: "MULTIPLE_PARCELS" | "EXCEEDS_LIMITS"; message: string }

/** MiCorreo admite un solo bulto por envío. Usa las mismas medidas declarables con las que se cotiza. */
export function toMiCorreoPackage(shipment: PhysicalShipment): MiCorreoCompatibility {
  if (shipment.parcels.length !== 1) return { ok: false, code: "MULTIPLE_PARCELS", message: "MiCorreo admite un solo bulto por envío: la cotización de varios bultos está pendiente de compatibilidad." }
  const [parcel] = shipment.parcels
  const dimensions = {
    weightGrams: parcel.declared.weightG,
    lengthCm: parcel.declared.dims[0],
    widthCm: parcel.declared.dims[1],
    heightCm: parcel.declared.dims[2],
  }
  const limits = CORREO_ARGENTINO_PACKAGE_LIMITS
  if (dimensions.weightGrams > limits.maxWeightGrams || dimensions.lengthCm > limits.maxSideCm || dimensions.lengthCm + dimensions.widthCm + dimensions.heightCm > limits.maxSidesSumCm) {
    return { ok: false, code: "EXCEEDS_LIMITS", message: "El paquete, redondeado a centímetros enteros, supera los límites de MiCorreo." }
  }
  return { ok: true, dimensions }
}
