"use client"

import { useMemo, useState } from "react"
import { Copy, Plus, RotateCcw, Trash2 } from "lucide-react"

import { AdminBadge, AdminButton, AdminInfoBlock, AdminSearchInput, AdminSection, AdminSelect, AdminSkeleton } from "@/app/admin/components/admin-controls"
import { useConfirmDialog } from "@/app/admin/components/confirm-dialog"
import { AdminTerritorialFields } from "@/app/admin/components/territorial-fields"
import { useTerritorialSelector } from "@/hooks/use-territorial-selector"
import { toCorreoArgentinoProvinceCode } from "@/lib/correo-argentino/provinces"
import type { CoverageHistoryEntry, CoverageHistoryResponse, TariffDetailResponse } from "@/lib/correo-argentino/simulator/api-types"
import { secureShortId } from "@/lib/correo-argentino/simulator/ids"
import { ASSIGNMENT_LABELS, coverageSummary, PROVINCE_STATUS_LABELS, provinceCoverage, provinceName, removeNationalCoverage, restoreDocumentedProvinces, setException, setProvinceZone, type ProvinceCoverage } from "@/lib/correo-argentino/simulator/national-coverage"
import type { GeoRule, TariffDocument, TariffVersionRow } from "@/lib/correo-argentino/simulator/types"
import { coverageMatchesOrigin, normalizeLocality, normalizePostalCode } from "@/lib/correo-argentino/simulator/zones"
import { adminJson, errorMessage, formatDate, formatDateTime, newIdempotencyKey, SIM_API } from "./correo-sim-client"
import { ExtendCoverage } from "./extend-coverage"
import type { Navigate } from "./places"
import { KeyValue } from "./sim-ui"
import type { TariffEditor } from "./use-tariff-editor"

const EXCLUDED = "excluir"

export interface CoverageActions { onReady: (tariffId: string) => Promise<boolean>; onChanged: () => Promise<void>; onNavigate: Navigate }

const describe = (rule: GeoRule) => rule.kind === "locality" ? `${rule.locality}, ${provinceName(rule.provinceCode)}`
  : `CP ${rule.kind === "postal_range" ? `${rule.postalFrom} a ${rule.postalTo}` : rule.postalCode}${rule.provinceCode ? `, ${provinceName(rule.provinceCode)}` : ""}`

/** Coincide con la provincia, o con una localidad o código postal cotizado o con excepción. */
const matches = (item: ProvinceCoverage, query: string) => [item.name, ...item.quoted.flatMap((quote) => [quote.postalCode, quote.locality ?? ""]), ...item.exceptions.flatMap((rule) => [rule.postalCode ?? "", rule.locality ?? ""])]
  .some((text) => text !== "" && normalizeLocality(text).includes(query))

export function CoveragePanel({ editor, tariff, document, onReady, onChanged, onNavigate }: CoverageActions & { editor: TariffEditor; tariff: TariffVersionRow; document: TariffDocument }) {
  const [query, setQuery] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [confirmDialog, ask] = useConfirmDialog()
  const { readOnly, updateDocument } = editor
  const national = document.coverage !== undefined
  const applies = coverageMatchesOrigin(document)
  const view = useMemo(() => ({ rows: provinceCoverage(document), summary: coverageSummary(document) }), [document])
  const search = normalizeLocality(query)
  const rows = search ? view.rows.filter((item) => matches(item, search)) : view.rows
  const lastCheck = view.rows.reduce<string | null>((last, item) => (item.lastCheck && (!last || item.lastCheck > last) ? item.lastCheck : last), null)
  const exceptions = document.geoRules.filter((rule) => rule.kind !== "province")
  const modified = view.summary.byMatrix + view.summary.excluded < view.rows.length
  const zoneName = (code: string | null) => document.zones.find((zone) => zone.code === code)?.name ?? code

  const editCopy = async () => {
    if (busy) return
    setBusy(true)
    setError("")
    try {
      const { name, validFrom, validUntil, source, verifiedOn, notes } = tariff
      const detail = await adminJson<TariffDetailResponse>(`${SIM_API}/tariffs`, { method: "POST", body: JSON.stringify({ kind: "new_version", sourceId: tariff.id, metadata: { name, validFrom, validUntil, source, verifiedOn, notes }, idempotencyKey: newIdempotencyKey("tariff") }) })
      await onReady(detail.tariff.id)
    } catch (cause) {
      setError(errorMessage(cause, "No se pudo crear la versión editable."))
    } finally {
      setBusy(false)
    }
  }
  const restore = () => ask({
    title: "Restaurar reglas documentadas", confirmLabel: "Restaurar",
    description: "Las provincias vuelven a la zona de la matriz de Correo Argentino. Las excluidas y las excepciones por localidad y código postal se conservan. Se aplica al guardar el borrador.",
    action: () => updateDocument((current) => restoreDocumentedProvinces(current)),
  })

  return (
    <AdminSection title="Cobertura y zonas" compact description={national ? "La zona define el precio. No confirma que Correo entregue en cada localidad." : "Esta versión sólo cotiza los destinos cargados."}
      actions={<div className="flex flex-wrap gap-2">
        {national && !readOnly && applies ? <AdminButton size="sm" icon={<RotateCcw className="size-3.5" />} disabled={!modified} onClick={restore}>Restaurar reglas documentadas</AdminButton> : null}
        {readOnly && national ? <AdminButton size="sm" icon={<Copy className="size-3.5" />} disabled={busy} onClick={() => void editCopy()}>{busy ? "Creando…" : "Editar en una versión nueva"}</AdminButton> : null}
        {national ? null : <ExtendCoverage tariffId={tariff.id} onReady={onReady} onChanged={onChanged} onNavigate={onNavigate} />}
      </div>}>
      {confirmDialog}
      <div className="space-y-4" data-coverage-panel={national ? "national" : "partial"}>
        {error ? <p role="alert" className="text-sm font-bold text-red-200">{error}</p> : null}
        {national && !applies ? (
          <AdminInfoBlock tone="warning">Las zonas se cargaron para otro origen (CP {document.coverage?.origin.postalCode}): con el actual no se cotiza ningún destino.{" "}
            {readOnly ? null : <button type="button" className="font-bold underline hover:text-white" onClick={() => updateDocument(removeNationalCoverage)}>Quitar esas zonas</button>}
          </AdminInfoBlock>
        ) : null}
        <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
          <KeyValue label="Origen" value={document.origin.label} help={`CP ${document.origin.postalCode ?? "—"}, ${provinceName(document.origin.provinceCode)}`} />
          <KeyValue label="Provincias cubiertas" value={`${view.summary.provinces} de ${view.rows.length}`} help={view.summary.excluded > 0 ? `${view.summary.excluded} excluidas` : "Incluye CABA"} />
          <KeyValue label="Destinos verificados" value={view.summary.verifiedDestinations} help="Con cotización real de MiCorreo" />
          <KeyValue label="Última comprobación" value={formatDate(lastCheck)} help={`${exceptions.length} excepciones cargadas`} />
        </div>

        <AdminSearchInput title="Buscar provincia, localidad o código postal" placeholder="Buscar provincia, localidad o código postal" value={query} onChange={setQuery} />
        {rows.length === 0 ? <p className="text-sm text-white/70" role="status">Ese destino no tiene cotizaciones ni excepciones. Para ver qué zona le toca, usá “Comprobar un destino”, más abajo.</p> : (
          <div className="relative max-h-[32rem] overflow-auto rounded-xl border border-white/8" tabIndex={0} role="group" aria-label="Zonas por provincia, desplazable">
            <table className="w-full min-w-[960px] border-collapse text-left text-sm" data-coverage-provinces>
              <thead><tr className="bg-white/[0.04] text-xs font-bold text-white/70">
                <th scope="col" className="px-3 py-2">Provincia</th><th scope="col" className="w-44 px-3 py-2">Zona</th><th scope="col" className="px-3 py-2">Origen de la zona</th><th scope="col" className="px-3 py-2 text-right">Verificados</th><th scope="col" className="px-3 py-2">Última comprobación</th><th scope="col" className="px-3 py-2 text-right">Excepciones</th><th scope="col" className="px-3 py-2">Estado</th>
              </tr></thead>
              <tbody>{rows.map((item) => (
                <tr key={item.provinceCode} className="border-t border-white/8 text-white/85" data-province={item.provinceCode}>
                  <th scope="row" className="px-3 py-1.5 font-bold text-white">{item.name}</th>
                  <td className="px-3 py-1.5">{readOnly || !applies ? (item.zone?.name ?? "—") : (
                    <AdminSelect compact title={`Zona de ${item.name}`} value={item.status === "excluded" ? EXCLUDED : item.zone?.code ?? ""} onChange={(value) => { if (value) updateDocument((current) => setProvinceZone(current, item.provinceCode, value === EXCLUDED ? null : value)) }}>
                      {item.zone || item.status === "excluded" ? null : <option value="">Sin zona</option>}
                      {document.zones.map((zone) => <option key={zone.code} value={zone.code}>{zone.name}</option>)}
                      <option value={EXCLUDED}>Excluir</option>
                    </AdminSelect>
                  )}</td>
                  <td className="px-3 py-1.5">{item.source ? ASSIGNMENT_LABELS[item.source] : "—"}{item.source === "manual" && item.documentedZoneCode ? <span className="block text-xs text-white/60">Documentada: {zoneName(item.documentedZoneCode)}</span> : null}</td>
                  <td className="px-3 py-1.5 text-right tabular-nums">{item.quoted.filter((quote) => quote.matches).length}</td>
                  <td className="px-3 py-1.5 tabular-nums">{formatDate(item.lastCheck)}</td>
                  <td className="px-3 py-1.5 text-right tabular-nums">{item.exceptions.length}</td>
                  <td className="px-3 py-1.5"><AdminBadge className="tracking-wider" tone={item.status === "assigned" ? "success" : item.status === "unassigned" ? "neutral" : "warning"}>{PROVINCE_STATUS_LABELS[item.status]}</AdminBadge></td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}

        <div className="border-t border-white/10 pt-4" data-coverage-exceptions>
          <h3 className="text-sm font-black text-white">Excepciones</h3>
          <p className="mt-1 text-sm text-white/70">Un código postal o una localidad puede tener una zona distinta de la de su provincia, o quedar excluido.</p>
          {exceptions.length > 0 ? <ul className="mt-2 divide-y divide-white/8 text-sm">{exceptions.map((rule) => (
            <li key={rule.id} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
              <span className="min-w-0 text-white/85"><strong className="text-white">{describe(rule)}</strong> · {rule.effect === "exclude" ? <span className="text-amber-200">Excluido</span> : zoneName(rule.zoneCode)}{rule.notes ? <span className="text-white/60"> · {rule.notes}</span> : null}</span>
              {readOnly ? null : <AdminButton size="sm" variant="ghost" icon={<Trash2 className="size-3.5" />} aria-label={`${rule.effect === "exclude" ? "Reactivar" : "Quitar"} ${describe(rule)}`} onClick={() => updateDocument((current) => ({ ...current, geoRules: current.geoRules.filter((other) => other.id !== rule.id) }))}>{rule.effect === "exclude" ? "Reactivar" : "Quitar"}</AdminButton>}
            </li>
          ))}</ul> : null}
          {readOnly ? null : <ExceptionForm document={document} onAdd={updateDocument} />}
        </div>

        <CoverageHistory key={`${tariff.id}-${tariff.rowVersion}`} tariffId={tariff.id} onNavigate={onNavigate} />
      </div>
    </AdminSection>
  )
}

function ExceptionForm({ document, onAdd }: { document: TariffDocument; onAdd: TariffEditor["updateDocument"] }) {
  const territorial = useTerritorialSelector()
  const [scope, setScope] = useState<"postal_code" | "locality">("postal_code")
  const [zone, setZone] = useState("")
  const [error, setError] = useState("")

  const add = () => {
    const postal = normalizePostalCode(territorial.postalCode)
    const provinceCode = toCorreoArgentinoProvinceCode(territorial.province)
    const problem = scope === "postal_code" && !postal ? "Ingresá un código postal de 4 dígitos."
      : !provinceCode ? "Elegí la provincia."
        : scope === "locality" && !territorial.locality.trim() ? "Elegí la localidad."
          : postal?.provinceFromCpa && postal.provinceFromCpa !== provinceCode ? "El código postal es de otra provincia."
            : !zone ? "Elegí la zona." : ""
    setError(problem)
    if (problem || !provinceCode) return
    const target = { provinceCode, postalCode: scope === "postal_code" ? postal!.postalCode : null, locality: scope === "locality" ? territorial.locality.trim().slice(0, 120) : null }
    onAdd((current) => setException(current, target, zone === EXCLUDED ? null : zone, "Cargada en Admin.", secureShortId("g", new Set(current.geoRules.map((rule) => rule.id)))))
    setZone("")
  }

  return (
    <details className="mt-3" data-coverage-exception-form>
      <summary className="cursor-pointer text-sm font-bold text-white/80 hover:text-sky-300">Agregar una excepción</summary>
      <div className="mt-3 max-w-2xl space-y-3">
        <AdminTerritorialFields id="coverage-exception" territorial={territorial} />
        <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
          <AdminSelect title="Alcance de la excepción" value={scope} onChange={(value) => setScope(value === "locality" ? "locality" : "postal_code")}><option value="postal_code">Sólo ese código postal</option><option value="locality">Toda la localidad</option></AdminSelect>
          <AdminSelect title="Zona de la excepción" value={zone} onChange={setZone}><option value="">Elegir zona…</option>{document.zones.map((item) => <option key={item.code} value={item.code}>{item.name}</option>)}<option value={EXCLUDED}>Excluir el destino</option></AdminSelect>
          <AdminButton icon={<Plus className="size-4" />} onClick={add}>Agregar</AdminButton>
        </div>
        {error ? <p role="alert" className="text-sm font-bold text-red-200">{error}</p> : null}
      </div>
    </details>
  )
}

const ACTION_LABELS: Record<CoverageHistoryEntry["action"], string> = { created: "Versión creada", edited: "Zonas modificadas", published: "Publicada", archived: "Archivada" }

/** Se pide recién al abrirlo. */
function CoverageHistory({ tariffId, onNavigate }: { tariffId: string; onNavigate: Navigate }) {
  const [entries, setEntries] = useState<CoverageHistoryEntry[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState("")
  const load = async () => {
    if (loading || entries) return
    setLoading(true)
    setError("")
    try { setEntries((await adminJson<CoverageHistoryResponse>(`${SIM_API}/coverage/history?tariffId=${tariffId}`)).entries) }
    catch (cause) { setError(errorMessage(cause, "No se pudo cargar el historial.")) }
    finally { setLoading(false) }
  }
  return (
    <div className="border-t border-white/10 pt-4"><details data-coverage-history onToggle={(event) => { if (event.currentTarget.open) void load() }}>
      <summary className="cursor-pointer text-sm font-black text-white hover:text-sky-300">Historial de cambios</summary>
      <div className="mt-3 space-y-3 text-sm">
        {loading ? <AdminSkeleton rows={3} /> : error ? <p role="alert" className="font-bold text-red-200">{error} <button type="button" className="cursor-pointer underline hover:text-white" onClick={() => void load()}>Reintentar</button></p> : entries?.length === 0 ? <p className="text-white/70">Sin cambios registrados.</p> : (
          <ul className="divide-y divide-white/8">{entries?.map((entry) => (
            <li key={entry.id} className="py-2 text-white/80">
              <strong className="text-white">{ACTION_LABELS[entry.action]}</strong> · versión {entry.versionNumber} · {formatDateTime(entry.at)}{entry.by ? ` · ${entry.by}` : ""}
              {entry.changes.length > 0 ? <span className="block text-white/70">{entry.changes.join("; ")}{entry.more > 0 ? ` y ${entry.more} más` : ""}.</span> : null}
            </li>
          ))}</ul>
        )}
        <AdminButton size="sm" onClick={() => onNavigate("tarifas")}>Comparar versiones</AdminButton>
      </div>
    </details></div>
  )
}
