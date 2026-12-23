"use client"

import { useState } from "react"
import { Plus } from "lucide-react"

import { AdminButton, AdminSection, AdminSelect } from "@/app/admin/components/admin-controls"
import { HOLIDAY_CALENDAR_VERSION, HOLIDAY_LAW, holidayYear } from "@/lib/shipping/argentina-holidays"
import { formatCalendarDate, type LocalDeliverySchedule } from "@/lib/shipping/local-delivery-schedule"

/** Feriados nacionales del año, con lo que todavía falta confirmar. Se corrigen con una fecha especial. */
export function HolidayCalendar({ today, exceptions, onAdd }: { today: string; exceptions: LocalDeliverySchedule["exceptions"]; onAdd: (date: string, label: string) => void }) {
  const currentYear = Number(today.slice(0, 4))
  const [year, setYear] = useState(currentYear)
  const { holidays, status, pending } = holidayYear(year)
  return (
    <AdminSection title="Feriados nacionales" description={`Calculados según la ${HOLIDAY_LAW}. No cuentan como días hábiles. Versión del calendario: ${formatVersion(HOLIDAY_CALENDAR_VERSION)}.`}
      actions={<AdminSelect title="Año" value={String(year)} onChange={(value) => setYear(Number(value))}>{[currentYear, currentYear + 1].map((item) => <option key={item} value={item}>{item}</option>)}</AdminSelect>}>
      <div className="space-y-4" data-holiday-year={year} data-holiday-status={status}>
        <div className="text-sm text-white/75">
          <p className="font-bold text-white">{status === "partial" ? "Calendario incompleto: hay definiciones pendientes." : "Calendario sin revisar."}</p>
          <ul className="mt-1 list-disc space-y-1 pl-5">{pending.map((text) => <li key={text}>{text}</li>)}</ul>
        </div>
        <ul className="space-y-2">
          {holidays.map((item) => {
            const exception = exceptions.find((entry) => entry.date === item.date)
            return (
              <li key={`${item.date}-${item.name}`} data-holiday={item.date} className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-white/8 pb-2 text-sm last:border-b-0">
                <span className="w-32 font-semibold text-white">{formatCalendarDate(item.date)}</span>
                <span className="min-w-0 flex-1 basis-52 text-white/75">{item.name}{item.movedFrom ? ` (trasladado del ${formatCalendarDate(item.movedFrom)})` : ""}</span>
                <span className={exception || item.status === "pending" ? "font-bold text-white" : "text-white/75"}>{exception ? "Con fecha especial" : item.status === "confirmed" ? "Según la ley" : "Por confirmar"}</span>
                {!exception && item.date >= today ? <AdminButton size="sm" variant="ghost" icon={<Plus className="size-3.5" />} aria-label={`Editar ${item.name} como fecha especial`} onClick={() => onAdd(item.date, item.name)}>Editar</AdminButton> : null}
              </li>
            )
          })}
        </ul>
      </div>
    </AdminSection>
  )
}

const formatVersion = (version: string) => version.split("-").reverse().join("/")
