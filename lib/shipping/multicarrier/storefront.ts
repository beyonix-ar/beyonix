import "server-only"

import { CheckoutShippingQuoteError } from "../../cart/checkout-shipping.ts"
import { isLocalDeliveryOrder, isLocalDeliveryProvider, isLocalDeliveryTerritory, normalizeLocalDeliveryPostalCode, type LocalDeliveryDestination, type LocalDeliverySettings } from "../local-delivery.ts"
import { canStillArriveToday, deliveryWindow, formatDeliveryWindow, isSuspendedOn, paymentAccreditedAt, toLocalClock } from "../local-delivery-schedule.ts"
import { loadLogisticsDocument } from "./config-server.ts"
import { getStorefrontFlags } from "./flags.ts"
import { toPublicLocalPromise } from "./local-promise.ts"
import { isModalityEnabled } from "./modalities.ts"
import { getCheckoutPostalCodes } from "../../andreani/checkout-destinations.ts"
import { getAndreaniCommercialSettings } from "../../site-settings.ts"

/**
 * Efecto de Transportistas sobre la tienda. Con la bandera multitransporte
 * apagada nada de esto lee la base ni cambia una respuesta.
 */
export interface StorefrontShippingDependencies {
  env?: NodeJS.ProcessEnv
  now?: () => Date
  loadDocument?: typeof loadLogisticsDocument
  getAndreaniCommercialSettings?: typeof getAndreaniCommercialSettings
  getPostalCodes?: typeof getCheckoutPostalCodes
}

const enabled = (dependencies: StorefrontShippingDependencies) => getStorefrontFlags(dependencies.env ?? process.env).multicarrier
const read = (dependencies: StorefrontShippingDependencies) => dependencies.loadDocument ?? loadLogisticsDocument

/** Quita las modalidades que Admin deshabilitó. Sin poder leer la configuración, falla: no se vende algo que pudo desactivarse. */
export async function filterEnabledModalities<T extends { type: "domicilio" | "sucursal" }>(
  provider: "andreani" | "correo_argentino", options: readonly T[], dependencies: StorefrontShippingDependencies = {},
): Promise<T[]> {
  if (!enabled(dependencies)) return [...options]
  const { document } = await read(dependencies)("carriers")
  return options.filter((option) => isModalityEnabled(document, provider, option.type))
}

const UNAVAILABLE = "El envío elegido ya no está disponible. Volvé a cotizar antes de continuar."

/** Al crear el pedido: el operador se tiene que seguir vendiendo y la modalidad, seguir habilitada (409 si cambió). */
export async function assertCheckoutModalityEnabled(shipping: { provider?: string; type?: string } | null | undefined, dependencies: StorefrontShippingDependencies = {}) {
  if (!shipping || !enabled(dependencies) || isLocalDeliveryProvider(shipping.provider)) return
  let allowed = false
  try {
    const provider = shipping.provider === "correo_argentino" ? "correo_argentino" : "andreani"
    // La venta de Correo Argentino la revalida su propia integración.
    const [{ document }, sale] = await Promise.all([
      read(dependencies)("carriers"),
      provider === "andreani" ? (dependencies.getAndreaniCommercialSettings ?? getAndreaniCommercialSettings)() : { enabled: true },
    ])
    allowed = sale.enabled && isModalityEnabled(document, provider, shipping.type === "sucursal" ? "sucursal" : "domicilio")
  } catch {
    // Sin configuración confiable no se crea un pedido con un envío que pudo desactivarse.
  }
  if (!allowed) throw new CheckoutShippingQuoteError(UNAVAILABLE)
}

/**
 * Al crear un pedido local: el CP tiene que existir en Rosario según el mismo
 * catálogo territorial del checkout. Sólo rechaza una contradicción
 * comprobada: con el catálogo caído decide la lista de Admin, que ya se exigió.
 */
export async function assertLocalDestinationInCatalog(shipping: { provider?: string } | null | undefined, destination: LocalDeliveryDestination, dependencies: StorefrontShippingDependencies = {}) {
  if (!isLocalDeliveryProvider(shipping?.provider) || !enabled(dependencies)) return
  const code = normalizeLocalDeliveryPostalCode(destination.cpDestino)
  let known: string[] = []
  if (code && isLocalDeliveryTerritory(destination)) {
    try {
      known = (await (dependencies.getPostalCodes ?? getCheckoutPostalCodes)(destination.provincia ?? "", destination.localidad ?? "")).postalCodes
    } catch {
      return
    }
    if (known.length === 0 || known.includes(code)) return
  }
  throw new CheckoutShippingQuoteError(UNAVAILABLE)
}

/** Cadetería suspendida = modalidad no disponible, sin tocar la configuración guardada. */
export async function applyLocalSuspension(settings: LocalDeliverySettings, dependencies: StorefrontShippingDependencies = {}): Promise<LocalDeliverySettings> {
  if (!settings.enabled || !enabled(dependencies)) return settings
  const { document } = await read(dependencies)("local_schedule")
  return isSuspendedOn(document, toLocalClock((dependencies.now ?? (() => new Date()))()).date) ? { ...settings, enabled: false } : settings
}

/**
 * Cadetería vigente para cotizar: configuración con la suspensión aplicada y
 * el plazo que se puede prometer ahora. null = suspendida o sin venta.
 */
export async function loadLocalAvailability(settings: LocalDeliverySettings, now: Date, dependencies: StorefrontShippingDependencies = {}) {
  if (!settings.enabled) return null
  if (!enabled(dependencies)) return { settings, promise: null }
  const { document } = await read(dependencies)("local_schedule")
  return isSuspendedOn(document, toLocalClock(now).date) ? null : { settings, promise: toPublicLocalPromise(document, now) }
}

export interface PublicShippingExperience {
  /** Con el selector, precio, cobertura y plazo salen de la cotización del servidor, no de acá. */
  selector: boolean
  localSuspended: boolean
}

/** Extra de /api/store/settings; undefined con las banderas apagadas (respuesta idéntica a la anterior). */
export async function getPublicShippingExperience(dependencies: StorefrontShippingDependencies = {}): Promise<PublicShippingExperience | undefined> {
  const flags = getStorefrontFlags(dependencies.env ?? process.env)
  if (!flags.multicarrier) return undefined
  const now = (dependencies.now ?? (() => new Date()))()
  try {
    const { document } = await read(dependencies)("local_schedule")
    return { selector: flags.checkoutSelector, localSuspended: isSuspendedOn(document, toLocalClock(now).date) }
  } catch {
    // El pedido también falla cerrado: ofrecerlo acá terminaría en un error al pagar.
    return { selector: flags.checkoutSelector, localSuspended: true }
  }
}

export interface EstimableOrder {
  id: number
  shipping_provider?: string | null
  envio_proveedor?: string | null
  estado?: string | null
  delivered_at?: string | null
  payment_method_id?: string | null
  payment_status?: string | null
  payment_confirmed_at?: string | null
  paid_at?: string | null
}

/**
 * Plazo definitivo de los pedidos locales ya acreditados, para "Mis compras".
 * Se recalcula con el calendario vigente: una suspensión o un feriado nuevos
 * corren la fecha. Con la bandera apagada, o si falla la lectura, no hay texto.
 */
export async function localDeliveryEstimates(orders: readonly EstimableOrder[], dependencies: StorefrontShippingDependencies = {}): Promise<Map<number, string>> {
  const result = new Map<number, string>()
  if (!enabled(dependencies)) return result
  const accredited = orders.flatMap((order) => {
    const at = isLocalDeliveryOrder(order) && !order.delivered_at && order.estado !== "cancelado" ? paymentAccreditedAt(order) : null
    return at ? [{ id: order.id, at }] : []
  })
  if (accredited.length === 0) return result
  try {
    const { document } = await read(dependencies)("local_schedule")
    const now = (dependencies.now ?? (() => new Date()))()
    const today = toLocalClock(now).date
    for (const { id, at } of accredited) {
      const window = deliveryWindow(document, at)
      // Una ventana ya vencida no se muestra: el estado real lo dan el despacho y sus avisos.
      if (window && window.latest >= today) result.set(id, formatDeliveryWindow(window, canStillArriveToday(document, window, now)))
    }
  } catch {
    return new Map()
  }
  return result
}
