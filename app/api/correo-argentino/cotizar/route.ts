import { NextResponse } from "next/server"

import { createCheckoutShippingQuoteToken } from "@/lib/cart/checkout-shipping"
import { normalizeCorreoArgentinoError } from "@/lib/correo-argentino/client"
import { quoteCorreoArgentinoCheckout } from "@/lib/correo-argentino/checkout-quote"

export const dynamic = "force-dynamic"
export const revalidate = 0

const NO_STORE_HEADERS = { "Cache-Control": "private, no-store, max-age=0" }

/**
 * Cotización de Correo Argentino para el checkout. Sólo responde opciones
 * cuando el transportista está habilitado en el servidor; el navegador recibe
 * campos públicos y un token cifrado por opción (y por sucursal) que vence
 * antes que la tarifa oficial (`validTo`).
 */
export async function POST(request: Request) {
  try {
    const payload = await request.json()
    const quoted = await quoteCorreoArgentinoCheckout(payload)
    const now = Date.now()
    const options = quoted.map((option) => {
      const tokenOption = {
        provider: option.provider,
        service: option.service,
        type: option.type,
        price: option.price,
        costCharged: option.costCharged,
        pricing: option.pricing,
        estimate: option.estimate,
      }
      const ttlMs = Math.max(1, option.validUntil - now)
      const branches = option.type === "sucursal"
        ? option.branches?.map((branch) => ({
            ...branch,
            quoteToken: createCheckoutShippingQuoteToken({ ...payload, sucursalId: branch.id }, tokenOption, { now, ttlMs }),
          }))
        : undefined
      return {
        service: option.service,
        type: option.type,
        price: option.price,
        costCharged: option.costCharged,
        deliveryDays: option.deliveryDays,
        branches,
        quoteToken: option.type === "sucursal"
          ? branches?.[0]?.quoteToken
          : createCheckoutShippingQuoteToken({ ...payload, sucursalId: null }, tokenOption, { now, ttlMs }),
      }
    })
    return NextResponse.json({ ok: true, options }, { headers: NO_STORE_HEADERS })
  } catch (error) {
    const safe = normalizeCorreoArgentinoError(error)
    const disabled = safe.code === "CONFIGURATION_ERROR" || safe.code === "PRODUCTION_BLOCKED"
    const status = safe.code === "VALIDATION_ERROR" ? 400 : disabled ? 503 : safe.code === "TIMEOUT" || safe.code === "SERVICE_UNAVAILABLE" ? 504 : 502
    const message = safe.code === "VALIDATION_ERROR"
      ? safe.message
      : disabled
        ? "Este servicio de envío no está disponible temporalmente."
        : safe.code === "TIMEOUT"
          ? "La cotización tardó demasiado. Intentá nuevamente."
          : "No pudimos calcular el envío. Intentá nuevamente."
    return NextResponse.json({ ok: false, code: safe.code, message }, { status, headers: NO_STORE_HEADERS })
  }
}
