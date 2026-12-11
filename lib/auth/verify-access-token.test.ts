// Regresión de verifyAccessToken con el SDK REAL (@supabase/supabase-js / auth-js 2.106.x) y un fetch controlado:
// cada categoría (token malformado, inválido, vencido, firma inválida, ausencia de token, error de red, timeout,
// indisponibilidad de Auth/JWKS, error interno) recorre las clases de error reales del SDK. Sin red.
import { test } from "node:test"
import assert from "node:assert/strict"
import { createHmac, generateKeyPairSync, sign as rsaSign } from "node:crypto"
import { createClient } from "@supabase/supabase-js"

import { accessTokenFailureResponse, verifyAccessToken, type AccessTokenVerification } from "./verify-access-token.ts"

const URL_BASE = "https://auth.example.test"
const NOW = Date.now()
const b64url = (value: string | Uint8Array) => Buffer.from(value).toString("base64url")
const SECRET = "unit-test-secret-not-real"

function hs256(payload: Record<string, unknown>, header: Record<string, unknown> = { alg: "HS256", typ: "JWT" }) {
  const data = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`
  return `${data}.${createHmac("sha256", SECRET).update(data).digest("base64url")}`
}
const claims = (extra: Record<string, unknown> = {}) => ({ sub: "11111111-1111-4111-8111-111111111111", email: "u@example.test", role: "authenticated", exp: Math.floor(NOW / 1000) + 600, ...extra })

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
const other = generateKeyPairSync("rsa", { modulusLength: 2048 })
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "test-kid", alg: "RS256", use: "sig" }
function rs256(payload: Record<string, unknown>, key = privateKey, kid = "test-kid") {
  const data = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid }))}.${b64url(JSON.stringify(payload))}`
  return `${data}.${b64url(rsaSign("sha256", Buffer.from(data), key))}`
}

type Handler = (url: string) => Promise<Response> | Response
function adminWith(handler: Handler) {
  const calls: string[] = []
  const client = createClient(URL_BASE, "service-role-unit", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: (async (input: RequestInfo | URL) => { const url = String(input); calls.push(url); return handler(url) }) as typeof fetch },
  })
  return { admin: client as never, calls }
}
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "x-supabase-api-version": "2024-01-01", ...headers } })
const userOk = () => json(200, { id: claims().sub, aud: "authenticated", role: "authenticated", email: "u@example.test" })
const fail = () => { throw new Error("no debería llamar a Auth") }

async function expectStatus(result: Promise<AccessTokenVerification>, expected: Partial<AccessTokenVerification>) {
  const value = await result
  assert.equal(value.status, expected.status)
  if ("reason" in expected) assert.equal((value as { reason?: string }).reason, (expected as { reason?: string }).reason)
  return value
}

// ── Ausencia de autenticación ──
test("sin token → missing (401)", async () => {
  const { admin, calls } = adminWith(fail)
  await expectStatus(verifyAccessToken(admin, null), { status: "missing" })
  await expectStatus(verifyAccessToken(admin, "   "), { status: "missing" })
  assert.equal(calls.length, 0)
})

// ── Token malformado: se decide localmente, sin llamar a Auth ──
for (const [name, token] of [
  ["texto que no es JWT", "broken-token"],
  ["segmento no base64url", "a.b$.c"],
  ["payload con UTF-8 inválido (caso Codex)", `${b64url('{"alg":"HS256"}')}.${b64url(Uint8Array.from([0xff, 0xfe, 0xfd]))}.sig`],
  ["payload que no es JSON", `${b64url('{"alg":"HS256"}')}.${b64url("no-json")}.sig`],
  ["header que no es JSON", `${b64url("no-json")}.${b64url("{}")}.sig`],
  ["payload que es un arreglo", `${b64url('{"alg":"HS256"}')}.${b64url("[1]")}.sig`],
  ["sin exp", hs256({ sub: "x" })],
] as const) {
  test(`malformado: ${name} → invalid/malformed (401), sin consultar Auth`, async () => {
    const { admin, calls } = adminWith(fail)
    await expectStatus(verifyAccessToken(admin, token), { status: "invalid", reason: "malformed" })
    assert.equal(calls.length, 0)
  })
}

test("vencido → invalid/expired (401), sin consultar Auth", async () => {
  const { admin, calls } = adminWith(fail)
  await expectStatus(verifyAccessToken(admin, hs256(claims({ exp: Math.floor(NOW / 1000) - 5 }))), { status: "invalid", reason: "expired" })
  assert.equal(calls.length, 0)
})

test("sin sub → invalid/missing_subject (401)", async () => {
  const { admin } = adminWith(fail)
  await expectStatus(verifyAccessToken(admin, hs256(claims({ sub: undefined }))), { status: "invalid", reason: "missing_subject" })
})

// ── Token inválido según Auth (firma simétrica → getUser) ──
test("Auth rechaza el token (403 bad_jwt) → invalid/rejected (401)", async () => {
  const { admin } = adminWith(() => json(403, { code: "bad_jwt", msg: "invalid JWT" }))
  await expectStatus(verifyAccessToken(admin, hs256(claims())), { status: "invalid", reason: "rejected" })
})
test("usuario inexistente (404 user_not_found) → invalid/rejected (401)", async () => {
  const { admin } = adminWith(() => json(404, { code: "user_not_found", msg: "User not found" }))
  await expectStatus(verifyAccessToken(admin, hs256(claims())), { status: "invalid", reason: "rejected" })
})
test("sesión cerrada (403 session_not_found) → invalid/rejected (401)", async () => {
  const { admin } = adminWith(() => json(403, { code: "session_not_found", msg: "Session not found" }))
  await expectStatus(verifyAccessToken(admin, hs256(claims())), { status: "invalid", reason: "rejected" })
})

// ── Firma inválida (clave asimétrica → JWKS) ──
test("firma RS256 inválida → invalid/bad_signature (401)", async () => {
  const { admin } = adminWith((url) => (url.endsWith("/.well-known/jwks.json") ? json(200, { keys: [jwk] }) : fail()))
  await expectStatus(verifyAccessToken(admin, rs256(claims(), other.privateKey)), { status: "invalid", reason: "bad_signature" })
})
test("firma RS256 válida → valid sin llamar a getUser", async () => {
  const { admin, calls } = adminWith((url) => (url.endsWith("/.well-known/jwks.json") ? json(200, { keys: [jwk] }) : fail()))
  const value = await verifyAccessToken(admin, rs256(claims()))
  assert.deepEqual(value, { status: "valid", claims: { sub: claims().sub, email: "u@example.test" } })
  assert.ok(calls.every((url) => url.endsWith("/.well-known/jwks.json")))
})

// ── Infraestructura: NUNCA 401 ──
test("error de red hacia Auth (getUser) → unavailable/network (503)", async () => {
  const { admin } = adminWith(() => { throw new TypeError("fetch failed") })
  await expectStatus(verifyAccessToken(admin, hs256(claims())), { status: "unavailable", reason: "network" })
})
test("error de red hacia JWKS (clave no cacheada) → unavailable/network (503)", async () => {
  const { admin } = adminWith(() => { throw new TypeError("fetch failed: ECONNREFUSED") })
  await expectStatus(verifyAccessToken(admin, rs256(claims(), privateKey, "kid-no-cacheado")), { status: "unavailable", reason: "network" })
})
test("JWKS ya cacheado por el SDK + red caída → valid (la verificación no depende de la red)", async () => {
  const { admin, calls } = adminWith(() => { throw new TypeError("fetch failed") })
  const value = await verifyAccessToken(admin, rs256(claims()))
  assert.equal(value.status, "valid")
  assert.equal(calls.length, 0)
})
for (const status of [502, 503, 504]) {
  test(`Auth responde ${status} → unavailable/auth_service (503)`, async () => {
    const { admin } = adminWith(() => new Response("<html>bad gateway</html>", { status, headers: { "content-type": "text/html" } }))
    await expectStatus(verifyAccessToken(admin, hs256(claims())), { status: "unavailable", reason: "auth_service" })
  })
}
test("Auth responde 500 con JSON → unavailable/auth_service (503)", async () => {
  const { admin } = adminWith(() => json(500, { code: "unexpected_failure", msg: "db down" }))
  await expectStatus(verifyAccessToken(admin, hs256(claims())), { status: "unavailable", reason: "auth_service" })
})
test("Auth limita (429) → unavailable/auth_service (503)", async () => {
  const { admin } = adminWith(() => json(429, { code: "over_request_rate_limit", msg: "rate limit" }))
  await expectStatus(verifyAccessToken(admin, hs256(claims())), { status: "unavailable", reason: "auth_service" })
})
test("Auth devuelve un cuerpo no JSON (proxy) → unavailable/auth_service (503)", async () => {
  const { admin } = adminWith(() => new Response("<html>login portal</html>", { status: 401, headers: { "content-type": "text/html" } }))
  await expectStatus(verifyAccessToken(admin, hs256(claims())), { status: "unavailable", reason: "auth_service" })
})
test("Auth no responde → unavailable/timeout (503)", async () => {
  const { admin } = adminWith(() => new Promise<Response>(() => {}))
  await expectStatus(verifyAccessToken(admin, hs256(claims()), { timeoutMs: 50 }), { status: "unavailable", reason: "timeout" })
})

// ── Error interno inesperado: 500, nunca "token inválido" ──
test("excepción inesperada del SDK (no AuthError) → error (500)", async () => {
  const admin = { auth: { getClaims: async () => { throw new TypeError("x is not a function") } } } as never
  await expectStatus(verifyAccessToken(admin, hs256(claims())), { status: "error" })
})
test("AuthError desconocido → error (500)", async () => {
  const admin = { auth: { getClaims: async () => ({ data: null, error: { name: "AuthWeakPasswordError", status: 422 } }) } } as never
  await expectStatus(verifyAccessToken(admin, hs256(claims())), { status: "error" })
})

// ── getClaims es la autoridad ──
test("lo que getClaims acepta es válido: la lectura local nunca rechaza antes que el SDK", async () => {
  // Mismo doble que usan las pruebas de rutas del repositorio (token opaco, claims sin exp).
  const admin = { auth: { getClaims: async () => ({ data: { claims: { sub: "actor" } }, error: null }) } } as never
  assert.deepEqual(await verifyAccessToken(admin, "test-token"), { status: "valid", claims: { sub: "actor", email: null } })
})
test("Auth caído + token cuya estructura ya lo invalida → invalid (401), nunca 503", async () => {
  const unavailable = { name: "AuthRetryableFetchError", status: 0, message: "fetch failed" }
  const admin = { auth: { getClaims: async () => ({ data: null, error: unavailable }) } } as never
  await expectStatus(verifyAccessToken(admin, "broken-token"), { status: "invalid", reason: "malformed" })
  await expectStatus(verifyAccessToken(admin, hs256(claims({ exp: Math.floor(NOW / 1000) - 5 }))), { status: "invalid", reason: "expired" })
  await expectStatus(verifyAccessToken(admin, hs256(claims())), { status: "unavailable", reason: "network" })
})

// ── Token válido ──
test("token válido (getUser OK) → valid con sub y email", async () => {
  const { admin } = adminWith(() => userOk())
  assert.deepEqual(await verifyAccessToken(admin, hs256(claims())), { status: "valid", claims: { sub: claims().sub, email: "u@example.test" } })
})
test("token válido sin email → email null", async () => {
  const { admin } = adminWith(() => userOk())
  assert.deepEqual(await verifyAccessToken(admin, hs256(claims({ email: undefined }))), { status: "valid", claims: { sub: claims().sub, email: null } })
})

// ── Respuestas HTTP: códigos correctos y sin información interna ──
test("respuestas: 401/503/500 con cuerpo fijo, sin token ni detalles", async () => {
  const token = hs256(claims())
  const cases: [Exclude<AccessTokenVerification, { status: "valid" }>, number][] = [
    [{ status: "missing" }, 401],
    [{ status: "invalid", reason: "malformed" }, 401],
    [{ status: "invalid", reason: "expired" }, 401],
    [{ status: "invalid", reason: "bad_signature" }, 401],
    [{ status: "unavailable", reason: "network" }, 503],
    [{ status: "unavailable", reason: "timeout" }, 503],
    [{ status: "error" }, 500],
  ]
  for (const [verification, status] of cases) {
    const response = accessTokenFailureResponse(verification)
    assert.equal(response.status, status)
    const text = await response.text()
    assert.ok(!text.includes(token) && !/reason|network|timeout|malformed|expired|signature|stack/i.test(text), text)
    if (status === 503) assert.equal(response.headers.get("retry-after"), "30")
  }
})
