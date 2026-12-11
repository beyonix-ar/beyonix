import type { createAdminClient } from "@/lib/supabase/admin"

type AdminClient = ReturnType<typeof createAdminClient>

export interface VerifiedAccessTokenClaims {
  sub: string
  email: string | null
}

/**
 * Resultado de verificar un access token, separando lo que es un problema DEL
 * TOKEN (el cliente tiene que volver a autenticarse: 401) de lo que es un
 * problema DE INFRAESTRUCTURA (no se pudo verificar: 503) y de un error
 * interno inesperado (500). En ningún caso distinto de `valid` se concede
 * acceso (fail-closed).
 *
 * - `missing`: no hay token.
 * - `invalid`: token malformado, con firma inválida, vencido, sin `sub`, o
 *   rechazado por el servicio Auth (sesión/usuario inexistente).
 * - `unavailable`: el servicio Auth/JWKS no respondió (red, timeout, 5xx,
 *   429, respuesta no JSON).
 * - `error`: excepción inesperada (nunca se interpreta como "token inválido").
 */
export type AccessTokenVerification =
  | { status: "valid"; claims: VerifiedAccessTokenClaims }
  | { status: "missing" }
  | { status: "invalid"; reason: AccessTokenInvalidReason }
  | { status: "unavailable"; reason: AccessTokenUnavailableReason }
  | { status: "error" }

export type AccessTokenInvalidReason =
  | "malformed"
  | "expired"
  | "bad_signature"
  | "rejected"
  | "missing_subject"

export type AccessTokenUnavailableReason = "network" | "timeout" | "auth_service"

/** Tope de espera de la verificación (JWKS o getUser); pasado esto es infraestructura, no token. */
export const ACCESS_TOKEN_VERIFY_TIMEOUT_MS = 8_000

const BASE64URL = /^[A-Za-z0-9_-]*$/
/** Códigos de GoTrue que significan "este token/sesión no sirve" (no una caída). */
const REJECTED_TOKEN_CODES = new Set([
  "bad_jwt",
  "no_authorization",
  "session_not_found",
  "session_expired",
  "user_not_found",
  "user_banned",
  "refresh_token_not_found",
])

class VerificationTimeoutError extends Error {
  constructor() {
    super("access token verification timeout")
    this.name = "VerificationTimeoutError"
  }
}

function decodeSegment(segment: string): unknown {
  const base64 = segment.replace(/-/g, "+").replace(/_/g, "/")
  const bytes = Buffer.from(base64 + "=".repeat((4 - (base64.length % 4)) % 4), "base64")
  // fatal: una secuencia UTF-8 inválida es un token malformado, no un fallo del servidor.
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

/**
 * Problema estructural del token, para CLASIFICAR una falla de getClaims. El
 * decodificador de @supabase/auth-js lanza errores comunes (no AuthError) ante
 * un token vencido, sin `exp`, con UTF-8 o JSON inválido: sin esta lectura
 * local esos casos parecerían un error interno. Nunca concede acceso ni
 * reemplaza a getClaims, que es quien decide (firma, vencimiento, sesión).
 */
function localTokenProblem(token: string, nowSeconds: number): AccessTokenInvalidReason | null {
  const parts = token.split(".")
  if (parts.length !== 3 || parts.some((part) => !part || !BASE64URL.test(part))) return "malformed"
  let header: unknown
  let payload: unknown
  try {
    header = decodeSegment(parts[0])
    payload = decodeSegment(parts[1])
  } catch {
    return "malformed"
  }
  if (!isPlainObject(header) || !isPlainObject(payload)) return "malformed"
  const exp = payload.exp
  if (typeof exp !== "number" || !Number.isFinite(exp)) return "malformed"
  if (exp <= nowSeconds) return "expired"
  if (typeof payload.sub !== "string" || !payload.sub) return "missing_subject"
  return null
}

function errorName(error: unknown) {
  return isPlainObject(error) || error instanceof Error ? String((error as { name?: unknown }).name ?? "") : ""
}

/** Clasifica un AuthError que getClaims devolvió como `{ error }` (o lanzó). */
function classifyAuthError(error: unknown, localProblem: AccessTokenInvalidReason | null): AccessTokenVerification {
  const name = errorName(error)
  const record = (isPlainObject(error) || error instanceof Error ? error : {}) as {
    status?: unknown
    code?: unknown
    message?: unknown
  }
  const status = Number(record.status)
  const code = typeof record.code === "string" ? record.code : ""

  // Red caída, 5xx del servicio Auth, o respuesta no JSON (proxy/HTML): no se pudo verificar.
  if (name === "AuthRetryableFetchError") {
    return { status: "unavailable", reason: status > 0 ? "auth_service" : "network" }
  }
  if (name === "AuthUnknownError") return { status: "unavailable", reason: "auth_service" }

  if (name === "AuthInvalidJwtError") {
    const message = typeof record.message === "string" ? record.message : ""
    return { status: "invalid", reason: /signature/i.test(message) ? "bad_signature" : "malformed" }
  }
  if (name === "AuthSessionMissingError") return { status: "invalid", reason: "rejected" }

  if (name === "AuthApiError") {
    if (status === 429 || status >= 500) return { status: "unavailable", reason: "auth_service" }
    if (REJECTED_TOKEN_CODES.has(code) || status === 401 || status === 403) {
      return { status: "invalid", reason: code === "session_expired" ? "expired" : "rejected" }
    }
    // Otro 4xx del servicio Auth: es del token sólo si su estructura ya lo
    // invalida; si no, no es atribuible al cliente con certeza -> error,
    // nunca acceso ni "token inválido".
    return localProblem ? { status: "invalid", reason: localProblem } : { status: "error" }
  }

  return { status: "error" }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new VerificationTimeoutError()), timeoutMs)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/**
 * Verifica un access token de Supabase (firma, expiración y vigencia vía
 * `auth.getClaims`). Nunca registra ni devuelve el token ni su contenido.
 */
export async function verifyAccessToken(
  admin: AdminClient,
  token: string | null | undefined,
  options: { now?: () => number; timeoutMs?: number } = {},
): Promise<AccessTokenVerification> {
  const trimmed = typeof token === "string" ? token.trim() : ""
  if (!trimmed) return { status: "missing" }

  const nowSeconds = Math.floor((options.now ?? Date.now)() / 1000)
  const localProblem = () => localTokenProblem(trimmed, nowSeconds)

  // getClaims decide siempre (firma, vencimiento y, con firma simétrica,
  // vigencia vía getUser). Un token malformado o vencido falla dentro del SDK
  // ANTES de usar la red, así que una caída de Auth nunca lo convierte en 503.
  // Ante cualquier falla, un token cuya estructura ya lo invalida (malformado,
  // vencido, sin `sub`) es 401 aunque Auth no responda: nunca podría ser válido.
  let result: Awaited<ReturnType<AdminClient["auth"]["getClaims"]>>
  try {
    result = await withTimeout(admin.auth.getClaims(trimmed), options.timeoutMs ?? ACCESS_TOKEN_VERIFY_TIMEOUT_MS)
  } catch (error) {
    const problem = localProblem()
    if (problem) return { status: "invalid", reason: problem }
    if (error instanceof VerificationTimeoutError) return { status: "unavailable", reason: "timeout" }
    if (errorName(error).startsWith("Auth")) return classifyAuthError(error, null)
    // El token pudo vencer entre la lectura local y la del SDK.
    if (error instanceof Error && error.message === "JWT has expired") return { status: "invalid", reason: "expired" }
    return { status: "error" }
  }

  if (result.error) {
    const problem = localProblem()
    return problem ? { status: "invalid", reason: problem } : classifyAuthError(result.error, null)
  }

  const claims = result.data?.claims
  if (!claims || typeof claims.sub !== "string" || !claims.sub) {
    return { status: "invalid", reason: "missing_subject" }
  }

  return {
    status: "valid",
    claims: {
      sub: claims.sub,
      email: typeof claims.email === "string" ? claims.email : null,
    },
  }
}

/** Respuesta HTTP (sin detalles internos) para un resultado distinto de `valid`. */
export function accessTokenFailureResponse(
  verification: Exclude<AccessTokenVerification, { status: "valid" }>,
): Response {
  if (verification.status === "unavailable") {
    return Response.json(
      { error: "No se pudo verificar la sesión. Intentá de nuevo en unos minutos." },
      { status: 503, headers: { "Retry-After": "30", "Cache-Control": "no-store" } },
    )
  }
  if (verification.status === "error") {
    return Response.json({ error: "Error interno." }, { status: 500, headers: { "Cache-Control": "no-store" } })
  }
  return Response.json({ error: "No autorizado." }, { status: 401, headers: { "Cache-Control": "no-store" } })
}

/** Registro seguro de fallas de verificación: sólo categoría y motivo, nunca el token. */
export function logAccessTokenFailure(scope: string, verification: AccessTokenVerification) {
  if (verification.status === "unavailable" || verification.status === "error") {
    console.error(`${scope}_AUTH_VERIFY_${verification.status.toUpperCase()}`, {
      reason: verification.status === "unavailable" ? verification.reason : "unexpected",
    })
  }
}
