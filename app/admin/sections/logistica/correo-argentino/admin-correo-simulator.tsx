"use client"

import { lazy, Suspense, useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react"
import Link from "next/link"
import { ArrowLeft } from "lucide-react"

import { AdminPageHeader, AdminSkeleton } from "@/app/admin/components/admin-controls"
import type { OverviewResponse } from "@/lib/correo-argentino/simulator/api-types"
import { adminJson, defaultTariffId, errorMessage, RequestError, SIM_API } from "./correo-sim-client"
import { CalibrationTab } from "./calibration-tab"
import { EvidencePanel } from "./evidence-panel"
import { PackagingTab } from "./packaging-tab"
import { SettingsTab } from "./settings-tab"
import { SimulationNotice } from "./sim-ui"
import { SimulatorTab } from "./simulator-tab"
import { SummaryTab } from "./summary-tab"
import { TariffsTab } from "./tariffs-tab"
import { PendingChangesProvider, usePendingChanges, usePendingSource } from "./pending-changes"
import { useTariffEditor } from "./use-tariff-editor"
import { ZonesTab } from "./zones-tab"

// Se descarga recién al abrir la pestaña (la vista 3D, recién al tener un paquete). El motor corre en el servidor.
const PackingTab = lazy(() => import("./packing/packing-tab"))

const TABS = [
  ["resumen", "Resumen"],
  ["automatico", "Armado automático"],
  ["tarifas", "Tarifas"],
  ["zonas", "Zonas geográficas"],
  ["embalaje", "Embalaje y parámetros"],
  ["simulador", "Simulador"],
  ["calibracion", "Calibración e historial"],
  ["configuracion", "Configuración"],
] as const
export type SimTab = (typeof TABS)[number][0]
/** Pestañas que editan el mismo borrador de tarifa: moverse entre ellas no pierde cambios. */
const DRAFT_TABS: readonly SimTab[] = ["tarifas", "zonas", "embalaje"]

export function AdminCorreoSimulator() {
  return (
    <PendingChangesProvider>
      <CorreoSimulatorShell />
    </PendingChangesProvider>
  )
}

function CorreoSimulatorShell() {
  const { guard } = usePendingChanges()
  const [tab, setTab] = useState<SimTab>("resumen")
  // El simulador conserva su formulario al cambiar de pestaña (se monta una vez y se oculta).
  const [simulatorMounted, setSimulatorMounted] = useState(false)
  const [packingMounted, setPackingMounted] = useState(false)
  const [overview, setOverview] = useState<OverviewResponse | null>(null)
  const [loadError, setLoadError] = useState("")
  const [forbidden, setForbidden] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  // Tarifa recién generada o corregida: las pestañas de cálculo pasan a usarla sin perder lo cargado.
  const [readyTariff, setReadyTariff] = useState<{ id: string; at: number } | null>(null)
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([])

  const refresh = useCallback(async () => {
    try {
      const data = await adminJson<OverviewResponse>(SIM_API)
      setOverview(data)
      setLoadError("")
      setSelectedId((current) => current ?? defaultTariffId(data))
    } catch (cause) {
      if (cause instanceof RequestError && (cause.status === 401 || cause.status === 403)) setForbidden(true)
      else setLoadError(errorMessage(cause, "No se pudo cargar el simulador."))
    }
  }, [])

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
  usePendingSource("tariff-draft", { label: "Borrador de tarifa (tarifas, zonas, embalaje y parámetros)", dirty: editor.dirty, save: editor.save, discard: editor.discard, scope: DRAFT_TABS })

  const selectTariff = (id: string | null) => {
    if (id === selectedId) return
    guard(() => setSelectedId(id))
  }

  // Sólo se llama sin cambios pendientes: la abre `guard` o una pestaña que no edita el borrador.
  const tariffReady = async (id: string) => {
    await refresh()
    setReadyTariff((current) => ({ id, at: (current?.at ?? 0) + 1 }))
    if (id === selectedId) editor.reload()
    else setSelectedId(id)
  }
  const evidenceSaved = async () => {
    await refresh()
    if (!editor.dirty) editor.reload()
  }

  const goToTab = (next: SimTab) => {
    if (next === tab) return
    guard(() => {
      setTab(next)
      if (next === "simulador") setSimulatorMounted(true)
      if (next === "automatico") setPackingMounted(true)
    }, next)
  }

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
        eyebrow="Logística · Correo Argentino"
        title="Tarifario y simulador PAQ.AR"
        description="Configurá tarifas propias, simulá envíos con productos reales y calibrá contra cotizaciones observadas en MiCorreo."
        actions={<Link href="/admin/logistica" className="inline-flex items-center gap-1.5 text-sm font-bold text-beyonix-cyan hover:text-white"><ArrowLeft className="size-4" />Volver a Logística</Link>}
      />
      <SimulationNotice />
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
              <SummaryTab overview={overview} onNavigate={goToTab} onReady={tariffReady} onChanged={refresh} />
            ) : tab === "tarifas" ? (
              <TariffsTab overview={overview} editor={editor} selectedId={selectedId} onSelect={selectTariff} onChanged={refresh} onReady={tariffReady} onNavigate={goToTab} />
            ) : tab === "zonas" ? (
              <ZonesTab editor={editor} />
            ) : tab === "embalaje" ? (
              <PackagingTab editor={editor} />
            ) : tab === "simulador" || tab === "automatico" ? null : tab === "calibracion" ? (
              <>
                <EvidencePanel overview={overview} editor={editor} onSelect={selectTariff} onSaved={evidenceSaved} onReady={tariffReady} />
                <CalibrationTab overview={overview} onChanged={refresh} />
              </>
            ) : (
              <SettingsTab overview={overview} onSaved={refresh} />
            )}
            {overview && packingMounted ? (
              <div hidden={tab !== "automatico"}>
                <Suspense fallback={<AdminSkeleton rows={6} />}><PackingTab overview={overview} readyTariff={readyTariff} onEvidenceSaved={evidenceSaved} /></Suspense>
              </div>
            ) : null}
            {overview && (simulatorMounted || tab === "simulador") ? (
              <div hidden={tab !== "simulador"}>
                <SimulatorTab overview={overview} onSaved={refresh} readyTariff={readyTariff} onEvidenceSaved={evidenceSaved} />
              </div>
            ) : null}
          </div>
        </>
      ) : null}
    </div>
  )
}
