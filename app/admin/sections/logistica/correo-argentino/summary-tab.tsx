"use client"

import { AlertTriangle, Calculator, FileStack, History, MapPinned, Power, Receipt, Scale } from "lucide-react"

import { AdminButton, AdminEmptyState, AdminInfoBlock, AdminSection, AdminStatCard } from "@/app/admin/components/admin-controls"
import { useConfirmDialog } from "@/app/admin/components/confirm-dialog"
import { formatDeviation } from "@/lib/correo-argentino/simulator/calibration"
import { adminJson, formatBp, formatDateTime, formatDate, SIM_API } from "./correo-sim-client"
import { StatusBadge } from "./sim-ui"
import { CostSummary } from "./cost-summary"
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
  const [confirmDialog, ask] = useConfirmDialog()
  const { observations, settings } = overview
  const active = overview.tariffs.find((tariff) => tariff.id === settings.activeTariffVersionId) ?? null
  const enabled = settings.mode === "simulation"

  const toggle = () => ask({
    title: enabled ? "Desactivar el simulador" : "Activar el simulador",
    confirmLabel: enabled ? "Desactivar" : "Activar",
    busyLabel: "Guardando…",
    tone: enabled ? "destructive" : "primary",
    description: enabled
      ? "Administración deja de ver precios de Correo Argentino. Los tarifarios y las simulaciones guardadas se conservan."
      : "Habilita las cotizaciones de prueba para administración. La tienda no cambia y Correo Argentino sigue sin venderse.",
    action: async () => {
      await adminJson(`${SIM_API}/settings`, { method: "PUT", body: JSON.stringify({ mode: enabled ? "disabled" : "simulation", activeTariffVersionId: settings.activeTariffVersionId, expectedRowVersion: settings.rowVersion }) })
      await onChanged()
    },
  })

  return (
    <>
      {confirmDialog}
      <AdminInfoBlock tone="neutral" data-commercial-status="disabled"><span><strong className="text-white">Correo Argentino no se vende en la tienda.</strong> La integración comercial está pendiente: todo lo de esta sección es una simulación para administración.</span></AdminInfoBlock>

      <div className="flex flex-wrap gap-2" data-correo-actions>
        <AdminButton variant="primary" icon={<Calculator className="size-4" />} onClick={() => onNavigate("simulador")}>Simular un envío</AdminButton>
        <AdminButton icon={<FileStack className="size-4" />} onClick={() => onNavigate("tarifas")}>Administrar tarifas</AdminButton>
        <AdminButton icon={<MapPinned className="size-4" />} onClick={() => onNavigate("zonas")}>Administrar cobertura</AdminButton>
        <AdminButton icon={<Receipt className="size-4" />} onClick={() => onNavigate("evidencias")}>Registrar costo real</AdminButton>
        <AdminButton icon={<History className="size-4" />} onClick={() => onNavigate("calibracion")}>Ver historial</AdminButton>
        <AdminButton variant="ghost" icon={<Power className="size-4" />} onClick={toggle}>{enabled ? "Desactivar simulador" : "Activar simulador"}</AdminButton>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <AdminStatCard
          title="Simulador"
          value={<TextValue>{enabled ? "Activo" : "Desactivado"}</TextValue>}
          tone={enabled ? "success" : "neutral"}
          helper={enabled ? "Sólo para administración" : "Se calcula el armado, sin precios"}
          icon={<Calculator className="size-4" />}
        />
        <AdminStatCard
          title="Tarifario vigente"
          value={<TextValue>{active ? `${active.name} · v${active.versionNumber}` : "Sin elegir"}</TextValue>}
          helper={active ? `Valores del ${formatDate(active.validFrom)} · actualizado ${formatDateTime(active.updatedAt)}` : "Generá uno y activalo desde acá"}
          icon={<FileStack className="size-4" />}
        />
        <AdminStatCard
          title="Cobertura"
          value={<TextValue>{!active ? "—" : active.coverage?.national ? `${active.coverage.provinces} de 24 provincias` : `${active.postalCodes.length} ${active.postalCodes.length === 1 ? "destino" : "destinos"}`}</TextValue>}
          helper={!active ? "Sin tarifario vigente" : active.coverage?.national ? `${active.zones} zonas · a domicilio · ${active.coverage.verifiedDestinations} destinos verificados; el resto, por regla provincial` : `${active.zones} zonas · a domicilio`}
          icon={<MapPinned className="size-4" />}
        />
        <AdminStatCard
          title="Respaldo"
          value={<TextValue>{active?.evidence?.observations ? `${active.evidence.observations} cotizaciones` : "—"}</TextValue>}
          helper={active?.evidence?.validations ? `${active.evidence.exactValidations} de ${active.evidence.validations} validaciones independientes coinciden` : "Sin validaciones independientes"}
          icon={<Scale className="size-4" />}
        />
      </div>

      {overview.warnings.length > 0 ? (
        <ul className="space-y-2" aria-label="Advertencias">
          {overview.warnings.map((warning) => (
            <li key={warning} className="flex items-start gap-2 text-sm text-amber-200"><AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />{warning}</li>
          ))}
        </ul>
      ) : null}

      {active && !active.coverage?.national ? <p className="text-sm text-white/75">El tarifario vigente sólo cotiza esos destinos. <button type="button" className="cursor-pointer font-bold text-beyonix-cyan hover:text-white" onClick={() => onNavigate("zonas")}>Ampliar cobertura nacional</button></p> : null}

      {active && overview.costs ? <CostSummary costs={overview.costs} coverage={active.coverage} /> : null}

      <AdminSection title="Generar tarifario" compact description="PAQ.AR Clásico a domicilio desde Rosario 17, con cotizaciones reales de MiCorreo. Lo revisás antes de guardar o activar."
        actions={<AutoTariff overview={overview} onReady={onReady} onChanged={onChanged} onNavigate={onNavigate} />} />

      <p className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-white/65" data-correo-advanced>
        Ajustes avanzados:
        {([["embalaje", "Embalaje y divisor"], ["motor", "Motor de armado y cajas"], ["integracion", "Tarifa vigente e integración"]] as const).map(([place, label]) => <button key={place} type="button" className="cursor-pointer font-bold text-beyonix-cyan hover:underline" onClick={() => onNavigate(place)}>{label}</button>)}
      </p>

      <details className="rounded-2xl border border-white/10 bg-white/3 p-4" data-summary-versions>
        <summary className="text-sm font-black text-white hover:text-beyonix-cyan">Versiones y simulaciones guardadas</summary>
        <p className="mb-3 mt-3 text-sm text-white/65">{overview.simulationsCount} simulaciones guardadas. {observations.count > 0
          ? `${observations.count} comparadas con MiCorreo: desvío medio ${formatDeviation(observations.meanDeviationBp ?? 0)}, error absoluto medio ${formatBp(observations.meanAbsolutePercentErrorBp)}.`
          : "Ninguna comparada con MiCorreo todavía."}</p>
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
      </details>
    </>
  )
}
