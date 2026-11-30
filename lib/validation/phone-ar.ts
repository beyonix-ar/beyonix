import { ARGENTINE_AREA_CODES } from "./phone-ar-area-codes.ts"

/**
 * Normalización única de teléfono argentino para toda la web (registro,
 * checkout, Mi Cuenta).
 *
 * Formato canónico (el que se guarda/envía): sólo el número nacional en
 * dígitos, SIN "+54" y SIN el "0" inicial. El "+54" es puramente visual en
 * la UI (components/phone/argentina-phone-input.tsx), nunca forma parte del
 * valor persistido. Compatible con lib/clients/client-blocking.ts
 * (normalizeBlockIdentifier / public.normalize_block_identifier) y con
 * Andreani (lib/andreani/order-shipment.ts normalizePhoneNumber), que sólo
 * miran dígitos.
 *
 * Reglas (Res. SC 46/97, Plan Fundamental de Numeración Nacional):
 * - Número nacional: 10 dígitos = indicativo interurbano (2 a 4) + abonado.
 *   Nunca empieza con 0 (reservado a prefijos) ni con 4, 5, 7 o 9 (rangos en
 *   reserva), por eso "54" y "9" al comienzo son inequívocamente prefijos.
 * - Prefijos de acceso (tabla 4.2): "0" larga distancia nacional, "00"
 *   larga distancia internacional, "15" abonado llamante paga (celular).
 *
 * El formato se detecta ANTES de quitar nada, y cada prefijo se quita a lo
 * sumo una vez y sólo en su posición:
 * - "+" o "00": internacional. Sólo "54" es Argentina; cualquier otro código
 *   de país se conserva tal cual y se rechaza (nunca se reinterpreta como
 *   número nacional). Tras "54": un "9" de celular, un "0" escrito de más y el
 *   "15" opcionales, y el resto debe ser un número nacional completo con un
 *   indicativo asignado (catálogo oficial de ENACOM).
 * - "0" solo: larga distancia nacional; el resto sigue la política nacional.
 *   "0" seguido de "54", "9" u otro primer dígito reservado se rechaza en
 *   cualquier longitud.
 * - Sin prefijo: número nacional (política histórica de 8 a 11 dígitos), o
 *   "54"/"549" pegado sin "+" (copiado de enlaces de mensajería) cuando el total supera un
 *   número nacional.
 * - "15" sólo se quita con 12 dígitos nacionales y justo después de un
 *   indicativo asignado; los indicativos se eligen de modo que nunca hay dos
 *   lecturas posibles.
 *
 * Lo que no se puede interpretar sin ambigüedad se conserva (con su "+",
 * "00" o "0") para que la persona lo corrija: nunca se recorta, nunca se
 * inventan dígitos y la normalización es idempotente también sobre valores
 * rechazados.
 */

export const ARGENTINA_PHONE_PREFIX = "+54"

export const ARGENTINA_NATIONAL_PHONE_MIN_LENGTH = 8
export const ARGENTINA_NATIONAL_PHONE_MAX_LENGTH = 11

const NATIONAL_NUMBER_LENGTH = 10
const COUNTRY_CODE = "54"
const INTERNATIONAL_ACCESS_PREFIX = "00"
const TRUNK_PREFIX = "0"
const INTERNATIONAL_MOBILE_DIGIT = "9"
const MOBILE_PREFIX = "15"
const AREA_CODE_LENGTHS = [2, 3, 4] as const
const RESERVED_NATIONAL_FIRST_DIGIT = /^[4579]/

type PhoneStatus =
  | "empty"
  | "valid"
  | "incomplete"
  | "foreign"
  | "area"
  | "missing-digit"
  | "too-long"
  | "unrecognized"

interface PhoneInterpretation {
  value: string
  status: PhoneStatus
}

function interpretArgentinePhone(raw: string | null | undefined): PhoneInterpretation {
  // Separadores, letras y símbolos se descartan; el "+" se conserva porque
  // indica un formato internacional.
  const compact = (raw ?? "").replace(/[^\d+]/g, "")
  if (!compact) return { value: "", status: "empty" }

  if (compact.lastIndexOf("+") > 0) return { value: compact, status: "unrecognized" }
  if (compact.startsWith("+")) return interpretInternational("+", compact.slice(1))
  if (compact.startsWith(INTERNATIONAL_ACCESS_PREFIX)) {
    return interpretInternational(INTERNATIONAL_ACCESS_PREFIX, compact.slice(INTERNATIONAL_ACCESS_PREFIX.length))
  }
  if (compact.startsWith(TRUNK_PREFIX)) return interpretTrunkPrefixed(compact.slice(TRUNK_PREFIX.length))
  if (hasCountryCodeWithoutPlus(compact)) {
    return interpretAfterCountryCode(compact.slice(COUNTRY_CODE.length), compact)
  }
  return interpretNational(compact)
}

function interpretInternational(prefix: string, rest: string): PhoneInterpretation {
  const value = prefix + rest
  if (COUNTRY_CODE.startsWith(rest)) return { value, status: "incomplete" }
  // Ningún código de país empieza con 0 ("000" es la operadora internacional).
  if (rest.startsWith("0")) return { value, status: "unrecognized" }
  if (!rest.startsWith(COUNTRY_CODE)) return { value, status: "foreign" }
  return interpretAfterCountryCode(rest.slice(COUNTRY_CODE.length), value)
}

function interpretAfterCountryCode(afterCountryCode: string, preserved: string): PhoneInterpretation {
  let national = afterCountryCode
  if (national.startsWith(INTERNATIONAL_MOBILE_DIGIT)) national = national.slice(1)
  if (national.startsWith(TRUNK_PREFIX)) national = national.slice(1)

  if (national.length < NATIONAL_NUMBER_LENGTH) return { value: preserved, status: "incomplete" }
  if (national.startsWith("0")) return { value: preserved, status: "unrecognized" }

  if (national.length === NATIONAL_NUMBER_LENGTH) {
    return hasAssignedAreaCode(national)
      ? { value: national, status: "valid" }
      : { value: preserved, status: "area" }
  }

  const withoutMobilePrefix = removeMobilePrefix15(national)
  if (withoutMobilePrefix !== null) return { value: withoutMobilePrefix, status: "valid" }
  return { value: preserved, status: classifyOverlongNational(national) }
}

/**
 * Tras el "0" de larga distancia nacional sigue un número nacional, que nunca
 * empieza con 4, 5, 7 ni 9 (tabla 5.2, rangos en reserva). Se clasifica por
 * el primer dígito, sin depender de la longitud: "0" + "54…" combina el
 * prefijo nacional con el código de país, y "0" + otro rango reservado no
 * tiene indicativo posible. En ambos casos se conserva el "0" (quitarlo
 * dejaría un número aparentemente válido que la persona no escribió).
 */
function interpretTrunkPrefixed(rest: string): PhoneInterpretation {
  if (!rest) return { value: TRUNK_PREFIX, status: "incomplete" }
  const value = TRUNK_PREFIX + rest
  if (rest.startsWith(COUNTRY_CODE)) return { value, status: "unrecognized" }
  if (RESERVED_NATIONAL_FIRST_DIGIT.test(rest)) return { value, status: "area" }
  return interpretNational(rest)
}

/**
 * Número nacional sin prefijo internacional. Conserva la política histórica
 * de BEYONIX (8 a 11 dígitos, sin exigir indicativo asignado) para no
 * bloquear teléfonos ya guardados; el indicativo oficial se exige sólo para
 * quitar el "15".
 */
function interpretNational(digits: string): PhoneInterpretation {
  const withoutMobilePrefix = removeMobilePrefix15(digits)
  if (withoutMobilePrefix !== null) return { value: withoutMobilePrefix, status: "valid" }

  if (digits.length < ARGENTINA_NATIONAL_PHONE_MIN_LENGTH) return { value: digits, status: "incomplete" }
  if (digits.length > ARGENTINA_NATIONAL_PHONE_MAX_LENGTH) {
    return { value: digits, status: classifyOverlongNational(digits) }
  }
  // 11 dígitos con el "15" de celular justo después del indicativo: es un
  // celular al que le falta un dígito (con el 15 serían 12). No se acepta
  // como si fuera otro número válido.
  if (digits.length === NATIONAL_NUMBER_LENGTH + 1 && hasMobilePrefixAfterPossibleAreaCode(digits)) {
    return { value: digits, status: "missing-digit" }
  }
  return { value: digits, status: "valid" }
}

function classifyOverlongNational(digits: string): PhoneStatus {
  if (digits.length === NATIONAL_NUMBER_LENGTH + 1 && hasMobilePrefixAfterPossibleAreaCode(digits)) {
    return "missing-digit"
  }
  // 12 dígitos con un "15" en posición de prefijo pero sin indicativo asignado.
  if (
    digits.length === NATIONAL_NUMBER_LENGTH + MOBILE_PREFIX.length &&
    AREA_CODE_LENGTHS.some((length) => digits.startsWith(MOBILE_PREFIX, length))
  ) {
    return "area"
  }
  return "too-long"
}

/** "54" sin "+" sólo es código de país cuando el total supera un número nacional. */
function hasCountryCodeWithoutPlus(digits: string) {
  return digits.startsWith(COUNTRY_CODE) && digits.length > ARGENTINA_NATIONAL_PHONE_MAX_LENGTH
}

function hasAssignedAreaCode(nationalNumber: string) {
  return AREA_CODE_LENGTHS.some((length) => ARGENTINE_AREA_CODES.has(nationalNumber.slice(0, length)))
}

/**
 * Quita el "15" sólo si el total es exactamente 10 + 2 dígitos y hay UN único
 * indicativo asignado seguido de "15". Devuelve null si no corresponde.
 */
function removeMobilePrefix15(digits: string): string | null {
  if (digits.length !== NATIONAL_NUMBER_LENGTH + MOBILE_PREFIX.length) return null
  const candidates = AREA_CODE_LENGTHS.filter(
    (length) => ARGENTINE_AREA_CODES.has(digits.slice(0, length)) && digits.startsWith(MOBILE_PREFIX, length),
  )
  if (candidates.length !== 1) return null
  const [areaLength] = candidates
  return digits.slice(0, areaLength) + digits.slice(areaLength + MOBILE_PREFIX.length)
}

/**
 * Detección estructural (sin catálogo) usada sólo para RECHAZAR un celular
 * con 15 al que le falta un dígito: "11" o un indicativo de 3/4 dígitos que
 * empieza con 2 o 3. Mantiene exactamente el criterio ya aprobado.
 */
function hasMobilePrefixAfterPossibleAreaCode(digits: string) {
  return AREA_CODE_LENGTHS.some((length) => {
    if (!digits.startsWith(MOBILE_PREFIX, length)) return false
    const area = digits.slice(0, length)
    if (length === 2) return area === "11"
    return /^[23]/.test(area) && !area.startsWith("11")
  })
}

/**
 * Convierte cualquier entrada (tipeada o pegada) al número nacional canónico
 * cuando puede interpretarse sin ambigüedad; si no, devuelve el dato
 * conservado (sólo dígitos y "+") para que la validación lo informe.
 * Idempotente.
 */
export function normalizeArgentineNationalPhone(raw: string | null | undefined): string {
  return interpretArgentinePhone(raw).value
}

/** true sólo para un número nacional canónico aceptado (el valor ya normalizado). */
export function isValidArgentineNationalPhone(digits: string): boolean {
  const interpretation = interpretArgentinePhone(digits)
  return interpretation.status === "valid" && interpretation.value === digits
}

const PHONE_FORMAT_HINT = "con código de área (ej.: 341 1234567 o 0341 15 123 4567)"

const PHONE_MESSAGES: Record<Exclude<PhoneStatus, "valid">, string> = {
  empty: "Ingresá tu número de teléfono.",
  foreign: "Ingresá un número de teléfono de Argentina (el +54 ya está incluido).",
  incomplete: `El teléfono está incompleto. Escribilo ${PHONE_FORMAT_HINT}.`,
  area: `Revisá el código de área. Escribilo ${PHONE_FORMAT_HINT}.`,
  "missing-digit": `Parece un celular con 15 al que le falta un dígito. Revisalo y escribilo ${PHONE_FORMAT_HINT}.`,
  "too-long": `El teléfono tiene demasiados dígitos. Escribilo ${PHONE_FORMAT_HINT}.`,
  unrecognized: "No pudimos interpretar el formato del teléfono. Revisá el número ingresado.",
}

/** Mensaje específico para un teléfono (crudo o canónico); "" si es válido. */
export function validateArgentinePhone(raw: string | null | undefined): string {
  const { status } = interpretArgentinePhone(raw)
  return status === "valid" ? "" : PHONE_MESSAGES[status]
}

export function formatArgentinePhoneForDisplay(canonicalDigits: string): string {
  return `${ARGENTINA_PHONE_PREFIX} ${canonicalDigits}`.trim()
}
