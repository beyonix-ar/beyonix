"use client"

import { useState } from "react"
import { Plus, RotateCcw, Trash2 } from "lucide-react"

import { AdminButton, AdminModal, AdminSection } from "@/app/admin/components/admin-controls"
import {
  addDays, dayAvailability, DEFAULT_LOCAL_SCHEDULE, deliveryWindow, formatCalendarDate, formatDeliveryWindow, localDeliveryPromise, toLocalClock, WEEKDAY_LABELS,
  type DeliveryDay, type DeliverySlot, type LocalDeliverySchedule,
} from "@/lib/shipping/local-delivery-schedule"
import { MAX_SAME_DAY_CUTOFF } from "@/lib/shipping/local-delivery-schedule"
import { HolidayCalendar } from "./holiday-calendar"
import { Field, Input, SaveBar, Switch, type Editor } from "./carriers-ui"

/** Semana en orden argentino: lunes primero. */
const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0]
const checkboxClassName = "size-4 cursor-pointer accent-[#1E4D7B]"

export function ScheduleTab({ editor, error, now }: { editor: Editor<LocalDeliverySchedule>; error: string | null; now: string }) {
  const [resetting, setResetting] = useState(false)
  const { draft, change } = editor
  const patch = (next: Partial<LocalDeliverySchedule>) => change({ ...draft, ...next })
  const today = toLocalClock(new Date(now)).date
  const setDay = (index: number, next: DeliveryDay) => patch({ week: draft.week.map((day, position) => (position === index ? next : day)) })
  const toggleBusiness = (index: number, checked: boolean) => patch({ businessDays: checked ? [...draft.businessDays, index].sort() : draft.businessDays.filter((day) => day !== index) })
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
    <>
      <SaveBar editor={editor} error={error} />
      <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_340px]">
        <div className="space-y-5">
          <AdminSection title="Semana habitual" description="“Hábil” cuenta para el plazo. Las franjas dicen cuándo suele haber cadete: es orientativo, nunca una garantía." actions={<AdminButton size="sm" variant="ghost" icon={<RotateCcw className="size-3.5" />} onClick={() => setResetting(true)}>Restablecer</AdminButton>}>
            <div className="space-y-2">
              {WEEK_ORDER.map((index) => (
                <div key={index} data-weekday={index} className="grid items-center gap-x-4 gap-y-2 border-b border-white/8 py-2 last:border-b-0 md:grid-cols-[96px_84px_1fr_1fr]">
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
          <AdminSection title="Fechas especiales" description="Mandan sobre la semana habitual y sobre los feriados nacionales. Usalas para puentes, feriados extraordinarios o cualquier excepción." actions={<AdminButton size="sm" icon={<Plus className="size-3.5" />} onClick={() => addException(freeDate(), "Feriado")}>Agregar fecha</AdminButton>}>
            {draft.exceptions.length === 0 ? <p className="text-sm text-white/60">No hay fechas especiales.</p> : (
              <ul className="space-y-3">
                {draft.exceptions.map((item, index) => (
                  <li key={index} className="grid items-end gap-3 border-b border-white/8 pb-3 last:border-b-0 md:grid-cols-[150px_1fr_84px_auto]">
                    <Field label="Fecha"><Input type="date" value={item.date} onChange={(event) => setException(index, { date: event.target.value })} /></Field>
                    <Field label="Motivo"><Input value={item.label} maxLength={80} onChange={(event) => setException(index, { label: event.target.value })} /></Field>
                    <label className="flex h-9 cursor-pointer items-center gap-2 text-sm text-white/75"><input type="checkbox" className={checkboxClassName} checked={item.businessDay} onChange={(event) => setException(index, { businessDay: event.target.checked })} />Hábil</label>
                    <AdminButton size="icon" variant="ghost" aria-label={`Quitar ${item.label || item.date}`} onClick={() => patch({ exceptions: draft.exceptions.filter((_, position) => position !== index) })}><Trash2 className="size-4" /></AdminButton>
                    <div className="grid gap-3 md:col-span-4 md:grid-cols-2">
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
          <AdminSection title="Plazo y hora límite">
            <div className="space-y-4">
              <div className="grid grid-cols-2 gap-3">
                <Field label="Mínimo (días hábiles)"><Input type="number" min={1} max={30} value={draft.minBusinessDays} onChange={(event) => patch({ minBusinessDays: event.target.valueAsNumber || 0 })} /></Field>
                <Field label="Máximo (días hábiles)"><Input type="number" min={1} max={30} value={draft.maxBusinessDays} onChange={(event) => patch({ maxBusinessDays: event.target.valueAsNumber || 0 })} /></Field>
              </div>
              <Switch label="Ofrecer entrega en el día" description="Como posibilidad, si el pago se acredita antes de la hora límite (como máximo, 14 h de Argentina)." checked={draft.sameDayEnabled} onChange={(sameDayEnabled) => patch({ sameDayEnabled })} />
              <Field label="Hora límite de acreditación"><Input type="time" max={MAX_SAME_DAY_CUTOFF} value={draft.cutoff} disabled={!draft.sameDayEnabled} onChange={(event) => patch({ cutoff: event.target.value })} /></Field>
            </div>
          </AdminSection>
          <AdminSection title="Suspensión temporal">
            <div className="space-y-4">
              <Switch label="Suspender la cadetería" description="Deja de ofrecerse mientras dure. No borra nada." checked={draft.suspension !== null} onChange={(on) => patch({ suspension: on ? { from: today, until: null, note: "" } : null })} />
              {draft.suspension ? (
                <>
                  <div className="grid grid-cols-2 gap-3">
                    <Field label="Desde"><Input type="date" value={draft.suspension.from} onChange={(event) => patch({ suspension: { ...draft.suspension!, from: event.target.value } })} /></Field>
                    <Field label="Hasta (opcional)"><Input type="date" value={draft.suspension.until ?? ""} onChange={(event) => patch({ suspension: { ...draft.suspension!, until: event.target.value || null } })} /></Field>
                  </div>
                  <Field label="Nota interna"><Input value={draft.suspension.note} maxLength={160} onChange={(event) => patch({ suspension: { ...draft.suspension!, note: event.target.value } })} /></Field>
                </>
              ) : null}
            </div>
          </AdminSection>
          {error ? null : <NextDays schedule={draft} now={new Date(now)} />}
        </div>
      </div>
      <AdminModal open={resetting} compact title="Restablecer el calendario" description="Vuelve a la semana y los plazos habituales, y quita fechas especiales y suspensión. Se aplica recién al guardar." onClose={() => setResetting(false)}
        footer={<div className="flex justify-end gap-2"><AdminButton variant="ghost" onClick={() => setResetting(false)}>Cancelar</AdminButton><AdminButton variant="primary" onClick={() => { change(DEFAULT_LOCAL_SCHEDULE); setResetting(false) }}>Restablecer</AdminButton></div>}>{null}</AdminModal>
    </>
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

function NextDays({ schedule, now }: { schedule: LocalDeliverySchedule; now: Date }) {
  const today = toLocalClock(now).date
  const promise = localDeliveryPromise(schedule, now)
  const window = deliveryWindow(schedule, now)
  return (
    <AdminSection title="Cómo queda" description="Si un pago se acreditara ahora.">
      <div className="space-y-3 text-sm text-white/75" data-schedule-summary="">
        {promise ? <><p className="font-semibold text-white">{promise.usual}</p>{promise.sameDay ? <p>{promise.sameDay}</p> : null}{window ? <p>{formatDeliveryWindow(window)}</p> : null}</> : <p className="font-semibold text-amber-200">No hay reparto previsible: no se muestra ningún plazo.</p>}
        <ul className="space-y-1">
          {Array.from({ length: 7 }, (_, offset) => addDays(today, offset)).map((date) => {
            const day = dayAvailability(schedule, date)
            return <li key={date} className="flex justify-between gap-3"><span>{formatCalendarDate(date)}</span><span className="text-right font-semibold text-white">{day.note ?? (day.slots.length ? day.slots.map((slot) => `${slot.from}–${slot.to}`).join(" · ") : "Sin reparto")}</span></li>
          })}
        </ul>
      </div>
    </AdminSection>
  )
}
