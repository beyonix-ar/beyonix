import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import {
  SIGNUP_CONNECTIVITY_ERROR,
  SIGNUP_EXISTING_EMAIL_ERROR,
  SIGNUP_INTERNAL_ERROR,
  mapSignupError,
} from "./signup-errors.ts"

test("email ya registrado: asociado al campo email, con la acción a seguir", () => {
  assert.deepEqual(mapSignupError({ code: "user_already_exists", message: "User already registered", status: 422 }), {
    field: "email",
    error: SIGNUP_EXISTING_EMAIL_ERROR,
  })
  assert.equal(mapSignupError({ message: "User already registered" }).field, "email")
})

test("\"Database error saving new user\" (trigger, almacenamiento, restricción o usuario repetido: GoTrue no distingue) queda GENERAL, nunca en Usuario", () => {
  for (const status of [500, undefined]) {
    const result = mapSignupError({ message: "Database error saving new user", status, code: "unexpected_failure" })
    assert.deepEqual(result, { error: SIGNUP_INTERNAL_ERROR })
  }
  assert.equal(SIGNUP_INTERNAL_ERROR, "No pudimos completar tu registro. Tus datos se conservaron. Intentá nuevamente en unos instantes.")
  assert.doesNotMatch(SIGNUP_INTERNAL_ERROR, /Database|profiles|unique|23505|usuario/i)
})

test("ningún error del proveedor se atribuye a Usuario: no hay evidencia confiable de esa causa", () => {
  for (const error of [
    { message: "Database error saving new user", status: 500 },
    { message: 'duplicate key value violates unique constraint "profiles_username_lower_unique"', status: 500 },
    { message: "Database error saving new user", name: "AuthApiError" },
    { message: "Internal Server Error", status: 500 },
    { message: "unexpected response", name: "AuthUnknownError" },
  ]) {
    const result = mapSignupError(error)
    assert.notEqual(result.field, "username", error.message)
    assert.doesNotMatch(result.error, /duplicate|constraint|profiles|unique|SQL/i, error.message)
  }
})

test("timeouts y gateway (502/503/504): conectividad, reintentable", () => {
  for (const status of [502, 503, 504]) {
    assert.deepEqual(mapSignupError({ message: "Gateway Timeout", status }), { error: SIGNUP_CONNECTIVITY_ERROR })
  }
})

test("rate limit y fallo de envío de correo: mensajes generales, sin campo", () => {
  for (const error of [{ code: "over_email_send_rate_limit" }, { status: 429, message: "Too many requests" }]) {
    const result = mapSignupError(error)
    assert.equal(result.field, undefined)
    assert.match(result.error, /demasiados correos/)
  }
  assert.match(mapSignupError({ message: "Error sending confirmation email", status: 500 }).error, /correo de confirmación/)
})

test("conectividad (supabase-js devuelve AuthRetryableFetchError / status 0): mensaje de conexión, conserva los datos", () => {
  assert.deepEqual(mapSignupError({ name: "AuthRetryableFetchError", message: "Failed to fetch", status: 0 }), { error: SIGNUP_CONNECTIVITY_ERROR })
  assert.match(SIGNUP_CONNECTIVITY_ERROR, /tus datos siguen cargados/)
})

test("cualquier otro error: mensaje genérico; nunca el texto crudo del proveedor", () => {
  const raw = 'duplicate key value violates unique constraint "profiles_pkey"'
  const result = mapSignupError({ message: raw, status: 400 })
  assert.equal(result.field, undefined)
  assert.doesNotMatch(result.error, /duplicate|constraint|profiles/)
})

test("register() del contexto usa este mapeo (un solo lugar)", () => {
  const context = readFileSync("context/auth-context.tsx", "utf8")
  assert.match(context, /\.\.\.mapSignupError\(error\)/)
  assert.doesNotMatch(context, /"Ya existe una cuenta con ese email\./)
})
