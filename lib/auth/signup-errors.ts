import type { RegisterField } from "../validation/account-fields.ts"

export const SIGNUP_CONNECTIVITY_ERROR =
  "No pudimos conectarnos para crear la cuenta. Revisá tu conexión e intentá nuevamente; tus datos siguen cargados."

export const SIGNUP_EXISTING_EMAIL_ERROR =
  "Ya existe una cuenta con ese email. Iniciá sesión o recuperá tu contraseña."

export const SIGNUP_INTERNAL_ERROR =
  "No pudimos completar tu registro. Tus datos se conservaron. Intentá nuevamente en unos instantes."

const SIGNUP_GENERIC_ERROR =
  "No pudimos crear la cuenta. Tus datos se conservaron. Revisalos o intentá nuevamente en unos minutos."

export type SignupErrorLike = {
  message?: string
  status?: number
  name?: string
  code?: string
}

/**
 * Traduce un error de `supabase.auth.signUp` a un mensaje para el cliente,
 * asociado a un campo SÓLO cuando la respuesta identifica la causa sin
 * ambigüedad (hoy: email ya registrado). Nunca expone el mensaje crudo de
 * GoTrue/PostgreSQL.
 */
export function mapSignupError(error: SignupErrorLike): { error: string; field?: RegisterField } {
  const message = (error.message ?? "").toLowerCase()

  // Supabase ya revela "email registrado" en esta respuesta (identities
  // vacío / user_already_exists), así que nombrarlo no agrega exposición.
  if (error.code === "user_already_exists" || message.includes("already registered")) {
    return { field: "email", error: SIGNUP_EXISTING_EMAIL_ERROR }
  }

  if (error.code === "over_email_send_rate_limit" || error.status === 429) {
    return { error: "Se enviaron demasiados correos. Esperá unos minutos e intentá nuevamente." }
  }

  // supabase-js devuelve (no lanza) los fallos de red y timeouts, y los
  // 502/503/504 del gateway: todos son reintentables.
  if (
    error.name === "AuthRetryableFetchError" ||
    error.status === 0 ||
    error.status === 502 ||
    error.status === 503 ||
    error.status === 504
  ) {
    return { error: SIGNUP_CONNECTIVITY_ERROR }
  }

  // GoTrue devuelve este texto para CUALQUIER fallo del alta en la base
  // (trigger de perfil, índice único de usuario, almacenamiento, otra
  // restricción): no identifica el campo, así que el error queda general.
  // Sin un mecanismo público de "¿existe este usuario?" (enumeración).
  if (message.includes("database error saving new user")) {
    return { error: SIGNUP_INTERNAL_ERROR }
  }

  if (message.includes("confirmation email")) {
    return { error: "No pudimos enviar el correo de confirmación. Intentá nuevamente en unos minutos." }
  }

  return { error: SIGNUP_GENERIC_ERROR }
}
