import assert from "node:assert/strict"
import test from "node:test"

import {
  canStillArriveToday, dayAvailability, DEFAULT_LOCAL_SCHEDULE, deliveryWindow, formatBusinessDays, formatDeliveryWindow, isSameDayPossible, localDeliveryPromise, parseLocalSchedule, paymentAccreditedAt, sameDayCutoff, toLocalClock,
  type LocalDeliverySchedule,
} from "./local-delivery-schedule.ts"
import { holidayYear, nationalHoliday } from "./argentina-holidays.ts"

const at = (local: string) => new Date(`${local}-03:00`)
const make = (patch: Partial<LocalDeliverySchedule>): LocalDeliverySchedule => ({ ...DEFAULT_LOCAL_SCHEDULE, ...patch })
const off = { enabled: false, from: "09:00", to: "13:00" }
const on = { enabled: true, from: "14:00", to: "19:00" }

// Semana de referencia: lunes 1/2/2027 a domingo 7/2/2027 (sin feriados; Carnaval es 8 y 9).
test("hora límite: 13:59:59 permite entrega hoy; 14:00:00 y después, no", () => {
  assert.equal(isSameDayPossible(DEFAULT_LOCAL_SCHEDULE, at("2027-02-01T13:59:00")), true)
  assert.equal(isSameDayPossible(DEFAULT_LOCAL_SCHEDULE, at("2027-02-01T13:59:59.999")), true)
  assert.equal(isSameDayPossible(DEFAULT_LOCAL_SCHEDULE, at("2027-02-01T14:00:00")), false)
  assert.equal(isSameDayPossible(DEFAULT_LOCAL_SCHEDULE, at("2027-02-01T18:30:00")), false)
})

test("la hora es la argentina aunque el instante venga en UTC", () => {
  assert.deepEqual(toLocalClock(new Date("2027-02-02T02:30:00Z")), { date: "2027-02-01", time: "23:30", minutes: 1410 })
  assert.equal(isSameDayPossible(DEFAULT_LOCAL_SCHEDULE, new Date("2027-02-01T16:59:59Z")), true)
  assert.equal(isSameDayPossible(DEFAULT_LOCAL_SCHEDULE, new Date("2027-02-01T17:00:00Z")), false)
})

test("miércoles y sábado sin reparto a la mañana; sábado y domingo no son hábiles", () => {
  const wednesday = dayAvailability(DEFAULT_LOCAL_SCHEDULE, "2027-02-03")
  assert.deepEqual(wednesday, { businessDay: true, slots: [{ from: "14:00", to: "19:00" }], note: null })
  const saturday = dayAvailability(DEFAULT_LOCAL_SCHEDULE, "2027-02-06")
  assert.deepEqual(saturday, { businessDay: false, slots: [{ from: "14:00", to: "19:00" }], note: null })
  assert.deepEqual(dayAvailability(DEFAULT_LOCAL_SCHEDULE, "2027-02-07"), { businessDay: false, slots: [], note: null })
  // Hay reparto a la tarde, pero la entrega en el día exige además día hábil.
  assert.equal(isSameDayPossible(DEFAULT_LOCAL_SCHEDULE, at("2027-02-03T10:00:00")), true)
  assert.equal(isSameDayPossible(DEFAULT_LOCAL_SCHEDULE, at("2027-02-06T10:00:00")), false)
  assert.equal(isSameDayPossible(DEFAULT_LOCAL_SCHEDULE, at("2027-02-07T10:00:00")), false)
})

test("si el último reparto termina antes de la hora límite, manda ese horario", () => {
  const morningOnly = make({ week: DEFAULT_LOCAL_SCHEDULE.week.map((day) => ({ ...day, afternoon: { ...day.afternoon, enabled: false } })) })
  assert.equal(sameDayCutoff(morningOnly, "2027-02-01"), "13:00")
  assert.equal(isSameDayPossible(morningOnly, at("2027-02-01T13:00:00")), false)
  assert.equal(sameDayCutoff(morningOnly, "2027-02-03"), null)
  assert.equal(sameDayCutoff(make({ sameDayEnabled: false }), "2027-02-01"), null)
})

test("el plazo se cuenta en días hábiles desde la acreditación, no desde el pedido", () => {
  const window = (local: string, schedule = DEFAULT_LOCAL_SCHEDULE) => { const { earliest, latest } = deliveryWindow(schedule, at(local))!; return [earliest, latest] }
  assert.deepEqual(window("2027-02-01T10:00:00"), ["2027-02-02", "2027-02-04"])
  // Viernes: el fin de semana y Carnaval (8 y 9) no cuentan.
  assert.deepEqual(window("2027-02-05T10:00:00"), ["2027-02-10", "2027-02-12"])
  // Transferencia creada el lunes y confirmada el jueves: manda el jueves.
  const paid = paymentAccreditedAt({ payment_method_id: "transferencia", payment_confirmed_at: "2027-02-04T12:00:00Z" })!
  assert.equal(deliveryWindow(DEFAULT_LOCAL_SCHEDULE, paid)!.accreditedOn, "2027-02-04")
  // Acreditado 23:30 argentina (ya es martes en UTC): cuenta como lunes.
  assert.deepEqual(deliveryWindow(DEFAULT_LOCAL_SCHEDULE, new Date("2027-02-02T02:30:00Z"))!.accreditedOn, "2027-02-01")
})

test("un día hábil sin reparto corre la entrega al próximo que sí tiene", () => {
  const noTuesday = make({ week: DEFAULT_LOCAL_SCHEDULE.week.map((day, index) => (index === 2 ? { morning: { ...day.morning, enabled: false }, afternoon: { ...day.afternoon, enabled: false } } : day)) })
  assert.equal(deliveryWindow(noTuesday, at("2027-02-01T10:00:00"))!.earliest, "2027-02-03")
})

test("suspensión: con fecha de fin corre la entrega; sin fecha no se promete nada", () => {
  const until = make({ suspension: { from: "2027-02-01", until: "2027-02-04", note: "" } })
  assert.equal(deliveryWindow(until, at("2027-02-01T10:00:00"))!.earliest, "2027-02-05")
  assert.equal(localDeliveryPromise(until, at("2027-02-01T10:00:00")), null)
  assert.ok(localDeliveryPromise(until, at("2027-02-05T10:00:00")))
  const open = make({ suspension: { from: "2027-02-01", until: null, note: "" } })
  assert.equal(deliveryWindow(open, at("2027-02-01T10:00:00")), null)
  assert.equal(isSameDayPossible(open, at("2027-02-01T10:00:00")), false)
})

test("feriados: no son hábiles ni tienen reparto salvo que Admin cargue la fecha", () => {
  for (const [date, name] of [["2027-01-01", "Año Nuevo"], ["2027-02-08", "Carnaval"], ["2027-02-09", "Carnaval"], ["2027-03-26", "Viernes Santo"], ["2026-04-03", "Viernes Santo"], ["2026-02-16", "Carnaval"], ["2026-12-25", "Navidad"]] as const) assert.equal(nationalHoliday(date), name, date)
  assert.equal(nationalHoliday("2027-02-10"), null)
  const holiday = dayAvailability(DEFAULT_LOCAL_SCHEDULE, "2026-12-25")
  assert.deepEqual([holiday.businessDay, holiday.slots.length], [false, 0])
  const confirmed = make({ exceptions: [{ date: "2026-12-25", label: "Reparto especial", businessDay: true, morning: off, afternoon: on }] })
  assert.equal(isSameDayPossible(confirmed, at("2026-12-25T10:00:00")), true)
  const moved = make({ exceptions: [{ date: "2027-02-02", label: "Feriado", businessDay: false, morning: off, afternoon: { ...on, enabled: false } }] })
  assert.equal(deliveryWindow(moved, at("2027-02-01T10:00:00"))!.earliest, "2027-02-03")
})

test("mensajes: dinámicos y sin prometer; 'hoy' desaparece al llegar el límite", () => {
  assert.deepEqual(localDeliveryPromise(DEFAULT_LOCAL_SCHEDULE, at("2027-02-01T10:00:00")), {
    usual: "Recibí tu pedido en 1 a 3 días hábiles.", sameDay: "Con pago acreditado antes de las 14 h, podrías recibir tu pedido hoy.", shifted: false, earliest: "2027-02-02", latest: "2027-02-04", minBusinessDays: 1, maxBusinessDays: 3,
  })
  assert.equal(localDeliveryPromise(DEFAULT_LOCAL_SCHEDULE, at("2027-02-01T14:00:00"))!.sameDay, null)
  const custom = make({ minBusinessDays: 2, maxBusinessDays: 2, cutoff: "12:30" })
  assert.deepEqual([localDeliveryPromise(custom, at("2027-02-01T10:00:00"))!.usual, localDeliveryPromise(custom, at("2027-02-01T10:00:00"))!.sameDay], ["Recibí tu pedido en 2 días hábiles.", "Con pago acreditado antes de las 12:30 h, podrías recibir tu pedido hoy."])
  assert.equal(formatBusinessDays({ minBusinessDays: 1, maxBusinessDays: 1 }), "1 día hábil")
  assert.equal(formatDeliveryWindow(deliveryWindow(DEFAULT_LOCAL_SCHEDULE, at("2027-02-01T10:00:00"))!), "Entrega estimada: entre el martes 2/2 y el jueves 4/2.")
  // Acreditado antes de las 14: el plazo definitivo no contradice el "podrías recibirlo hoy" previo al pago.
  const paidEarly = deliveryWindow(DEFAULT_LOCAL_SCHEDULE, at("2027-02-01T13:59:59"))!, paidLate = deliveryWindow(DEFAULT_LOCAL_SCHEDULE, at("2027-02-01T14:00:00"))!
  assert.equal(canStillArriveToday(DEFAULT_LOCAL_SCHEDULE, paidEarly, at("2027-02-01T18:59:00")), true)
  assert.equal(canStillArriveToday(DEFAULT_LOCAL_SCHEDULE, paidEarly, at("2027-02-01T19:00:00")), false, "cerró la última franja")
  assert.equal(canStillArriveToday(DEFAULT_LOCAL_SCHEDULE, paidEarly, at("2027-02-02T09:00:00")), false, "ya es otro día")
  assert.equal(canStillArriveToday(DEFAULT_LOCAL_SCHEDULE, paidLate, at("2027-02-01T14:00:01")), false)
  assert.equal(formatDeliveryWindow(paidEarly, true), "Entrega estimada: entre hoy y el jueves 4/2.")
})

test("acreditación: sólo cuenta el pago confirmado", () => {
  assert.equal(paymentAccreditedAt({ payment_method_id: "transferencia", paid_at: "2027-02-01T12:00:00Z" }), null)
  assert.equal(paymentAccreditedAt({ payment_method_id: "transferencia" }), null)
  assert.equal(paymentAccreditedAt({ payment_method_id: "mercadopago" }), null)
  assert.equal(paymentAccreditedAt({ payment_method_id: "mercadopago", payment_status: "rejected", paid_at: "2027-02-01T12:00:00Z" }), null)
  assert.equal(paymentAccreditedAt({ payment_method_id: "mercadopago", paid_at: "2027-02-01T12:00:00Z" })?.toISOString(), "2027-02-01T12:00:00.000Z")
})

test("validación estricta de la configuración", () => {
  assert.deepEqual(parseLocalSchedule(DEFAULT_LOCAL_SCHEDULE), DEFAULT_LOCAL_SCHEDULE)
  const bad: Array<[object, RegExp]> = [
    [{ minBusinessDays: 4 }, /plazos/], [{ maxBusinessDays: 1.5 }, /plazos/], [{ cutoff: "25:00" }, /límite/], [{ businessDays: [] }, /hábil/], [{ businessDays: [9] }, /hábiles/], [{ week: [] }, /siete/],
    [{ week: DEFAULT_LOCAL_SCHEDULE.week.map((day) => ({ ...day, morning: { enabled: true, from: "13:00", to: "09:00" } })) }, /anterior al fin/],
    [{ week: DEFAULT_LOCAL_SCHEDULE.week.map(() => ({ morning: { enabled: true, from: "09:00", to: "16:00" }, afternoon: { enabled: true, from: "14:00", to: "19:00" } })) }, /superponen/],
    [{ suspension: { from: "2027-02-05", until: "2027-02-01", note: "" } }, /anterior al inicio/], [{ suspension: { from: "2027-02-31", until: null, note: "" } }, /fechas/],
    [{ exceptions: [1, 2].map(() => ({ date: "2027-02-02", label: "", businessDay: false, morning: off, afternoon: off })) }, /repetida/], [{ extra: 1 }, /desconocidos/],
  ]
  for (const [patch, message] of bad) assert.throws(() => parseLocalSchedule({ ...DEFAULT_LOCAL_SCHEDULE, ...patch }), message, JSON.stringify(patch).slice(0, 80))
})

test("tope de las 14:00: Admin puede adelantarlo, nunca pasarlo, y un dato guardado fuera de regla no extiende la promesa", () => {
  for (const cutoff of ["14:01", "16:00", "23:59"]) assert.throws(() => parseLocalSchedule({ ...DEFAULT_LOCAL_SCHEDULE, cutoff }), /posterior a las 14:00/, cutoff)
  for (const cutoff of ["14:00", "13:59", "09:30"]) assert.equal(parseLocalSchedule({ ...DEFAULT_LOCAL_SCHEDULE, cutoff }).cutoff, cutoff)
  const corrupt = make({ cutoff: "16:00" })
  assert.equal(sameDayCutoff(corrupt, "2027-02-01"), "14:00")
  assert.deepEqual(["13:59:59", "14:00:00", "14:00:01", "15:30:00"].map((time) => isSameDayPossible(corrupt, at(`2027-02-01T${time}`))), [true, false, false, false])
})

test("suspensión próxima: el plazo habitual se reemplaza por fechas reales", () => {
  // Caso de la auditoría: acreditación lunes 21/12, suspensión del 22/12 al 5/1.
  const schedule = make({ suspension: { from: "2026-12-22", until: "2027-01-05", note: "" } })
  const window = deliveryWindow(schedule, at("2026-12-21T10:00:00"))!
  assert.deepEqual([window.earliest, window.latest, window.shifted], ["2027-01-06", "2027-01-08", true])
  const promise = localDeliveryPromise(schedule, at("2026-12-21T10:00:00"))!
  assert.equal(promise.usual, "Si el pago se acredita hoy, la entrega estimada es entre el miércoles 6/1 y el viernes 8/1.")
  assert.doesNotMatch(promise.usual, /días hábiles/)
  assert.ok(promise.sameDay, "ese lunes todavía hay reparto a la tarde")
  assert.equal(localDeliveryPromise(schedule, at("2027-01-06T10:00:00"))!.shifted, false, "al volver, el plazo habitual es cierto otra vez")
  // Una suspensión lejana no cambia nada.
  assert.equal(localDeliveryPromise(make({ suspension: { from: "2027-02-15", until: null, note: "" } }), at("2027-02-01T10:00:00"))!.shifted, false)
  // Una fecha especial cargada por Admin también corre el plazo.
  const closed = make({ exceptions: ["2027-02-02", "2027-02-03", "2027-02-04"].map((date) => ({ date, label: "Cierre", businessDay: false, morning: off, afternoon: { ...on, enabled: false } })) })
  assert.equal(localDeliveryPromise(closed, at("2027-02-01T10:00:00"))!.shifted, true)
})

test("calendario 2027: trasladables según el art. 6 de la Ley 27.399", () => {
  const movable = holidayYear(2027).holidays.filter((item) => item.kind === "movable").map(({ date, movedFrom, status }) => [date, movedFrom, status])
  assert.deepEqual(movable, [["2027-06-21", "2027-06-17", "confirmed"], ["2027-08-16", "2027-08-17", "confirmed"], ["2027-10-11", "2027-10-12", "confirmed"], ["2027-11-20", null, "pending"]])
  assert.deepEqual(holidayYear(2026).holidays.filter((item) => item.kind === "movable").map((item) => item.date), ["2026-06-15", "2026-08-17", "2026-10-12", "2026-11-23"])
  assert.equal(nationalHoliday("2027-06-17"), null, "la fecha original pasa a ser un día común")
  assert.equal(dayAvailability(DEFAULT_LOCAL_SCHEDULE, "2027-08-16").businessDay, false)
  assert.equal(dayAvailability(DEFAULT_LOCAL_SCHEDULE, "2027-08-17").businessDay, true)
})

test("calendario: lo no confirmado se informa como pendiente y Admin siempre manda", () => {
  assert.equal(holidayYear(2027).status, "partial")
  assert.match(holidayYear(2027).pending.join(" "), /fines turísticos de 2027/)
  assert.match(holidayYear(2027).pending.join(" "), /Soberanía Nacional \(20\/11\)\. Cae sábado/)
  assert.equal(holidayYear(2029).status, "unreviewed")
  const bridge = make({ exceptions: [{ date: "2027-11-22", label: "Traslado confirmado", businessDay: false, morning: off, afternoon: { ...on, enabled: false } }] })
  assert.equal(dayAvailability(bridge, "2027-11-22").businessDay, false)
  assert.equal(dayAvailability(DEFAULT_LOCAL_SCHEDULE, "2027-11-22").businessDay, true)
})
