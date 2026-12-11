import { LOCAL_DELIVERY_PROVIDER } from "./local-delivery.ts"

/**
 * Identidad de una opción de envío del checkout: proveedor + modalidad.
 * "domicilio" sola no alcanza para distinguir Envío BEYONIX de Andreani a
 * domicilio (ambas son entregas en el domicilio del cliente).
 */
export type CheckoutShippingProvider = "andreani" | typeof LOCAL_DELIVERY_PROVIDER
export type CheckoutShippingModality = "domicilio" | "sucursal"
export type CheckoutShippingOptionKey = `${CheckoutShippingProvider}:${CheckoutShippingModality}`

export const LOCAL_DELIVERY_OPTION_KEY: CheckoutShippingOptionKey = `${LOCAL_DELIVERY_PROVIDER}:domicilio`

export function getCheckoutShippingOptionKey(
  provider: CheckoutShippingProvider,
  type: CheckoutShippingModality,
): CheckoutShippingOptionKey {
  return `${provider}:${type}`
}

/** Orden fijo: Envío BEYONIX → Andreani domicilio → Andreani sucursal. */
const OPTION_ORDER: CheckoutShippingOptionKey[] = [
  LOCAL_DELIVERY_OPTION_KEY,
  "andreani:domicilio",
  "andreani:sucursal",
]

export function sortCheckoutShippingOptions<T extends { key: CheckoutShippingOptionKey }>(options: readonly T[]): T[] {
  return [...options].sort((left, right) => OPTION_ORDER.indexOf(left.key) - OPTION_ORDER.indexOf(right.key))
}

/**
 * Elección a conservar después de recalcular las opciones:
 * - si la elegida sigue existiendo, se conserva;
 * - si era Envío BEYONIX y dejó de ofrecerse (CP fuera de cobertura,
 *   subtotal, modalidad desactivada), la elección se LIMPIA: no queda
 *   ninguna opción elegida y el cliente elige entre las disponibles. Nunca se
 *   reemplaza en silencio por otra modalidad con otro precio, y no se muestra
 *   como un error (que el CP no tenga Envío BEYONIX no es una falla de compra);
 * - sin elección (o una opción Andreani que ya no está) se sugiere la primera
 *   del orden fijo, salvo `suggest: false` (la elección anterior se limpió por
 *   indisponibilidad y todavía no hubo una elección nueva del cliente).
 */
export function resolveCheckoutShippingSelection(
  current: CheckoutShippingOptionKey | null,
  options: readonly { key: CheckoutShippingOptionKey }[],
  { suggest = true }: { suggest?: boolean } = {},
): CheckoutShippingOptionKey | null {
  if (current && options.some((option) => option.key === current)) return current
  if (current === LOCAL_DELIVERY_OPTION_KEY) return null
  if (!suggest) return null
  return sortCheckoutShippingOptions(options)[0]?.key ?? null
}

/**
 * La elección es Envío BEYONIX pero la modalidad ya no se ofrece: hay que
 * limpiarla (ver resolveCheckoutShippingSelection). Sólo para detectar el
 * caso; la interfaz NO lo muestra como error.
 */
export function isCheckoutShippingSelectionLost(
  current: CheckoutShippingOptionKey | null,
  options: readonly { key: CheckoutShippingOptionKey }[],
) {
  return current === LOCAL_DELIVERY_OPTION_KEY && !options.some((option) => option.key === current)
}
