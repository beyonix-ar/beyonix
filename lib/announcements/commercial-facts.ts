import { hasShippingBonus, type ShippingBonusSettings } from "../store-config.ts"
import type { LocalDeliverySettings } from "../shipping/local-delivery.ts"
import type { LocalDeliverySchedule } from "../shipping/local-delivery-schedule.ts"
import type { CarrierRules } from "../shipping/multicarrier/modalities.ts"
import { localFacts, type CommercialFacts } from "./announcement-bar.ts"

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
