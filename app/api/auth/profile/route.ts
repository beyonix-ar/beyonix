import { NextResponse } from "next/server"

import { checkCheckoutDestination } from "@/lib/andreani/checkout-destinations"
import { normalizeUsername } from "@/lib/auth/username"
import { normalizeArgentineNationalPhone } from "@/lib/validation/phone-ar"
import { createAdminClient } from "@/lib/supabase/admin"
import {
  normalizeArgentineLocationKey,
  normalizeArgentinePostalCode,
  normalizeArgentineProvinceKey,
  normalizeDni,
  validateApartment,
  validateDni,
  validateFloor,
  validateFullName,
  validateLocality,
  validatePhone,
  validatePostalCode,
  validateProvince,
  validateReferences,
  validateStreet,
  validateStreetNumber,
} from "@/lib/validation/account-fields"
import { validateUsername } from "@/lib/validation/content-filter"

function getBearerToken(request: Request) {
  return request.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim()
}

function onlyDigits(value: unknown, maxLength: number) {
  return typeof value === "string"
    ? value.replace(/\D/g, "").slice(0, maxLength)
    : undefined
}

function optionalText(value: unknown) {
  return typeof value === "string" ? value.trim() : undefined
}

/**
 * Misma política por campo que Registro y "Mis datos" (account-fields.ts),
 * repetida server-side: el navegador no es fuente de verdad. Sólo se validan
 * los campos presentes en el PATCH (p. ej. el avatar viaja solo). Devuelve el
 * primer error con el campo del body al que corresponde.
 */
function validateProfilePatch(body: Record<string, unknown>) {
  const text = (key: string) => optionalText(body[key])
  const checks: Array<[string, () => string]> = [
    ["name", () => validateFullName(text("name") ?? "")],
    ["username", () => validateUsername(text("username") ?? "")],
    ["phone", () => validatePhone(text("phone") ?? "")],
    ["street", () => validateStreet(text("street") ?? "")],
    ["streetNumber", () => validateStreetNumber(text("streetNumber") ?? "")],
    ["floor", () => validateFloor(text("floor") ?? "")],
    ["apartment", () => validateApartment(text("apartment") ?? "")],
    ["province", () => validateProvince(text("province") ?? "")],
    ["city", () => validateLocality(text("city") ?? "")],
    ["postalCode", () => validatePostalCode(text("postalCode") ?? "", text("province"))],
    ["references", () => validateReferences(text("references") ?? "")],
  ]

  for (const [field, check] of checks) {
    if (text(field) === undefined) continue
    const error = check()
    if (error) return { field, error }
  }

  return null
}

/**
 * El domicilio que quedaría guardado, sólo si cambia: provincia, localidad y
 * código postal pueden llegar por separado y se completan con lo guardado. Uno
 * anterior que no se toca no se vuelve a juzgar al editar otros datos.
 */
function changedDestination(body: Record<string, unknown>, profile: Record<string, unknown> | null) {
  const next = (key: string, column: string) => optionalText(body[key]) ?? optionalText(profile?.[column]) ?? ""
  const destination = { province: next("province", "provincia"), locality: next("city", "localidad"), postalCode: normalizeArgentinePostalCode(next("postalCode", "codigo_postal")) }
  const unchanged =
    normalizeArgentineProvinceKey(destination.province) === normalizeArgentineProvinceKey(optionalText(profile?.provincia) ?? "") &&
    normalizeArgentineLocationKey(destination.locality) === normalizeArgentineLocationKey(optionalText(profile?.localidad) ?? "") &&
    destination.postalCode === normalizeArgentinePostalCode(optionalText(profile?.codigo_postal) ?? "")
  return unchanged ? null : destination
}

function isMissingDniColumnError(error: { message?: string; details?: string; code?: string }) {
  const text = `${error.message ?? ""} ${error.details ?? ""} ${error.code ?? ""}`.toLowerCase()

  return text.includes("dni") && (text.includes("schema cache") || text.includes("column"))
}

export async function GET(request: Request) {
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

  let { data: profile, error: profileError } = await admin
    .from("profiles")
    .select("*")
    .eq("id", user.id)
    .maybeSingle()

  if (!profile && !profileError) {
    const metadata = user.user_metadata ?? {}
    const baseProfilePayload = {
      id: user.id,
      email: user.email ?? metadata.email ?? null,
      username: metadata.username ?? null,
      nombre: metadata.nombre ?? "",
      telefono: metadata.telefono ?? null,
      calle: metadata.calle ?? null,
      numero: metadata.numero ?? null,
      piso: metadata.piso ?? null,
      departamento: metadata.departamento ?? null,
      localidad: metadata.localidad ?? null,
      codigo_postal: metadata.codigo_postal ?? null,
      provincia: metadata.provincia ?? null,
      referencias: metadata.referencias ?? null,
    }
    let upsertResult = await admin.from("profiles").upsert({
      ...baseProfilePayload,
      dni: metadata.dni ?? null,
    })

    if (upsertResult.error && isMissingDniColumnError(upsertResult.error)) {
      upsertResult = await admin.from("profiles").upsert(baseProfilePayload)
    }

    if (upsertResult.error) {
      return NextResponse.json(
        { error: "No se pudo reconstruir el perfil." },
        { status: 500 },
      )
    }

    const retry = await admin
      .from("profiles")
      .select("*")
      .eq("id", user.id)
      .single()

    profile = retry.data
    profileError = retry.error
  }

  if (profileError || !profile) {
    return NextResponse.json(
      { error: "No se pudo cargar el perfil." },
      { status: 500 },
    )
  }

  return NextResponse.json({
    profile: {
      ...profile,
      dni: profile.dni ?? user.user_metadata?.dni ?? null,
    },
  })
}

export async function PATCH(request: Request) {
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

  const parsedBody: unknown = await request.json().catch(() => ({}))
  const body: Record<string, unknown> =
    parsedBody && typeof parsedBody === "object" && !Array.isArray(parsedBody)
      ? (parsedBody as Record<string, unknown>)
      : {}
  const patchError = validateProfilePatch(body)

  if (patchError) {
    return NextResponse.json(patchError, { status: 400 })
  }

  const { data: currentProfile, error: currentProfileError } = await admin
    .from("profiles")
    .select("*")
    .eq("id", user.id)
    .maybeSingle()

  if (currentProfileError) {
    return NextResponse.json(
      { error: "No se pudo cargar el perfil actual." },
      { status: 500 },
    )
  }

  const destination = changedDestination(body, currentProfile)
  const destinationCheck = destination ? await checkCheckoutDestination(destination) : null
  if (destinationCheck?.status === "conflict") {
    return NextResponse.json({ field: "postalCode", error: destinationCheck.message }, { status: 400 })
  }

  const payload: Record<string, unknown> = {}
  // El DNI no se recorta: un valor con letras o de más de 8 dígitos se
  // rechaza (antes `slice(0, 8)` guardaba otro número en silencio).
  const dniText = optionalText(body.dni)
  if (dniText && validateDni(dniText)) {
    return NextResponse.json({ field: "dni", error: validateDni(dniText) }, { status: 400 })
  }
  const dniFromRequest = dniText === undefined ? undefined : normalizeDni(dniText)
  const currentDni = onlyDigits(currentProfile?.dni ?? user.user_metadata?.dni, 8) ?? ""

  if (optionalText(body.name) !== undefined) payload.nombre = optionalText(body.name)
  if (normalizeUsername(body.username) !== undefined) payload.username = normalizeUsername(body.username)
  if (optionalText(body.phone) !== undefined) {
    // Fuente de verdad server-side del formato canónico (ver
    // lib/validation/phone-ar.ts): nunca confía en que el cliente ya haya
    // limpiado "+54"/el 0 inicial antes de enviarlo.
    payload.telefono = normalizeArgentineNationalPhone(optionalText(body.phone)) || null
  }
  if (optionalText(body.street) !== undefined) payload.calle = optionalText(body.street)
  if (optionalText(body.streetNumber) !== undefined) payload.numero = optionalText(body.streetNumber)
  if (optionalText(body.floor) !== undefined) payload.piso = optionalText(body.floor) || null
  if (optionalText(body.apartment) !== undefined) payload.departamento = optionalText(body.apartment)?.toLocaleUpperCase("es-AR") || null
  if (optionalText(body.postalCode) !== undefined) payload.codigo_postal = normalizeArgentinePostalCode(optionalText(body.postalCode) ?? "")
  if (optionalText(body.province) !== undefined) payload.provincia = optionalText(body.province)
  if (optionalText(body.city) !== undefined) payload.localidad = optionalText(body.city)
  if (optionalText(body.avatarUrl) !== undefined) payload.avatar_url = optionalText(body.avatarUrl)
  if (optionalText(body.references) !== undefined) payload.referencias = optionalText(body.references)

  if (dniFromRequest !== undefined) {
    if (currentDni && dniFromRequest !== currentDni) {
      return NextResponse.json(
        { error: "El DNI ya fue cargado y no puede modificarse." },
        { status: 409 },
      )
    }

    if (!currentDni) {
      payload.dni = dniFromRequest || null
      const nextMetadata = {
        ...user.user_metadata,
        dni: dniFromRequest || null,
      }

      const { error: metadataError } = await admin.auth.admin.updateUserById(
        user.id,
        { user_metadata: nextMetadata },
      )

      if (metadataError) {
        return NextResponse.json(
          { error: "No se pudo guardar el DNI de la cuenta." },
          { status: 500 },
        )
      }
    }
  }

  let updatePayload = payload
  let updateResult = await admin
    .from("profiles")
    .update(updatePayload)
    .eq("id", user.id)
    .select("*")
    .single()

  if (updateResult.error && isMissingDniColumnError(updateResult.error)) {
    const { dni: _dni, ...payloadWithoutDni } = payload
    updatePayload = payloadWithoutDni
    updateResult = await admin
      .from("profiles")
      .update(updatePayload)
      .eq("id", user.id)
      .select("*")
      .single()
  }

  if (updateResult.error || !updateResult.data) {
    // 23505 = unique_violation. Con profiles_username_lower_unique (ver
    // migración 20260912120000) esto pasa a ser alcanzable desde acá si dos
    // cuentas intentan el mismo username (case-insensitive): nunca se debe
    // mostrar el mensaje crudo de Postgres.
    if (updateResult.error?.code === "23505") {
      return NextResponse.json(
        { error: "Ese nombre de usuario ya está en uso." },
        { status: 409 },
      )
    }

    // Nunca el mensaje crudo de Postgres/PostgREST (nombres de columnas,
    // constraints): sólo se registra server-side.
    console.error("PROFILE_UPDATE_ERROR", {
      code: updateResult.error?.code,
      message: updateResult.error?.message,
    })
    return NextResponse.json(
      { error: "No se pudo guardar el perfil. Intentá nuevamente en unos minutos." },
      { status: 500 },
    )
  }

  return NextResponse.json({
    profile: {
      ...updateResult.data,
      dni:
        updateResult.data.dni ??
        dniFromRequest ??
        user.user_metadata?.dni ??
        null,
    },
  })
}
