import "server-only"

import { getAndreaniCommercialSettings, getSiteSettings, isFailedReadFallbackSiteSettings } from "../site-settings.ts"
import { hasShippingBonus, type ShippingBonusSettings } from "../store-config.ts"
import type { LocalDeliverySettings } from "../shipping/local-delivery.ts"
import { getLocalDeliverySettings } from "../shipping/local-delivery-settings.ts"
import { toLocalClock, type LocalDeliverySchedule } from "../shipping/local-delivery-schedule.ts"
import { DEFAULT_CARRIER_RULES, type CarrierRules } from "../shipping/multicarrier/modalities.ts"
import { getStorefrontFlags } from "../shipping/multicarrier/flags.ts"
import { loadLogisticsDocument } from "../shipping/multicarrier/config-server.ts"
import { localFacts, msUntilAnnouncementChange, resolveAnnouncements, type AnnouncementBarConfig, type CommercialFacts, type PublicAnnouncementBar } from "./announcement-bar.ts"

export interface CommercialSources {
  shipping: ShippingBonusSettings
  andreaniEnabled: boolean
  local: LocalDeliverySettings
  schedule: LocalDeliverySchedule
  rules: CarrierRules
}

/** Condiciones vigentes derivadas de las mismas fuentes que usa el checkout. */
export function commercialFacts({ shipping, andreaniEnabled, local, schedule, rules }: CommercialSources, now: Date): CommercialFacts {
  const national = andreaniEnabled && (rules.andreani.home || rules.andreani.branch) && shipping.shippingBonusMax > 0 && hasShippingBonus(shipping.freeShippingMinAmount, shipping)
  return {
    local: localFacts(local, schedule, now),
    national: national ? { bonusFrom: shipping.freeShippingMinAmount, bonusCap: shipping.shippingBonusMax } : null,
  }
}

export function buildPublicAnnouncementBar(config: AnnouncementBarConfig, sources: CommercialSources, now: Date): PublicAnnouncementBar | null {
  if (!config.enabled) return null
  const facts = commercialFacts(sources, now)
  const clock = toLocalClock(now)
  const { visible } = resolveAnnouncements(config, facts, clock)
  if (visible.length === 0) return null
  return {
    items: visible, speed: config.speed, separator: config.separator,
    coverage: facts.local ? { postalCodes: [...sources.local.postalCodes], price: sources.local.customerPrice, freeThreshold: sources.local.freeThreshold, deliveryText: facts.local.deliveryText } : null,
    serverNow: now.toISOString(),
    // Los minutos de `clock` están truncados: se descuentan los segundos ya transcurridos.
    refreshInMs: Math.max(1_000, msUntilAnnouncementChange(config, facts, clock) - (now.getTime() % 60_000)),
  }
}

export async function loadCommercialSources(rules: CarrierRules, schedule: LocalDeliverySchedule): Promise<CommercialSources> {
  const [settings, andreani, local] = await Promise.all([getSiteSettings({ fresh: true }), getAndreaniCommercialSettings(), getLocalDeliverySettings()])
  // Con valores por defecto (lectura fallida) no se anuncia nada: podrían no ser los vigentes.
  if (isFailedReadFallbackSiteSettings(settings)) throw new Error("ANNOUNCEMENTS_SETTINGS_UNAVAILABLE")
  return { shipping: settings.shipping, andreaniEnabled: andreani.enabled, local, schedule, rules }
}

/**
 * Versión para el HTML del Home, que se guarda en caché: sin lo que vence por
 * horario, porque nadie sabe cuándo se va a mostrar. El navegador la completa
 * al releer la barra.
 */
export function withoutExpiringAnnouncements(bar: PublicAnnouncementBar | null): PublicAnnouncementBar | null {
  const items = bar?.items.filter((item) => item.expiresAt === null) ?? []
  return bar && items.length ? { ...bar, items } : null
}

/** Barra del Home. Nunca lanza y, con la bandera apagada, no lee la base. */
export async function getAnnouncementBar(now = new Date()): Promise<PublicAnnouncementBar | null> {
  const flags = getStorefrontFlags()
  if (!flags.announcementBar) return null
  try {
    const { document } = await loadLogisticsDocument("announcements")
    if (!document.enabled) return null
    const [schedule, carriers] = await Promise.all([loadLogisticsDocument("local_schedule"), flags.multicarrier ? loadLogisticsDocument("carriers") : null])
    return buildPublicAnnouncementBar(document, await loadCommercialSources(carriers?.document ?? DEFAULT_CARRIER_RULES, schedule.document), now)
  } catch (error) {
    console.error("ANNOUNCEMENT_BAR_UNAVAILABLE", { message: error instanceof Error ? error.message : "unknown" })
    return null
  }
}
