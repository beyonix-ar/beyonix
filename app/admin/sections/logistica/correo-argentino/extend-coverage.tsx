"use client"

import { useRef, useState } from "react"
import { Map as MapIcon } from "lucide-react"

import { AdminButton, AdminInfoBlock, AdminModal, AdminSkeleton } from "@/app/admin/components/admin-controls"
import type { ActivateCoverageResponse, CoveragePreview, ExtendCoverageResponse } from "@/lib/correo-argentino/simulator/api-types"
import { coverageSummary, DOCUMENTED_MATRIX, evidenceCount, provinceCoverage, provinceName } from "@/lib/correo-argentino/simulator/national-coverage"
import { hasBlockingIssues } from "@/lib/correo-argentino/simulator/validation"
import { adminJson, errorMessage, RequestError, SIM_API } from "./correo-sim-client"
import { sendConfirmingExclusions } from "./exclusion-confirm"
import { usePendingChanges } from "./pending-changes"
import type { Navigate } from "./places"
import { IssueList, KeyValue } from "./sim-ui"

interface Props { tariffId: string; onReady: (tariffId: string) => Promise<boolean>; onChanged: () => Promise<void>; onNavigate: Navigate }

/** Amplía la tarifa elegida a todo el país. Muestra lo que cambia y lo que no; recién escribe al confirmar. */
export function ExtendCoverage({ tariffId, onReady, onChanged, onNavigate }: Props) {
  const { guard } = usePendingChanges()
  const [open, setOpen] = useState(false)
  const [preview, setPreview] = useState<CoveragePreview | null>(null)
  const [done, setDone] = useState<{ id: string; name: string; versionNumber: number; created: boolean; active: boolean } | null>(null)
  const [busy, setBusy] = useState<"" | "load" | "draft" | "activate">("")
  // Síncrono: dos clics seguidos no mandan dos pedidos.
  const running = useRef(false)
  const [error, setError] = useState("")

  const read = () => adminJson<CoveragePreview>(`${SIM_API}/coverage?tariffId=${tariffId}`)
  const run = async (kind: "load" | "draft" | "activate", action: () => Promise<void>, fallback: string) => {
    if (running.current) return
    running.current = true
    setBusy(kind)
    setError("")
    try { await action() } catch (cause) { setError(errorMessage(cause, fallback)) } finally { running.current = false; setBusy("") }
  }
  const load = () => run("load", async () => setPreview(await read()), "No se pudo preparar la ampliación.")
  const start = () => guard(() => { setOpen(true); setPreview(null); setDone(null); void load() })
  const save = () => run("draft", async () => {
    if (!preview) return
    const { tariff, created } = await adminJson<ExtendCoverageResponse>(`${SIM_API}/coverage`, { method: "POST", body: JSON.stringify({ tariffId: preview.source.id, expectedRowVersion: preview.source.rowVersion }) })
    setDone({ id: tariff.id, name: tariff.name, versionNumber: tariff.versionNumber, created, active: false })
  }, "No se pudo guardar el borrador.")
  const activate = () => run("activate", async () => {
    if (!preview) return
    let result: ActivateCoverageResponse
    try {
      result = await sendConfirmingExclusions<ActivateCoverageResponse>(`${SIM_API}/coverage/activate`, "POST", {
        tariffId: preview.source.id, expectedRowVersion: preview.source.rowVersion, expectedSettingsRowVersion: preview.settingsRowVersion, seenDraftRowVersion: preview.existing?.rowVersion ?? null,
      })
    } catch (cause) {
      // Pudo confirmarse aunque la respuesta se haya perdido: decide lo que hay ahora.
      const [, current] = await Promise.allSettled([onChanged(), read()])
      if (current.status === "fulfilled") {
        setPreview(current.value)
        if (current.value.alreadyActive) return
        throw cause
      }
      if (cause instanceof RequestError && cause.status < 500) throw cause
      throw new Error("No pudimos confirmar si la cobertura quedó activa. Cerrá y volvé a abrir esta ventana para ver el estado: repetir no crea duplicados.")
    }
    setDone({ id: result.tariff.id, name: result.tariff.name, versionNumber: result.tariff.versionNumber, created: result.created, active: true })
  }, "No se pudo activar. El simulador sigue como estaba.")

  // Elegir la versión nueva recarga la pantalla que contiene esta ventana: recién al cerrarla.
  const close = async (simulate = false) => {
    setOpen(false)
    if (!done) return
    await onReady(done.id)
    if (simulate) onNavigate("simulador")
  }

  const blocked = !preview || preview.blocked !== null || hasBlockingIssues(preview.issues)
  const saved = preview?.existing ?? null
  return (
    <>
      <AdminButton variant="primary" icon={<MapIcon className="size-4" />} onClick={start}>Ampliar cobertura nacional</AdminButton>
      <AdminModal open={open} extraWide onClose={() => void close()}
        title={done ? (done.active ? "Cobertura nacional activa en el simulador" : "Borrador con cobertura nacional") : "Ampliar cobertura nacional"}
        description={done ? `${done.name} · versión ${done.versionNumber}` : "Crea una versión nueva. La tarifa actual no se modifica y la tienda no cambia."}
        footer={<div className="flex flex-wrap justify-end gap-2">
          {done ? <>
            <AdminButton onClick={() => void close()}>Ver zonas</AdminButton>
            {done.active ? <AdminButton variant="primary" onClick={() => void close(true)}>Simular un envío</AdminButton> : null}
          </> : <>
            <AdminButton variant="ghost" onClick={() => setOpen(false)}>Cancelar</AdminButton>
            {!preview ? (error ? <AdminButton variant="primary" disabled={busy !== ""} onClick={() => void load()}>Reintentar</AdminButton> : null) : <>
              <AdminButton disabled={busy !== "" || blocked} onClick={() => void save()}>{busy === "draft" ? "Guardando…" : saved ? `Abrir la versión ${saved.versionNumber}` : "Guardar como borrador"}</AdminButton>
              {preview.alreadyActive ? null : <AdminButton variant="primary" disabled={busy !== "" || blocked} aria-busy={busy === "activate"} onClick={() => void activate()}>{busy === "activate" ? "Activando…" : "Publicar y activar en simulador"}</AdminButton>}
            </>}
          </>}
        </div>}>
        {error ? <p role="alert" className="mb-3 text-sm font-bold text-red-200">{error}</p> : null}
        {done ? <p role="status" className="text-sm text-white/80">{done.active ? "Quedó publicada y vigente sólo para administración. Correo Argentino sigue sin venderse en la tienda." : done.created ? "Podés cambiar zonas y excepciones antes de publicarla." : "Ya existía una versión creada desde esta tarifa: se abrió esa, con lo que tenga editado."}</p>
          : !preview ? (error ? null : <AdminSkeleton rows={5} />) : <Preview preview={preview} />}
      </AdminModal>
    </>
  )
}

function Preview({ preview }: { preview: CoveragePreview }) {
  const { document, source, active, existing } = preview
  if (preview.blocked) return <AdminInfoBlock tone="warning">{preview.blocked}</AdminInfoBlock>
  const provinces = provinceCoverage(document)
  const summary = coverageSummary(document)
  const quoted = provinces.flatMap((item) => item.quoted)
  const excluded = provinces.filter((item) => item.status === "excluded")
  return (
    <div className="space-y-4" data-coverage-preview>
      <AdminInfoBlock tone={active && !preview.alreadyActive ? "warning" : "info"}>
        {preview.alreadyActive ? "Esta cobertura ya es la vigente en el simulador."
          : <>Parte de <strong>“{source.name}”, versión {source.versionNumber}</strong>. Si la activás, se publica y pasa a ser la vigente del simulador{active ? <> en lugar de <strong>la versión {active.versionNumber}{active.name === source.name ? "" : ` de “${active.name}”`}</strong></> : null}.</>}
      </AdminInfoBlock>
      {existing ? <AdminInfoBlock tone={existing.edited ? "warning" : "info"}>Ya hay una versión {existing.versionNumber} creada desde esta tarifa{existing.edited ? ", modificada después. Se usa como está: abajo ves su contenido actual." : ": no se crea otra."}</AdminInfoBlock> : null}
      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        <KeyValue label="Origen" value={document.origin.label} help={`CP ${document.origin.postalCode}, ${provinceName(document.origin.provinceCode)}`} />
        <KeyValue label="Provincias" value={`${summary.provinces} de 24`} help={`${preview.added.length} nuevas${preview.kept.length > 0 ? ` · ${preview.kept.length} ya configuradas` : ""}`} />
        <KeyValue label="Verificados" value={`${summary.verifiedDestinations} destinos`} help="Con cotización real de MiCorreo" />
        <KeyValue label="Sin cambios" value={`${document.rates.length} importes`} help={`${evidenceCount(document)} cotizaciones y ${summary.exceptions} excepciones`} />
      </div>
      <div className="relative overflow-x-auto rounded-xl border border-white/8">
        <table className="w-full min-w-[520px] border-collapse text-left text-sm" data-coverage-distribution>
          <thead><tr className="bg-white/[0.04] text-xs font-bold text-white/70"><th scope="col" className="px-3 py-2">Zona</th><th scope="col" className="px-3 py-2">Por regla provincial</th><th scope="col" className="px-3 py-2">Verificados</th></tr></thead>
          <tbody>{document.zones.map((zone) => {
            const assigned = provinces.filter((item) => item.zone?.code === zone.code)
            const same = document.coverage?.sameOriginZoneCode === zone.code
            const checked = quoted.filter((item) => item.matches && document.geoRules.some((rule) => rule.zoneCode === zone.code && rule.postalCode === item.postalCode && (rule.provinceCode === null || rule.provinceCode === item.provinceCode)))
            return <tr key={zone.code} className="border-t border-white/8 align-top text-white/85">
              <td className="whitespace-nowrap px-3 py-2 font-bold text-white">{zone.name}</td>
              <td className="px-3 py-2">{[...(same ? [`Mismo código postal que el origen (${document.origin.postalCode})`] : []), ...assigned.map((item) => item.name)].join(", ") || "—"}</td>
              <td className="px-3 py-2">{checked.map((item) => item.locality ?? `CP ${item.postalCode}`).join(", ") || "—"}</td>
            </tr>
          })}</tbody>
        </table>
      </div>
      {preview.kept.length > 0 ? <p className="text-sm text-white/75">Conservan la regla que ya tenían: {preview.kept.map(provinceName).join(", ")}.</p> : null}
      {excluded.length > 0 ? <p className="text-sm text-white/75">Excluidas: {excluded.map((item) => item.name).join(", ")}.</p> : null}
      <p className="text-sm text-white/75">Fuente: <a href={DOCUMENTED_MATRIX.url} target="_blank" rel="noreferrer" className="font-bold text-beyonix-cyan hover:underline">{DOCUMENTED_MATRIX.title}</a>, de Correo Argentino, enero de 2024. Es una referencia provisional: indica la zona, no si Correo entrega en cada localidad. {DOCUMENTED_MATRIX.note}</p>
      {preview.issues.length > 0 ? <IssueList issues={preview.issues} /> : null}
    </div>
  )
}
