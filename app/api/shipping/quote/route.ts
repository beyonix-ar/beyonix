import { NextResponse } from "next/server"

import { quoteAllCarriers } from "@/lib/shipping/multicarrier/central-quote"
import { ALL_QUOTE_CARRIERS } from "@/lib/shipping/multicarrier/central-quote-types"
import { getStorefrontFlags } from "@/lib/shipping/multicarrier/flags"
import { newQuoteId, QUOTE_ID_HEADER } from "@/lib/shipping/quote-trace"

export const dynamic = "force-dynamic"
export const revalidate = 0

const HEADERS = { "Cache-Control": "private, no-store, max-age=0" }

/** Cotización de los operadores pedidos en `carriers` (todos, si falta) para el nuevo selector. No existe (404) con la bandera apagada. */
export async function POST(request: Request) {
  if (!getStorefrontFlags().checkoutSelector) return NextResponse.json({ error: "No encontrado." }, { status: 404, headers: HEADERS })
  const payload: unknown = await request.json().catch(() => null)
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return NextResponse.json({ error: "Solicitud inválida." }, { status: 400, headers: HEADERS })
  }
  const { carriers: requested, ...quote } = payload as Record<string, unknown>
  const carriers = requested === undefined ? ALL_QUOTE_CARRIERS : ALL_QUOTE_CARRIERS.filter((carrier) => Array.isArray(requested) && requested.includes(carrier))
  if (carriers.length === 0) return NextResponse.json({ error: "Solicitud inválida." }, { status: 400, headers: HEADERS })
  const correlationId = newQuoteId()
  // Cada integración valida la solicitud con su propio normalizador.
  try {
    return NextResponse.json(await quoteAllCarriers(quote as never, { correlationId }, carriers, request.signal), { headers: { ...HEADERS, [QUOTE_ID_HEADER]: correlationId } })
  } catch (error) {
    // El navegador canceló (cambió el destino o el carrito): ya nadie espera la respuesta.
    if (request.signal.aborted) return new Response(null, { status: 499, headers: HEADERS })
    throw error
  }
}
