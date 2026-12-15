import type { CorreoArgentinoQuoteRawOption } from "../andreani/checkout-quote-client.ts"
import {
  getCheckoutShippingOptionKey,
  type CheckoutShippingModality,
  type CheckoutShippingOptionKey,
  type CheckoutShippingServiceKey,
} from "./checkout-shipping-options.ts"

/**
 * Opciones de Correo Argentino para el checkout, con nombres genéricos (sin
 * marca): "Envío a domicilio"/"Entrega en sucursal" + "Envío clásico"/"Envío
 * expreso". Descarta cualquier opción incompleta: sin precio oficial, token o
 * sucursales válidas no se ofrece nada.
 */

export interface CarrierCheckoutBranch {
  /** Código de sucursal del transportista (p. ej. "B0107"). */
  id: string
  nombre: string
  direccion: string
  localidad: string | null
  codigoPostal: string | null
  quoteToken: string
}

export interface CorreoArgentinoCheckoutOptionView {
  key: CheckoutShippingOptionKey
  provider: "correo_argentino"
  service: CheckoutShippingServiceKey
  type: CheckoutShippingModality
  label: string
  description: string
  price: number
  quoteToken: string
  carrierBranches?: CarrierCheckoutBranch[]
}

export const CHECKOUT_SERVICE_LABELS: Record<CheckoutShippingServiceKey, string> = {
  clasico: "Envío clásico",
  expreso: "Envío expreso",
}

const BRANCH_CODE = /^[A-Z][A-Z0-9]{1,15}$/

function deliveryDaysText(days: CorreoArgentinoQuoteRawOption["deliveryDays"]) {
  const min = typeof days?.min === "number" && days.min > 0 ? Math.round(days.min) : null
  const max = typeof days?.max === "number" && days.max > 0 ? Math.round(days.max) : null
  if (min !== null && max !== null && max > min) return `Entrega estimada: ${min} a ${max} días`
  const single = max ?? min
  if (single === null) return null
  return `Entrega estimada: ${single} ${single === 1 ? "día" : "días"}`
}

export function mapCorreoArgentinoCheckoutOptions(raw: readonly CorreoArgentinoQuoteRawOption[]): CorreoArgentinoCheckoutOptionView[] {
  return raw.flatMap<CorreoArgentinoCheckoutOptionView>((option) => {
    const price = Number(option.price)
    const service: CheckoutShippingServiceKey | null =
      option.service === "clasico" ? "clasico" : option.service === "expreso" ? "expreso" : null
    const type: CheckoutShippingModality | null =
      option.type === "domicilio" ? "domicilio" : option.type === "sucursal" ? "sucursal" : null
    if (!service || !type || !Number.isFinite(price) || price <= 0) return []
    const description = [CHECKOUT_SERVICE_LABELS[service], deliveryDaysText(option.deliveryDays)].filter(Boolean).join(" · ")
    const base = {
      key: getCheckoutShippingOptionKey("correo_argentino", type, service),
      provider: "correo_argentino" as const,
      service,
      type,
      label: type === "domicilio" ? "Envío a domicilio" : "Entrega en sucursal",
      description,
      price,
    }
    if (type === "domicilio") {
      return typeof option.quoteToken === "string" && option.quoteToken ? [{ ...base, quoteToken: option.quoteToken }] : []
    }
    const branches = (option.branches ?? []).flatMap<CarrierCheckoutBranch>((branch) =>
      typeof branch.id === "string" && BRANCH_CODE.test(branch.id) && typeof branch.quoteToken === "string" && branch.quoteToken && branch.nombre
        ? [{
            id: branch.id,
            nombre: branch.nombre,
            direccion: branch.direccion ?? "",
            localidad: branch.localidad ?? null,
            codigoPostal: branch.codigoPostal ?? null,
            quoteToken: branch.quoteToken,
          }]
        : [],
    )
    // Sin sucursales del destino no hay "Entrega en sucursal" de este servicio.
    return branches.length ? [{ ...base, quoteToken: branches[0].quoteToken, carrierBranches: branches }] : []
  })
}
