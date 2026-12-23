import { isInternalDestination } from "../banners/site-banners.ts"
import { formatWholeARS } from "../legal/shipping-terms.ts"
import type { LocalDeliverySettings } from "../shipping/local-delivery.ts"
import { formatBusinessDays, formatHour, toLocalClock, toMinutes, type LocalClock, type LocalDeliverySchedule } from "../shipping/local-delivery-schedule.ts"
import { argentinaInstant, toPublicLocalPromise } from "../shipping/multicarrier/local-promise.ts"
import { invalidConfig, strictBoolean, strictRecord, strictText } from "../shipping/multicarrier/parse.ts"

/**
 * Barra de anuncios del Home (reglas puras). Los importes, plazos y horarios
 * nunca se guardan en un anuncio: salen de la configuración comercial vigente
 * al momento de mostrarlo. Un anuncio cuya condición no se cumple no se publica.
 */
export const LOCAL_ZONE_TEXT = "zonas habilitadas de Rosario"
export const ANNOUNCEMENT_MAX_ITEMS = 20
export const ANNOUNCEMENT_MAX_LENGTH = 120

/**
 * Lo que una promoción promete. Los anuncios automáticos son plantillas de un
 * tipo y un alcance, y cada variable declara los suyos: una plantilla sólo
 * puede usar datos de su mismo alcance y tipo, así un umbral local no puede
 * terminar en una promesa nacional.
 */
export type AnnouncementScope = "local" | "national"
export type AnnouncementBenefit = "service" | "eta" | "same_day" | "free" | "bonus"

interface VariableDefinition { scope: AnnouncementScope; benefits: readonly AnnouncementBenefit[] }
export const ANNOUNCEMENT_VARIABLES = {
  zona_local: { scope: "local", benefits: ["service", "free"] },
  envio_gratis_local: { scope: "local", benefits: ["free"] },
  plazo_habitual: { scope: "local", benefits: ["eta"] },
  hora_limite: { scope: "local", benefits: ["same_day"] },
  envio_bonificado_nacional: { scope: "national", benefits: ["bonus"] },
  tope_bonificacion: { scope: "national", benefits: ["bonus"] },
} as const satisfies Record<string, VariableDefinition>

interface AutoDefinition { label: string; scope: AnnouncementScope; benefit: AnnouncementBenefit; template: string }
export const AUTO_ANNOUNCEMENTS = {
  local_service: { label: "Servicio local", scope: "local", benefit: "service", template: "Envío BEYONIX en {{zona_local}}" },
  local_eta: { label: "Plazo local", scope: "local", benefit: "eta", template: "Envío BEYONIX: recibí tu compra en {{plazo_habitual}}" },
  local_same_day: { label: "Entrega en el día (sólo cuando es posible)", scope: "local", benefit: "same_day", template: "Con pago acreditado antes de las {{hora_limite}}, tu Envío BEYONIX podría llegar hoy" },
  local_free: { label: "Envío gratis local", scope: "local", benefit: "free", template: "Envío gratis en {{zona_local}} desde {{envio_gratis_local}}" },
  national_bonus: { label: "Bonificación nacional", scope: "national", benefit: "bonus", template: "Envíos a todo el país: bonificamos hasta {{tope_bonificacion}} desde {{envio_bonificado_nacional}}" },
} as const satisfies Record<string, AutoDefinition>
export type AutoAnnouncementKey = keyof typeof AUTO_ANNOUNCEMENTS
export const AUTO_ANNOUNCEMENT_KEYS = Object.keys(AUTO_ANNOUNCEMENTS) as AutoAnnouncementKey[]

/** Coherencia de una plantilla con los datos que usa, o null. */
export function templateProblem({ scope, benefit, template }: AutoDefinition): string | null {
  for (const name of variablesIn(template)) {
    if (!isKeyOf(ANNOUNCEMENT_VARIABLES, name)) return `La variable {{${name}}} no existe.`
    const variable: VariableDefinition = ANNOUNCEMENT_VARIABLES[name]
    if (variable.scope !== scope || !variable.benefits.includes(benefit)) return `{{${name}}} no corresponde a un anuncio de este tipo y alcance.`
  }
  return null
}

export type AnnouncementVariable = keyof typeof ANNOUNCEMENT_VARIABLES

export const ANNOUNCEMENT_SPEEDS = { slow: "Lenta", normal: "Normal", fast: "Rápida" } as const
export type AnnouncementSpeed = keyof typeof ANNOUNCEMENT_SPEEDS
export const ANNOUNCEMENT_SEPARATORS = { dot: "Punto", line: "Línea", none: "Sólo espacio" } as const
export type AnnouncementSeparator = keyof typeof ANNOUNCEMENT_SEPARATORS

interface AnnouncementBase {
  id: string
  enabled: boolean
  /** "AAAA-MM-DDTHH:MM" en hora argentina; null = sin límite. */
  startsAt: string | null
  endsAt: string | null
}
export type Announcement =
  | (AnnouncementBase & { kind: "auto"; auto: AutoAnnouncementKey })
  /** `reviewedText`: el texto exacto que alguien revisó. Si no coincide con `text`, no se publica. */
  | (AnnouncementBase & { kind: "custom"; text: string; reviewedText: string | null; href: string | null })
export interface AnnouncementBarConfig {
  schemaVersion: 1
  enabled: boolean
  speed: AnnouncementSpeed
  separator: AnnouncementSeparator
  items: Announcement[]
}

const autoItem = (auto: AutoAnnouncementKey, enabled = true): Announcement => ({ id: `auto-${auto}`, kind: "auto", auto, enabled, startsAt: null, endsAt: null })
export const DEFAULT_ANNOUNCEMENT_BAR: AnnouncementBarConfig = {
  schemaVersion: 1,
  enabled: false,
  speed: "normal",
  separator: "dot",
  items: AUTO_ANNOUNCEMENT_KEYS.map((key) => autoItem(key)),
}

// ── Validación ───────────────────────────────────────────────────────────────

const TOKEN = /\{\{\s*([a-z_]+)\s*\}\}/g
const isKeyOf = <T extends object>(source: T, value: unknown): value is keyof T & string => typeof value === "string" && Object.hasOwn(source, value)
const variablesIn = (text: string) => [...text.matchAll(TOKEN)].map((match) => match[1])

/** Sin tildes ni mayúsculas, para reconocer promesas escritas de cualquier forma. */
const plain = (text: string) => text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()

/**
 * Los textos libres son informativos: todo lo que dependa de envíos, plazos o
 * beneficios sale de un anuncio automático, que conoce el alcance y se oculta
 * solo. Esta lectura del texto es una segunda barrera, no la garantía: por eso
 * además cada texto exige una revisión explícita antes de publicarse.
 */
const USE_AUTO = "Usá el anuncio automático que corresponde: toma el dato vigente y se oculta solo si deja de cumplirse."
const TOPICS: ReadonlyArray<readonly [RegExp, string]> = [
  [/correo argentino|andreani/, "No se nombran operadores en un texto libre: pueden desactivarse."],
  [/\benvi(o|os|a|amos|an|ar)\b|cadet|despach|a domicilio|\bflete/, `Los envíos no se anuncian con un texto libre. ${USE_AUTO}`],
  [/\b(entreg|recibi|recibe|reciba)\w*|\b(te|lo|la|los|las)\s+llega|\bllega\w*\s+(hoy|manana|en\b|a\s+tu)/, `Los plazos y entregas no se anuncian con un texto libre. ${USE_AUTO}`],
  [/todo el pais|todo el territorio|argentina entera|cualquier (provincia|punto)|nivel nacional/, `El alcance nacional no se puede verificar en un texto libre. ${USE_AUTO}`],
  [/gratis|gratuit|sin cargo|sin costo|costo cero|bonifica|sin interes|descuento|\boff\b|\d\s*x\s*\d|\bpromo/, "Los beneficios no van en un texto libre: no se puede comprobar que estén vigentes."],
  [/\$|\d\s*%|\b\d[\d.]*\s*(pesos|mil|ars)\b/, "Los importes y porcentajes no van en un texto libre: quedarían desactualizados."],
  [/\b(en|dentro de|antes de)\s+(las\s+)?\d+\s*(dias?|hs?|horas?|h)\b|\b\d+\s*(horas|hs|dias habiles)\b|en el dia|mismo dia/, "Los plazos y horarios no van en un texto libre: pueden dejar de cumplirse."],
]

/** Problema del texto libre, o null. */
export function announcementTextProblem(text: string): string | null {
  if (!text) return "Escribí el texto del anuncio."
  if (/[{}]/.test(text)) return `Los textos libres no admiten variables. ${USE_AUTO}`
  const literal = plain(text)
  return TOPICS.find(([pattern]) => pattern.test(literal))?.[1] ?? null
}

export const REVIEW_REQUIRED = "Falta la revisión: editá el anuncio y confirmá que el texto es correcto."

function parseSchedule(value: unknown): string | null {
  if (value === null) return null
  if (typeof value !== "string" || !/^20\d{2}-(0[1-9]|1[0-2])-\d{2}T([01]\d|2[0-3]):[0-5]\d$/.test(value) || new Date(`${value}:00Z`).toISOString().slice(0, 16) !== value) {
    invalidConfig("Las fechas del anuncio no son válidas.")
  }
  return value
}

function parseHref(value: unknown): string | null {
  if (value === null || value === "") return null
  const href = strictText(value, "Enlace", 200)
  if (!isInternalDestination(href) || /[\\\s]/.test(href) || /^\/(admin|api)(\/|$|\?)/i.test(href)) invalidConfig("El enlace tiene que ser una página de la tienda, por ejemplo /productos.")
  return href
}

function parseItem(value: unknown): Announcement {
  const kind = value && typeof value === "object" && "kind" in value ? value.kind : null
  const base = (source: Record<"id" | "enabled" | "startsAt" | "endsAt", unknown>): AnnouncementBase => {
    if (typeof source.id !== "string" || !/^[a-z0-9_-]{1,60}$/i.test(source.id)) invalidConfig("Un anuncio tiene un identificador inválido.")
    const startsAt = parseSchedule(source.startsAt)
    const endsAt = parseSchedule(source.endsAt)
    if (startsAt && endsAt && endsAt <= startsAt) invalidConfig("El fin de un anuncio tiene que ser posterior a su inicio.")
    return { id: source.id, enabled: strictBoolean(source.enabled, "Anuncio"), startsAt, endsAt }
  }
  if (kind === "auto") {
    const source = strictRecord(value, ["id", "kind", "auto", "enabled", "startsAt", "endsAt"], "Anuncio automático")
    if (!isKeyOf(AUTO_ANNOUNCEMENTS, source.auto)) invalidConfig("Un anuncio automático no existe.")
    return { ...base(source), kind: "auto", auto: source.auto }
  }
  const source = strictRecord(value, ["id", "kind", "text", "reviewedText", "href", "enabled", "startsAt", "endsAt"], "Anuncio personalizado")
  if (source.kind !== "custom") invalidConfig("Hay un anuncio de un tipo desconocido.")
  const text = strictText(source.text, "Texto del anuncio", ANNOUNCEMENT_MAX_LENGTH)
  const problem = announcementTextProblem(text)
  if (problem) invalidConfig(`“${text.slice(0, 40)}”: ${problem}`)
  if (source.reviewedText !== null && typeof source.reviewedText !== "string") invalidConfig("Un anuncio tiene una revisión inválida.")
  // Un texto cambiado después de revisarse vuelve a quedar pendiente.
  return { ...base(source), kind: "custom", text, reviewedText: source.reviewedText === text ? text : null, href: parseHref(source.href) }
}

export function parseAnnouncementBar(value: unknown): AnnouncementBarConfig {
  const source = strictRecord(value, ["schemaVersion", "enabled", "speed", "separator", "items"], "Barra de anuncios")
  if (source.schemaVersion !== 1) invalidConfig("Barra de anuncios: versión de datos desconocida.")
  if (!isKeyOf(ANNOUNCEMENT_SPEEDS, source.speed)) invalidConfig("La velocidad no es válida.")
  if (!isKeyOf(ANNOUNCEMENT_SEPARATORS, source.separator)) invalidConfig("El separador no es válido.")
  if (!Array.isArray(source.items) || source.items.length > ANNOUNCEMENT_MAX_ITEMS) invalidConfig(`Se admiten hasta ${ANNOUNCEMENT_MAX_ITEMS} anuncios.`)
  const items = source.items.map(parseItem)
  if (new Set(items.map((item) => item.id)).size !== items.length) invalidConfig("Hay anuncios con el mismo identificador.")
  const autos = items.flatMap((item) => (item.kind === "auto" ? [item.auto] : []))
  if (new Set(autos).size !== autos.length) invalidConfig("Un anuncio automático está repetido.")
  return { schemaVersion: 1, enabled: strictBoolean(source.enabled, "Barra de anuncios"), speed: source.speed, separator: source.separator, items }
}

// ── Publicación ──────────────────────────────────────────────────────────────

/** Condiciones comerciales vigentes; null = ese servicio no se ofrece ahora. */
export interface CommercialFacts {
  local: {
    freeThreshold: number
    /** null: hoy el plazo habitual no se cumple (p. ej. por una suspensión próxima). */
    businessDaysText: string | null
    /** Plazo para el detalle de cobertura; con el habitual corrido, fechas estimadas. */
    deliveryText: string
    /** Sólo si hoy todavía es posible. `expiresAt`: instante absoluto. */
    sameDay: { cutoff: string; expiresAt: string } | null
  } | null
  /** La bonificación siempre tiene un tope en pesos: nunca se anuncia como gratis. */
  national: { bonusFrom: number; bonusCap: number } | null
}

/** Condiciones de la cadetería. Las comparten la tienda y el borrador de Admin. */
export function localFacts(local: Pick<LocalDeliverySettings, "enabled" | "postalCodes" | "freeThreshold">, schedule: LocalDeliverySchedule, now: Date): CommercialFacts["local"] {
  const promise = local.enabled && local.postalCodes.length > 0 ? toPublicLocalPromise(schedule, now) : null
  if (!promise) return null
  const cutoff = promise.sameDayExpiresAt ? toLocalClock(new Date(promise.sameDayExpiresAt)).time : null
  return {
    freeThreshold: local.freeThreshold,
    businessDaysText: promise.shifted ? null : formatBusinessDays(schedule),
    deliveryText: promise.shifted ? promise.usual : `Plazo habitual: ${formatBusinessDays(schedule)} desde que se acredita el pago.`,
    sameDay: cutoff && promise.sameDayExpiresAt ? { cutoff, expiresAt: promise.sameDayExpiresAt } : null,
  }
}

function variableValue(name: AnnouncementVariable, { local, national }: CommercialFacts): string | null {
  switch (name) {
    case "zona_local": return local ? LOCAL_ZONE_TEXT : null
    case "envio_gratis_local": return local ? formatWholeARS(local.freeThreshold) : null
    case "plazo_habitual": return local?.businessDaysText ?? null
    case "hora_limite": return local?.sameDay ? formatHour(local.sameDay.cutoff) : null
    case "envio_bonificado_nacional": return national ? formatWholeARS(national.bonusFrom) : null
    case "tope_bonificacion": return national ? formatWholeARS(national.bonusCap) : null
  }
}

function hiddenReason(variable: AnnouncementVariable, facts: CommercialFacts) {
  if (variable === "hora_limite" && facts.local) return "Ahora no es posible la entrega en el día."
  if (variable === "plazo_habitual" && facts.local) return "Una suspensión corre el plazo habitual: no se anuncia."
  return ANNOUNCEMENT_VARIABLES[variable].scope === "national" ? "No hay una bonificación nacional vigente." : "Envío BEYONIX no está disponible ahora."
}

export interface PublicAnnouncement {
  id: string
  text: string
  href: string | null
  /** Abre el detalle de cobertura local. */
  coverage: boolean
  /** Instante (ISO) desde el que deja de ser cierto; el navegador lo quita aunque no pueda releer la barra. */
  expiresAt: string | null
}
export interface ResolvedAnnouncements { visible: PublicAnnouncement[]; hidden: Array<{ id: string; reason: string }> }

export function resolveAnnouncements(config: AnnouncementBarConfig, facts: CommercialFacts, clock: Pick<LocalClock, "date" | "time">): ResolvedAnnouncements {
  const now = `${clock.date}T${clock.time}`
  const result: ResolvedAnnouncements = { visible: [], hidden: [] }
  for (const item of config.items) {
    const hide = (reason: string) => { result.hidden.push({ id: item.id, reason }) }
    if (!item.enabled) { hide("Está desactivado."); continue }
    if (item.startsAt && now < item.startsAt) { hide("Todavía no empezó."); continue }
    if (item.endsAt && now >= item.endsAt) { hide("Ya terminó."); continue }
    const endsAt = item.endsAt ? argentinaInstant(item.endsAt.slice(0, 10), item.endsAt.slice(11)).toISOString() : null
    if (item.kind === "custom") {
      const problem = announcementTextProblem(item.text) ?? (item.reviewedText === item.text ? null : REVIEW_REQUIRED)
      if (problem) hide(problem)
      else result.visible.push({ id: item.id, text: item.text, href: item.href, coverage: false, expiresAt: endsAt })
      continue
    }
    const definition = AUTO_ANNOUNCEMENTS[item.auto]
    const incoherent = templateProblem(definition)
    if (incoherent) { hide(incoherent); continue }
    const { template } = definition
    const names = variablesIn(template).filter((name): name is AnnouncementVariable => isKeyOf(ANNOUNCEMENT_VARIABLES, name))
    const missing = names.find((name) => variableValue(name, facts) === null)
    if (missing) { hide(hiddenReason(missing, facts)); continue }
    const text = template.replace(TOKEN, (_, name: AnnouncementVariable) => variableValue(name, facts)!)
    const limits = [endsAt, names.includes("hora_limite") ? facts.local?.sameDay?.expiresAt ?? null : null].filter((value) => value !== null)
    result.visible.push({ id: item.id, text, href: null, coverage: names.includes("zona_local"), expiresAt: limits.sort()[0] ?? null })
  }
  return result
}

export interface PublicAnnouncementBar {
  items: PublicAnnouncement[]
  speed: AnnouncementSpeed
  separator: AnnouncementSeparator
  /** Detalle para "Ver zonas"; null si no hay cadetería. */
  coverage: { postalCodes: string[]; price: number; freeThreshold: number; deliveryText: string } | null
  /** Hora del servidor al armar la barra: referencia de `expiresAt`. */
  serverNow: string
  /** Milisegundos hasta que algún anuncio cambie por horario. */
  refreshInMs: number
}

export const ANNOUNCEMENT_POLL_MS = 5 * 60_000

/** Próximo cambio por horario: inicio o fin de un anuncio, hora límite de hoy o cambio de día. */
export function msUntilAnnouncementChange(config: AnnouncementBarConfig, facts: CommercialFacts, clock: LocalClock): number {
  const at = (value: string) => Date.parse(`${value}:00Z`)
  const now = at(`${clock.date}T${clock.time}`)
  const cutoff = facts.local?.sameDay?.cutoff
  const waits = [
    (24 * 60 - clock.minutes) * 60_000,
    ...(cutoff ? [(toMinutes(cutoff) - clock.minutes) * 60_000] : []),
    ...config.items.flatMap((item) => [item.startsAt, item.endsAt]).flatMap((value) => (value ? [at(value) - now] : [])),
  ].filter((wait) => wait > 0)
  return Math.max(1_000, Math.min(ANNOUNCEMENT_POLL_MS, ...waits))
}
