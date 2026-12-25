"use client"

import { useCallback, useState } from "react"
import { Lock, Save } from "lucide-react"

import { AdminButton, AdminInfoBlock, AdminSection, AdminSelect } from "@/app/admin/components/admin-controls"
import type { OverviewResponse } from "@/lib/correo-argentino/simulator/api-types"
import { errorMessage, SIM_API } from "./correo-sim-client"
import { sendConfirmingExclusions } from "./exclusion-confirm"
import { usePendingSource } from "./pending-changes"

const SETTINGS_SCOPE = ["integracion"] as const

export function SettingsTab({ overview, onSaved }: { overview: OverviewResponse; onSaved: () => Promise<void> }) {
  const [activeId, setActiveId] = useState(overview.settings.activeTariffVersionId ?? "")
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")
  const [message, setMessage] = useState("")
  const published = overview.tariffs.filter((tariff) => tariff.status === "published")
  const { mode } = overview.settings
  const dirty = (activeId || null) !== overview.settings.activeTariffVersionId

  const save = useCallback(async (): Promise<boolean> => {
    if (saving) return false
    if (!dirty) return true
    setSaving(true)
    setError("")
    setMessage("")
    try {
      await sendConfirmingExclusions(`${SIM_API}/settings`, "PUT", { mode, activeTariffVersionId: activeId || null, expectedRowVersion: overview.settings.rowVersion })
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
    setActiveId(overview.settings.activeTariffVersionId ?? "")
    setError("")
  }, [overview.settings.activeTariffVersionId])

  usePendingSource("settings", { label: "Configuración del simulador", dirty, save, discard, scope: SETTINGS_SCOPE })

  return (
    <div className="space-y-5">
      <AdminInfoBlock tone="neutral" icon={<Lock className="size-4" />}>
        Esta configuración es independiente de la de envíos de la tienda. Correo Argentino sigue deshabilitado para clientes y el checkout no cambia.
      </AdminInfoBlock>
      <p className="text-sm text-white/75" data-simulator-mode={mode}>
        Simulación: <strong className="text-white">{mode === "simulation" ? "activa" : "desactivada"}</strong>. Se cambia desde el Resumen. La venta en la tienda sigue pendiente de integración.
      </p>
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
