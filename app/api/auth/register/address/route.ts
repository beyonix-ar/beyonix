import { NextResponse } from "next/server"

import { checkCheckoutDestination } from "@/lib/andreani/checkout-destinations"
import { normalizeArgentinePostalCode } from "@/lib/validation/account-fields"

export const dynamic = "force-dynamic"

/**
 * Comprobación del domicilio ANTES de crear la cuenta: `signUp` crea el
 * usuario y su perfil en la misma operación, así que rechazarlo después
 * dejaría una cuenta a medias.
 */
export async function POST(request: Request) {
  const headers = { "Cache-Control": "no-store" }
  const body: unknown = await request.json().catch(() => null)
  const text = (key: string) => {
    const value: unknown = typeof body === "object" && body !== null ? Reflect.get(body, key) : undefined
    return typeof value === "string" && value.length <= 120 ? value : ""
  }
  const check = await checkCheckoutDestination({ province: text("province"), locality: text("locality"), postalCode: normalizeArgentinePostalCode(text("postalCode")) })
  return check.status === "conflict"
    ? NextResponse.json({ field: "postalCode", error: check.message }, { status: 400, headers })
    : NextResponse.json({ ok: true, status: check.status }, { headers })
}
