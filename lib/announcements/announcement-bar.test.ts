import assert from "node:assert/strict"
import test from "node:test"

import { DEFAULT_LOCAL_DELIVERY_SETTINGS } from "../shipping/local-delivery.ts"
import { DEFAULT_LOCAL_SCHEDULE } from "../shipping/local-delivery-schedule.ts"
import { announcementTextProblem, AUTO_ANNOUNCEMENTS, DEFAULT_ANNOUNCEMENT_BAR, localFacts, msUntilAnnouncementChange, parseAnnouncementBar, resolveAnnouncements, templateProblem, type Announcement, type AnnouncementBarConfig, type CommercialFacts } from "./announcement-bar.ts"

const FACTS: CommercialFacts = {
  local: { freeThreshold: 60_000, businessDaysText: "1 a 3 días hábiles", deliveryText: "Plazo habitual: 1 a 3 días hábiles desde que se acredita el pago.", sameDay: { cutoff: "14:00", expiresAt: "2027-02-01T17:00:00.000Z" } },
  national: { bonusFrom: 80_000, bonusCap: 12_000 },
}
const CLOCK = { date: "2027-02-01", time: "10:00", minutes: 600 }
const custom = (text: string, patch: Partial<Announcement> = {}): Announcement => ({ id: "c1", kind: "custom", text, reviewedText: text, href: null, enabled: true, startsAt: null, endsAt: null, ...patch } as Announcement)
const bar = (...items: Announcement[]): AnnouncementBarConfig => ({ ...DEFAULT_ANNOUNCEMENT_BAR, enabled: true, items })
const texts = (facts: CommercialFacts, config = DEFAULT_ANNOUNCEMENT_BAR) => resolveAnnouncements(config, facts, CLOCK).visible.map((item) => item.text)

test("automáticos: valores vigentes, cobertura parcial y bonificación con tope sin decir 'gratis'", () => {
  const visible = texts(FACTS)
  assert.deepEqual(visible.map((text) => text.replace(/\u00a0/g, " ")), [
    "Envío BEYONIX en zonas habilitadas de Rosario",
    "Envío BEYONIX: recibí tu compra en 1 a 3 días hábiles",
    "Con pago acreditado antes de las 14 h, tu Envío BEYONIX podría llegar hoy",
    "Envío gratis en zonas habilitadas de Rosario desde $ 60.000",
    "Envíos a todo el país: bonificamos hasta $ 12.000 desde $ 80.000",
  ])
  assert.match(texts({ ...FACTS, local: { ...FACTS.local!, freeThreshold: 75_000 } })[3], /75\.000/)
})

test("sin cadetería no queda ningún anuncio local; sin bonificación, ninguno nacional", () => {
  assert.equal(texts({ ...FACTS, local: null }).length, 1)
  assert.doesNotMatch(texts({ ...FACTS, local: null }).join(), /BEYONIX|Rosario/)
  assert.deepEqual(texts({ local: null, national: null }), [])
  assert.equal(texts({ ...FACTS, local: { ...FACTS.local!, sameDay: null } }).some((text) => /hoy/.test(text)), false)
})

test("personalizados: vigencia por fecha, y sin revisión no se publican", () => {
  const resolve = (item: Announcement, facts = FACTS, clock = CLOCK) => resolveAnnouncements(bar(item), facts, clock)
  assert.match(resolve(custom("Nuevos ingresos", { reviewedText: null } as Partial<Announcement>)).hidden[0].reason, /Falta la revisión/)
  assert.match(resolve(custom("Nuevos ingresos", { reviewedText: "Otro texto" } as Partial<Announcement>)).hidden[0].reason, /Falta la revisión/)
  // Editar el texto invalida la revisión anterior al guardar.
  const [saved] = parseAnnouncementBar(bar(custom("Nuevos ingresos", { reviewedText: "Otro texto" } as Partial<Announcement>))).items
  assert.equal(saved.kind === "custom" && saved.reviewedText, null)
  assert.equal(resolve(custom("Nuevos ingresos", { startsAt: "2027-02-01T10:01" })).visible.length, 0)
  assert.equal(resolve(custom("Nuevos ingresos", { startsAt: "2027-02-01T10:00", endsAt: "2027-02-01T10:01" })).visible.length, 1)
  assert.equal(resolve(custom("Nuevos ingresos", { endsAt: "2027-02-01T10:00" })).visible.length, 0)
  assert.equal(resolve(custom("Nuevos ingresos", { enabled: false })).visible.length, 0)
})

test("textos libres: ninguna promesa de envío, plazo, alcance, importe o beneficio", () => {
  for (const text of ["Envío gratis a todo el país desde {{envio_gratis_local}}", "Envío gratis a todo el país", "ENVÍOS SIN CARGO", "Envio gratuito hoy", "Recibí tu compra hoy", "Entrega en el día", "Entregas en 24 hs", "Te llega mañana", "Envío a $ 1000", "Conocé Envío BEYONIX", "Llega con Correo Argentino", "Hola {{inventada}}", "Gratis en toda la Argentina", "Compras a todo el país", "10% en toda la tienda", "Hasta 6 cuotas sin interés", "Descuento por transferencia"]) assert.ok(announcementTextProblem(text), text)
  for (const text of ["Nuevos ingresos todas las semanas", "Hasta 6 cuotas en productos seleccionados", "Llegaron los nuevos apoyabrazos", "Seguinos en Instagram"]) assert.equal(announcementTextProblem(text), null, text)
})

test("plantillas: un dato local no puede respaldar una promesa nacional ni una bonificación decirse gratis", () => {
  for (const definition of Object.values(AUTO_ANNOUNCEMENTS)) assert.equal(templateProblem(definition), null, definition.label)
  const check = (scope: "local" | "national", benefit: "free" | "bonus" | "eta", template: string) => templateProblem({ label: "x", scope, benefit, template })
  assert.ok(check("national", "free", "Envío gratis a todo el país desde {{envio_gratis_local}}"))
  assert.ok(check("national", "free", "Envío gratis desde {{envio_bonificado_nacional}}"))
  assert.ok(check("local", "eta", "Llega antes de las {{hora_limite}}"))
  assert.ok(check("local", "free", "{{inventada}}"))
})

test("suspensión próxima: no se anuncia el plazo habitual y el detalle da fechas estimadas", () => {
  const local = { ...DEFAULT_LOCAL_DELIVERY_SETTINGS, enabled: true, postalCodes: ["2000"] }
  const schedule = { ...DEFAULT_LOCAL_SCHEDULE, suspension: { from: "2026-12-22", until: "2027-01-05", note: "" } }
  const facts = localFacts(local, schedule, new Date("2026-12-21T18:00:00Z"))!
  assert.equal(facts.businessDaysText, null)
  assert.match(facts.deliveryText, /entrega estimada/); assert.doesNotMatch(facts.deliveryText, /días hábiles/)
  assert.equal(texts({ local: facts, national: null }).some((text) => /días hábiles/.test(text)), false)
  assert.equal(localFacts(local, schedule, new Date("2026-12-23T15:00:00Z")), null)
})

test("vencimiento: el anuncio del día lleva el instante absoluto de la hora límite", () => {
  const items = resolveAnnouncements(DEFAULT_ANNOUNCEMENT_BAR, FACTS, CLOCK).visible
  assert.deepEqual(items.filter((item) => item.expiresAt).map((item) => [item.id, item.expiresAt]), [["auto-local_same_day", "2027-02-01T17:00:00.000Z"]])
  assert.equal(resolveAnnouncements(bar(custom("Hola", { endsAt: "2027-02-01T11:00" })), FACTS, CLOCK).visible[0].expiresAt, "2027-02-01T14:00:00.000Z")
})

test("validación: sin HTML, sin enlaces externos ni administrativos, fechas y repetidos", () => {
  assert.deepEqual(parseAnnouncementBar(DEFAULT_ANNOUNCEMENT_BAR), DEFAULT_ANNOUNCEMENT_BAR)
  const bad: Announcement[][] = [
    [custom("<b>Hola</b>")], [custom("x".repeat(121))], [custom("")], [custom("Hola", { href: "https://sitio.test" } as Partial<Announcement>)], [custom("Hola", { href: "//sitio.test" } as Partial<Announcement>)], [custom("Hola", { href: "/\\sitio.test" } as Partial<Announcement>)],
    [custom("Hola", { href: "javascript:alert(1)" } as Partial<Announcement>)], [custom("Hola", { href: "/admin" } as Partial<Announcement>)], [custom("Hola", { startsAt: "2027-02-31T10:00" })], [custom("Hola", { startsAt: "2027-02-02T10:00", endsAt: "2027-02-01T10:00" })], [custom("Hola"), custom("Chau")],
    [DEFAULT_ANNOUNCEMENT_BAR.items[0], { ...DEFAULT_ANNOUNCEMENT_BAR.items[0], id: "otro" }],
  ]
  for (const items of bad) assert.throws(() => parseAnnouncementBar(bar(...items)), Error, JSON.stringify(items).slice(0, 90))
  assert.equal(parseAnnouncementBar(bar(custom("Hola", { href: "/productos?orden=nuevos" } as Partial<Announcement>))).items.length, 1)
})

test("próximo cambio: hora límite, inicio y fin programados", () => {
  assert.equal(msUntilAnnouncementChange(bar(), FACTS, { date: "2027-02-01", time: "13:58", minutes: 838 }), 120_000)
  assert.equal(msUntilAnnouncementChange(bar(custom("Hola", { startsAt: "2027-02-01T10:03" })), FACTS, CLOCK), 180_000)
  assert.equal(msUntilAnnouncementChange(bar(), FACTS, CLOCK), 300_000)
})
