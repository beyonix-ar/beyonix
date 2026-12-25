import { nationalHoliday } from "./argentina-holidays.ts"
import { invalidConfig, strictBoolean, strictRecord, strictText } from "./multicarrier/parse.ts"

/**
 * Calendario de Envío BEYONIX (reglas puras). Separa dos cosas distintas:
 *
 * - días HÁBILES: sirven para contar el plazo prometido;
 * - días de REPARTO: cuándo hay cadete, por franja.
 *
 * La disponibilidad es tentativa: habilita a decir "podrías recibirlo hoy",
 * nunca a garantizarlo. El plazo definitivo se cuenta desde que el pago quedó
 * acreditado, no desde que se creó el pedido.
 */
export const LOCAL_SCHEDULE_TIME_ZONE = "America/Argentina/Buenos_Aires"
export const WEEKDAY_LABELS = ["Domingo", "Lunes", "Martes", "Miércoles", "Jueves", "Viernes", "Sábado"] as const
export const MAX_SCHEDULE_EXCEPTIONS = 120
/** Tope comercial para la entrega en el día: Admin puede fijar una hora anterior, nunca posterior. */
export const MAX_SAME_DAY_CUTOFF = "14:00"
const MAX_BUSINESS_DAYS = 30
/** Tope de búsqueda de fechas: si en un año no hay reparto, no se promete nada. */
const SEARCH_DAYS = 370

export interface DeliverySlot { enabled: boolean; from: string; to: string }
export interface DeliveryDay { morning: DeliverySlot; afternoon: DeliverySlot }
export interface ScheduleException extends DeliveryDay { date: string; label: string; businessDay: boolean }
export interface LocalDeliverySchedule {
  schemaVersion: 1
  minBusinessDays: number
  maxBusinessDays: number
  /** HH:MM, hasta MAX_SAME_DAY_CUTOFF. El pago tiene que acreditarse estrictamente antes. */
  cutoff: string
  sameDayEnabled: boolean
  /** Días de la semana hábiles (0 = domingo). */
  businessDays: number[]
  /** Reparto por día de la semana, índice 0 = domingo. */
  week: DeliveryDay[]
  /** Suspensión temporal, con ambos extremos incluidos; sin `until`, hasta nuevo aviso. */
  suspension: { from: string; until: string | null; note: string } | null
  exceptions: ScheduleException[]
}

const slot = (enabled: boolean, from: string, to: string): DeliverySlot => ({ enabled, from, to })
const day = (morning: boolean, afternoon: boolean): DeliveryDay => ({ morning: slot(morning, "09:00", "13:00"), afternoon: slot(afternoon, "14:00", "19:00") })

/** Inicial y recomendado: sin reparto el miércoles a la mañana ni los fines de semana. Lo guardado siempre manda. */
export const DEFAULT_LOCAL_SCHEDULE: LocalDeliverySchedule = {
  schemaVersion: 1,
  minBusinessDays: 1,
  maxBusinessDays: 3,
  cutoff: "14:00",
  sameDayEnabled: true,
  businessDays: [1, 2, 3, 4, 5],
  week: [day(false, false), day(true, true), day(true, true), day(false, true), day(true, true), day(true, true), day(false, false)],
  suspension: null,
  exceptions: [],
}

const slotText = (day: DeliveryDay) => [day.morning, day.afternoon].filter((item) => item.enabled).map((item) => `${item.from} a ${item.to}`).join(" y ") || "Sin reparto"
const dayNames = (days: readonly number[]) => [1, 2, 3, 4, 5, 6, 0].filter((index) => days.includes(index)).map((index) => WEEKDAY_LABELS[index]).join(", ") || "Ninguno"

export interface ScheduleChange { label: string; before: string; after: string }

/** Diferencias entre dos calendarios, en palabras. */
export function scheduleChanges(before: LocalDeliverySchedule, after: LocalDeliverySchedule): ScheduleChange[] {
  const rows: Array<[string, string, string]> = [
    ["Plazo", formatBusinessDays(before), formatBusinessDays(after)],
    ["Entrega en el día", before.sameDayEnabled ? `Sí, antes de las ${before.cutoff}` : "No", after.sameDayEnabled ? `Sí, antes de las ${after.cutoff}` : "No"],
    ["Días hábiles", dayNames(before.businessDays), dayNames(after.businessDays)],
    ...[1, 2, 3, 4, 5, 6, 0].map((index): [string, string, string] => [WEEKDAY_LABELS[index], slotText(before.week[index]), slotText(after.week[index])]),
    ["Suspensión", ...[before, after].map(({ suspension }) => (suspension ? `Desde el ${suspension.from.split("-").reverse().join("/")}${suspension.until ? ` hasta el ${suspension.until.split("-").reverse().join("/")}` : ", sin fecha de regreso"}` : "No")) as [string, string]],
    ["Fechas especiales", String(before.exceptions.length), String(after.exceptions.length)],
  ]
  return rows.filter(([, left, right]) => left !== right).map(([label, left, right]) => ({ label, before: left, after: right }))
}

/** Semana, plazo y hora límite recomendados; conserva fechas especiales y suspensión. */
export const withRecommendedSchedule = (current: LocalDeliverySchedule): LocalDeliverySchedule => ({ ...DEFAULT_LOCAL_SCHEDULE, suspension: current.suspension, exceptions: current.exceptions })

// ── Validación ───────────────────────────────────────────────────────────────

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/
export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^20\d{2}-\d{2}-\d{2}$/.test(value)) return false
  const parsed = new Date(`${value}T00:00:00Z`)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}
export const toMinutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5))

function parseSlot(value: unknown, label: string): DeliverySlot {
  const source = strictRecord(value, ["enabled", "from", "to"], label)
  if (typeof source.from !== "string" || typeof source.to !== "string" || !TIME.test(source.from) || !TIME.test(source.to)) invalidConfig(`${label}: completá los horarios como HH:MM.`)
  if (toMinutes(source.from) >= toMinutes(source.to)) invalidConfig(`${label}: el inicio tiene que ser anterior al fin.`)
  return { enabled: strictBoolean(source.enabled, label), from: source.from, to: source.to }
}

function parseDay(morning: unknown, afternoon: unknown, label: string): DeliveryDay {
  const parsed = { morning: parseSlot(morning, `${label} (mañana)`), afternoon: parseSlot(afternoon, `${label} (tarde)`) }
  if (parsed.morning.enabled && parsed.afternoon.enabled && toMinutes(parsed.morning.to) > toMinutes(parsed.afternoon.from)) invalidConfig(`${label}: las franjas se superponen.`)
  return parsed
}

export function parseLocalSchedule(value: unknown): LocalDeliverySchedule {
  const source = strictRecord(value, ["schemaVersion", "minBusinessDays", "maxBusinessDays", "cutoff", "sameDayEnabled", "businessDays", "week", "suspension", "exceptions"], "Cadetería")
  if (source.schemaVersion !== 1) invalidConfig("Cadetería: versión de datos desconocida.")
  const { minBusinessDays: min, maxBusinessDays: max } = source
  if (typeof min !== "number" || typeof max !== "number" || !Number.isInteger(min) || !Number.isInteger(max) || min < 1 || max > MAX_BUSINESS_DAYS || min > max) {
    invalidConfig(`Los plazos tienen que ser días enteros de 1 a ${MAX_BUSINESS_DAYS}, con el mínimo menor o igual al máximo.`)
  }
  if (typeof source.cutoff !== "string" || !TIME.test(source.cutoff) || source.cutoff === "00:00") invalidConfig("El horario límite tiene que ser una hora válida (HH:MM).")
  if (source.cutoff > MAX_SAME_DAY_CUTOFF) invalidConfig(`La hora límite para la entrega en el día no puede ser posterior a las ${MAX_SAME_DAY_CUTOFF}.`)
  if (!Array.isArray(source.businessDays) || source.businessDays.some((item) => !Number.isInteger(item) || item < 0 || item > 6)) invalidConfig("Los días hábiles no son válidos.")
  const businessDays = [...new Set(source.businessDays as number[])].sort()
  if (businessDays.length === 0) invalidConfig("Marcá al menos un día hábil: sin eso no se puede contar el plazo.")
  if (!Array.isArray(source.week) || source.week.length !== 7) invalidConfig("La semana tiene que tener los siete días.")
  const week = source.week.map((item, index) => {
    const entry = strictRecord(item, ["morning", "afternoon"], WEEKDAY_LABELS[index])
    return parseDay(entry.morning, entry.afternoon, WEEKDAY_LABELS[index])
  })
  let suspension: LocalDeliverySchedule["suspension"] = null
  if (source.suspension !== null) {
    const entry = strictRecord(source.suspension, ["from", "until", "note"], "Suspensión")
    if (!isCalendarDate(entry.from) || (entry.until !== null && !isCalendarDate(entry.until))) invalidConfig("Suspensión: revisá las fechas.")
    if (entry.until !== null && entry.until < entry.from) invalidConfig("Suspensión: la fecha de fin es anterior al inicio.")
    suspension = { from: entry.from, until: entry.until, note: strictText(entry.note, "Suspensión", 160) }
  }
  if (!Array.isArray(source.exceptions) || source.exceptions.length > MAX_SCHEDULE_EXCEPTIONS) invalidConfig(`Se admiten hasta ${MAX_SCHEDULE_EXCEPTIONS} fechas especiales.`)
  const seen = new Set<string>()
  const exceptions = source.exceptions.map((item): ScheduleException => {
    const entry = strictRecord(item, ["date", "label", "businessDay", "morning", "afternoon"], "Fecha especial")
    if (!isCalendarDate(entry.date)) invalidConfig("Fecha especial: la fecha no es válida.")
    if (seen.has(entry.date)) invalidConfig(`La fecha ${entry.date.split("-").reverse().join("/")} está repetida.`)
    seen.add(entry.date)
    return { date: entry.date, label: strictText(entry.label, "Fecha especial", 80), businessDay: strictBoolean(entry.businessDay, "Fecha especial"), ...parseDay(entry.morning, entry.afternoon, "Fecha especial") }
  }).sort((left, right) => left.date.localeCompare(right.date))
  return { schemaVersion: 1, minBusinessDays: min, maxBusinessDays: max, cutoff: source.cutoff, sameDayEnabled: strictBoolean(source.sameDayEnabled, "Entrega en el día"), businessDays, week, suspension, exceptions }
}

// ── Fechas ───────────────────────────────────────────────────────────────────

export interface LocalClock { date: string; time: string; minutes: number }

const CLOCK = new Intl.DateTimeFormat("en-CA", { timeZone: LOCAL_SCHEDULE_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })

/** Fecha y hora de pared en Argentina. Los segundos se truncan: 13:59:59 sigue siendo antes de las 14:00. */
export function toLocalClock(instant: Date): LocalClock {
  const parts = Object.fromEntries(CLOCK.formatToParts(instant).map((part) => [part.type, part.value]))
  const time = `${parts.hour}:${parts.minute}`
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time, minutes: toMinutes(time) }
}

const utc = (date: string) => new Date(`${date}T00:00:00Z`)
export const addDays = (date: string, days: number) => new Date(utc(date).getTime() + days * 86_400_000).toISOString().slice(0, 10)
export const weekdayOf = (date: string) => utc(date).getUTCDay()

export function isSuspendedOn(schedule: LocalDeliverySchedule, date: string) {
  const { suspension } = schedule
  return suspension !== null && date >= suspension.from && (suspension.until === null || date <= suspension.until)
}

export interface DayAvailability { businessDay: boolean; slots: Array<{ from: string; to: string }>; note: string | null }

const enabledSlots = (entry: DeliveryDay) => [entry.morning, entry.afternoon].filter((item) => item.enabled).map(({ from, to }) => ({ from, to }))

export function dayAvailability(schedule: LocalDeliverySchedule, date: string): DayAvailability {
  const exception = schedule.exceptions.find((item) => item.date === date)
  const holiday = exception ? null : nationalHoliday(date)
  const businessDay = exception ? exception.businessDay : !holiday && schedule.businessDays.includes(weekdayOf(date))
  // Suspendido, el día tampoco consume plazo: la entrega se cuenta desde que vuelve el reparto.
  if (isSuspendedOn(schedule, date)) return { businessDay: false, slots: [], note: "Cadetería suspendida" }
  if (exception) return { businessDay, slots: enabledSlots(exception), note: exception.label || "Fecha especial" }
  if (holiday) return { businessDay: false, slots: [], note: holiday }
  return { businessDay, slots: enabledSlots(schedule.week[weekdayOf(date)]), note: null }
}

// ── Entrega en el día ────────────────────────────────────────────────────────

/**
 * Hora hasta la que un pago de ESE día permite entrega anticipada, o null si
 * ese día no puede haberla. Exige día hábil, reparto disponible y, si el
 * último reparto termina antes del límite general, manda ese horario.
 */
export function sameDayCutoff(schedule: LocalDeliverySchedule, date: string): string | null {
  if (!schedule.sameDayEnabled) return null
  const availability = dayAvailability(schedule, date)
  if (!availability.businessDay || availability.slots.length === 0) return null
  const lastEnd = availability.slots.reduce((latest, item) => (item.to > latest ? item.to : latest), "00:00")
  // El tope se aplica también acá: un dato guardado fuera de regla nunca extiende la promesa.
  return [lastEnd, schedule.cutoff, MAX_SAME_DAY_CUTOFF].reduce((earliest, item) => (item < earliest ? item : earliest))
}

/** ¿Un pago acreditado en este instante todavía podría entregarse hoy? */
export function isSameDayPossible(schedule: LocalDeliverySchedule, instant: Date) {
  const clock = toLocalClock(instant)
  const cutoff = sameDayCutoff(schedule, clock.date)
  return cutoff !== null && clock.minutes < toMinutes(cutoff)
}

// ── Plazo definitivo ─────────────────────────────────────────────────────────

export interface DeliveryWindow {
  accreditedOn: string
  earliest: string
  latest: string
  sameDayPossible: boolean
  /** Una suspensión o la falta de reparto corrieron la entrega más allá del plazo habitual. */
  shifted: boolean
}

function addBusinessDays(schedule: LocalDeliverySchedule, from: string, count: number): string | null {
  let remaining = count
  for (let offset = 1; offset <= SEARCH_DAYS; offset += 1) {
    const date = addDays(from, offset)
    if (dayAvailability(schedule, date).businessDay && --remaining === 0) return date
  }
  return null
}

/**
 * Ventana de entrega desde la acreditación. El día 1 es el primer día hábil
 * posterior; si ese día no hay reparto se corre al próximo que lo tenga. null
 * = no hay reparto previsible (p. ej. suspensión sin fecha de fin).
 */
export function deliveryWindow(schedule: LocalDeliverySchedule, accreditedAt: Date): DeliveryWindow | null {
  const { date } = toLocalClock(accreditedAt)
  const minimum = addBusinessDays(schedule, date, schedule.minBusinessDays)
  const maximum = addBusinessDays(schedule, date, schedule.maxBusinessDays)
  if (!minimum || !maximum) return null
  const delivers = (candidate: string) => dayAvailability(schedule, candidate).slots.length > 0
  let earliest = minimum
  for (let guard = 0; !delivers(earliest); guard += 1) {
    if (guard >= SEARCH_DAYS) return null
    earliest = addDays(earliest, 1)
  }
  let latest = maximum
  while (latest > earliest && !delivers(latest)) latest = addDays(latest, -1)
  // Plazo que alguien esperaría sin conocer las suspensiones ni las fechas especiales de la cadetería.
  const usualLimit = addBusinessDays({ ...schedule, suspension: null, exceptions: [] }, date, schedule.maxBusinessDays)
  const last = latest < earliest ? earliest : latest
  return { accreditedOn: date, earliest, latest: last, sameDayPossible: isSameDayPossible(schedule, accreditedAt), shifted: usualLimit === null || last > usualLimit }
}

// ── Textos ───────────────────────────────────────────────────────────────────

export const formatHour = (time: string) => (time.endsWith(":00") ? `${Number(time.slice(0, 2))} h` : `${Number(time.slice(0, 2))}:${time.slice(3)} h`)

export function formatBusinessDays({ minBusinessDays: min, maxBusinessDays: max }: Pick<LocalDeliverySchedule, "minBusinessDays" | "maxBusinessDays">) {
  if (min !== max) return `${min} a ${max} días hábiles`
  return max === 1 ? "1 día hábil" : `${max} días hábiles`
}

/** "martes 2/2". Sin Intl: el separador de es-AR cambia entre versiones de Node y navegadores. */
export const formatCalendarDate = (date: string) => `${WEEKDAY_LABELS[weekdayOf(date)].toLowerCase()} ${Number(date.slice(8))}/${Number(date.slice(5, 7))}`

/** ¿Un pago ya acreditado hoy todavía puede entregarse hoy? Deja de valer al cerrar la última franja. */
export function canStillArriveToday(schedule: LocalDeliverySchedule, window: DeliveryWindow, now: Date) {
  const clock = toLocalClock(now)
  return window.sameDayPossible && window.accreditedOn === clock.date &&
    dayAvailability(schedule, clock.date).slots.some((slot) => toMinutes(slot.to) > clock.minutes)
}

export function formatDeliveryWindow(window: DeliveryWindow, fromToday = false) {
  if (fromToday) return `Entrega estimada: entre hoy y el ${formatCalendarDate(window.latest)}.`
  return window.earliest === window.latest
    ? `Entrega estimada: ${formatCalendarDate(window.earliest)}.`
    : `Entrega estimada: entre el ${formatCalendarDate(window.earliest)} y el ${formatCalendarDate(window.latest)}.`
}

/**
 * Mensajes para quien todavía no pagó. Sin reparto previsible no se promete
 * plazo; si una suspensión corre la entrega (`shifted`), `usual` da fechas
 * estimadas en lugar del plazo habitual, que sería falso.
 */
export interface LocalDeliveryPromise { usual: string; sameDay: string | null; shifted: boolean; earliest: string; latest: string; minBusinessDays: number; maxBusinessDays: number }

const formatRange = ({ earliest, latest }: Pick<DeliveryWindow, "earliest" | "latest">) =>
  earliest === latest ? `el ${formatCalendarDate(earliest)}` : `entre el ${formatCalendarDate(earliest)} y el ${formatCalendarDate(latest)}`

export function localDeliveryPromise(schedule: LocalDeliverySchedule, now: Date): LocalDeliveryPromise | null {
  const { date } = toLocalClock(now)
  const window = isSuspendedOn(schedule, date) ? null : deliveryWindow(schedule, now)
  if (!window) return null
  return {
    usual: window.shifted ? `Si el pago se acredita hoy, la entrega estimada es ${formatRange(window)}.` : `Recibí tu pedido en ${formatBusinessDays(schedule)}.`,
    shifted: window.shifted,
    earliest: window.earliest,
    latest: window.latest,
    sameDay: isSameDayPossible(schedule, now) ? `Con pago acreditado antes de las ${formatHour(sameDayCutoff(schedule, date)!)}, podrías recibir tu pedido hoy.` : null,
    minBusinessDays: schedule.minBusinessDays,
    maxBusinessDays: schedule.maxBusinessDays,
  }
}

/**
 * Instante en que el pago quedó acreditado, tal como lo registran los
 * circuitos existentes: `payment_confirmed_at` lo fijan la confirmación de
 * transferencias y la conciliación; `paid_at`, los pagos ya aprobados. Un
 * pedido creado, un checkout iniciado o un comprobante sin revisar no cuentan.
 */
export function paymentAccreditedAt(order: { payment_method_id?: string | null; payment_status?: string | null; payment_confirmed_at?: string | null; paid_at?: string | null }): Date | null {
  if (["rechazado", "rejected"].includes(order.payment_status ?? "")) return null
  const value = order.payment_method_id === "transferencia" ? order.payment_confirmed_at : order.payment_confirmed_at ?? order.paid_at
  const instant = value ? new Date(value) : null
  return instant && Number.isFinite(instant.getTime()) ? instant : null
}
