"use client"

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react"
import Link from "next/link"
import { ArrowLeft } from "lucide-react"

import { AdminPageHeader, AdminSkeleton } from "@/app/admin/components/admin-controls"
import { adminJson, RequestError } from "@/app/admin/sections/facturacion-manual/manual-invoice-client"
import { CorreoSimulatorShell } from "@/app/admin/sections/logistica/correo-argentino/admin-correo-simulator"
import { PendingChangesProvider, usePendingSource } from "@/app/admin/sections/logistica/correo-argentino/pending-changes"
import { parsePlace, type SimPlace } from "@/app/admin/sections/logistica/correo-argentino/places"
import { ShippingCarriersSection } from "@/app/admin/sections/modificaciones/shipping-carriers-section"
import { useAdminSettings } from "@/app/admin/sections/modificaciones/use-admin-settings"
import { parseAnnouncementBar } from "@/lib/announcements/announcement-bar"
import { parseLocalSchedule } from "@/lib/shipping/local-delivery-schedule"
import type { CarriersOverview } from "@/lib/shipping/multicarrier/admin-types"
import type { CarrierRules } from "@/lib/shipping/multicarrier/modalities"
import { isCarrierView, PANEL_TABS, panelQuery, tabOf, type CarrierView, type PanelPlace, type PanelTab } from "@/lib/shipping/multicarrier/panel-places"
import { AnnouncementsTab } from "./announcements-tab"
import { AndreaniView, BeyonixView, CarrierHeader } from "./carrier-views"
import { CARRIERS_API } from "./carriers-api"
import { CarriersTab, PricingBlock } from "./carriers-tab"
import { useChangeConfirm } from "./change-confirm"
import { ModalitiesBlock } from "./modalities-block"
import { SimulatorTab } from "./simulator-tab"
import { useCarrierRules, useLogisticsDocument, type Editor } from "./use-logistics-document"

export function AdminCarriers({ initialPlace = { view: "transportistas" } }: { initialPlace?: PanelPlace }) {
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
    <PendingChangesProvider>
      <div className="admin-config-page admin-settings-page space-y-5 p-4 sm:p-6 lg:p-8 [&_button:not(:disabled)]:cursor-pointer [&_button:disabled]:cursor-not-allowed [&_input[type=date]]:cursor-pointer [&_input[type=time]]:cursor-pointer [&_summary]:cursor-pointer">
        <AdminPageHeader
          eyebrow="Logística"
          title="Transportistas"
          description="Todo lo de los envíos en un solo lugar: qué se vende, cuánto cuesta y qué se anuncia."
          actions={<Link href="/admin/logistica" className="inline-flex items-center gap-1.5 text-sm font-bold text-beyonix-cyan hover:text-white"><ArrowLeft className="size-4" />Volver a Logística</Link>}
        />
        {error ? <p role="alert" className="text-sm font-bold text-red-300">{error} <button type="button" className="underline hover:text-white" onClick={() => void load()}>Reintentar</button></p> : null}
        {overview ? <CarriersShell overview={overview} reload={load} initialPlace={initialPlace} /> : error ? null : <AdminSkeleton className="h-64" />}
      </div>
    </PendingChangesProvider>
  )
}

/**
 * Borradores del panel: siguen montados al cambiar de sección, sólo se avisa al salir de la página.
 * `confirmed`: lo comercial se guarda desde su bloque, con el resumen del cambio; el aviso no lo guarda por atrás.
 */
function useEditorGuard<T>(id: string, label: string, editor: Editor<T>, error: string | null, confirmed = false) {
  usePendingSource(id, { label, dirty: editor.dirty, discard: editor.discard, leaveOnly: true, ...(confirmed || error || editor.saved.rowVersion === null ? {} : { save: editor.save }) })
}

const problem = (check: () => unknown) => {
  try { check(); return null } catch (cause) { return cause instanceof Error ? cause.message : "Revisá los datos." }
}

function CarriersShell({ overview, reload, initialPlace }: { overview: CarriersOverview; reload: () => Promise<void>; initialPlace: PanelPlace }) {
  const [place, setPlace] = useState(initialPlace)
  // Lo abierto queda montado: cambiar de sección nunca pierde lo cargado.
  const [opened, setOpened] = useState<ReadonlySet<CarrierView>>(() => new Set(isCarrierView(initialPlace.view) ? [initialPlace.view] : []))
  const [correoRequest, setCorreoRequest] = useState<{ place: SimPlace }>(() => ({ place: parsePlace(initialPlace.view === "correo" ? initialPlace.tool : undefined) }))
  const [simulatorRequest, setSimulatorRequest] = useState(initialPlace)
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([])
  const settings = useAdminSettings()
  const [confirmDialog, confirmChange] = useChangeConfirm()
  const andreani = useCarrierRules("andreani", overview.carriers, reload)
  const correo = useCarrierRules("correoArgentino", overview.carriers, reload)
  const rules = useMemo<CarrierRules>(() => ({ schemaVersion: 1, andreani: andreani.draft, correoArgentino: correo.draft }), [andreani.draft, correo.draft])
  const schedule = useLogisticsDocument("local_schedule", overview.schedule, reload)
  const announcements = useLogisticsDocument("announcements", overview.announcements, reload)
  const scheduleError = problem(() => parseLocalSchedule(schedule.draft))
  const announcementsError = problem(() => parseAnnouncementBar(announcements.draft))
  useEditorGuard("andreani-rules", "Modalidades de Andreani", andreani, null, true)
  useEditorGuard("correo-rules", "Modalidades de Correo Argentino", correo, null, true)
  useEditorGuard("local-schedule", "Calendario de Envío BEYONIX", schedule, scheduleError, true)
  useEditorGuard("announcements", "Barra de anuncios", announcements, announcementsError)

  const tab = tabOf(place.view)
  const show = useCallback((next: PanelPlace) => {
    setPlace(next)
    // Se puede recargar o compartir el lugar exacto, sin sumar pasos al historial.
    window.history.replaceState(window.history.state, "", `${window.location.pathname}${panelQuery(next)}`)
  }, [])
  const navigate = useCallback((next: PanelPlace) => {
    show(next)
    const { view } = next
    if (view === "simulador" && next.tool) setSimulatorRequest(next)
    if (!isCarrierView(view)) return
    setOpened((current) => (current.has(view) ? current : new Set([...current, view])))
    if (view === "correo") setCorreoRequest({ place: parsePlace(next.tool) })
  }, [show])
  // Al volver a la pestaña se retoma la configuración que estaba abierta en ella.
  const goToTab = (next: PanelTab) => { if (next !== tab || isCarrierView(place.view)) navigate({ view: next }) }

  const { refresh } = settings
  /** Un cambio de venta o de precio toca las dos lecturas: el resumen y los bloques. */
  const refreshAll = useCallback(async () => { await Promise.all([reload(), refresh()]) }, [reload, refresh])
  const reloadOverview = useCallback(() => { void reload() }, [reload])
  const correoEmbedding = useMemo(() => ({
    request: correoRequest,
    onPlace: (next: SimPlace) => show({ view: "correo", tool: next === "resumen" ? undefined : next }),
    onChanged: reloadOverview,
  }), [correoRequest, show, reloadOverview])

  const onKeyDown = (event: KeyboardEvent, index: number) => {
    const delta = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0
    if (!delta) return
    event.preventDefault()
    const next = (index + delta + PANEL_TABS.length) % PANEL_TABS.length
    goToTab(PANEL_TABS[next][0])
    tabRefs.current[next]?.focus()
  }
  const marks: Partial<Record<PanelTab, boolean>> = { transportistas: andreani.dirty || correo.dirty || schedule.dirty, anuncios: announcements.dirty }
  const viewProps = { overview, settings, navigate, confirmChange, onChanged: refreshAll }

  return (
    <>
      {confirmDialog}
      <div role="tablist" aria-label="Secciones de Transportistas" className="flex flex-wrap gap-2">
        {PANEL_TABS.map(([value, label], index) => (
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
            onClick={() => goToTab(value)}
            className={`rounded-lg border px-3.5 py-2 text-sm font-bold transition-colors ${tab === value ? "border-sky-300/45 bg-sky-400/14 text-white" : "border-white/10 bg-white/4 text-white/65 hover:bg-white/8 hover:text-white"}`}
          >
            {label}{marks[value] ? <span className="ml-1.5 text-amber-200" aria-label="con cambios sin guardar">•</span> : null}
          </button>
        ))}
      </div>
      <div id="carriers-panel-transportistas" role="tabpanel" aria-labelledby="carriers-tab-transportistas" hidden={tab !== "transportistas"}>
        <Pane shown={place.view === "transportistas"}>
          <CarriersTab overview={overview} navigate={navigate} />
          {settings.loadError ? <p role="alert" className="text-sm font-bold text-red-300">{settings.loadError} <button type="button" className="underline hover:text-white" onClick={() => void settings.load()}>Reintentar</button></p> : null}
          <PricingBlock settings={settings} confirmChange={confirmChange} onSaved={reload} />
        </Pane>
        {opened.has("andreani") ? <Pane shown={place.view === "andreani"}><AndreaniView {...viewProps} rules={andreani} /></Pane> : null}
        {opened.has("beyonix") ? <Pane shown={place.view === "beyonix"}><BeyonixView {...viewProps} schedule={schedule} scheduleError={scheduleError} tool={place.view === "beyonix" ? place.tool : undefined} /></Pane> : null}
        {opened.has("correo") ? (
          <Pane shown={place.view === "correo"}>
            <CarrierHeader name="Correo Argentino" state={overview.store.carriers.correo_argentino} navigate={navigate} />
            <CorreoSimulatorShell initialPlace={correoRequest.place} embedded={{
              ...correoEmbedding,
              integration: (
                <>
                  <ModalitiesBlock carrier="correoArgentino" editor={correo} live={overview.flags.multicarrier && overview.correo.commercial} branchPending={!overview.correo.commercial} confirmChange={confirmChange} />
                  <ShippingCarriersSection
                    key={`shipping-carriers-${settings.revisions.shippingCarriers}`}
                    overview={settings.loaded ? settings.shippingCarriers : null}
                    version={settings.versions.shippingCarriers}
                    {...settings.sectionProps("shippingCarriers")}
                    onSave={(next, version) => confirmChange({
                      title: "Cambiar la habilitación de Correo Argentino",
                      changes: [
                        { label: "Venta con Correo Argentino", before: settings.shippingCarriers?.settings.correoArgentino.enabled ? "Activada" : "Desactivada", after: next.correoArgentino.enabled ? "Activada" : "Desactivada" },
                        { label: "Transportista principal", before: settings.shippingCarriers?.settings.primaryCarrier === "correo_argentino" ? "Correo Argentino" : "Andreani", after: next.primaryCarrier === "correo_argentino" ? "Correo Argentino" : "Andreani" },
                      ],
                      consequence: "Cambia qué transportistas pueden elegir los clientes en las próximas compras.",
                      live: true, confirmLabel: "Guardar cambios",
                      action: async () => { if (await settings.save("shippingCarriers", { shippingCarriers: next, versions: { shippingCarriers: version } })) await reload() },
                    })}
                  />
                </>
              ),
            }} />
          </Pane>
        ) : null}
      </div>
      <div id="carriers-panel-anuncios" role="tabpanel" aria-labelledby="carriers-tab-anuncios" hidden={tab !== "anuncios"} className="space-y-5">
        <AnnouncementsTab overview={overview} editor={announcements} error={announcementsError} rules={rules} schedule={scheduleError ? schedule.saved.document : schedule.draft} />
      </div>
      <div id="carriers-panel-simulador" role="tabpanel" aria-labelledby="carriers-tab-simulador" hidden={tab !== "simulador"} className="space-y-5">
        <SimulatorTab shown={tab === "simulador"} rules={rules} schedule={schedule.draft} scheduleError={scheduleError} now={overview.serverNow} revision={overview.serverNow} request={simulatorRequest} navigate={navigate} />
      </div>
    </>
  )
}

const Pane = ({ shown, children }: { shown: boolean; children: ReactNode }) => <div hidden={!shown} className="space-y-5">{children}</div>
