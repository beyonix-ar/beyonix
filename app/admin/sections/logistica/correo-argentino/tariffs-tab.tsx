"use client"

import { useMemo, useState } from "react"
import { Archive, CopyPlus, FilePlus2, GitCompare, History, Send } from "lucide-react"

import { AdminButton, AdminEmptyState, AdminSection, AdminSelect } from "@/app/admin/components/admin-controls"
import { useConfirmDialog } from "@/app/admin/components/confirm-dialog"
import type { TariffDetailResponse, TariffSummary } from "@/lib/correo-argentino/simulator/api-types"
import { diffTariffVersions, type TariffChange } from "@/lib/correo-argentino/simulator/diff"
import { CORREO_ARGENTINO_PROVINCE_CODES } from "@/lib/correo-argentino/provinces"
import { hasBlockingIssues } from "@/lib/correo-argentino/simulator/validation"
import { adminJson, errorMessage, formatDate, newIdempotencyKey, SIM_API } from "./correo-sim-client"
import { AutoTariff, type AutoTariffProps } from "./auto-tariff"
import { RateMatrix } from "./rate-matrix"
import { CommitInput, DraftBar, IssueList, ok, StatusBadge } from "./sim-ui"
import { usePendingChanges } from "./pending-changes"
import type { TariffEditor } from "./use-tariff-editor"

const DATE = /^\d{4}-\d{2}-\d{2}$/
const dateParser = (allowEmpty: boolean) => (text: string) => {
  const value = text.trim()
  if (!value) return allowEmpty ? ok<string | null>(null) : { ok: false as const }
  const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(value)
  const iso = match ? `${match[3]}-${match[2]}-${match[1]}` : value
  return DATE.test(iso) && !Number.isNaN(new Date(`${iso}T00:00:00Z`).getTime()) ? ok<string | null>(iso) : { ok: false as const }
}
const textParser = (max: number) => (text: string) => ok(text.trim() ? text.trim().slice(0, max) : null)

type CreateKind = "new" | "duplicate" | "new_version" | "restore"

export function TariffsTab({ overview, editor, selectedId, onSelect, onChanged, onReady, onNavigate }: AutoTariffProps & {
  editor: TariffEditor
  selectedId: string | null
  onSelect: (id: string | null) => void
}) {
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState("")
  const [newName, setNewName] = useState("")
  const [compareId, setCompareId] = useState("")
  const [changes, setChanges] = useState<TariffChange[] | null>(null)
  const [confirmDialog, ask] = useConfirmDialog()

  const families = useMemo(() => {
    const groups = new Map<string, TariffSummary[]>()
    for (const tariff of overview.tariffs) groups.set(tariff.familyId, [...(groups.get(tariff.familyId) ?? []), tariff])
    return [...groups.values()].map((versions) => versions.sort((a, b) => b.versionNumber - a.versionNumber))
  }, [overview.tariffs])

  const { guard } = usePendingChanges()

  const create = (kind: CreateKind, source: TariffSummary | null) => {
    if (busy) return
    if (kind === "new" && !newName.trim()) { setActionError("Ingresá un nombre para el tarifario."); return }
    guard(() => void createVersion(kind, source))
  }

  const createVersion = async (kind: CreateKind, source: TariffSummary | null) => {
    setBusy(true)
    setActionError("")
    try {
      const metadata = kind === "new"
        ? { name: newName.trim(), validFrom: overview.today, validUntil: null, source: null, verifiedOn: null, notes: null }
        : {
            name: kind === "duplicate" ? `${source!.name} (copia)`.slice(0, 120) : source!.name,
            validFrom: source!.validFrom, validUntil: source!.validUntil,
            // Datos guardados de la versión de origen (no los cambios locales sin guardar).
            source: editor.tariff?.id === source!.id ? editor.tariff.source : null,
            verifiedOn: editor.tariff?.id === source!.id ? editor.tariff.verifiedOn : null,
            notes: kind === "restore" ? `Restaurada desde la versión ${source!.versionNumber}` : null,
          }
      const detail = await adminJson<TariffDetailResponse>(`${SIM_API}/tariffs`, {
        method: "POST",
        body: JSON.stringify({ kind, sourceId: source?.id ?? null, metadata, idempotencyKey: newIdempotencyKey("tariff") }),
      })
      setNewName("")
      await onChanged()
      onSelect(detail.tariff.id)
    } catch (cause) {
      setActionError(errorMessage(cause, "No se pudo crear la versión."))
    } finally {
      setBusy(false)
    }
  }

  const changeStatus = (status: "published" | "archived") => {
    if (!editor.tariff || busy) return
    guard(() => ask(status === "published" ? {
      title: "Publicar tarifario", confirmLabel: "Publicar tarifario", busyLabel: "Publicando…",
      description: "Esta versión quedará bloqueada para edición. Podrás crear nuevas versiones en cualquier momento. Su publicación es exclusivamente administrativa y no modifica los precios de la tienda.",
      action: () => applyStatus(status),
    } : {
      title: "Archivar tarifario", confirmLabel: "Archivar tarifario", busyLabel: "Archivando…", tone: "destructive",
      description: "Se conserva en el historial, pero deja de estar disponible para simular. Podés restaurarla como una versión nueva.",
      action: () => applyStatus(status),
    }))
  }

  const applyStatus = async (status: "published" | "archived") => {
    if (!editor.tariff) return
    setActionError("")
    const detail = await adminJson<TariffDetailResponse>(`${SIM_API}/tariffs/${editor.tariff.id}/status`, {
      method: "POST",
      body: JSON.stringify({ status, expectedRowVersion: editor.tariff.rowVersion }),
    })
    editor.replace(detail)
    await onChanged()
  }

  const compare = async () => {
    if (!compareId || !editor.tariff || !editor.metadata || !editor.document) return
    setActionError("")
    try {
      const other = await adminJson<TariffDetailResponse>(`${SIM_API}/tariffs/${compareId}`)
      const { tariff } = other
      setChanges(diffTariffVersions(
        { metadata: { name: tariff.name, validFrom: tariff.validFrom, validUntil: tariff.validUntil, source: tariff.source, verifiedOn: tariff.verifiedOn, notes: tariff.notes }, document: tariff.document },
        { metadata: editor.metadata, document: editor.document },
      ))
    } catch (cause) {
      setActionError(errorMessage(cause, "No se pudo comparar."))
    }
  }

  const selectedSummary = overview.tariffs.find((tariff) => tariff.id === selectedId) ?? null

  return (
    <div className="grid gap-5 xl:grid-cols-[320px_minmax(0,1fr)]">
      {confirmDialog}
      <div className="space-y-4">
        <AdminSection title="Nuevo tarifario" compact>
          <AutoTariff overview={overview} onReady={onReady} onChanged={onChanged} onNavigate={onNavigate} />
          <details className="mt-3">
          <summary className="mb-3 cursor-pointer text-sm font-bold text-white/75 hover:text-sky-300">Cargar uno a mano</summary>
          <label className="block"><span className="mb-1 block text-10px font-black uppercase tracking-wider text-white/55">Nombre</span>
            <input value={newName} maxLength={120} onChange={(event) => setNewName(event.target.value)} placeholder="Ej.: PAQ.AR desde Rosario 17" className="admin-control-input admin-ds-control h-9 w-full px-3 text-sm" />
          </label>
          <AdminButton className="mt-3 w-full" size="sm" icon={<FilePlus2 className="size-4" />} disabled={busy} onClick={() => void create("new", null)}>Crear borrador vacío</AdminButton>
          <p className="mt-2 text-xs text-white/45">Se crea sin importes ni divisor: cargalos con datos verificados en MiCorreo.</p>
          </details>
        </AdminSection>

        <AdminSection title="Versiones" compact>
          {families.length === 0 ? <p className="text-sm text-white/55">Sin tarifas todavía.</p> : (
            <ul className="space-y-3">
              {families.map((versions) => (
                <li key={versions[0].familyId} className="rounded-xl border border-white/8 p-2">
                  <p className="px-1 pb-1 text-xs font-black text-white/70">{versions[0].name}</p>
                  <ul className="space-y-1">
                    {versions.map((version) => (
                      <li key={version.id}>
                        <button type="button" aria-current={version.id === selectedId || undefined} onClick={() => onSelect(version.id)}
                          className={`flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-sm transition-colors ${version.id === selectedId ? "bg-sky-400/14 text-white" : "text-white/75 hover:bg-white/8 hover:text-white"}`}>
                          <span className="font-bold">v{version.versionNumber}{version.id === overview.settings.activeTariffVersionId ? <span className="ml-1 text-xs text-emerald-200">· vigente</span> : null}</span>
                          <StatusBadge status={version.status} />
                        </button>
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
          )}
        </AdminSection>
      </div>

      <div className="min-w-0 space-y-4">
        {actionError ? <p role="alert" className="text-sm font-bold text-red-200">{actionError}</p> : null}
        {!selectedId ? (
          <AdminEmptyState icon={<FilePlus2 className="size-6" />} title="Elegí o creá una tarifa" description="Las versiones publicadas son inmutables; los cambios se hacen en borradores." />
        ) : editor.loading || !editor.tariff || !editor.metadata || !editor.document ? (
          editor.error ? <p role="alert" className="text-sm text-red-200">{editor.error}</p> : <p role="status" className="text-sm text-white/60">Cargando tarifa…</p>
        ) : (
          <>
            <DraftBar editor={editor} />
            <AdminSection
              title={`${editor.tariff.name} · v${editor.tariff.versionNumber}`}
              compact
            >
              <div className="mb-4 flex flex-wrap gap-2">
                <AdminButton size="sm" icon={<CopyPlus className="size-3.5" />} disabled={busy || !selectedSummary} onClick={() => void create("new_version", selectedSummary)}>Nueva versión</AdminButton>
                <AdminButton size="sm" icon={<CopyPlus className="size-3.5" />} disabled={busy || !selectedSummary} onClick={() => void create("duplicate", selectedSummary)}>Duplicar tarifario</AdminButton>
                {editor.tariff.status !== "draft" ? <AdminButton size="sm" icon={<History className="size-3.5" />} disabled={busy || !selectedSummary} onClick={() => void create("restore", selectedSummary)}>Restaurar como nueva versión</AdminButton> : null}
                {editor.tariff.status === "draft" ? <AdminButton size="sm" variant="primary" icon={<Send className="size-3.5" />} disabled={busy || hasBlockingIssues(editor.issues)} onClick={() => void changeStatus("published")}>Publicar</AdminButton> : null}
                {editor.tariff.status !== "archived" ? <AdminButton size="sm" variant="ghost" icon={<Archive className="size-3.5" />} disabled={busy} onClick={() => void changeStatus("archived")}>Archivar</AdminButton> : null}
              </div>
              <RateMatrix editor={editor} />
            </AdminSection>

            <AdminSection title="Validación" compact>
              <IssueList issues={editor.issues} />
            </AdminSection>

            <details className="rounded-2xl border border-white/10 bg-white/3 p-4" data-tariff-details>
              <summary className="text-sm font-black text-white hover:text-beyonix-cyan">Datos de la versión y origen</summary>
              <div className="mt-4">
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                <CommitInput key={`name-${editor.metadata.name}`} label="Nombre" initial={editor.metadata.name} inputMode="text" disabled={editor.readOnly} parse={(text) => (text.trim() ? ok(text.trim().slice(0, 120)) : { ok: false as const })} invalidMessage="El nombre es obligatorio" onCommit={(name) => editor.setMetadata({ name })} />
                <CommitInput key={`from-${editor.metadata.validFrom}`} label="Vigente desde" initial={formatDate(editor.metadata.validFrom)} inputMode="text" placeholder="dd/mm/aaaa" disabled={editor.readOnly} parse={dateParser(false)} invalidMessage="Fecha inválida (dd/mm/aaaa)" onCommit={(value) => value && editor.setMetadata({ validFrom: value })} />
                <CommitInput key={`until-${editor.metadata.validUntil}`} label="Vence (opcional)" initial={editor.metadata.validUntil ? formatDate(editor.metadata.validUntil) : ""} inputMode="text" placeholder="dd/mm/aaaa" disabled={editor.readOnly} parse={dateParser(true)} invalidMessage="Fecha inválida (dd/mm/aaaa)" onCommit={(validUntil) => editor.setMetadata({ validUntil })} />
                <CommitInput key={`source-${editor.metadata.source}`} label="Fuente de la información" initial={editor.metadata.source ?? ""} inputMode="text" placeholder="Ej.: Cotizador MiCorreo" disabled={editor.readOnly} parse={textParser(200)} onCommit={(source) => editor.setMetadata({ source })} />
                <CommitInput key={`verified-${editor.metadata.verifiedOn}`} label="Fecha de verificación" initial={editor.metadata.verifiedOn ? formatDate(editor.metadata.verifiedOn) : ""} inputMode="text" placeholder="dd/mm/aaaa" disabled={editor.readOnly} parse={dateParser(true)} invalidMessage="Fecha inválida (dd/mm/aaaa)" onCommit={(verifiedOn) => editor.setMetadata({ verifiedOn })} />
                <CommitInput key={`notes-${editor.metadata.notes}`} label="Observaciones" initial={editor.metadata.notes ?? ""} inputMode="text" disabled={editor.readOnly} parse={textParser(1000)} onCommit={(notes) => editor.setMetadata({ notes })} />
              </div>
              {editor.metadata.validUntil && editor.metadata.validUntil < editor.metadata.validFrom ? <p role="alert" className="mt-2 text-sm text-red-200">El vencimiento no puede ser anterior a la vigencia.</p> : null}

              <h3 className="mb-2 mt-5 text-sm font-bold text-white/75">Origen</h3>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <CommitInput key={`oc-${editor.document.origin.code}`} label="Código" initial={editor.document.origin.code} inputMode="text" disabled={editor.readOnly} parse={(text) => (/^[A-Za-z0-9_.-]{1,40}$/.test(text.trim()) ? ok(text.trim()) : { ok: false as const })} invalidMessage="Letras, números, guion o punto (máx. 40)" onCommit={(code) => editor.updateDocument((doc) => ({ ...doc, origin: { ...doc.origin, code } }))} />
                <CommitInput key={`ol-${editor.document.origin.label}`} label="Descripción" initial={editor.document.origin.label} inputMode="text" placeholder="Ej.: Sucursal Rosario 17" disabled={editor.readOnly} parse={(text) => (text.trim() ? ok(text.trim().slice(0, 120)) : { ok: false as const })} invalidMessage="Obligatorio" onCommit={(label) => editor.updateDocument((doc) => ({ ...doc, origin: { ...doc.origin, label } }))} />
                <CommitInput key={`op-${editor.document.origin.postalCode}`} label="Código postal" initial={editor.document.origin.postalCode ?? ""} inputMode="numeric" disabled={editor.readOnly} parse={(text) => (!text.trim() ? ok<string | null>(null) : /^\d{4}$/.test(text.trim()) ? ok<string | null>(text.trim()) : { ok: false as const })} invalidMessage="4 dígitos" onCommit={(postalCode) => editor.updateDocument((doc) => ({ ...doc, origin: { ...doc.origin, postalCode } }))} />
                <div><span className="mb-1 block text-10px font-black uppercase tracking-wider text-white/55">Provincia</span>
                  <AdminSelect title="Provincia de origen" value={editor.document.origin.provinceCode ?? ""} disabled={editor.readOnly} onChange={(value) => editor.updateDocument((doc) => ({ ...doc, origin: { ...doc.origin, provinceCode: value || null } }))}>
                    <option value="">Sin indicar</option>
                    {Object.entries(CORREO_ARGENTINO_PROVINCE_CODES).map(([code, name]) => <option key={code} value={code}>{name}</option>)}
                  </AdminSelect>
                </div>
              </div>
              </div>
            </details>

            <details className="rounded-2xl border border-white/10 bg-white/3 p-4" data-tariff-compare>
              <summary className="mb-3 text-sm font-black text-white hover:text-beyonix-cyan">Comparar versiones</summary>
              <div className="flex flex-wrap items-end gap-2">
                <div className="w-full sm:w-72">
                  <AdminSelect title="Comparar contra" value={compareId} onChange={(value) => { setCompareId(value); setChanges(null) }}>
                    <option value="">Elegí otra versión…</option>
                    {overview.tariffs.filter((tariff) => tariff.id !== selectedId).map((tariff) => <option key={tariff.id} value={tariff.id}>{tariff.name} · v{tariff.versionNumber}</option>)}
                  </AdminSelect>
                </div>
                <AdminButton size="sm" icon={<GitCompare className="size-3.5" />} disabled={!compareId} onClick={() => void compare()}>Ver diferencias</AdminButton>
              </div>
              {changes ? (changes.length === 0 ? <p className="mt-3 text-sm text-white/60">Sin diferencias.</p> : (
                <div className="mt-3 max-h-96 overflow-auto rounded-xl border border-white/8">
                  <table className="w-full border-collapse text-left text-xs">
                    <thead><tr className="text-10px font-black uppercase tracking-wider text-white/55"><th scope="col" className="px-2 py-1.5">Sección</th><th scope="col" className="px-2 py-1.5">Cambio</th><th scope="col" className="px-2 py-1.5">Elemento</th><th scope="col" className="px-2 py-1.5">Versión comparada</th><th scope="col" className="px-2 py-1.5">Versión seleccionada</th></tr></thead>
                    <tbody>{changes.map((change, index) => (
                      <tr key={`${change.section}-${change.key}-${index}`} className="border-t border-white/8 align-top text-white/80">
                        <td className="px-2 py-1.5">{change.section}</td>
                        <td className="px-2 py-1.5">{change.kind === "added" ? "Agregado" : change.kind === "removed" ? "Eliminado" : "Modificado"}</td>
                        <td className="px-2 py-1.5 font-mono">{change.key}</td>
                        <td className="max-w-xs break-all px-2 py-1.5 font-mono text-white/60">{JSON.stringify(change.before)}</td>
                        <td className="max-w-xs break-all px-2 py-1.5 font-mono">{JSON.stringify(change.after)}</td>
                      </tr>
                    ))}</tbody>
                  </table>
                </div>
              )) : null}
            </details>
          </>
        )}
      </div>
    </div>
  )
}
