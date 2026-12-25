"use client"

import type { ReactNode } from "react"

import { adminJson } from "@/app/admin/sections/facturacion-manual/manual-invoice-client"
import { invalidateSiteSettingsClientCache } from "@/hooks/use-site-settings"
import { CARRIERS_API } from "./carriers-api"
import { Switch } from "./carriers-ui"
import type { ChangeRequest } from "./change-confirm"

type SellableCarrier = "andreani" | "beyonix"
const NAMES: Record<SellableCarrier, string> = { andreani: "Andreani", beyonix: "Envío BEYONIX" }
const sale = (enabled: boolean) => (enabled ? "Activada" : "Desactivada")

/** Consecuencia real de cada cambio, sin prometer que "no pasa nada". */
function consequence(carrier: SellableCarrier, next: boolean) {
  if (next) return "Los clientes van a poder elegirlo desde ahora, en los destinos que cubre."
  return carrier === "andreani"
    ? "Los clientes dejan de verlo y quien ya lo tenga elegido va a tener que elegir otro envío. Los pedidos ya vendidos se siguen despachando: para frenarlos existe “Suspender envíos”."
    : "Los clientes dejan de verlo y quien ya lo tenga elegido va a tener que elegir otro envío. Los pedidos locales ya vendidos siguen en Despachos y hay que entregarlos. Precio, cobertura y umbral se conservan."
}

/** Venta de un operador: único interruptor. Afecta a la tienda al confirmarlo, con cualquier bandera. */
export function SaleControl({ carrier, enabled, description, confirmChange, onChanged }: {
  carrier: SellableCarrier
  enabled: boolean
  description?: ReactNode
  confirmChange: (request: ChangeRequest) => void
  onChanged: () => Promise<void>
}) {
  return (
    <div data-sale-control={carrier}>
      <Switch
        label={`Vender con ${NAMES[carrier]}`}
        description={description ?? "Afecta a los clientes apenas lo confirmás."}
        checked={enabled}
        onChange={(next) => confirmChange({
          title: `${next ? "Activar" : "Desactivar"} ${NAMES[carrier]}`,
          changes: [{ label: `Venta con ${NAMES[carrier]}`, before: sale(enabled), after: sale(next) }],
          consequence: consequence(carrier, next),
          live: true,
          confirmLabel: next ? "Activar" : "Desactivar",
          tone: next ? "primary" : "destructive",
          action: async () => {
            await adminJson(CARRIERS_API, { method: "PATCH", body: JSON.stringify({ carrier, enabled: next }) })
            invalidateSiteSettingsClientCache()
            await onChanged()
          },
        })}
      />
    </div>
  )
}
