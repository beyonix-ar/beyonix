"use client"

import { lazy, Suspense, useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react"
import Link from "next/link"
import { ArrowLeft } from "lucide-react"

import { AdminInfoBlock, AdminPageHeader, AdminSkeleton } from "@/app/admin/components/admin-controls"
import type { OverviewResponse } from "@/lib/correo-argentino/simulator/api-types"
import { adminJson, defaultTariffId, errorMessage, RequestError, SIM_API } from "./correo-sim-client"
import { CalibrationTab } from "./calibration-tab"
import { EvidencePanel } from "./evidence-panel"
import { PackagingTab } from "./packaging-tab"
import { SettingsTab } from "./settings-tab"
import type { PackageDraft } from "@/lib/correo-argentino/simulator/scenario-state"
import { SimulatorTab } from "./simulator-tab"
import { SummaryTab } from "./summary-tab"
import { TariffsTab } from "./tariffs-tab"
import { PendingChangesProvider, usePendingChanges, usePendingSource } from "./pending-changes"
import { useTariffEditor } from "./use-tariff-editor"
import { ZonesTab } from "./zones-tab"
import { DRAFT_PLACES, isSection, SECTIONS, TABS, type Navigate, type SimPlace, type SimSection, type SimTab } from "./places"

// Se descarga recién al abrir la pestaña (la vista 3D, recién al tener un paquete). El motor corre en el servidor.
const PackingTab = lazy(() => import("./packing/packing-tab"))

export function AdminCorreoSimulator({ initialPlace = "resumen" }: { initialPlace?: SimPlace }) {
  return (
    <PendingChangesProvider>
      <CorreoSimulatorShell initialPlace={initialPlace} />
    </PendingChangesProvider>
  )
}

function CorreoSimulatorShell({ initialPlace }: { initialPlace: SimPlace }) {
  const { guard } = usePendingChanges()
  const [place, setPlace] = useState<SimPlace>(initialPlace)
  const [lastSection, setLastSection] = useState<SimSection>(isSection(initialPlace) ? initialPlace : "zonas")
  const tab: SimTab = isSection(place) ? "avanzada" : place
  // El simulador conserva lo cargado al cambiar de pestaña (se monta una vez y se oculta).
  const [packingMounted, setPackingMounted] = useState(initialPlace === "simulador" || initialPlace === "motor")
  const [recordsMounted, setRecordsMounted] = useState(false)
  const [packageDraft, setPackageDraft] = useState<PackageDraft | null>(null)
  const [overview, setOverview] = useState<OverviewResponse | null>(null)
  const [loadError, setLoadError] = useState("")
  const [forbidden, setForbidden] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  // Tarifa recién generada o corregida: las pestañas de cálculo pasan a usarla sin perder lo cargado.
  const [readyTariff, setReadyTariff] = useState<{ id: string; at: number } | null>(null)
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([])

  /** false: no se pudo cargar (el motivo queda en pantalla). */
  const loadOverview = useCallback(async () => {
    try {
      const data = await adminJson<OverviewResponse>(SIM_API)
      setOverview(data)
      setLoadError("")
      setSelectedId((current) => current ?? defaultTariffId(data))
      return true
    } catch (cause) {
      if (cause instanceof RequestError && (cause.status === 401 || cause.status === 403)) setForbidden(true)
      else setLoadError(errorMessage(cause, "No se pudo cargar el simulador."))
      return false
    }
  }, [])
  const refresh = useCallback(async () => { await loadOverview() }, [loadOverview])

  useEffect(() => { void refresh() }, [refresh])

  // Foco en la pestaña activa (también tras confirmar o cancelar el diálogo de cambios).
  const focusTab = useRef(false)
  useEffect(() => {
    if (!focusTab.current) return
    focusTab.current = false
    tabRefs.current[TABS.findIndex(([value]) => value === tab)]?.focus()
  }, [tab])

  const editor = useTariffEditor(selectedId, overview?.today ?? new Date().toISOString().slice(0, 10), () => { void refresh() })

  // Tarifas, Zonas y Embalaje editan el mismo borrador: una sola fuente de cambios pendientes.
  usePendingSource("tariff-draft", { label: "Borrador de tarifa (tarifas, zonas, embalaje y parámetros)", dirty: editor.dirty, save: editor.save, discard: editor.discard, scope: DRAFT_PLACES })

  const selectTariff = (id: string | null) => {
    if (id === selectedId) return
    guard(() => setSelectedId(id))
  }

  // Sólo se llama sin cambios pendientes: la abre `guard` o una pestaña que no edita el borrador.
  const tariffReady = async (id: string) => {
    const loaded = await loadOverview()
    setReadyTariff((current) => ({ id, at: (current?.at ?? 0) + 1 }))
    if (id === selectedId) editor.reload()
    else setSelectedId(id)
    return loaded
  }
  const evidenceSaved = async () => {
    await refresh()
    if (!editor.dirty) editor.reload()
  }

  const goTo: Navigate = (next) => {
    if (next === place) return
    guard(() => {
      setPlace(next)
      if (isSection(next)) setLastSection(next)
      if (next === "simulador" || next === "motor") setPackingMounted(true)
    }, next)
  }
  const goToTab = (next: SimTab) => { if (next !== tab) goTo(next === "avanzada" ? lastSection : next) }

  const onTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const delta = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0
    if (!delta) return
    event.preventDefault()
    focusTab.current = true
    const next = (index + delta + TABS.length) % TABS.length
    goToTab(TABS[next][0])
  }

  return (
    // Cursor coherente en todo el módulo, también en controles nativos (casillas, fechas, desplegables).
    <div className="space-y-5 p-4 sm:p-6 lg:p-8 [&_button:not(:disabled)]:cursor-pointer [&_button:disabled]:cursor-not-allowed [&_input[type=checkbox]:not(:disabled)]:cursor-pointer [&_input[type=date]:not(:disabled)]:cursor-pointer [&_label:has(input[type=checkbox]:not(:disabled))]:cursor-pointer [&_summary]:cursor-pointer">
      <AdminPageHeader
        eyebrow="Logística"
        title="Correo Argentino"
        description="Tarifario propio y simulador de envíos. Sólo para administración: no se vende en la tienda."
        actions={<Link href="/admin/logistica" className="inline-flex items-center gap-1.5 text-sm font-bold text-beyonix-cyan hover:text-white"><ArrowLeft className="size-4" />Volver a Logística</Link>}
      />
      {forbidden ? <p role="alert" className="text-sm font-bold text-red-300">Sólo Admin y Super Admin pueden usar el simulador de Correo Argentino.</p> : null}
      {loadError ? <p role="alert" className="text-sm font-bold text-red-300">{loadError} <button type="button" className="underline hover:text-white" onClick={() => void refresh()}>Reintentar</button></p> : null}

      {!forbidden ? (
        <>
          <div role="tablist" aria-label="Secciones del simulador de Correo Argentino" className="flex flex-wrap gap-2">
            {TABS.map(([value, label], index) => (
              <button
                key={value}
                ref={(node) => { tabRefs.current[index] = node }}
                id={`correo-sim-tab-${value}`}
                type="button"
                role="tab"
                aria-selected={tab === value}
                aria-controls={`correo-sim-panel-${value}`}
                tabIndex={tab === value ? 0 : -1}
                onKeyDown={(event) => onTabKeyDown(event, index)}
                onClick={() => goToTab(value)}
                className={`min-h-9 rounded-lg border px-3 py-1.5 text-sm font-bold transition-colors ${tab === value ? "border-sky-300/45 bg-sky-400/14 text-white" : "border-white/10 bg-white/4 text-white/65 hover:bg-white/8 hover:text-white"}`}
              >
                {label}
              </button>
            ))}
          </div>

          <div role="tabpanel" id={`correo-sim-panel-${tab}`} aria-labelledby={`correo-sim-tab-${tab}`} className="space-y-5">
            {!overview ? (
              loadError ? null : <AdminSkeleton rows={6} />
            ) : tab === "resumen" ? (
              <SummaryTab overview={overview} onNavigate={goTo} onReady={tariffReady} onChanged={refresh} />
            ) : tab === "tarifas" ? (
              <TariffsTab overview={overview} editor={editor} selectedId={selectedId} onSelect={selectTariff} onChanged={refresh} onReady={tariffReady} onNavigate={goTo} />
            ) : tab === "avanzada" ? (
              <>
                <nav aria-label="Configuración avanzada" className="flex flex-wrap gap-x-5 gap-y-1 border-b border-white/10">
                  {SECTIONS.map(([value, label]) => (
                    <button key={value} type="button" aria-current={place === value ? "page" : undefined} onClick={() => goTo(value)}
                      className={`-mb-px border-b-2 px-0.5 py-2 text-sm font-bold transition-colors ${place === value ? "border-beyonix-cyan text-white" : "border-transparent text-white/65 hover:text-beyonix-cyan"}`}>{label}</button>
                  ))}
                </nav>
                {place === "zonas" ? <ZonesTab editor={editor} />
                  : place === "embalaje" ? <PackagingTab editor={editor} />
                  : place === "evidencias" ? <EvidencePanel overview={overview} editor={editor} onSelect={selectTariff} onSaved={evidenceSaved} onReady={tariffReady} />
                  : place === "calibracion" ? <CalibrationTab overview={overview} onChanged={refresh} />
                  : place === "integracion" ? <SettingsTab overview={overview} onSaved={refresh} />
                  : null}
              </>
            ) : null}
            {overview && packingMounted ? (
              <div hidden={place !== "simulador" && place !== "motor"} className="space-y-5">
                {overview.settings.mode !== "simulation" && place === "simulador" ? (
                  <AdminInfoBlock tone="warning">El simulador está desactivado: se calcula el armado, sin precios. <button type="button" className="font-bold underline hover:text-white" onClick={() => goTo("resumen")}>Activarlo en Resumen</button></AdminInfoBlock>
                ) : null}
                <Suspense fallback={<AdminSkeleton rows={6} />}><PackingTab view={place === "motor" ? "motor" : "simulador"} overview={overview} readyTariff={readyTariff} onEvidenceSaved={evidenceSaved} onPackage={setPackageDraft} onNavigate={goTo} /></Suspense>
                <details hidden={place === "motor"} className="rounded-2xl border border-white/10 bg-white/3 p-4" data-simulation-records onToggle={(event) => { if (event.currentTarget.open) setRecordsMounted(true) }}>
                  <summary className="text-sm font-black text-white hover:text-beyonix-cyan">Guardar, comparar con MiCorreo y simular a mano</summary>
                  {recordsMounted ? <div className="mt-4"><SimulatorTab overview={overview} onSaved={refresh} readyTariff={readyTariff} onEvidenceSaved={evidenceSaved} packageDraft={packageDraft} /></div> : null}
                </details>
              </div>
            ) : null}
          </div>
        </>
      ) : null}
    </div>
  )
}
