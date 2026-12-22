/**
 * Validación estricta y centralizada de los valores que llegan a la base como
 * casts (uuid, date, timestamptz). Toda entrada externa del simulador pasa por
 * acá ANTES de PostgreSQL: un valor inválido es un error de validación (400),
 * nunca un error de cast en la base (500).
 */

/** UUID canónico con guiones (versiones 1–8, variante RFC 4122/9562). */
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value)
}

const DATE_PARTS = /^(\d{4})-(\d{2})-(\d{2})$/

function daysInMonth(year: number, month: number) {
  if (month === 2) return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28
  return [4, 6, 9, 11].includes(month) ? 30 : 31
}

function validCalendar(year: number, month: number, day: number) {
  return year >= 1 && month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month)
}

/** Fecha civil real AAAA-MM-DD (rechaza 2026-02-30, 2026-99-99, 2025-02-29, 0000-01-01). */
export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== "string") return false
  const match = DATE_PARTS.exec(value)
  return match !== null && validCalendar(Number(match[1]), Number(match[2]), Number(match[3]))
}

const TIMESTAMP_PARTS = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?(Z|[+-](\d{2})(?::?(\d{2}))?)$/

/**
 * Instante ISO 8601 con zona explícita, como lo devuelve PostgreSQL/PostgREST
 * (`2026-12-21T12:34:56.123456+00:00`). Sin zona se rechaza: sería ambiguo.
 */
export function isIsoTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false
  const match = TIMESTAMP_PARTS.exec(value)
  if (!match) return false
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number)
  if (!validCalendar(year, month, day) || hour > 23 || minute > 59 || second > 59) return false
  if (match[7] !== "Z") {
    const offsetHours = Number(match[8])
    const offsetMinutes = match[9] === undefined ? 0 : Number(match[9])
    if (offsetHours > 15 || offsetMinutes > 59) return false
  }
  return true
}
