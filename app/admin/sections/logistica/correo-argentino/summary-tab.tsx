"use client"

import { AlertTriangle, Calculator, FileStack, MapPinned, Scale } from "lucide-react"

import { AdminButton, AdminEmptyState, AdminSection, AdminStatCard } from "@/app/admin/components/admin-controls"
import { formatDeviation } from "@/lib/correo-argentino/simulator/calibration"
import { CORREO_SIM_MODE_LABELS } from "@/lib/correo-argentino/simulator/types"
import { formatBp, formatDateTime, formatDate } from "./correo-sim-client"
import { StatusBadge } from "./sim-ui"
import { AutoTariff, type AutoTariffProps } from "./auto-tariff"

/**
 * Valores de texto (no numéricos) en AdminStatCard: el tema agranda el valor
 * con !important para cifras; un span propio evita que el texto se corte a
 * mitad de palabra sin tocar estilos globales.
 */
function TextValue({ children }: { children: string }) {
  return <span className="block text-lg leading-snug">{children}</span>
}

export function SummaryTab({ overview, onNavigate, onReady, onChanged }: AutoTariffProps) {
  const active = overview.tariffs.find((tariff) => tariff.id === overview.settings.activeTariffVersionId) ?? null
  const { observations } = overview
  return (
    <>
      <AdminSection title="Tarifario PAQ.AR Clásico desde Rosario 17" compact description="Zonas, escalones, importes y parámetros listos a partir de cotizaciones reales de MiCorreo. Lo revisás antes de guardar."
        actions={<AutoTariff overview={overview} onReady={onReady} onChanged={onChanged} onNavigate={onNavigate} />} />
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <AdminStatCard
          title="Estado del módulo"
          value={<TextValue>{CORREO_SIM_MODE_LABELS[overview.settings.mode]}</TextValue>}
          tone={overview.settings.mode === "simulation" ? "success" : "neutral"}
          helper={`Actualizado ${formatDateTime(overview.settings.updatedAt)}`}
          icon={<Calculator className="size-4" />}
        />
        <AdminStatCard
          title="Tarifa vigente"
          value={<TextValue>{active ? `${active.name} · v${active.versionNumber}` : "Sin seleccionar"}</TextValue>}
          helper={active ? `Vigencia ${formatDate(active.validFrom)}${active.validUntil ? ` a ${formatDate(active.validUntil)}` : " · sin vencimiento"} · actualizada ${formatDateTime(active.updatedAt)}` : "Elegila en Configuración"}
          icon={<FileStack className="size-4" />}
        />
        <AdminStatCard
          title="Zonas y tarifas"
          value={<TextValue>{active ? `${active.zones} zonas · ${active.rates} tarifas` : "—"}</TextValue>}
          helper={active ? `${active.geoRules} reglas geográficas` : "Sin tarifa vigente"}
          icon={<MapPinned className="size-4" />}
        />
        <AdminStatCard
          title="Simulaciones guardadas"
          value={overview.simulationsCount}
          helper={observations.count > 0
            ? `${observations.count} observaciones · desvío medio ${formatDeviation(observations.meanDeviationBp ?? 0)} · error abs. medio ${formatBp(observations.meanAbsolutePercentErrorBp)}`
            : "Sin observaciones de MiCorreo todavía"}
          icon={<Scale className="size-4" />}
        />
      </div>

      {overview.warnings.length > 0 ? (
        <AdminSection title="Advertencias" eyebrow="Configuración" compact>
          <ul className="space-y-2">
            {overview.warnings.map((warning) => (
              <li key={warning} className="flex items-start gap-2 text-sm text-amber-200"><AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />{warning}</li>
            ))}
          </ul>
        </AdminSection>
      ) : null}

      <AdminSection title="Versiones de tarifa" eyebrow="Tarifario" compact actions={<AdminButton size="sm" onClick={() => onNavigate("tarifas")}>Gestionar tarifas</AdminButton>}>
        {overview.tariffs.length === 0 ? (
          <AdminEmptyState
            icon={<FileStack className="size-6" />}
            title="Todavía no hay tarifas"
            description="Generá el tarifario automático o cargá uno propio."
            action={<AdminButton onClick={() => onNavigate("tarifas")}>Cargar a mano</AdminButton>}
          />
        ) : (
          <div className="relative overflow-x-auto rounded-xl border border-white/8">
            <table className="w-full min-w-[720px] border-collapse text-left text-sm">
              <thead><tr className="bg-white/[0.04] text-10px font-black uppercase tracking-widest text-white/60">
                <th scope="col" className="px-3 py-2">Tarifa</th><th scope="col" className="px-3 py-2">Estado</th><th scope="col" className="px-3 py-2">Vigencia</th>
                <th scope="col" className="px-3 py-2 text-right">Zonas</th><th scope="col" className="px-3 py-2 text-right">Tarifas</th><th scope="col" className="px-3 py-2">Validación</th>
              </tr></thead>
              <tbody>
                {overview.tariffs.slice(0, 8).map((tariff) => (
                  <tr key={tariff.id} className="border-t border-white/8 text-white/85">
                    <td className="px-3 py-2 font-bold text-white">{tariff.name} <span className="text-white/50">v{tariff.versionNumber}</span></td>
                    <td className="px-3 py-2"><StatusBadge status={tariff.status} /></td>
                    <td className="px-3 py-2 tabular-nums">{formatDate(tariff.validFrom)}{tariff.validUntil ? ` – ${formatDate(tariff.validUntil)}` : ""}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{tariff.zones}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{tariff.rates}</td>
                    <td className="px-3 py-2">{tariff.errors > 0 ? <span className="text-red-200">{tariff.errors} errores</span> : <span className="text-emerald-200">Sin errores</span>}{tariff.warnings > 0 ? <span className="text-amber-200"> · {tariff.warnings} advertencias</span> : null}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </AdminSection>
    </>
  )
}
