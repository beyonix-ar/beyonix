"use client"

import { useState } from "react"
import { Plus, Sparkles, Trash2 } from "lucide-react"

import { AdminButton, AdminSection } from "@/app/admin/components/admin-controls"
import { useConfirmDialog } from "@/app/admin/components/confirm-dialog"
import {
  addDays, dayAvailability, DEFAULT_LOCAL_SCHEDULE, deliveryWindow, formatCalendarDate, formatDeliveryWindow, localDeliveryPromise, scheduleChanges, toLocalClock, WEEKDAY_LABELS, withRecommendedSchedule,
  type DeliveryDay, type DeliverySlot, type LocalDeliverySchedule,
} from "@/lib/shipping/local-delivery-schedule"
import { MAX_SAME_DAY_CUTOFF } from "@/lib/shipping/local-delivery-schedule"
import { HolidayCalendar } from "./holiday-calendar"
import { Field, Input, Switch } from "./carriers-ui"
import type { Editor } from "./use-logistics-document"

/** Semana en orden argentino: lunes primero. */
const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0]
const checkboxClassName = "size-4 cursor-pointer accent-[#1E4D7B]"

/** Semana, plazo y hora límite. */
export function HoursBlock({ editor }: { editor: Editor<LocalDeliverySchedule> }) {
  const [dialog, ask] = useConfirmDialog()
  const { draft, change } = editor
  const patch = (next: Partial<LocalDeliverySchedule>) => change({ ...draft, ...next })
  const setDay = (index: number, next: DeliveryDay) => patch({ week: draft.week.map((day, position) => (position === index ? next : day)) })
  const toggleBusiness = (index: number, checked: boolean) => patch({ businessDays: checked ? [...draft.businessDays, index].sort() : draft.businessDays.filter((day) => day !== index) })
  const recommended = withRecommendedSchedule(draft)
  const differences = scheduleChanges(draft, recommended)

  return (
    <div className="grid grid-cols-1 gap-5 2xl:grid-cols-[minmax(0,1fr)_340px]">
      {dialog}
      <AdminSection title="Semana habitual" description="“Hábil” cuenta para el plazo. Las franjas dicen cuándo suele haber cadete: es orientativo, nunca una garantía.">
        <div className="space-y-2">
          {WEEK_ORDER.map((index) => (
            <div key={index} data-weekday={index} className="grid items-center gap-x-4 gap-y-2 border-b border-white/8 py-2 last:border-b-0 lg:grid-cols-[96px_84px_minmax(0,1fr)_minmax(0,1fr)]">
              <span className="text-sm font-bold text-white">{WEEKDAY_LABELS[index]}</span>
              <label className="flex cursor-pointer items-center gap-2 text-sm text-white/75">
                <input type="checkbox" className={checkboxClassName} aria-label={`${WEEKDAY_LABELS[index]}: día hábil`} checked={draft.businessDays.includes(index)} onChange={(event) => toggleBusiness(index, event.target.checked)} />Hábil
              </label>
              <SlotEditor label={`${WEEKDAY_LABELS[index]}, mañana`} text="Mañana" slot={draft.week[index].morning} onChange={(morning) => setDay(index, { ...draft.week[index], morning })} />
              <SlotEditor label={`${WEEKDAY_LABELS[index]}, tarde`} text="Tarde" slot={draft.week[index].afternoon} onChange={(afternoon) => setDay(index, { ...draft.week[index], afternoon })} />
            </div>
          ))}
        </div>
      </AdminSection>
      <div className="space-y-5">
        <AdminSection title="Plazo y hora límite" description="Se cuentan desde que se acredita el pago.">
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-3">
              <Field label="Mínimo (días hábiles)"><Input type="number" min={1} max={30} value={draft.minBusinessDays} onChange={(event) => patch({ minBusinessDays: event.target.valueAsNumber || 0 })} /></Field>
              <Field label="Máximo (días hábiles)"><Input type="number" min={1} max={30} value={draft.maxBusinessDays} onChange={(event) => patch({ maxBusinessDays: event.target.valueAsNumber || 0 })} /></Field>
            </div>
            <Switch label="Ofrecer entrega en el día" description="Como posibilidad, si el pago se acredita antes de la hora límite (como máximo, 14 h de Argentina)." checked={draft.sameDayEnabled} onChange={(sameDayEnabled) => patch({ sameDayEnabled })} />
            <Field label="Hora límite de acreditación"><Input type="time" max={MAX_SAME_DAY_CUTOFF} value={draft.cutoff} disabled={!draft.sameDayEnabled} onChange={(event) => patch({ cutoff: event.target.value })} /></Field>
          </div>
        </AdminSection>
        {differences.length ? (
          <AdminSection title="Valores recomendados" data-recommended-schedule>
            <p className="mb-3 text-sm text-white/75">De 1 a 3 días hábiles, en el día antes de las 14 h, sin reparto el miércoles a la mañana ni los fines de semana. Lo configurado hoy es distinto.</p>
            <AdminButton size="sm" icon={<Sparkles className="size-3.5" />} onClick={() => ask({
              title: "Aplicar valores recomendados", confirmLabel: "Aplicar al borrador",
              description: "Cambia la semana, el plazo y la hora límite. Las fechas especiales y la suspensión se conservan. Todavía no se guarda.",
              details: <ul className="space-y-2 text-sm">{differences.map((item) => <li key={item.label}><span className="block font-bold text-white">{item.label}</span><span className="text-white/75">Ahora: {item.before} · Recomendado: <strong className="text-white">{item.after}</strong></span></li>)}</ul>,
              action: () => change(recommended),
            })}>Aplicar valores recomendados</AdminButton>
          </AdminSection>
        ) : null}
      </div>
    </div>
  )
}

/** Feriados, fechas extraordinarias, vacaciones y suspensión. */
export function ExceptionsBlock({ editor, now }: { editor: Editor<LocalDeliverySchedule>; now: string }) {
  const { draft, change } = editor
  const patch = (next: Partial<LocalDeliverySchedule>) => change({ ...draft, ...next })
  const today = toLocalClock(new Date(now)).date
  const freeDate = () => {
    let date = addDays(today, 1)
    while (draft.exceptions.some((item) => item.date === date)) date = addDays(date, 1)
    return date
  }
  const addException = (date: string, label: string) => {
    // Por defecto, sin reparto y no hábil: el caso típico es un feriado.
    patch({ exceptions: [...draft.exceptions, { date, label, businessDay: false, morning: { ...DEFAULT_LOCAL_SCHEDULE.week[1].morning, enabled: false }, afternoon: { ...DEFAULT_LOCAL_SCHEDULE.week[1].afternoon, enabled: false } }] })
  }
  const setException = (index: number, next: Partial<LocalDeliverySchedule["exceptions"][number]>) => patch({ exceptions: draft.exceptions.map((item, position) => (position === index ? { ...item, ...next } : item)) })

  return (
      <div className="grid grid-cols-1 gap-5 2xl:grid-cols-[minmax(0,1fr)_340px]">
        <div className="space-y-5">
          <AdminSection title="Fechas especiales" description="Mandan sobre la semana habitual y sobre los feriados nacionales. Usalas para puentes, feriados o días de reparto extraordinarios." actions={<AdminButton size="sm" icon={<Plus className="size-3.5" />} onClick={() => addException(freeDate(), "Feriado")}>Agregar fecha</AdminButton>}>
            {draft.exceptions.length === 0 ? <p className="text-sm text-white/60">No hay fechas especiales.</p> : (
              <ul className="space-y-3">
                {draft.exceptions.map((item, index) => (
                  <li key={index} className="grid items-end gap-3 border-b border-white/8 pb-3 last:border-b-0 md:grid-cols-[150px_1fr_84px_auto]">
                    <Field label="Fecha"><Input type="date" value={item.date} onChange={(event) => setException(index, { date: event.target.value })} /></Field>
                    <Field label="Motivo"><Input value={item.label} maxLength={80} onChange={(event) => setException(index, { label: event.target.value })} /></Field>
                    <label className="flex h-9 cursor-pointer items-center gap-2 text-sm text-white/75"><input type="checkbox" className={checkboxClassName} checked={item.businessDay} onChange={(event) => setException(index, { businessDay: event.target.checked })} />Hábil</label>
                    <AdminButton size="icon" variant="ghost" aria-label={`Quitar ${item.label || item.date}`} onClick={() => patch({ exceptions: draft.exceptions.filter((_, position) => position !== index) })}><Trash2 className="size-4" /></AdminButton>
                    <div className="grid gap-3 md:col-span-4 2xl:grid-cols-2">
                      <SlotEditor label={`${item.date}, mañana`} text="Mañana" slot={item.morning} onChange={(morning) => setException(index, { morning })} />
                      <SlotEditor label={`${item.date}, tarde`} text="Tarde" slot={item.afternoon} onChange={(afternoon) => setException(index, { afternoon })} />
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </AdminSection>
          <HolidayCalendar today={today} exceptions={draft.exceptions} onAdd={addException} />
        </div>
        <div className="space-y-5">
          <AdminSection title="Suspensión y vacaciones">
            <div className="space-y-4">
              <Switch label="Suspender la cadetería" description="Deja de ofrecerse mientras dure. No borra nada." checked={draft.suspension !== null} onChange={(on) => patch({ suspension: on ? { from: today, until: null, note: "" } : null })} />
              {draft.suspension ? (
                <>
                  <div className="grid grid-cols-2 gap-3">
                    <Field label="Desde"><Input type="date" value={draft.suspension.from} onChange={(event) => patch({ suspension: { ...draft.suspension!, from: event.target.value } })} /></Field>
                    <Field label="Hasta, inclusive (opcional)"><Input type="date" value={draft.suspension.until ?? ""} onChange={(event) => patch({ suspension: { ...draft.suspension!, until: event.target.value || null } })} /></Field>
                  </div>
                  <p className="text-sm text-white/75" data-suspension-resume>{draft.suspension.until ? `Vuelve a ofrecerse el ${formatCalendarDate(addDays(draft.suspension.until, 1))}.` : "Sin fecha de regreso: hay que reactivarla a mano."}</p>
                  <Field label="Nota interna"><Input value={draft.suspension.note} maxLength={160} onChange={(event) => patch({ suspension: { ...draft.suspension!, note: event.target.value } })} /></Field>
                </>
              ) : null}
            </div>
          </AdminSection>
        </div>
      </div>
  )
}

function SlotEditor({ label, text, slot, onChange }: { label: string; text: string; slot: DeliverySlot; onChange: (slot: DeliverySlot) => void }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <label className="flex w-20 cursor-pointer items-center gap-2 text-sm text-white/75"><input type="checkbox" className={checkboxClassName} aria-label={label} checked={slot.enabled} onChange={(event) => onChange({ ...slot, enabled: event.target.checked })} />{text}</label>
      {slot.enabled ? (
        <span className="flex items-center gap-1.5 text-sm text-white/60">
          <Input type="time" aria-label={`${label}: desde`} className="w-28" value={slot.from} onChange={(event) => onChange({ ...slot, from: event.target.value })} />a
          <Input type="time" aria-label={`${label}: hasta`} className="w-28" value={slot.to} onChange={(event) => onChange({ ...slot, to: event.target.value })} />
        </span>
      ) : <span className="text-sm text-white/50">Sin reparto</span>}
    </div>
  )
}

/** Qué vería un cliente, ahora o en la fecha y hora que se quieran probar. */
export function SchedulePreview({ schedule, error, now }: { schedule: LocalDeliverySchedule; error: string | null; now: string }) {
  const clock = toLocalClock(new Date(now))
  const [moment, setMoment] = useState(`${clock.date}T${clock.time.slice(0, 5)}`)
  // Argentina no tiene horario de verano: UTC-3 todo el año.
  const parsed = new Date(`${moment}:00-03:00`)
  const valid = !Number.isNaN(parsed.getTime())
  const promise = valid && !error ? localDeliveryPromise(schedule, parsed) : null
  const window = valid && !error ? deliveryWindow(schedule, parsed) : null
  return (
    <AdminSection title="Cómo queda" description="Si el pago se acreditara en ese momento, con los cambios que estás editando.">
      <div className="grid gap-5 text-sm text-white/75 md:grid-cols-2">
        <div className="space-y-3">
          <Field label="Fecha y hora de acreditación" className="max-w-xs"><Input type="datetime-local" value={moment} onChange={(event) => setMoment(event.target.value)} /></Field>
          <div className="space-y-2" data-schedule-summary="" aria-live="polite">
            {error ? <p className="font-semibold text-red-300">Corregí el calendario para ver el resultado.</p>
              : promise ? <><p className="font-semibold text-white">{promise.usual}</p>{promise.sameDay ? <p>{promise.sameDay}</p> : null}{window ? <p>{formatDeliveryWindow(window)}</p> : null}</>
              : <p className="font-semibold text-amber-200">No hay reparto previsible: no se muestra ningún plazo.</p>}
          </div>
        </div>
        {valid && !error ? <ul className="space-y-1" aria-label="Próximos siete días">
          {Array.from({ length: 7 }, (_, offset) => addDays(toLocalClock(parsed).date, offset)).map((date) => {
            const day = dayAvailability(schedule, date)
            return <li key={date} className="flex justify-between gap-3"><span>{formatCalendarDate(date)}</span><span className="text-right font-semibold text-white">{day.note ?? (day.slots.length ? day.slots.map((slot) => `${slot.from}–${slot.to}`).join(" · ") : "Sin reparto")}</span></li>
          })}
        </ul> : null}
      </div>
    </AdminSection>
  )
}
