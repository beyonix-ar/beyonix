"use client"

import { useMemo, useRef, useState } from "react"
import { WandSparkles } from "lucide-react"

import { AdminButton, AdminInfoBlock, AdminModal, AdminSkeleton } from "@/app/admin/components/admin-controls"
import type { ActivateAutoTariffResponse, AutoTariffPreview, AutoTariffResponse, OverviewResponse } from "@/lib/correo-argentino/simulator/api-types"
import { coverage } from "@/lib/correo-argentino/simulator/evidence"
import { hasBlockingIssues } from "@/lib/correo-argentino/simulator/validation"
import { CORREO_SIM_DELIVERY_MODE_LABELS, CORREO_SIM_SERVICE_LABELS } from "@/lib/correo-argentino/simulator/types"
import { adminJson, errorMessage, formatDate, RequestError, SIM_API } from "./correo-sim-client"
import { CoverageTable } from "./coverage-table"
import { sendConfirmingExclusions } from "./exclusion-confirm"
import { usePendingChanges } from "./pending-changes"
import { IssueList, KeyValue } from "./sim-ui"
import type { Navigate, SimPlace } from "./places"

export interface AutoTariffProps {
  overview: OverviewResponse
  /** Deja elegida la tarifa en todo el módulo. false: no se pudieron releer los datos. */
  onReady: (tariffId: string) => Promise<boolean>
  onChanged: () => Promise<void>
  onNavigate: Navigate
}

/** Genera el tarifario experimental completo. No pide nada: muestra lo que va a crear y espera la confirmación. */
export function AutoTariff({ onReady, onChanged, onNavigate }: AutoTariffProps) {
  const { guard } = usePendingChanges()
  const [open, setOpen] = useState(false)
  const [preview, setPreview] = useState<AutoTariffPreview | null>(null)
  const [done, setDone] = useState<AutoTariffResponse | null>(null)
  const [activated, setActivated] = useState<ActivateAutoTariffResponse | null>(null)
  /** Tarifario ya activo cuyos datos en pantalla todavía no se pudieron releer. */
  const [stale, setStale] = useState("")
  const [busy, setBusy] = useState<"" | "load" | "draft" | "activate">("")
  // Síncrono: dos clics seguidos no mandan dos pedidos.
  const running = useRef(false)
  const [error, setError] = useState("")
  const scope = preview?.document.rates[0]
  const table = useMemo(() => (preview && scope ? coverage(preview.document, scope) : null), [preview, scope])

  const run = async (kind: "load" | "draft" | "activate", action: () => Promise<void>, fallback: string) => {
    if (running.current) return
    running.current = true
    setBusy(kind)
    setError("")
    try { await action() } catch (cause) { setError(errorMessage(cause, fallback)) } finally { running.current = false; setBusy("") }
  }
  const load = () => run("load", async () => setPreview(await adminJson<AutoTariffPreview>(`${SIM_API}/auto-tariff`)), "No se pudo preparar el tarifario.")
  const start = () => guard(() => { setOpen(true); setPreview(null); setDone(null); setActivated(null); setStale(""); void load() })
  const reload = async (id: string) => setStale(await onReady(id) ? "" : id)
  const activate = () => run("activate", async () => {
    if (!preview) return
    let result: ActivateAutoTariffResponse
    try {
      result = await sendConfirmingExclusions<ActivateAutoTariffResponse>(`${SIM_API}/auto-tariff/activate`, "POST", { expectedSettingsRowVersion: preview.settingsRowVersion })
    } catch (cause) {
      // El borrador pudo quedar creado, la configuración pudo cambiar o la
      // respuesta pudo perderse con todo ya confirmado: decide lo que hay ahora.
      const [, current] = await Promise.allSettled([onChanged(), adminJson<AutoTariffPreview>(`${SIM_API}/auto-tariff`)])
      if (current.status === "fulfilled") {
        setPreview(current.value)
        if (current.value.alreadyActive) return
        throw cause
      }
      if (cause instanceof RequestError && cause.status < 500) throw cause
      throw new Error("No pudimos confirmar si el tarifario quedó activo. Cerrá y volvé a abrir esta ventana para ver el estado: repetir no crea duplicados.")
    }
    // Ya está activo: lo que falle al releer la pantalla es otra cosa.
    setActivated(result)
    setDone(result)
    await reload(result.tariff.id)
  }, "No se pudo activar. El simulador sigue como estaba.")
  const generate = (newVersion: boolean) => run("draft", async () => {
    const result = await adminJson<AutoTariffResponse>(`${SIM_API}/auto-tariff`, { method: "POST", body: JSON.stringify({ newVersion }) })
    await onReady(result.tariff.id)
    setDone(result)
  }, "No se pudo generar el tarifario.")
  const go = (place: SimPlace) => { setOpen(false); onNavigate(place) }
  const existing = preview?.existing ?? null
  const pending = existing?.missingValidations ?? 0

  return (
    <>
      <AdminButton variant="primary" icon={<WandSparkles className="size-4" />} onClick={start}>Generar tarifario</AdminButton>
      <AdminModal
        open={open}
        extraWide
        title={activated ? "Tarifario activo en el simulador" : done ? (done.created ? "Tarifario generado" : done.validationsAdded ? "Validaciones agregadas" : "Ese tarifario ya estaba generado") : "Generar tarifario"}
        description={done ? `${done.tariff.name} · versión ${done.tariff.versionNumber}` : "Se arma con las cotizaciones leídas en MiCorreo. Es experimental y sólo lo ve la administración."}
        onClose={() => setOpen(false)}
        footer={
          <div className="flex flex-wrap justify-end gap-2">
            {done ? <>
              {stale ? <AdminButton disabled={busy !== ""} onClick={() => void run("load", () => reload(stale), "No se pudieron recargar los detalles.")}>{busy === "load" ? "Recargando…" : "Recargar detalles"}</AdminButton> : null}
              <AdminButton onClick={() => go("tarifas")}>Ver tarifario</AdminButton>
              {activated ? <AdminButton variant="primary" onClick={() => go("simulador")}>Simular un envío</AdminButton> : null}
            </> : <>
              <AdminButton variant="ghost" onClick={() => setOpen(false)}>Cancelar</AdminButton>
              {!preview ? (error ? <AdminButton variant="primary" disabled={busy !== ""} onClick={() => void load()}>Reintentar</AdminButton> : null) : <>
                <AdminButton disabled={busy !== ""} onClick={() => void generate(Boolean(existing && !existing.unchanged))}>{busy === "draft" ? "Generando…" : existing?.unchanged ? (pending ? "Agregar validaciones" : "Usar el existente") : existing ? "Crear versión en borrador" : "Sólo generar borrador"}</AdminButton>
                {preview.alreadyActive ? null : <AdminButton variant="primary" disabled={busy !== "" || hasBlockingIssues(preview.issues)} aria-busy={busy === "activate"} onClick={() => void activate()}>{busy === "activate" ? "Activando…" : "Generar y activar en simulador"}</AdminButton>}
              </>}
            </>}
          </div>
        }
      >
        {error ? <p role="alert" className="mb-3 text-sm font-bold text-red-200">{error}</p> : null}
        {done ? (
          <div className="space-y-3 text-sm text-white/80" role="status">
            <p>{activated ? `Quedó publicado, vigente y con el simulador activo.${activated.replaced ? ` Reemplazó a “${activated.replaced.name}”, versión ${activated.replaced.versionNumber}, que sigue publicada.` : ""} La tienda no cambió.` : done.created ? "Quedó como borrador, con zonas, escalones, importes y parámetros cargados. Podés editarlo como cualquier tarifa." : done.validationsAdded ? `Se agregaron ${done.validationsAdded} cotizaciones independientes. Las zonas, los importes y los parámetros no cambiaron.` : "No se creó otro: ya existía uno con el mismo contenido o elegiste seguir con el que tenías."}</p>
            {stale ? <p className="text-amber-200">El tarifario ya está activo, pero no pudimos actualizar los datos en pantalla. Recargá los detalles para verlos.</p> : null}
          </div>
        ) : !preview ? (error ? null : <AdminSkeleton rows={5} />) : (
          <div className="space-y-4" data-auto-tariff-preview>
            <AdminInfoBlock tone={preview.active && !preview.alreadyActive ? "warning" : "info"}>
              {preview.alreadyActive ? "Este tarifario ya es el vigente y el simulador está activo."
                : <>Al activar se publica (queda bloqueado para edición), pasa a ser el vigente{preview.active ? <> en lugar de <strong>“{preview.active.name}”, versión {preview.active.versionNumber}</strong></> : null} y se activa el simulador. Es sólo para administración: no modifica los precios de la tienda.</>}
            </AdminInfoBlock>
            {existing ? (
              <AdminInfoBlock tone={existing.unchanged ? "info" : "warning"}>
                {existing.unchanged ? `Ya existe como versión ${existing.versionNumber}, con el mismo contenido: no se crea un duplicado.`
                  : `La versión ${existing.versionNumber} fue modificada. Una versión nueva vuelve a los valores de abajo, conserva los destinos excluidos y deja la anterior como está.`}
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
              <p className="text-sm text-white/70">{table.counts.observed} importes observados{table.counts.inferred > 0 ? ` y ${table.counts.inferred} inferidos por parecido con otro destino de la misma zona` : ""}. Además, {preview.validation.exact} de {preview.validation.total} cotizaciones independientes, hechas después de armarlo, coincidieron con lo que predecía. Las zonas son provisionales: sólo cubren estos códigos postales. Para el resto del país, después usá “Ampliar cobertura nacional” en Cobertura y zonas.</p>
            </> : null}
            {preview.issues.length > 0 ? <IssueList issues={preview.issues} /> : null}
            <details>
              <summary className="cursor-pointer text-sm font-bold text-white/80 hover:text-sky-300">Parámetros de cálculo</summary>
              <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-white/75">
                <li>Peso facturable: el mayor entre el real y el volumétrico.</li>
                <li>Volumétrico: largo × ancho × alto ÷ {preview.document.packaging.volumetricDivisor}. El divisor surge de las pruebas y no tiene confirmación oficial.</li>
                <li>Sin recargos, seguro ni comisiones. Más de 10 kg o varios bultos no se cotizan.</li>
              </ul>
            </details>
          </div>
        )}
      </AdminModal>
    </>
  )
}
