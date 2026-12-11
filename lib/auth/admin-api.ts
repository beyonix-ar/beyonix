import { createAdminClient } from "@/lib/supabase/admin"
import {
  isInternalRole,
  isUserRole,
  type UserRole,
} from "@/lib/auth/roles"
import {
  accessTokenFailureResponse,
  logAccessTokenFailure,
  verifyAccessToken,
} from "@/lib/auth/verify-access-token"

export interface AdminApiAuth {
  admin: ReturnType<typeof createAdminClient>
  user: {
    id: string
    email: string | null
  }
  profile: {
    id: string
    email: string | null
    rol: UserRole
  }
}

export async function requireInternalUser(
  request: Request,
  allowedRoles?: UserRole[]
): Promise<AdminApiAuth | { error: Response }> {
  const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim()

  if (!token) {
    return {
      error: Response.json({ error: "No autorizado." }, { status: 401 }),
    }
  }

  const admin = createAdminClient()
  // getClaims() verifica firma y expiración. Con claves asimétricas reutiliza
  // el JWKS cacheado; si el token usa firma simétrica, el SDK vuelve de forma
  // segura a getUser(). El rol efectivo siempre se relee desde `profiles`.
  // Token malformado, vencido, con firma inválida o rechazado por Auth: 401.
  // Auth/JWKS sin respuesta (red, timeout, 5xx): 503. Excepción inesperada:
  // 500. Nunca se concede acceso si la identidad no quedó verificada.
  const verification = await verifyAccessToken(admin, token)

  if (verification.status !== "valid") {
    logAccessTokenFailure("ADMIN_API", verification)
    return { error: accessTokenFailureResponse(verification) }
  }

  const claims = verification.claims

  const user = {
    id: claims.sub,
    email: claims.email,
  }

  const { data: profile, error: profileError } = await admin
    .from("profiles")
    .select("id, email, rol")
    .eq("id", user.id)
    .single()

  const role = profile?.rol

  // Sin perfil (PGRST116 de .single()) es "sin permisos" (403); cualquier otro
  // error de la base es infraestructura: no se puede decidir el rol -> 503,
  // nunca un 403 que aparente falta de permisos ni un acceso concedido.
  if (profileError && profileError.code !== "PGRST116") {
    console.error("ADMIN_API_PROFILE_LOOKUP_UNAVAILABLE", { code: profileError.code || null })
    return {
      error: Response.json(
        { error: "No se pudo verificar la sesión. Intentá de nuevo en unos minutos." },
        { status: 503, headers: { "Retry-After": "30", "Cache-Control": "no-store" } },
      ),
    }
  }

  if (
    profileError ||
    !profile ||
    !isUserRole(role) ||
    !isInternalRole(role) ||
    (allowedRoles && !allowedRoles.includes(role))
  ) {
    return {
      error: Response.json({ error: "Acceso denegado." }, { status: 403 }),
    }
  }

  return {
    admin,
    user,
    profile: {
      id: profile.id,
      email: profile.email,
      rol: role,
    },
  }
}
