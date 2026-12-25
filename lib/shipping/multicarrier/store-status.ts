import type { AnnouncementBarConfig } from "../../announcements/announcement-bar.ts"
import { resolveAnnouncements } from "../../announcements/announcement-bar.ts"
import { commercialFacts } from "../../announcements/commercial-facts.ts"
import { formatWholeARS } from "../../legal/shipping-terms.ts"
import type { ShippingBonusSettings } from "../../store-config.ts"
import type { CheckoutShippingProvider } from "../checkout-shipping-options.ts"
import type { LocalDeliverySettings } from "../local-delivery.ts"
import { DEFAULT_LOCAL_SCHEDULE, isSuspendedOn, toLocalClock, type LocalDeliverySchedule } from "../local-delivery-schedule.ts"
import type { StorefrontFlags } from "./flags.ts"
import { DEFAULT_CARRIER_RULES, type CarrierRules } from "./modalities.ts"
import { SHIPPING_PROVIDER_NAMES } from "./option-cards.ts"
import type { PanelPlace } from "./panel-places.ts"

/**
 * Qué puede comprar hoy un cliente, con las mismas reglas que la tienda. Que un
 * interruptor esté encendido no alcanza: con la base multitransporte apagada,
 * modalidades, calendario y suspensión de cadetería se guardan pero la tienda
 * no los usa, y así se informa.
 */
export interface StoreInputs {
  flags: StorefrontFlags
  andreani: { enabled: boolean; configured: boolean; /** Creación de envíos suspendida; null = no se pudo consultar. */ operationsSuspended: boolean | null }
  correo: {
    /** Habilitado comercialmente en el servidor (hoy, nunca fuera del laboratorio). */
    commercial: boolean
    /** Qué falta para simular; "unknown" = no se pudo consultar. */
    simulator: "ready" | "simulator_disabled" | "no_tariff" | "invalid_tariff" | "unknown"
  }
  local: LocalDeliverySettings
  shipping: ShippingBonusSettings
  /** Documentos guardados; null = no se pudieron leer (la tienda no vende con ellos). */
  rules: CarrierRules | null
  schedule: LocalDeliverySchedule | null
  announcements: AnnouncementBarConfig | null
  now: Date
}

export type CarrierStatus = "active" | "disabled" | "simulation" | "pending" | "suspended"
export const CARRIER_STATUS_LABELS: Record<CarrierStatus, string> = {
  active: "Activo en tienda",
  disabled: "Desactivado",
  simulation: "Sólo simulación",
  pending: "Configuración pendiente",
  suspended: "Suspendido o con problemas",
}
export const CARRIER_AVAILABILITY_LABELS: Record<CarrierStatus, string> = {
  active: "Disponible para clientes",
  disabled: "No se ofrece a los clientes",
  simulation: "Disponible únicamente para simulación",
  pending: "Configurado pero todavía no habilitado",
  suspended: "Suspendido temporalmente",
}

export interface CarrierWarning { text: string; place: PanelPlace | null }
export interface CarrierState { status: CarrierStatus; detail: string; /** Lo que ve el cliente (o, en Correo, lo que se simula). */ modalities: string[]; warnings: CarrierWarning[] }
export type BarStatus = "visible" | "empty" | "blocked" | "off" | "error"
export interface StoreStatus {
  carriers: Record<CheckoutShippingProvider, CarrierState>
  bar: { status: BarStatus; text: string }
  /** «Qué están viendo tus clientes». */
  customer: {
    shipping: Array<{ provider: CheckoutShippingProvider; name: string; modalities: string[] }>
    promotions: string[]
    /** Lo configurado que la tienda todavía no usa. */
    pending: string[]
  }
}

const HOME = "A domicilio", BRANCH = "Retiro en sucursal"
const modalitiesOf = ({ home, branch }: { home: boolean; branch: boolean }) => [...(home ? [HOME] : []), ...(branch ? [BRANCH] : [])]
const UNREADABLE = "No se pudo leer la configuración: hasta que responda, la tienda no lo ofrece."
export const BAR_BLOCKED_TEXT = "Configurada. Pendiente de habilitación en la tienda."

function andreaniState({ flags, andreani, rules }: StoreInputs): CarrierState {
  const effective = flags.multicarrier ? rules : DEFAULT_CARRIER_RULES
  const modalities = effective ? modalitiesOf(effective.andreani) : []
  const warnings: CarrierWarning[] = andreani.operationsSuspended
    ? [{ text: "La creación de envíos está suspendida: los pedidos vendidos no se pueden despachar.", place: { view: "andreani" } }]
    : []
  const state = (status: CarrierStatus, detail: string): CarrierState => ({ status, detail, modalities, warnings })
  if (!andreani.enabled) return state("disabled", "No se aceptan compras nuevas con Andreani.")
  if (!andreani.configured) return state("pending", "Faltan datos de la integración en el servidor.")
  if (!effective) return state("suspended", UNREADABLE)
  if (modalities.length === 0) return state("pending", "La venta está activa, pero no hay ninguna modalidad habilitada.")
  return state("active", "Se cotiza con Andreani en el momento de la compra.")
}

function beyonixState({ flags, local, schedule, now }: StoreInputs): CarrierState {
  const suspendedToday = schedule !== null && isSuspendedOn(schedule, toLocalClock(now).date)
  const warnings: CarrierWarning[] = !flags.multicarrier && suspendedToday && local.enabled
    ? [{ text: "La suspensión guardada todavía no se aplica en la tienda. Para dejar de vender ahora, desactivá la venta.", place: { view: "beyonix" } }]
    : []
  const state = (status: CarrierStatus, detail: string): CarrierState => ({ status, detail, modalities: [HOME], warnings })
  if (!local.enabled) return state("disabled", "No se ofrece. Precio, cobertura y calendario se conservan.")
  if (local.postalCodes.length === 0) return state("pending", "Falta cargar al menos un código postal.")
  if (flags.multicarrier && !schedule) return state("suspended", UNREADABLE)
  if (flags.multicarrier && suspendedToday) return state("suspended", "La cadetería está suspendida por fechas.")
  return state("active", "Se ofrece sólo en los códigos postales habilitados.")
}

function correoState({ flags, correo, rules }: StoreInputs): CarrierState {
  const effective = flags.multicarrier ? rules : DEFAULT_CARRIER_RULES
  const state = (status: CarrierStatus, detail: string, modalities: string[] = [HOME]): CarrierState => ({ status, detail, modalities, warnings: [] })
  if (correo.commercial) {
    if (!effective) return state("suspended", UNREADABLE, [])
    // Sin la base multitransporte la tienda no filtra modalidades.
    const modalities = flags.multicarrier ? modalitiesOf(effective.correoArgentino) : [HOME, BRANCH]
    return modalities.length ? state("active", "Habilitado para vender en este servidor.", modalities) : state("pending", "Habilitado, pero sin ninguna modalidad.", modalities)
  }
  switch (correo.simulator) {
    case "simulator_disabled": return state("disabled", "La simulación está desactivada. Tampoco se vende en la tienda.")
    case "no_tariff": return { ...state("pending", "Falta elegir un tarifario vigente. No se vende en la tienda."), warnings: [{ text: "Generá o activá un tarifario para poder simular.", place: { view: "correo", tool: "tarifas" } }] }
    case "invalid_tariff": return { ...state("pending", "El tarifario vigente tiene errores que impiden cotizar."), warnings: [{ text: "Revisá el tarifario vigente.", place: { view: "correo", tool: "tarifas" } }] }
    case "unknown": return state("suspended", "No se pudo consultar el estado del simulador.")
    case "ready": return state("simulation", "Cotiza con el tarifario propio, sólo para administración. La integración comercial está pendiente.")
  }
}

function promotionsOf({ shipping, local }: StoreInputs, external: boolean, localActive: boolean): string[] {
  const bonus = shipping.freeShippingMode === "full" && shipping.shippingBonusMax > 0
  return [
    ...(external && bonus ? [`Envíos nacionales: BEYONIX bonifica hasta ${formatWholeARS(shipping.shippingBonusMax)} desde ${formatWholeARS(shipping.freeShippingMinAmount)} de compra.`] : []),
    ...(external && shipping.logisticsBaseSubsidy > 0 ? [`${bonus ? "Por debajo de ese monto" : "Envíos nacionales"}: bonificación base de ${formatWholeARS(shipping.logisticsBaseSubsidy)}.`] : []),
    ...(localActive ? [local.customerPrice === 0 ? "Envío BEYONIX sin cargo." : `Envío BEYONIX a ${formatWholeARS(local.customerPrice)}, gratis desde ${formatWholeARS(local.freeThreshold)}.`] : []),
  ]
}

function barState(input: StoreInputs): StoreStatus["bar"] {
  const { announcements, flags } = input
  if (!announcements) return { status: "error", text: "No se pudo leer la configuración de la barra." }
  if (!announcements.enabled) return { status: "off", text: "Apagada: no se muestra en la tienda." }
  if (!flags.announcementBar) return { status: "blocked", text: BAR_BLOCKED_TEXT }
  const facts = commercialFacts({ shipping: input.shipping, andreaniEnabled: input.andreani.enabled, local: input.local, schedule: input.schedule ?? DEFAULT_LOCAL_SCHEDULE, rules: input.rules ?? DEFAULT_CARRIER_RULES }, input.now)
  const count = input.schedule && input.rules ? resolveAnnouncements(announcements, facts, toLocalClock(input.now)).visible.length : 0
  return count ? { status: "visible", text: `Visible en la tienda, con ${count} ${count === 1 ? "anuncio" : "anuncios"}.` } : { status: "empty", text: "Encendida, pero ahora no hay anuncios para mostrar." }
}

export function buildStoreStatus(input: StoreInputs): StoreStatus {
  const { flags } = input
  const carriers = { andreani: andreaniState(input), correo_argentino: correoState(input), beyonix: beyonixState(input) }
  const bar = barState(input)
  const shipping = (["beyonix", "correo_argentino", "andreani"] as const).flatMap((provider) => (carriers[provider].status === "active" ? [{ provider, name: SHIPPING_PROVIDER_NAMES[provider], modalities: carriers[provider].modalities }] : []))
  return {
    carriers, bar,
    customer: {
      shipping,
      promotions: promotionsOf(input, shipping.some((item) => item.provider !== "beyonix"), carriers.beyonix.status === "active"),
      pending: [
        ...(flags.multicarrier ? [] : ["Modalidades por transportista y calendario de cadetería: se guardan, pero la tienda todavía no los usa."]),
        ...(flags.checkoutSelector ? [] : ["Nuevo selector de envíos del checkout."]),
        ...(bar.status === "blocked" ? ["Barra de anuncios."] : []),
        ...(input.correo.commercial ? [] : ["Venta con Correo Argentino: la integración comercial está pendiente."]),
      ],
    },
  }
}
