import "server-only"

import { createCheckoutShippingQuoteToken } from "../../cart/checkout-shipping.ts"
import type { quoteAndreaniCheckout } from "../../andreani/checkout-quote.ts"
import type { quoteCorreoArgentinoCheckout } from "../../correo-argentino/checkout-quote.ts"

/**
 * Opciones que viajan al navegador (lista blanca) con su token firmado: la
 * tarifa del proveedor, el recargo y la estimación de bultos quedan cifrados.
 * Las usan las rutas de cada transportista y la cotización centralizada.
 */
type Payload = Parameters<typeof createCheckoutShippingQuoteToken>[0]

export function toPublicAndreaniOptions(payload: Payload, quoted: Awaited<ReturnType<typeof quoteAndreaniCheckout>>) {
  return quoted.map((option) => {
    const tokenOption = { type: option.type, price: option.price, costCharged: option.costCharged, pricing: option.pricing, estimate: option.estimate }
    const branches = option.type === "sucursal" ? option.branches?.map((branch) => ({
      ...branch,
      quoteToken: createCheckoutShippingQuoteToken({ ...payload, sucursalId: branch.id }, tokenOption),
    })) : undefined
    return {
      type: option.type,
      price: option.price,
      costCharged: option.costCharged,
      branches,
      quoteToken: option.type === "sucursal" ? branches?.[0]?.quoteToken : createCheckoutShippingQuoteToken({ ...payload, sucursalId: null }, tokenOption),
    }
  })
}

/** El token de Correo vence antes que la tarifa oficial (`validUntil`). */
export function toPublicCorreoOptions(payload: Payload, quoted: Awaited<ReturnType<typeof quoteCorreoArgentinoCheckout>>, now = Date.now()) {
  return quoted.map((option) => {
    const tokenOption = { provider: option.provider, service: option.service, type: option.type, price: option.price, costCharged: option.costCharged, pricing: option.pricing, estimate: option.estimate }
    const ttlMs = Math.max(1, option.validUntil - now)
    const branches = option.type === "sucursal" ? option.branches?.map((branch) => ({
      ...branch,
      quoteToken: createCheckoutShippingQuoteToken({ ...payload, sucursalId: branch.id }, tokenOption, { now, ttlMs }),
    })) : undefined
    return {
      service: option.service,
      type: option.type,
      price: option.price,
      costCharged: option.costCharged,
      deliveryDays: option.deliveryDays,
      branches,
      quoteToken: option.type === "sucursal" ? branches?.[0]?.quoteToken : createCheckoutShippingQuoteToken({ ...payload, sucursalId: null }, tokenOption, { now, ttlMs }),
    }
  })
}
