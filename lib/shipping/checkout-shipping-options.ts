import { LOCAL_DELIVERY_PROVIDER } from "./local-delivery.ts"

/**
 * Identidad de una opción de envío del checkout: proveedor + modalidad (+
 * servicio para Correo Argentino, que ofrece Clásico y Expreso en cada
 * modalidad). "domicilio" sola no alcanza para distinguir Envío BEYONIX de
 * un transportista a domicilio.
 */
export type CheckoutCarrierProvider = "andreani" | "correo_argentino"
export type CheckoutShippingProvider = CheckoutCarrierProvider | typeof LOCAL_DELIVERY_PROVIDER
export type CheckoutShippingModality = "domicilio" | "sucursal"
export type CheckoutShippingServiceKey = "clasico" | "expreso"
export type CheckoutShippingOptionKey =
  | `${"andreani" | typeof LOCAL_DELIVERY_PROVIDER}:${CheckoutShippingModality}`
  | `correo_argentino:${CheckoutShippingServiceKey}:${CheckoutShippingModality}`

export const LOCAL_DELIVERY_OPTION_KEY: CheckoutShippingOptionKey = `${LOCAL_DELIVERY_PROVIDER}:domicilio`

export function getCheckoutShippingOptionKey(
  provider: "andreani" | typeof LOCAL_DELIVERY_PROVIDER,
  type: CheckoutShippingModality,
): CheckoutShippingOptionKey
export function getCheckoutShippingOptionKey(
  provider: "correo_argentino",
  type: CheckoutShippingModality,
  service: CheckoutShippingServiceKey,
): CheckoutShippingOptionKey
export function getCheckoutShippingOptionKey(
  provider: CheckoutShippingProvider,
  type: CheckoutShippingModality,
  service?: CheckoutShippingServiceKey,
): CheckoutShippingOptionKey {
  if (provider === "correo_argentino") return `correo_argentino:${service ?? "clasico"}:${type}`
  return `${provider}:${type}`
}

const MODALITY_ORDER: CheckoutShippingModality[] = ["domicilio", "sucursal"]
const SERVICE_ORDER: CheckoutShippingServiceKey[] = ["clasico", "expreso"]

function parseOptionKey(key: CheckoutShippingOptionKey) {
  const parts = key.split(":")
  const provider = parts[0] as CheckoutShippingProvider
  const modality = parts[parts.length - 1] as CheckoutShippingModality
  const service = parts.length === 3 ? (parts[1] as CheckoutShippingServiceKey) : null
  return { provider, modality, service }
}

/**
 * Orden: Envío BEYONIX → transportista principal → el resto; dentro de cada
 * transportista, domicilio antes que sucursal y Clásico antes que Expreso.
 * Sin transportista principal indicado, Andreani va primero (comportamiento
 * histórico).
 */
export function sortCheckoutShippingOptions<T extends { key: CheckoutShippingOptionKey }>(
  options: readonly T[],
  primaryCarrier: CheckoutCarrierProvider = "andreani",
): T[] {
  const providerRank = (provider: CheckoutShippingProvider) =>
    provider === LOCAL_DELIVERY_PROVIDER ? 0 : provider === primaryCarrier ? 1 : 2
  const rank = (key: CheckoutShippingOptionKey) => {
    const { provider, modality, service } = parseOptionKey(key)
    return [providerRank(provider), provider, MODALITY_ORDER.indexOf(modality), service ? SERVICE_ORDER.indexOf(service) : 0] as const
  }
  return [...options].sort((left, right) => {
    const a = rank(left.key)
    const b = rank(right.key)
    return a[0] - b[0] || a[1].localeCompare(b[1]) || a[2] - b[2] || a[3] - b[3]
  })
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
  { suggest = true, primaryCarrier }: { suggest?: boolean; primaryCarrier?: CheckoutCarrierProvider } = {},
): CheckoutShippingOptionKey | null {
  if (current && options.some((option) => option.key === current)) return current
  if (current === LOCAL_DELIVERY_OPTION_KEY) return null
  if (!suggest) return null
  return sortCheckoutShippingOptions(options, primaryCarrier)[0]?.key ?? null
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
