"use client"

import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react"
import Link from "next/link"
import { ArrowLeft } from "lucide-react"

import { AdminInfoBlock, AdminPageHeader, AdminSkeleton } from "@/app/admin/components/admin-controls"
import { adminJson, RequestError } from "@/app/admin/sections/facturacion-manual/manual-invoice-client"
import type { AdminDocument, CarriersOverview } from "@/lib/shipping/multicarrier/admin-types"
import type { LogisticsDocuments, LogisticsSection } from "@/lib/shipping/multicarrier/config-server"
import { parseAnnouncementBar } from "@/lib/announcements/announcement-bar"
import { parseLocalSchedule } from "@/lib/shipping/local-delivery-schedule"
import { AnnouncementsTab } from "./announcements-tab"
import { CARRIERS_API, CARRIERS_TABS as TABS, type CarriersTabId } from "./carriers-api"
import { CarriersTab } from "./carriers-tab"
import type { Editor } from "./carriers-ui"
import { PreviewTab } from "./preview-tab"
import { ScheduleTab } from "./schedule-tab"


function useDocument<K extends LogisticsSection>(section: K, initial: AdminDocument<LogisticsDocuments[K]>, reload: () => Promise<void>): Editor<LogisticsDocuments[K]> {
  const [saved, setSaved] = useState(initial)
  const [draft, setDraft] = useState(initial.document)
  const [saving, setSaving] = useState(false)
  const [feedback, setFeedback] = useState<Editor<unknown>["feedback"]>(null)
  const dirty = JSON.stringify(draft) !== JSON.stringify(saved.document)
  return {
    saved, draft, dirty, saving, feedback,
    change: (next) => { setDraft(next); setFeedback(null) },
    discard: () => { setDraft(saved.document); setFeedback(null) },
    save: async () => {
      if (saving) return
      setSaving(true)
      setFeedback(null)
      try {
        const result = await adminJson<{ document: LogisticsDocuments[K]; rowVersion: number }>(CARRIERS_API, { method: "PUT", body: JSON.stringify({ section, rowVersion: saved.rowVersion, document: draft }) })
        setSaved({ document: result.document, rowVersion: result.rowVersion, error: null })
        setDraft(result.document)
        setFeedback({ tone: "success", text: "Cambios guardados." })
        await reload()
      } catch (cause) {
        // Ante un conflicto el borrador queda en pantalla: no se pierde lo editado.
        setFeedback({ tone: "danger", text: cause instanceof Error ? cause.message : "No se pudo guardar." })
      } finally {
        setSaving(false)
      }
    },
  }
}

export function AdminCarriers() {
  const [overview, setOverview] = useState<CarriersOverview | null>(null)
  const [error, setError] = useState("")
  const load = useCallback(async () => {
    try {
      setOverview(await adminJson<CarriersOverview>(CARRIERS_API))
      setError("")
    } catch (cause) {
      setError(cause instanceof RequestError && cause.status === 403 ? "Sólo Admin y Super Admin pueden gestionar transportistas." : "No se pudo cargar la configuración de transportistas.")
    }
  }, [])
  useEffect(() => { void load() }, [load])

  return (
    <div className="space-y-5 p-4 sm:p-6 lg:p-8 [&_button:not(:disabled)]:cursor-pointer [&_input[type=date]]:cursor-pointer [&_input[type=time]]:cursor-pointer">
      <AdminPageHeader
        eyebrow="Logística"
        title="Transportistas"
        description="Qué envíos se ofrecen, cómo trabaja la cadetería y qué se anuncia en el Home."
        actions={<Link href="/admin/logistica" className="inline-flex items-center gap-1.5 text-sm font-bold text-beyonix-cyan hover:text-white"><ArrowLeft className="size-4" />Volver a Logística</Link>}
      />
      {error ? <p role="alert" className="text-sm font-bold text-red-300">{error} <button type="button" className="underline hover:text-white" onClick={() => void load()}>Reintentar</button></p> : null}
      {overview ? <CarriersShell overview={overview} reload={load} /> : error ? null : <AdminSkeleton className="h-64" />}
    </div>
  )
}

function CarriersShell({ overview, reload }: { overview: CarriersOverview; reload: () => Promise<void> }) {
  const [tab, setTab] = useState<CarriersTabId>("transportistas")
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([])
  const rules = useDocument("carriers", overview.carriers, reload)
  const schedule = useDocument("local_schedule", overview.schedule, reload)
  const announcements = useDocument("announcements", overview.announcements, reload)
  const dirty = rules.dirty || schedule.dirty || announcements.dirty

  useEffect(() => {
    if (!dirty) return
    const warn = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener("beforeunload", warn)
    return () => window.removeEventListener("beforeunload", warn)
  }, [dirty])

  const problem = (check: () => unknown) => {
    try { check(); return null } catch (cause) { return cause instanceof Error ? cause.message : "Revisá los datos." }
  }
  const scheduleError = problem(() => parseLocalSchedule(schedule.draft))
  const announcementsError = problem(() => parseAnnouncementBar(announcements.draft))

  const onKeyDown = (event: KeyboardEvent, index: number) => {
    const delta = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0
    if (!delta) return
    event.preventDefault()
    const next = (index + delta + TABS.length) % TABS.length
    setTab(TABS[next][0])
    tabRefs.current[next]?.focus()
  }
  const marks: Partial<Record<CarriersTabId, boolean>> = { transportistas: rules.dirty, cadeteria: schedule.dirty, anuncios: announcements.dirty }

  return (
    <>
      <FlagsNotice overview={overview} />
      <div role="tablist" aria-label="Secciones de Transportistas" className="flex flex-wrap gap-2">
        {TABS.map(([value, label], index) => (
          <button
            key={value}
            ref={(node) => { tabRefs.current[index] = node }}
            id={`carriers-tab-${value}`}
            type="button"
            role="tab"
            aria-selected={tab === value}
            aria-controls={`carriers-panel-${value}`}
            tabIndex={tab === value ? 0 : -1}
            onKeyDown={(event) => onKeyDown(event, index)}
            onClick={() => setTab(value)}
            className={`rounded-lg border px-3.5 py-2 text-sm font-bold transition-colors ${tab === value ? "border-sky-300/45 bg-sky-400/14 text-white" : "border-white/10 bg-white/4 text-white/65 hover:bg-white/8 hover:text-white"}`}
          >
            {label}{marks[value] ? <span className="ml-1.5 text-amber-200" aria-label="con cambios sin guardar">•</span> : null}
          </button>
        ))}
      </div>
      {/* Todas quedan montadas: cambiar de pestaña no pierde lo cargado en la vista previa. */}
      {TABS.map(([value]) => (
        <div key={value} id={`carriers-panel-${value}`} role="tabpanel" aria-labelledby={`carriers-tab-${value}`} hidden={tab !== value} className="space-y-5">
          {value === "transportistas" ? <CarriersTab overview={overview} rules={rules} schedule={schedule.draft} reload={reload} goTo={setTab} /> : null}
          {value === "cadeteria" ? <ScheduleTab editor={schedule} error={scheduleError} now={overview.serverNow} /> : null}
          {value === "anuncios" ? <AnnouncementsTab overview={overview} editor={announcements} error={announcementsError} rules={rules.draft} schedule={scheduleError ? schedule.saved.document : schedule.draft} /> : null}
          {value === "previa" ? <PreviewTab rules={rules.draft} schedule={schedule.draft} scheduleError={scheduleError} now={overview.serverNow} goTo={setTab} /> : null}
        </div>
      ))}
    </>
  )
}

const FLAG_LABELS = { checkoutSelector: "el nuevo selector del checkout", announcementBar: "la barra de anuncios" } as const

function FlagsNotice({ overview: { flags, blockedFlags } }: { overview: CarriersOverview }) {
  if (!flags.multicarrier) {
    return (
      <AdminInfoBlock tone="info">
        <strong>Modo simulación:</strong> nada de lo que guardes acá llega a los clientes. La venta de Andreani y Envío BEYONIX se sigue administrando desde Configuración.
        {blockedFlags.length ? <> El servidor pide activar {blockedFlags.map((flag) => FLAG_LABELS[flag]).join(" y ")}, pero no tiene efecto sin la base multitransporte.</> : null}
      </AdminInfoBlock>
    )
  }
  const off = [[flags.checkoutSelector, "el nuevo selector del checkout"], [flags.announcementBar, "la barra de anuncios"]].flatMap(([on, label]) => (on ? [] : [String(label)]))
  if (off.length === 0) return null
  return (
    <AdminInfoBlock tone="info">
      <strong>Los cambios de Transportistas y Cadetería se aplican en la tienda.</strong> Todavía no llega a los clientes: {off.length === 1 ? off[0] : `${off.slice(0, -1).join(", ")} y ${off[off.length - 1]}`}. Se activa desde el servidor.
    </AdminInfoBlock>
  )
}
