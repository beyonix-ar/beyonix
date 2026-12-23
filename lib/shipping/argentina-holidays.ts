/**
 * Feriados nacionales de Argentina para contar días hábiles.
 *
 * Fuente: Ley 27.399, arts. 1, 6 y 7 (argentina.gob.ar/normativa, texto
 * consultado el 23/12/2026). De la ley salen, sin suponer nada:
 *
 * - los inamovibles, incluidos Carnaval y Viernes Santo (derivan de Pascua);
 * - los trasladables: martes y miércoles pasan al lunes anterior; jueves y
 *   viernes, al lunes siguiente.
 *
 * Lo que la ley NO fija queda "pendiente", nunca inventado: un trasladable que
 * cae sábado o domingo (el Poder Ejecutivo puede moverlo), los días no
 * laborables con fines turísticos (se dictan cada año) y los feriados
 * extraordinarios. Admin los resuelve con una fecha especial, que siempre
 * manda sobre este calendario.
 *
 * Mantenimiento anual: al publicarse el decreto del año, agregar su entrada en
 * REVIEWED_YEARS con la norma citada.
 */
export const HOLIDAY_CALENDAR_VERSION = "2026-12-23"
export const HOLIDAY_LAW = "Ley 27.399"

export type HolidayKind = "fixed" | "movable"
/** `confirmed`: fecha que surge del texto de la ley. `pending`: falta una definición oficial. */
export type HolidayStatus = "confirmed" | "pending"
export interface NationalHoliday {
  date: string
  name: string
  kind: HolidayKind
  status: HolidayStatus
  /** Fecha original, si se trasladó. */
  movedFrom: string | null
  /** Qué falta confirmar. */
  note: string | null
}

export interface HolidayYear {
  year: number
  holidays: NationalHoliday[]
  /** `partial`: revisado, con definiciones pendientes. `unreviewed`: sólo la regla general. */
  status: "partial" | "unreviewed"
  pending: string[]
}

const FIXED: ReadonlyArray<readonly [string, string]> = [
  ["01-01", "Año Nuevo"],
  ["03-24", "Día Nacional de la Memoria por la Verdad y la Justicia"],
  ["04-02", "Día del Veterano y de los Caídos en la Guerra de Malvinas"],
  ["05-01", "Día del Trabajador"],
  ["05-25", "Día de la Revolución de Mayo"],
  ["06-20", "Paso a la Inmortalidad del General Belgrano"],
  ["07-09", "Día de la Independencia"],
  ["12-08", "Inmaculada Concepción de María"],
  ["12-25", "Navidad"],
]
const MOVABLE: ReadonlyArray<readonly [string, string]> = [
  ["06-17", "Paso a la Inmortalidad del General Güemes"],
  ["08-17", "Paso a la Inmortalidad del General San Martín"],
  ["10-12", "Día del Respeto a la Diversidad Cultural"],
  ["11-20", "Día de la Soberanía Nacional"],
]

const REVIEWED_YEARS: Readonly<Record<number, readonly string[]>> = {
  2026: ["Los días no laborables con fines turísticos y los feriados extraordinarios de 2026 no se verificaron en una fuente oficial."],
  2027: ["Al 23/12/2026 no se encontró publicada la norma con los días no laborables con fines turísticos de 2027."],
}

const utc = (date: string) => new Date(`${date}T00:00:00Z`)
const shift = (date: string, days: number) => new Date(utc(date).getTime() + days * 86_400_000).toISOString().slice(0, 10)
const shortDate = (date: string) => `${Number(date.slice(8))}/${Number(date.slice(5, 7))}`

/** Domingo de Pascua (algoritmo gregoriano anónimo). */
function easterSunday(year: number) {
  const a = year % 19, b = Math.floor(year / 100), c = year % 100
  const h = (19 * a + b - Math.floor(b / 4) - Math.floor((b - Math.floor((b + 8) / 25) + 1) / 3) + 15) % 30
  const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - (c % 4)) % 7
  const m = Math.floor((a + 11 * h + 22 * l) / 451)
  const month = Math.floor((h + l - 7 * m + 114) / 31)
  return `${year}-${String(month).padStart(2, "0")}-${String(((h + l - 7 * m + 114) % 31) + 1).padStart(2, "0")}`
}

/** Art. 6: corrimiento en días según el día de la semana (0 = domingo). */
const MOVE_BY_WEEKDAY: Readonly<Record<number, number>> = { 2: -1, 3: -2, 4: 4, 5: 3 }

function movableHoliday(year: number, monthDay: string, name: string): NationalHoliday {
  const original = `${year}-${monthDay}`
  const weekday = utc(original).getUTCDay()
  if (weekday === 0 || weekday === 6) {
    return {
      date: original, name, kind: "movable", status: "pending", movedFrom: null,
      note: `Cae ${weekday === 6 ? "sábado" : "domingo"}: falta confirmar si se traslada al viernes anterior o al lunes siguiente.`,
    }
  }
  const days = MOVE_BY_WEEKDAY[weekday] ?? 0
  return { date: shift(original, days), name, kind: "movable", status: "confirmed", movedFrom: days ? original : null, note: null }
}

const cache = new Map<number, HolidayYear>()

export function holidayYear(year: number): HolidayYear {
  const cached = cache.get(year)
  if (cached) return cached
  const easter = easterSunday(year)
  const fixed = (date: string, name: string): NationalHoliday => ({ date, name, kind: "fixed", status: "confirmed", movedFrom: null, note: null })
  const holidays = [
    ...FIXED.map(([monthDay, name]) => fixed(`${year}-${monthDay}`, name)),
    fixed(shift(easter, -48), "Carnaval"), fixed(shift(easter, -47), "Carnaval"), fixed(shift(easter, -2), "Viernes Santo"),
    ...MOVABLE.map(([monthDay, name]) => movableHoliday(year, monthDay, name)),
  ].sort((left, right) => left.date.localeCompare(right.date))
  const reviewed = REVIEWED_YEARS[year]
  const result: HolidayYear = {
    year, holidays,
    status: reviewed ? "partial" : "unreviewed",
    pending: [
      ...(reviewed ?? [`El calendario ${year} todavía no se revisó: sólo se aplica la regla general de la ${HOLIDAY_LAW}.`]),
      ...holidays.filter((item) => item.status === "pending").map((item) => `${item.name} (${shortDate(item.date)}). ${item.note}`),
    ],
  }
  cache.set(year, result)
  return result
}

/** Feriado nacional de esa fecha, o null. Un pendiente cuenta en su fecha original hasta que Admin lo resuelva. */
export function nationalHoliday(date: string): string | null {
  return holidayYear(Number(date.slice(0, 4))).holidays.find((item) => item.date === date)?.name ?? null
}
