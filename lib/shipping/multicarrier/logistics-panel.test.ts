import assert from "node:assert/strict"
import test from "node:test"

import { DEFAULT_ANNOUNCEMENT_BAR } from "../../announcements/announcement-bar.ts"
import { DEFAULT_LOCAL_DELIVERY_SETTINGS } from "../local-delivery.ts"
import { addDays, DEFAULT_LOCAL_SCHEDULE, isSameDayPossible, scheduleChanges, withRecommendedSchedule } from "../local-delivery-schedule.ts"
import { saveVersionedSetting } from "../../versioned-setting.ts"
import type { StorefrontFlags } from "./flags.ts"
import { DEFAULT_CARRIER_RULES } from "./modalities.ts"
import { panelHref, parsePanelPlace, simulatorPlace, tabOf } from "./panel-places.ts"
import { BAR_BLOCKED_TEXT, buildStoreStatus, type StoreInputs } from "./store-status.ts"

// Reglas del panel único de logística: qué ve el cliente, enlaces anteriores,
// calendario recomendado y guardado con versión.

const NOW = new Date("2027-02-01T13:00:00Z")
const flags = (multicarrier: boolean, checkoutSelector: boolean, announcementBar: boolean): StorefrontFlags => ({ multicarrier, checkoutSelector, announcementBar }) as StorefrontFlags
const OFF = flags(false, false, false), ON = flags(true, true, true)
const input = (patch: Partial<StoreInputs> = {}): StoreInputs => ({
  flags: OFF, andreani: { enabled: true, configured: true, operationsSuspended: false }, correo: { commercial: false, simulator: "ready" },
  local: { ...DEFAULT_LOCAL_DELIVERY_SETTINGS, enabled: true, postalCodes: ["2000"] },
  shipping: { defaultShippingCost: 0, freeShippingMinAmount: 100_000, shippingBonusMax: 25_000, freeShippingMode: "full", logisticsBaseSubsidy: 0 },
  rules: DEFAULT_CARRIER_RULES, schedule: DEFAULT_LOCAL_SCHEDULE, announcements: { ...DEFAULT_ANNOUNCEMENT_BAR, enabled: true }, now: NOW, ...patch,
})
const statuses = (value: StoreInputs) => { const { carriers } = buildStoreStatus(value); return [carriers.andreani.status, carriers.correo_argentino.status, carriers.beyonix.status] }

test("estado efectivo: Correo es sólo simulación y nunca aparece entre lo que ve el cliente", () => {
  for (const current of [OFF, ON]) {
    const status = buildStoreStatus(input({ flags: current }))
    assert.deepEqual([status.carriers.andreani.status, status.carriers.correo_argentino.status, status.carriers.beyonix.status], ["active", "simulation", "active"])
    assert.deepEqual(status.customer.shipping.map((item) => item.provider), ["beyonix", "andreani"])
    assert.ok(status.customer.pending.some((text) => /Correo Argentino/.test(text)))
  }
  assert.deepEqual(statuses(input({ correo: { commercial: false, simulator: "no_tariff" } }))[1], "pending")
  assert.deepEqual(statuses(input({ correo: { commercial: false, simulator: "simulator_disabled" } }))[1], "disabled")
  assert.deepEqual(statuses(input({ correo: { commercial: false, simulator: "unknown" } }))[1], "suspended")
})

test("con las banderas apagadas modalidades y suspensión guardadas no cambian lo que ve el cliente", () => {
  const rules = { ...DEFAULT_CARRIER_RULES, andreani: { home: false, branch: false } }
  const schedule = { ...DEFAULT_LOCAL_SCHEDULE, suspension: { from: "2027-02-01", until: null, note: "" } }
  const off = buildStoreStatus(input({ rules, schedule }))
  assert.deepEqual([off.carriers.andreani.status, off.carriers.beyonix.status], ["active", "active"])
  assert.equal(off.carriers.beyonix.warnings.length, 1, "se avisa que la suspensión todavía no rige")
  assert.deepEqual(statuses(input({ flags: ON, rules, schedule })), ["pending", "simulation", "suspended"])
  assert.deepEqual(statuses(input({ flags: ON, rules: null, schedule: null })), ["suspended", "simulation", "suspended"], "sin lectura confiable no se anuncia como activo")
})

test("venta apagada, sin integración o sin códigos postales: nunca 'Activo'; suspender despachos no oculta la venta", () => {
  assert.deepEqual(statuses(input({ andreani: { enabled: false, configured: true, operationsSuspended: false }, local: { ...DEFAULT_LOCAL_DELIVERY_SETTINGS, enabled: false } })), ["disabled", "simulation", "disabled"])
  assert.deepEqual(statuses(input({ andreani: { enabled: true, configured: false, operationsSuspended: null }, local: { ...DEFAULT_LOCAL_DELIVERY_SETTINGS, enabled: true, postalCodes: [] } })), ["pending", "simulation", "pending"])
  const suspended = buildStoreStatus(input({ andreani: { enabled: true, configured: true, operationsSuspended: true } })).carriers.andreani
  assert.deepEqual([suspended.status, suspended.warnings.length], ["active", 1])
})

test("barra de anuncios: visible sólo si la tienda la muestra; bloqueada con el texto exacto", () => {
  for (const current of [OFF, flags(true, false, false), flags(true, true, false)]) assert.deepEqual(buildStoreStatus(input({ flags: current })).bar, { status: "blocked", text: "Configurada. Pendiente de habilitación en la tienda." })
  assert.equal(BAR_BLOCKED_TEXT, "Configurada. Pendiente de habilitación en la tienda.")
  assert.equal(buildStoreStatus(input({ flags: ON })).bar.status, "visible")
  assert.equal(buildStoreStatus(input({ flags: ON, announcements: { ...DEFAULT_ANNOUNCEMENT_BAR, enabled: false } })).bar.status, "off")
  assert.equal(buildStoreStatus(input({ flags: ON, announcements: { ...DEFAULT_ANNOUNCEMENT_BAR, enabled: true, items: [] } })).bar.status, "empty")
  assert.equal(buildStoreStatus(input({ announcements: null })).bar.status, "error")
})

test("promociones: la nacional es bonificación con tope, nunca envío gratis; sin transportista externo no se informa", () => {
  const { promotions } = buildStoreStatus(input()).customer
  assert.match(promotions[0].replace(/\u00a0/g, " "), /bonifica hasta \$ ?25\.000 desde \$ ?100\.000/)
  assert.doesNotMatch(promotions[0], /gratis/i)
  const local = buildStoreStatus(input({ andreani: { enabled: false, configured: true, operationsSuspended: false } })).customer.promotions
  assert.ok(local.length === 1 && /Envío BEYONIX/.test(local[0]))
})

test("enlaces: tres pestañas, direcciones anteriores vigentes y valores desconocidos al inicio", () => {
  assert.deepEqual(parsePanelPlace("cadeteria"), { view: "beyonix", tool: "horarios" })
  assert.deepEqual(parsePanelPlace("previa"), { view: "simulador" })
  assert.deepEqual(parsePanelPlace("correo-argentino"), { view: "correo" })
  assert.deepEqual(parsePanelPlace("anuncios", "x"), { view: "anuncios" })
  for (const bad of [undefined, "nada", "__proto__", "constructor", ["correo"]]) assert.deepEqual(parsePanelPlace(bad), { view: "transportistas" })
  assert.deepEqual(parsePanelPlace("correo", "<script>"), { view: "correo" })
  for (const place of [{ view: "correo", tool: "zonas" }, { view: "simulador", tool: "experimental" }, { view: "andreani" }, { view: "transportistas" }] as const) {
    const url = new URL(panelHref(place), "http://x")
    assert.deepEqual(parsePanelPlace(url.searchParams.get("seccion") ?? undefined, url.searchParams.get("herramienta") ?? undefined), place)
  }
  assert.equal(tabOf("beyonix"), "transportistas")
  assert.deepEqual([simulatorPlace({ status: "active" }).tool, simulatorPlace({ status: "simulation" }).tool], [undefined, "experimental"])
})

test("calendario recomendado: 1 a 3 días hábiles, corte 14 h, sin miércoles a la mañana ni fines de semana", () => {
  const { week, businessDays, minBusinessDays, maxBusinessDays, cutoff } = DEFAULT_LOCAL_SCHEDULE
  assert.deepEqual([minBusinessDays, maxBusinessDays, cutoff, businessDays], [1, 3, "14:00", [1, 2, 3, 4, 5]])
  assert.deepEqual(week.map((day) => [day.morning.enabled, day.afternoon.enabled]), [[false, false], [true, true], [true, true], [false, true], [true, true], [true, true], [false, false]])
  assert.equal(isSameDayPossible(DEFAULT_LOCAL_SCHEDULE, new Date("2027-02-01T16:59:59Z")), true)
  assert.equal(isSameDayPossible(DEFAULT_LOCAL_SCHEDULE, new Date("2027-02-01T17:00:00Z")), false)
  // Lo guardado no se pisa solo: se ofrece, y excepciones y suspensión se conservan.
  const own = { ...DEFAULT_LOCAL_SCHEDULE, maxBusinessDays: 6, cutoff: "12:00", exceptions: [{ ...DEFAULT_LOCAL_SCHEDULE.week[0], date: "2027-03-01", label: "Inventario", businessDay: false }], suspension: { from: "2027-04-01", until: addDays("2027-04-01", 5), note: "Vacaciones" } }
  const recommended = withRecommendedSchedule(own)
  assert.deepEqual([recommended.exceptions, recommended.suspension, recommended.maxBusinessDays], [own.exceptions, own.suspension, 3])
  assert.ok(scheduleChanges(own, recommended).length >= 2)
  assert.deepEqual(scheduleChanges(DEFAULT_LOCAL_SCHEDULE, withRecommendedSchedule(DEFAULT_LOCAL_SCHEDULE)), [])
})

test("guardado con versión: condición y escritura viajan juntas; alta simultánea y versión vieja se rechazan", async () => {
  const filters: Array<[string, unknown]> = []
  const fake = (result: { data?: unknown[]; error?: { code: string } | null }) => {
    const chain = { eq(key: string, value: unknown) { filters.push([key, value]); return chain }, select: async () => ({ data: result.data ?? [], error: result.error ?? null }) }
    return { from: () => ({ update: () => chain, insert: async () => ({ error: result.error ?? null }) }) } as never
  }
  const row = { key: "shipping", value: {}, actorId: "a", updatedAt: "b" }
  assert.equal(await saveVersionedSetting(fake({ data: [{ key: "shipping" }] }), { ...row, version: "v1" }), true)
  assert.deepEqual(filters, [["key", "shipping"], ["updated_at", "v1"]])
  assert.equal(await saveVersionedSetting(fake({ data: [] }), { ...row, version: "v0" }), false)
  assert.equal(await saveVersionedSetting(fake({ error: { code: "23505" } }), { ...row, version: null }), false)
  await assert.rejects(saveVersionedSetting(fake({ error: { code: "42501" } }), { ...row, version: "v1" }), /SETTING_SAVE_FAILED/)
})
