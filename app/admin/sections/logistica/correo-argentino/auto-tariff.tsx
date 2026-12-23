"use client"

import { useMemo, useState } from "react"
import { WandSparkles } from "lucide-react"

import { AdminButton, AdminInfoBlock, AdminModal, AdminSkeleton } from "@/app/admin/components/admin-controls"
import type { AutoTariffPreview, AutoTariffResponse, OverviewResponse } from "@/lib/correo-argentino/simulator/api-types"
import { coverage } from "@/lib/correo-argentino/simulator/evidence"
import { CORREO_SIM_DELIVERY_MODE_LABELS, CORREO_SIM_SERVICE_LABELS } from "@/lib/correo-argentino/simulator/types"
import { adminJson, errorMessage, formatDate, SIM_API } from "./correo-sim-client"
import { CoverageTable } from "./coverage-table"
import { usePendingChanges } from "./pending-changes"
import { IssueList, KeyValue } from "./sim-ui"
import type { SimTab } from "./admin-correo-simulator"

export interface AutoTariffProps {
  overview: OverviewResponse
  /** Deja elegida la tarifa en todo el módulo. */
  onReady: (tariffId: string) => Promise<void>
  onChanged: () => Promise<void>
  onNavigate: (tab: SimTab) => void
}

/** Genera el tarifario experimental completo. No pide nada: muestra lo que va a crear y espera la confirmación. */
export function AutoTariff({ overview, onReady, onChanged, onNavigate }: AutoTariffProps) {
  const { guard } = usePendingChanges()
  const [open, setOpen] = useState(false)
  const [preview, setPreview] = useState<AutoTariffPreview | null>(null)
  const [done, setDone] = useState<AutoTariffResponse | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const scope = preview?.document.rates[0]
  const table = useMemo(() => (preview && scope ? coverage(preview.document, scope) : null), [preview, scope])

  const run = async (action: () => Promise<void>, fallback: string) => {
    if (busy) return
    setBusy(true)
    setError("")
    try { await action() } catch (cause) { setError(errorMessage(cause, fallback)) } finally { setBusy(false) }
  }
  const load = () => run(async () => setPreview(await adminJson<AutoTariffPreview>(`${SIM_API}/auto-tariff`)), "No se pudo preparar el tarifario.")
  const start = () => guard(() => { setOpen(true); setPreview(null); setDone(null); void load() })
  const generate = (newVersion: boolean) => run(async () => {
    const result = await adminJson<AutoTariffResponse>(`${SIM_API}/auto-tariff`, { method: "POST", body: JSON.stringify({ newVersion }) })
    await onReady(result.tariff.id)
    setDone(result)
  }, "No se pudo generar el tarifario.")
  const enable = () => run(async () => {
    await adminJson(`${SIM_API}/settings`, { method: "PUT", body: JSON.stringify({ mode: "simulation", activeTariffVersionId: overview.settings.activeTariffVersionId, expectedRowVersion: overview.settings.rowVersion }) })
    await onChanged()
  }, "No se pudo activar el simulador.")
  const go = (tab: SimTab) => { setOpen(false); onNavigate(tab) }
  const enabled = overview.settings.mode === "simulation"
  const existing = preview?.existing ?? null
  const pending = existing?.missingValidations ?? 0

  return (
    <>
      <AdminButton variant="primary" icon={<WandSparkles className="size-4" />} onClick={start}>Generar tarifario automático</AdminButton>
      <AdminModal
        open={open}
        extraWide
        title={done ? (done.created ? "Tarifario generado" : done.validationsAdded ? "Validaciones agregadas" : "Ese tarifario ya estaba generado") : "Generar tarifario automático"}
        description={done ? `${done.tariff.name} · versión ${done.tariff.versionNumber}` : "Se arma con las cotizaciones leídas en MiCorreo. Es experimental y sólo lo ve la administración."}
        onClose={() => setOpen(false)}
        footer={
          <div className="flex flex-wrap justify-end gap-2">
            {done ? <>
              <AdminButton onClick={() => go("tarifas")}>Ver tarifario</AdminButton>
              {enabled ? <AdminButton variant="primary" onClick={() => go("automatico")}>Probar con productos</AdminButton>
                : <AdminButton variant="primary" disabled={busy} onClick={() => void enable()}>{busy ? "Activando…" : "Activar el simulador"}</AdminButton>}
            </> : <>
              <AdminButton onClick={() => setOpen(false)}>Cancelar</AdminButton>
              {!preview ? (error ? <AdminButton variant="primary" disabled={busy} onClick={() => void load()}>Reintentar</AdminButton> : null)
                : existing && !existing.unchanged ? <>
                  <AdminButton disabled={busy} onClick={() => void generate(false)}>{pending ? "Agregar validaciones" : `Usar la versión ${existing.versionNumber}`}</AdminButton>
                  <AdminButton variant="primary" disabled={busy} onClick={() => void generate(true)}>{busy ? "Creando…" : "Crear versión nueva"}</AdminButton>
                </> : <AdminButton variant="primary" disabled={busy} onClick={() => void generate(false)}>{busy ? "Generando…" : existing ? (pending ? "Agregar validaciones" : "Usar el existente") : "Generar borrador"}</AdminButton>}
            </>}
          </div>
        }
      >
        {error ? <p role="alert" className="mb-3 text-sm font-bold text-red-200">{error}</p> : null}
        {done ? (
          <div className="space-y-3 text-sm text-white/80" role="status">
            <p>{done.created ? "Quedó como borrador, con zonas, escalones, importes y parámetros cargados. Podés editarlo como cualquier tarifa." : done.validationsAdded ? `Se agregaron ${done.validationsAdded} cotizaciones independientes. Las zonas, los importes y los parámetros no cambiaron.` : "No se creó otro: ya existía uno con el mismo contenido o elegiste seguir con el que tenías."}</p>
            {enabled ? null : <AdminInfoBlock tone="info">El simulador está desactivado. Activarlo sólo habilita las pruebas de administración: la tienda no cambia.</AdminInfoBlock>}
          </div>
        ) : !preview ? (error ? null : <AdminSkeleton rows={5} />) : (
          <div className="space-y-4" data-auto-tariff-preview>
            {existing ? (
              <AdminInfoBlock tone={existing.unchanged ? "info" : "warning"}>
                {existing.unchanged ? `Ya existe como versión ${existing.versionNumber}, con el mismo contenido: no se crea un duplicado.`
                  : `La versión ${existing.versionNumber} fue modificada. Una versión nueva vuelve a los valores de abajo y deja la anterior como está.`}
                {pending ? ` Le faltan ${pending} validaciones independientes: se agregan sin cambiar zonas ni importes${existing.status === "draft" ? "" : ", en un borrador nuevo, porque esa versión no se edita"}.` : ""}
              </AdminInfoBlock>
            ) : null}
            <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
              <KeyValue label="Origen" value={preview.document.origin.label} help={`CP ${preview.document.origin.postalCode}, Santa Fe`} />
              <KeyValue label="Servicio" value={scope ? CORREO_SIM_SERVICE_LABELS[scope.service] : "—"} help={scope ? CORREO_SIM_DELIVERY_MODE_LABELS[scope.deliveryMode] : undefined} />
              <KeyValue label="Fecha de referencia" value={formatDate(preview.metadata.validFrom)} help={preview.metadata.source ?? undefined} />
              <KeyValue label="Comprobación" value={`${preview.reproduction.exact} de ${preview.reproduction.total}`} help="Cotizaciones de origen que las reglas reproducen" />
            </div>
            {table ? <>
              <CoverageTable coverage={table} />
              <p className="text-sm text-white/70">{table.counts.observed} importes observados{table.counts.inferred > 0 ? ` y ${table.counts.inferred} inferidos por parecido con otro destino de la misma zona` : ""}. Además, {preview.validation.exact} de {preview.validation.total} cotizaciones independientes, hechas después de armarlo, coincidieron con lo que predecía. Las zonas son provisionales: sólo cubren estos códigos postales.</p>
            </> : null}
            <details>
              <summary className="cursor-pointer text-sm font-bold text-white/80 hover:text-sky-300">Parámetros de cálculo</summary>
              <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-white/75">
                <li>Peso facturable: el mayor entre el real y el volumétrico.</li>
                <li>Volumétrico: largo × ancho × alto ÷ {preview.document.packaging.volumetricDivisor}. El divisor surge de las pruebas y no tiene confirmación oficial.</li>
                <li>Sin recargos, seguro ni comisiones. Más de 10 kg o varios bultos no se cotizan.</li>
              </ul>
              {preview.issues.length > 0 ? <div className="mt-3"><IssueList issues={preview.issues} /></div> : null}
            </details>
          </div>
        )}
      </AdminModal>
    </>
  )
}
