import { NextResponse } from "next/server"

import { deleteCustomerAccount } from "@/lib/account/customer-account-deletion"
import { createAdminClient } from "@/lib/supabase/admin"

function getBearerToken(request: Request) {
  return request.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim()
}

export async function DELETE(request: Request) {
  const token = getBearerToken(request)

  if (!token) {
    return NextResponse.json({ error: "No autorizado." }, { status: 401 })
  }

  const admin = createAdminClient()
  const { data: userData, error: userError } = await admin.auth.getUser(token)
  const user = userData.user

  if (userError || !user) {
    return NextResponse.json({ error: "Sesión inválida." }, { status: 401 })
  }

  // Verificación, desvinculación de pedidos y borrado en una sola transacción:
  // una baja rechazada no deja el perfil ni los pedidos a medio eliminar.
  const result = await deleteCustomerAccount(admin, user.id)

  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: result.status })
  }

  return NextResponse.json({ ok: true })
}
