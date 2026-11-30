import { USERNAME_MAX_LENGTH, validateUsername } from "./content-filter.ts"
import { validateArgentinePhone } from "./phone-ar.ts"
import {
  ANDREANI_STREET_MAX_LENGTH,
  ANDREANI_STREET_NUMBER_MAX_DIGITS,
} from "../andreani/shipment-limits.ts"

export const ARGENTINA_PROVINCES = [
  "Buenos Aires",
  "CABA",
  "Catamarca",
  "Chaco",
  "Chubut",
  "Córdoba",
  "Corrientes",
  "Entre Ríos",
  "Formosa",
  "Jujuy",
  "La Pampa",
  "La Rioja",
  "Mendoza",
  "Misiones",
  "Neuquén",
  "Río Negro",
  "Salta",
  "San Juan",
  "San Luis",
  "Santa Cruz",
  "Santa Fe",
  "Santiago del Estero",
  "Tierra del Fuego",
  "Tucumán",
]

/**
 * Límites de los datos de cuenta. Ninguno se aplica con `maxLength` en los
 * formularios (el navegador recorta en silencio lo pegado): se validan con un
 * mensaje junto al campo.
 *
 * - street / streetNumber: los mismos que exige la creación real del envío
 *   Andreani (lib/andreani/shipment-limits.ts) y que checkout ya valida
 *   server-side; aceptar más en el registro sólo trasladaba el rechazo al
 *   momento de comprar.
 * - locality: 80, el mismo que ya acepta el endpoint territorial
 *   (lib/andreani/checkout-destinations.ts). El catálogo oficial que usa
 *   BEYONIX (Georef asentamientos, 13.278 nombres) llega hasta 64 caracteres:
 *   ninguna localidad oficial puede quedar afuera del registro. El límite de
 *   40 de Andreani NO es un límite de la cuenta: se aplica sólo al preparar
 *   el pedido/envío (checkout-order-creation.ts, order-shipment.ts).
 * - namePart / name: no hay límite logístico en el registro; el nombre de
 *   quien recibe (40 para Andreani) se valida en checkout, donde se edita.
 * - postalCode: CP argentino de 4 números (catálogo territorial, checkout y
 *   Andreani usan ese formato). Se acepta también el CPA completo (U9120ABC)
 *   y se guarda su parte numérica.
 */
export const FIELD_LIMITS = {
  username: USERNAME_MAX_LENGTH,
  namePart: 60,
  name: 121,
  street: ANDREANI_STREET_MAX_LENGTH,
  streetNumber: ANDREANI_STREET_NUMBER_MAX_DIGITS,
  floor: 12,
  apartment: 12,
  locality: 80,
  email: 120,
  address: 180,
  province: 30,
  postalCode: 4,
  phone: 15,
  dni: 8,
  loginIdentifier: 120,
  references: 80,
}

export function normalizeArgentineLocality(value: string) {
  return value
    .normalize("NFC")
    .trim()
    .replace(/\s+/gu, " ")
    .toLocaleUpperCase("es-AR")
}

export function normalizeArgentineLocationKey(value: string) {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLocaleUpperCase("es-AR")
    .replace(/[^\p{L}\p{N}]+/gu, "")
}

export function normalizeArgentineProvinceKey(value: string) {
  const key = normalizeArgentineLocationKey(value)

  if (
    key === "CABA" ||
    key === "CAPITALFEDERAL" ||
    key === "CIUDADAUTONOMADEBUENOSAIRES"
  ) {
    return "CABA"
  }

  if (key.startsWith("TIERRADELFUEGO")) return "TIERRADELFUEGO"

  return key
}

function isArgentinaProvince(value: string) {
  const normalized = value.trim().toLocaleUpperCase("es-AR")

  return ARGENTINA_PROVINCES.some(
    (province) => province.toLocaleUpperCase("es-AR") === normalized
  )
}

export type RegisterValidationPayload = {
  username: string
  name: string
  email: string
  dni: string
  /** Se arma a partir de los demás campos; no se valida por separado. */
  address: string
  street: string
  streetNumber: string
  floor?: string
  apartment?: string
  locality: string
  province: string
  postalCode: string
  phone: string
  password: string
  references?: string
}

export type ProfileValidationPayload = {
  name: string
  calle: string
  numero: string
  piso?: string
  departamento?: string
  localidad: string
  province: string
  postalCode: string
  phone: string
  dni: string
  references?: string
}

export type FieldErrors<Field extends string> = Partial<Record<Field, string>>

export function onlyDigits(value: string, maxLength: number) {
  return value.replace(/\D/g, "").slice(0, maxLength)
}

// Controles y marcas de dirección (pueden alterar cómo se ve un texto en
// Admin o en etiquetas). Los saltos de línea y tabulaciones son espacios.
const UNSAFE_TEXT_CHARACTERS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200E\u200F\u202A-\u202E\u2066-\u2069]/u

// Un caracter permitido por campo. Apóstrofe recto y tipográfico (los
// teclados de iPhone escriben ’).
const NAME_CHAR = /^[\p{L}\p{M}\s'’-]$/u
const ADDRESS_TEXT_CHAR = /^[\p{L}\p{M}0-9\s.,'’°º/()#-]$/u
const ADDRESS_DETAIL_CHAR = /^[\p{L}\p{M}0-9\s.,'’°º/-]$/u

function validateText(
  value: string,
  {
    label,
    required,
    minLength = 0,
    maxLength,
    allowedChar,
    allowedHint,
    emptyMessage,
  }: {
    label: string
    required: boolean
    minLength?: number
    maxLength: number
    allowedChar?: RegExp
    allowedHint?: string
    emptyMessage?: string
  }
) {
  const trimmed = value.trim()

  if (!trimmed) {
    return required ? emptyMessage ?? `Ingresá ${label}.` : ""
  }

  if (UNSAFE_TEXT_CHARACTERS.test(trimmed)) {
    return `Hay caracteres invisibles o de control en ${label} (suele pasar al pegar). Borralos y escribí el texto de nuevo.`
  }

  if (trimmed.length < minLength) {
    return `Escribí al menos ${minLength} caracteres en ${label}.`
  }

  if (trimmed.length > maxLength) {
    return `Máximo ${maxLength} caracteres para ${label} (ingresaste ${trimmed.length}).`
  }

  const invalid = allowedChar
    ? [...trimmed].find((char) => !allowedChar.test(char))
    : undefined
  if (invalid) {
    return `No se admite «${invalid}» en ${label}. ${allowedHint ?? ""}`.trim()
  }

  return ""
}

/**
 * Nombre o apellido por separado (registro en `app/login/page.tsx`). Se
 * combinan en un único `nombre` antes de persistirse (ver `register()` en
 * `context/auth-context.tsx`). Acepta espacios, tildes, ñ, apóstrofes y
 * guiones; nunca pasa por filtros de contenido.
 */
export function validateNamePart(value: string, label: string) {
  return validateText(value, {
    label,
    required: true,
    minLength: 2,
    maxLength: FIELD_LIMITS.namePart,
    allowedChar: NAME_CHAR,
    allowedHint: "Usá letras, espacios, apóstrofe o guion.",
  })
}

export function validateFullName(value: string) {
  return validateText(value, {
    label: "tu nombre y apellido",
    required: true,
    minLength: 3,
    maxLength: FIELD_LIMITS.name,
    allowedChar: NAME_CHAR,
    allowedHint: "Usá letras, espacios, apóstrofe o guion.",
  })
}

export function validateEmail(email: string) {
  const trimmed = email.trim()

  if (!trimmed) {
    return "Ingresá tu correo electrónico."
  }

  if (trimmed.length > FIELD_LIMITS.email) {
    return `El correo electrónico no puede superar los ${FIELD_LIMITS.email} caracteres.`
  }

  if (/\s/.test(trimmed)) {
    return "El correo electrónico no puede contener espacios."
  }

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
    return "Ingresá un correo electrónico válido (ej.: nombre@email.com)."
  }

  return ""
}

/**
 * DNI: se aceptan puntos, espacios y guiones como separadores visuales
 * ("12.345.678"); nada más se elimina. Un DNI con letras o con más dígitos
 * no se recorta para "hacerlo entrar": se informa.
 */
export function normalizeDni(value: string) {
  return value.trim().replace(/[.\s-]/g, "")
}

export function validateDni(value: string) {
  const normalized = normalizeDni(value)

  if (!normalized) return "Ingresá tu DNI."

  if (!/^\d+$/.test(normalized)) {
    return "El DNI solo admite números (podés escribirlo con o sin puntos)."
  }

  if (normalized.length < 7 || normalized.length > FIELD_LIMITS.dni) {
    return `El DNI debe tener 7 u 8 números (tiene ${normalized.length}).`
  }

  return ""
}

export function validatePhone(value: string) {
  return validateArgentinePhone(value)
}

export function validateStreet(value: string) {
  const error = validateText(value, {
    label: "la calle",
    required: true,
    minLength: 2,
    maxLength: FIELD_LIMITS.street,
    allowedChar: ADDRESS_TEXT_CHAR,
    allowedHint: "Usá letras, números y signos comunes (. , / ° - ( )).",
  })
  if (error) return error

  // Mismo criterio que checkout (getInvalidCheckoutField): la calle necesita
  // al menos una letra.
  if (!/\p{L}/u.test(value)) {
    return "Escribí el nombre de la calle (ej.: San Martín o Calle 7)."
  }

  return ""
}

export function validateStreetNumber(value: string) {
  const trimmed = value.trim()

  if (!trimmed) return "Ingresá la altura de la calle."

  if (!/^\d+$/.test(trimmed)) {
    return "La altura solo admite números. Piso y departamento van en sus propios campos."
  }

  if (trimmed.length > FIELD_LIMITS.streetNumber) {
    return `La altura no puede superar los ${FIELD_LIMITS.streetNumber} dígitos.`
  }

  return ""
}

export function validateFloor(value: string) {
  return validateText(value, {
    label: "el piso",
    required: false,
    maxLength: FIELD_LIMITS.floor,
    allowedChar: ADDRESS_DETAIL_CHAR,
    allowedHint: "Usá letras y números (ej.: 3 o PB).",
  })
}

export function validateApartment(value: string) {
  return validateText(value, {
    label: "el departamento",
    required: false,
    maxLength: FIELD_LIMITS.apartment,
    allowedChar: ADDRESS_DETAIL_CHAR,
    allowedHint: "Usá letras y números (ej.: B o 12A).",
  })
}

export function validateProvince(value: string) {
  if (!value.trim()) return "Seleccioná tu provincia."
  if (!isArgentinaProvince(value)) return "Seleccioná una provincia de la lista."
  return ""
}

export function validateLocality(value: string) {
  return validateText(value, {
    label: "la localidad",
    required: true,
    minLength: 2,
    maxLength: FIELD_LIMITS.locality,
    allowedChar: ADDRESS_TEXT_CHAR,
    allowedHint: "Usá letras, números y signos comunes (. , ° - ( )).",
    emptyMessage: "Seleccioná o ingresá tu localidad.",
  })
}

// Letra inicial del CPA por provincia (Correo Argentino).
const CPA_PROVINCE_LETTERS: Record<string, string> = {
  A: "Salta",
  B: "Buenos Aires",
  C: "CABA",
  D: "San Luis",
  E: "Entre Ríos",
  F: "La Rioja",
  G: "Santiago del Estero",
  H: "Chaco",
  J: "San Juan",
  K: "Catamarca",
  L: "La Pampa",
  M: "Mendoza",
  N: "Misiones",
  P: "Formosa",
  Q: "Neuquén",
  R: "Río Negro",
  S: "Santa Fe",
  T: "Tucumán",
  U: "Chubut",
  V: "Tierra del Fuego",
  W: "Corrientes",
  X: "Córdoba",
  Y: "Jujuy",
  Z: "Santa Cruz",
}

const CPA_PATTERN = /^([A-HJ-NP-Z])(\d{4})([A-Z]{3})$/

function compactPostalCode(value: string) {
  return value.trim().replace(/[\s-]/g, "").toLocaleUpperCase("es-AR")
}

/**
 * Código postal en el formato que usan el catálogo territorial, checkout y
 * Andreani: 4 números. Un CPA completo (U9120ABC) se traduce sin ambigüedad a
 * su parte numérica (9120). Cualquier otra cosa se devuelve sin cambios para
 * que la validación la informe.
 */
export function normalizeArgentinePostalCode(value: string) {
  const compact = compactPostalCode(value)
  const cpa = CPA_PATTERN.exec(compact)
  if (cpa) return cpa[2]
  return /^\d{4}$/.test(compact) ? compact : value.trim()
}

export function validatePostalCode(value: string, province?: string) {
  const compact = compactPostalCode(value)

  if (!compact) return "Seleccioná o ingresá tu código postal."

  const cpa = CPA_PATTERN.exec(compact)
  if (cpa) {
    const cpaProvince = CPA_PROVINCE_LETTERS[cpa[1]]
    if (
      province?.trim() &&
      cpaProvince &&
      normalizeArgentineProvinceKey(cpaProvince) !== normalizeArgentineProvinceKey(province)
    ) {
      return `El CPA ${compact} corresponde a ${cpaProvince}, pero seleccionaste ${province.trim()}. Revisá la provincia o el código postal.`
    }
    return ""
  }

  if (!/^\d{4}$/.test(compact)) {
    return "Ingresá el código postal de 4 números (ej.: 9120). También aceptamos el CPA completo (ej.: U9120ABC)."
  }

  return ""
}

export function validateReferences(value: string) {
  return validateText(value, {
    label: "las referencias",
    required: false,
    maxLength: FIELD_LIMITS.references,
  })
}

/**
 * Política de contraseñas. Las reglas de CREACIÓN (largo mínimo, mayúscula,
 * minúscula y número) se aplican sólo al establecer una contraseña nueva
 * (registro, recuperación y cambio). El inicio de sesión nunca las aplica ni
 * limita el largo: la contraseña se envía tal cual a Supabase Auth, así una
 * contraseña antigua que no cumple las reglas actuales sigue funcionando.
 *
 * Los campos de contraseña no usan `maxLength`: el navegador recorta en
 * silencio lo tipeado, pegado o autocompletado. Un exceso se informa con un
 * mensaje, nunca se trunca.
 */
export const PASSWORD_MIN_LENGTH = 8

/**
 * Máximo técnico real para contraseñas NUEVAS: Supabase Auth las guarda con
 * bcrypt, que sólo admite 72 bytes (UTF-8). Antes el límite era un arbitrario
 * 20 caracteres que impedía usar las contraseñas de los gestores.
 */
export const PASSWORD_MAX_BYTES = 72

export function getPasswordByteLength(password: string) {
  return new TextEncoder().encode(password).length
}

export function getPasswordRequirements(password: string) {
  return [
    {
      label: `Mínimo ${PASSWORD_MIN_LENGTH} caracteres`,
      met: password.length >= PASSWORD_MIN_LENGTH,
    },
    {
      label: "Una letra mayúscula",
      met: /\p{Lu}/u.test(password),
    },
    {
      label: "Una letra minúscula",
      met: /\p{Ll}/u.test(password),
    },
    {
      label: "Un número",
      met: /[0-9]/.test(password),
    },
    // Sólo aparece cuando se excede: el caso normal no cambia.
    ...(getPasswordByteLength(password) > PASSWORD_MAX_BYTES
      ? [{ label: "Más corta: se pasó del máximo permitido (tildes, ñ y emojis ocupan más espacio)", met: false }]
      : []),
  ]
}

export function meetsPasswordRequirements(password: string) {
  return getPasswordRequirements(password).every((requirement) => requirement.met)
}

/** Sólo para contraseñas NUEVAS. Nunca usar en el inicio de sesión. */
export function validatePassword(password: string) {
  if (password.length < PASSWORD_MIN_LENGTH) {
    return `La contraseña debe tener al menos ${PASSWORD_MIN_LENGTH} caracteres.`
  }

  if (getPasswordByteLength(password) > PASSWORD_MAX_BYTES) {
    return `La contraseña es demasiado larga. El máximo es de ${PASSWORD_MAX_BYTES} bytes: cada letra o número común ocupa 1, las letras con tilde y la ñ ocupan 2 y los emojis 4. Acortala un poco.`
  }

  if (!/\p{Lu}/u.test(password)) {
    return "La contraseña debe incluir al menos una letra mayúscula."
  }

  if (!/\p{Ll}/u.test(password)) {
    return "La contraseña debe incluir al menos una letra minúscula."
  }

  if (!/[0-9]/.test(password)) {
    return "La contraseña debe incluir al menos un número."
  }

  return ""
}

export function validatePasswordConfirmation(password: string, confirmation: string) {
  if (!confirmation) return "Repetí la contraseña."
  // Comparación exacta: sin trim ni normalización.
  return password === confirmation ? "" : "Las contraseñas no coinciden."
}

export type RegisterField =
  | "username"
  | "password"
  | "confirmPassword"
  | "firstName"
  | "lastName"
  | "dni"
  | "email"
  | "phone"
  | "street"
  | "streetNumber"
  | "floor"
  | "apartment"
  | "province"
  | "locality"
  | "postalCode"
  | "references"

/** Orden visual del formulario de registro: el primer error es el de más arriba. */
export const REGISTER_FIELD_ORDER: readonly RegisterField[] = [
  "username",
  "password",
  "confirmPassword",
  "firstName",
  "lastName",
  "dni",
  "email",
  "phone",
  "street",
  "streetNumber",
  "floor",
  "apartment",
  "province",
  "locality",
  "postalCode",
  "references",
]

export const REGISTER_FIELD_LABELS: Record<RegisterField, string> = {
  username: "Usuario",
  password: "Contraseña",
  confirmPassword: "Confirmar contraseña",
  firstName: "Nombre",
  lastName: "Apellido",
  dni: "DNI",
  email: "Email",
  phone: "Teléfono",
  street: "Calle",
  streetNumber: "Número",
  floor: "Piso",
  apartment: "Dpto",
  province: "Provincia",
  locality: "Localidad",
  postalCode: "Código postal",
  references: "Referencias",
}

export type RegisterFormValues = Record<RegisterField, string>

/** Valida TODO el formulario de registro en una pasada: un error por campo. */
export function validateRegisterFields(values: RegisterFormValues): FieldErrors<RegisterField> {
  const errors: FieldErrors<RegisterField> = {
    username: validateUsername(values.username),
    password: validatePassword(values.password),
    confirmPassword: validatePasswordConfirmation(values.password, values.confirmPassword),
    firstName: validateNamePart(values.firstName, "tu nombre"),
    lastName: validateNamePart(values.lastName, "tu apellido"),
    dni: validateDni(values.dni),
    email: validateEmail(values.email),
    phone: validatePhone(values.phone),
    street: validateStreet(values.street),
    streetNumber: validateStreetNumber(values.streetNumber),
    floor: validateFloor(values.floor),
    apartment: validateApartment(values.apartment),
    province: validateProvince(values.province),
    locality: validateLocality(values.locality),
    postalCode: validatePostalCode(values.postalCode, values.province),
    references: validateReferences(values.references),
  }

  return compactErrors(errors)
}

export function getFirstFieldError<Field extends string>(
  errors: FieldErrors<Field>,
  order: readonly Field[]
): Field | null {
  return order.find((field) => Boolean(errors[field])) ?? null
}

function compactErrors<Field extends string>(errors: FieldErrors<Field>) {
  const result: FieldErrors<Field> = {}
  for (const field of Object.keys(errors) as Field[]) {
    if (errors[field]) result[field] = errors[field]
  }
  return result
}

/**
 * Validación del payload de registro ya combinado (nombre completo). La usa
 * `register()` del contexto de auth como defensa antes de llamar a Supabase.
 * Devuelve el primer error; el formulario usa `validateRegisterFields`.
 */
export function validateRegisterPayload(data: RegisterValidationPayload) {
  return (
    validateUsername(data.username) ||
    validateFullName(data.name) ||
    validateEmail(data.email) ||
    validateDni(data.dni) ||
    validateStreet(data.street) ||
    validateStreetNumber(data.streetNumber) ||
    validateFloor(data.floor ?? "") ||
    validateApartment(data.apartment ?? "") ||
    validateLocality(data.locality) ||
    validateProvince(data.province) ||
    validatePostalCode(data.postalCode, data.province) ||
    validatePhone(data.phone) ||
    validatePassword(data.password) ||
    validateReferences(data.references ?? "")
  )
}

export type ProfileField =
  | "name"
  | "dni"
  | "phone"
  | "calle"
  | "numero"
  | "piso"
  | "departamento"
  | "province"
  | "localidad"
  | "postalCode"
  | "references"

export const PROFILE_FIELD_ORDER: readonly ProfileField[] = [
  "name",
  "dni",
  "phone",
  "calle",
  "numero",
  "piso",
  "departamento",
  "province",
  "localidad",
  "postalCode",
  "references",
]

export function validateProfileFields(data: ProfileValidationPayload): FieldErrors<ProfileField> {
  return compactErrors<ProfileField>({
    name: validateFullName(data.name),
    dni: validateDni(data.dni),
    phone: validatePhone(data.phone),
    calle: validateStreet(data.calle),
    numero: validateStreetNumber(data.numero),
    piso: validateFloor(data.piso ?? ""),
    departamento: validateApartment(data.departamento ?? ""),
    province: validateProvince(data.province),
    localidad: validateLocality(data.localidad),
    postalCode: validatePostalCode(data.postalCode, data.province),
    references: validateReferences(data.references ?? ""),
  })
}

export function validateProfilePayload(data: ProfileValidationPayload) {
  const errors = validateProfileFields(data)
  const first = getFirstFieldError(errors, PROFILE_FIELD_ORDER)
  return first ? errors[first] ?? "" : ""
}
