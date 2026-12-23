import { NextResponse } from "next/server"

import { normalizeCorreoArgentinoError } from "@/lib/correo-argentino/client"
import { quoteCorreoArgentinoCheckout } from "@/lib/correo-argentino/checkout-quote"
import { toPublicCorreoOptions } from "@/lib/shipping/multicarrier/public-options"
import { filterEnabledModalities } from "@/lib/shipping/multicarrier/storefront"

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
    const quoted = await filterEnabledModalities("correo_argentino", await quoteCorreoArgentinoCheckout(payload))
    const options = toPublicCorreoOptions(payload, quoted)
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
