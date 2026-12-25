import { invalidConfig, strictBoolean, strictRecord } from "./parse.ts"

/**
 * Modalidades por transportista. Sólo guarda lo que no existía: el
 * interruptor general de Andreani sigue en `andreani_commercial`, el de Envío
 * BEYONIX en `local_delivery` y el comercial de Correo Argentino en
 * `shipping_carriers` (que hoy no se puede activar). `preview` quedó de cuando
 * Correo se sumaba a mano a la vista previa: se conserva en el documento, pero
 * lo que habilita simular es el estado de su simulador.
 */
export interface CarrierModalities { home: boolean; branch: boolean }
export interface CarrierRules {
  schemaVersion: 1
  andreani: CarrierModalities
  correoArgentino: CarrierModalities & { preview: boolean }
}
/** Cada operador se edita y se guarda por separado, aunque compartan el documento. */
export type RuledCarrier = "andreani" | "correoArgentino"
export const isRuledCarrier = (value: unknown): value is RuledCarrier => value === "andreani" || value === "correoArgentino"

export const DEFAULT_CARRIER_RULES: CarrierRules = {
  schemaVersion: 1,
  andreani: { home: true, branch: true },
  correoArgentino: { preview: false, home: true, branch: false },
}

export function parseCarrierRules(value: unknown): CarrierRules {
  const source = strictRecord(value, ["schemaVersion", "andreani", "correoArgentino"], "Transportistas")
  if (source.schemaVersion !== 1) invalidConfig("Transportistas: versión de datos desconocida.")
  const andreani = strictRecord(source.andreani, ["home", "branch"], "Andreani")
  const correo = strictRecord(source.correoArgentino, ["preview", "home", "branch"], "Correo Argentino")
  return {
    schemaVersion: 1,
    andreani: { home: strictBoolean(andreani.home, "Andreani"), branch: strictBoolean(andreani.branch, "Andreani") },
    correoArgentino: {
      preview: strictBoolean(correo.preview, "Correo Argentino"),
      home: strictBoolean(correo.home, "Correo Argentino"),
      branch: strictBoolean(correo.branch, "Correo Argentino"),
    },
  }
}

/** El documento guardado con la parte de un solo operador reemplazada: la del otro queda como está. */
export function withCarrierRules(stored: CarrierRules, carrier: RuledCarrier, value: unknown): CarrierRules {
  return parseCarrierRules({ ...stored, [carrier]: value })
}

export type ShippingModality = "domicilio" | "sucursal"

/** ¿Esa modalidad del transportista está habilitada? Envío BEYONIX nunca tiene sucursal. */
export function isModalityEnabled(rules: CarrierRules, provider: "andreani" | "correo_argentino" | "beyonix", modality: ShippingModality) {
  if (provider === "beyonix") return modality === "domicilio"
  const carrier = provider === "andreani" ? rules.andreani : rules.correoArgentino
  return modality === "domicilio" ? carrier.home : carrier.branch
}
