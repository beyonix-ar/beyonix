"use client"

import { useCallback, useState } from "react"
import { Lock, Save } from "lucide-react"

import { AdminButton, AdminInfoBlock, AdminSection, AdminSelect } from "@/app/admin/components/admin-controls"
import type { OverviewResponse } from "@/lib/correo-argentino/simulator/api-types"
import { CORREO_SIM_MODE_LABELS, CORREO_SIM_MODES, type CorreoSimEnabledMode } from "@/lib/correo-argentino/simulator/types"
import { adminJson, errorMessage, SIM_API } from "./correo-sim-client"
import { usePendingSource } from "./pending-changes"

const SETTINGS_SCOPE = ["configuracion"] as const

const MODE_HELP: Record<(typeof CORREO_SIM_MODES)[number], string> = {
  disabled: "No se cotiza ni se guardan simulaciones. Las tarifas siguen editables.",
  simulation: "Habilita el simulador y la calibración sólo para Admin. Sin impacto en la tienda.",
  manual: "Cotización manual en checkout. Reservado para la Etapa 2: bloqueado.",
  api: "Integración con la API oficial. Reservado para la Etapa 4: bloqueado.",
}

export function SettingsTab({ overview, onSaved }: { overview: OverviewResponse; onSaved: () => Promise<void> }) {
  const [mode, setMode] = useState<CorreoSimEnabledMode>(overview.settings.mode)
  const [activeId, setActiveId] = useState(overview.settings.activeTariffVersionId ?? "")
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")
  const [message, setMessage] = useState("")
  const published = overview.tariffs.filter((tariff) => tariff.status === "published")
  const dirty = mode !== overview.settings.mode || (activeId || null) !== overview.settings.activeTariffVersionId

  const save = useCallback(async (): Promise<boolean> => {
    if (saving) return false
    if (!dirty) return true
    setSaving(true)
    setError("")
    setMessage("")
    try {
      await adminJson(`${SIM_API}/settings`, {
        method: "PUT",
        body: JSON.stringify({ mode, activeTariffVersionId: activeId || null, expectedRowVersion: overview.settings.rowVersion }),
      })
      setMessage("Configuración guardada.")
      await onSaved()
      return true
    } catch (cause) {
      setError(errorMessage(cause, "No se pudo guardar la configuración."))
      return false
    } finally {
      setSaving(false)
    }
  }, [saving, dirty, mode, activeId, overview.settings.rowVersion, onSaved])

  const discard = useCallback(() => {
    setMode(overview.settings.mode)
    setActiveId(overview.settings.activeTariffVersionId ?? "")
    setError("")
  }, [overview.settings.mode, overview.settings.activeTariffVersionId])

  usePendingSource("settings", { label: "Configuración del simulador", dirty, save, discard, scope: SETTINGS_SCOPE })

  return (
    <div className="space-y-5">
      <AdminInfoBlock tone="neutral" icon={<Lock className="size-4" />}>
        Esta configuración es independiente de la de envíos de la tienda. Correo Argentino sigue deshabilitado para clientes y el checkout no cambia.
      </AdminInfoBlock>
      <AdminSection title="Modo de funcionamiento" eyebrow="Simulador" compact>
        <div role="radiogroup" aria-label="Modo de funcionamiento" className="grid gap-2 sm:grid-cols-2">
          {CORREO_SIM_MODES.map((value) => {
            const locked = value === "manual" || value === "api"
            const selected = mode === value
            return (
              <button key={value} type="button" role="radio" aria-checked={selected} aria-disabled={locked || undefined} disabled={locked}
                onClick={() => !locked && setMode(value as CorreoSimEnabledMode)}
                className={`rounded-xl border p-3 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${selected ? "border-sky-300/45 bg-sky-400/14" : "border-white/10 bg-white/4 hover:bg-white/8"}`}>
                <span className="flex items-center gap-2 text-sm font-black text-white">{locked ? <Lock className="size-3.5" aria-hidden /> : null}{CORREO_SIM_MODE_LABELS[value]}</span>
                <span className="mt-1 block text-xs text-white/60">{MODE_HELP[value]}</span>
              </button>
            )
          })}
        </div>
      </AdminSection>
      <AdminSection title="Tarifa vigente del simulador" eyebrow="Tarifario" compact description="Se preselecciona en el simulador. Sólo versiones publicadas.">
        <div className="w-full sm:w-96">
          <AdminSelect title="Tarifa vigente" value={activeId} onChange={setActiveId}>
            <option value="">Sin tarifa vigente</option>
            {published.map((tariff) => <option key={tariff.id} value={tariff.id}>{tariff.name} · v{tariff.versionNumber}</option>)}
          </AdminSelect>
        </div>
        {published.length === 0 ? <p className="mt-2 text-sm text-white/55">No hay versiones publicadas todavía.</p> : null}
      </AdminSection>
      <div className="flex flex-wrap items-center gap-3">
        <AdminButton variant="primary" icon={<Save className="size-4" />} disabled={!dirty || saving} onClick={() => void save()}>{saving ? "Guardando…" : "Guardar configuración"}</AdminButton>
        {message ? <p role="status" className="text-sm text-emerald-200">{message}</p> : null}
        {error ? <p role="alert" className="text-sm text-red-200">{error}</p> : null}
      </div>
    </div>
  )
}
