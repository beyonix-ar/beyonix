"use client"

import { useMemo, useState } from "react"
import { Check } from "lucide-react"

import { AdminBadge, AdminButton, AdminSection, AdminSelect, AdminSkeleton } from "@/app/admin/components/admin-controls"
import type { OverviewResponse, TariffDetailResponse } from "@/lib/correo-argentino/simulator/api-types"
import { formatDeviation } from "@/lib/correo-argentino/simulator/calibration"
import { costOutcome } from "@/lib/correo-argentino/simulator/cost-metrics"
import { coverage, evidenceCases, evidenceSuggestions, isBroadSuggestion, reproduceCases, validationMetrics } from "@/lib/correo-argentino/simulator/evidence"
import { CORREO_SIM_DELIVERY_MODE_LABELS, CORREO_SIM_DELIVERY_MODES, CORREO_SIM_SERVICE_LABELS, CORREO_SIM_SERVICES, type EvidenceRole, type TariffDocument, type TariffVersionRow } from "@/lib/correo-argentino/simulator/types"
import { adminJson, errorMessage, formatCents, formatDate, formatKg, formatNumber, formatSignedCents, SIM_API } from "./correo-sim-client"
import { CoverageTable } from "./coverage-table"
import { RegisterQuoteButton } from "./register-quote"
import { KeyValue } from "./sim-ui"
import type { TariffEditor } from "./use-tariff-editor"

const ROLE_LABELS: Record<EvidenceRole, string> = { construction: "Armó la tarifa", validation: "Validación", reference: "Referencia" }

/** Servicio y modalidad con importes cargados; si no hay, el más habitual. */
const scopesOf = (document: TariffDocument) => CORREO_SIM_SERVICES.flatMap((service) => CORREO_SIM_DELIVERY_MODES.map((deliveryMode) => ({ service, deliveryMode })))
  .filter((scope) => document.rates.some((rate) => rate.active && rate.service === scope.service && rate.deliveryMode === scope.deliveryMode))

interface PanelProps { overview: OverviewResponse; editor: TariffEditor; onSelect: (id: string) => void; onSaved: () => Promise<void>; onReady: (id: string) => Promise<unknown> }

export function EvidencePanel(props: PanelProps) {
  const { overview, editor, onSelect } = props
  const { tariff } = editor
  return (
    <AdminSection compact eyebrow="Respaldo de la tarifa" title="Cobertura y cotizaciones reales" aria-busy={editor.loading}
      actions={<AdminSelect title="Tarifa a revisar" wrapperClassName="w-full sm:w-80" value={tariff?.id ?? ""} onChange={onSelect}>
        {tariff ? null : <option value="">Elegir tarifa…</option>}
        {overview.tariffs.map((item) => <option key={item.id} value={item.id}>{item.name} · v{item.versionNumber}</option>)}
      </AdminSelect>}>
      {tariff ? <PanelContent key={`${tariff.id}-${tariff.rowVersion}`} {...props} tariff={tariff} />
        : editor.loading ? <AdminSkeleton rows={4} />
          : editor.error ? <p role="alert" className="text-sm font-bold text-red-200">{editor.error}</p>
            : <p className="text-sm text-white/65">Todavía no hay tarifas. Generá el tarifario automático desde Resumen.</p>}
    </AdminSection>
  )
}

function PanelContent({ overview, tariff, onSaved, onReady }: PanelProps & { tariff: TariffVersionRow }) {
  const { document } = tariff
  const scopes = useMemo(() => scopesOf(document), [document])
  const [scopeIndex, setScopeIndex] = useState(0)
  const scope = scopes[scopeIndex] ?? null
  const [selected, setSelected] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const view = useMemo(() => ({
    cases: evidenceCases(document), suggestions: evidenceSuggestions(document), metrics: validationMetrics(document), reproduced: reproduceCases(document),
  }), [document])
  const table = useMemo(() => (scope ? coverage(document, scope) : null), [document, scope])
  const ready = view.suggestions.filter((item) => item.ready)
  // Las que cambian una localidad o provincia entera se eligen de a una.
  const narrow = ready.filter((item) => !isBroadSuggestion(item))
  const exact = view.reproduced.filter((row) => row.differenceCents === 0).length

  const accept = async (ids: string[]) => {
    if (busy || ids.length === 0) return
    setBusy(true)
    setError("")
    try {
      const detail = await adminJson<TariffDetailResponse>(`${SIM_API}/evidence/suggestions`, { method: "POST", body: JSON.stringify({ tariffId: tariff.id, expectedRowVersion: tariff.rowVersion, ids }) })
      await onReady(detail.tariff.id)
    } catch (cause) {
      setError(errorMessage(cause, "No se pudieron aplicar las sugerencias."))
      setBusy(false)
    }
  }

  return (
    <div className="space-y-5" data-evidence-panel>
      <div className="flex flex-wrap items-center gap-2">
        <RegisterQuoteButton overview={overview} onSaved={onSaved} scenario={{ tariffId: tariff.id, service: scope?.service ?? CORREO_SIM_SERVICES[0], deliveryMode: scope?.deliveryMode ?? CORREO_SIM_DELIVERY_MODES[0], postalCode: "", provinceCode: "", dims: null, weightG: null }} />
        {scopes.length > 1 ? <AdminSelect compact wrapperClassName="w-72" title="Servicio y entrega a revisar" value={String(scopeIndex)} onChange={(value) => setScopeIndex(Number(value))}>{scopes.map((item, index) => <option key={index} value={index}>{CORREO_SIM_SERVICE_LABELS[item.service]} · {CORREO_SIM_DELIVERY_MODE_LABELS[item.deliveryMode]}</option>)}</AdminSelect> : null}
      </div>

      {table ? (
        <>
          <div className="grid grid-cols-2 gap-4 md:grid-cols-4" data-coverage-counts>
            <KeyValue label="Verificados" value={table.counts.observed} help="Importes cotizados en ese destino" />
            <KeyValue label="Inferidos" value={table.counts.inferred} help="Por otro destino de la zona" />
            <KeyValue label="Sin verificar" value={table.counts.pending} help={table.counts.conflict > 0 ? `Y ${table.counts.conflict} que no coinciden` : "Ninguno contradicho"} />
            <KeyValue label="Destinos sin zona" value={table.uncovered.length} help={table.uncovered.length > 0 ? table.uncovered.map((item) => `CP ${item.postalCode}`).join(", ") : "Cotizados y sin asignar"} />
          </div>
          <CoverageTable coverage={table} />
          <p className="text-sm text-white/70">{document.coverage ? "El resto del país toma la zona de su provincia: se cotiza, pero no está verificado." : "El resto del país está pendiente: cualquier otro código postal no se cotiza hasta tener su zona."}</p>
        </>
      ) : <p className="text-sm text-white/65">Esta tarifa todavía no tiene importes activos.</p>}

      {view.suggestions.length > 0 ? (
        <div className="border-t border-white/10 pt-4" data-suggestions>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-black text-white">Correcciones sugeridas</h3>
            {ready.length > 0 ? <div className="flex flex-wrap gap-2">
              <AdminButton size="sm" disabled={busy || selected.length === 0} onClick={() => void accept(selected)}>Aplicar elegidas ({selected.length})</AdminButton>
              <AdminButton size="sm" variant="primary" icon={<Check className="size-3.5" />} disabled={busy || narrow.length === 0} onClick={() => void accept(narrow.map((item) => item.id))}>Aplicar todas ({narrow.length})</AdminButton>
            </div> : null}
          </div>
          <p className="mt-1 text-sm text-white/70">Se aplican sobre un borrador. No publican nada ni cambian la tienda.</p>
          <ul className="mt-2 divide-y divide-white/8">
            {view.suggestions.map((item) => (
              <li key={item.id} className="py-3">
                <label className={`flex items-start gap-3 ${item.ready ? "" : "cursor-default"}`}>
                  <input type="checkbox" className="mt-1 size-4 shrink-0 accent-sky-400" disabled={!item.ready || busy} checked={selected.includes(item.id)} onChange={(event) => setSelected((current) => (event.target.checked ? [...current, item.id] : current.filter((id) => id !== item.id)))} />
                  <span className="min-w-0 text-sm"><span className="flex flex-wrap items-center gap-2 font-bold text-white">{item.title}{item.ready ? null : <AdminBadge className="tracking-wider" tone="neutral">{item.kind === "review" ? "Para revisar" : "Falta evidencia"}</AdminBadge>}</span><span className="text-white/70">{item.detail}</span></span>
                </label>
              </li>
            ))}
          </ul>
          {error ? <p role="alert" className="text-sm font-bold text-red-200">{error}</p> : null}
        </div>
      ) : null}

      {view.cases.length > 0 ? (
        <div className="border-t border-white/10 pt-4">
          <h3 className="text-sm font-black text-white">Precisión</h3>
          <p className="mt-1 text-sm text-white/75" data-validation>{view.metrics.count === 0
            ? `Sin validación independiente todavía${view.metrics.withoutEstimate > 0 ? ` (${view.metrics.withoutEstimate} registradas en destinos sin cobertura)` : ""}. Registrá cotizaciones nuevas para medirla.`
            : `${view.metrics.count} cotizaciones independientes: error absoluto medio ${formatCents(view.metrics.meanAbsoluteErrorCents)}, desvío medio ${formatDeviation(view.metrics.meanDeviationBp ?? 0)}.`}</p>
          <p className="mt-1 text-sm text-white/60">Las reglas reproducen {exact} de {view.reproduced.length} cotizaciones con las que se armó la tarifa. Eso confirma que está bien cargada, no que prediga bien otros envíos.</p>
          <details className="mt-3">
            <summary className="cursor-pointer text-sm font-bold text-white/80 hover:text-sky-300">Ver las {view.cases.length} cotizaciones</summary>
            <div className="relative mt-3 max-h-96 overflow-auto rounded-xl border border-white/8" tabIndex={0} role="group" aria-label="Cotizaciones registradas, desplazable">
              <table className="w-full min-w-[960px] border-collapse text-left text-sm" data-evidence-cases>
                <thead><tr className="bg-white/[0.04] text-xs font-bold text-white/70"><th scope="col" className="px-3 py-2">Fecha</th><th scope="col" className="px-3 py-2">Destino</th><th scope="col" className="px-3 py-2">Paquete</th><th scope="col" className="px-3 py-2">Servicio</th><th scope="col" className="px-3 py-2">Uso</th><th scope="col" className="px-3 py-2 text-right">Observado</th><th scope="col" className="px-3 py-2 text-right">Diferencia de tarifa</th><th scope="col" className="px-3 py-2 text-right">Cobro menos costo</th><th scope="col" className="px-3 py-2 text-right">Bonificado</th><th scope="col" className="px-3 py-2">Pedido</th></tr></thead>
                <tbody>{view.cases.map((item) => {
                  const estimated = item.role === "validation" ? item.estimatedCents : view.reproduced.find((row) => row.item === item)?.estimatedCents ?? null
                  const outcome = costOutcome(item)
                  return (
                    <tr key={item.id} className="border-t border-white/8 text-white/85">
                      <td className="px-3 py-2 tabular-nums">{formatDate(item.observedOn)}</td><td className="px-3 py-2">CP {item.postalCode}{item.locality ? ` · ${item.locality}` : ""}</td>
                      <td className="px-3 py-2 tabular-nums">{item.dims.map(formatNumber).join(" × ")} cm · {formatKg(item.weightG)}</td><td className="px-3 py-2">{CORREO_SIM_SERVICE_LABELS[item.service]}</td><td className="px-3 py-2">{ROLE_LABELS[item.role]}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{formatCents(item.observedCents)}</td><td className="px-3 py-2 text-right tabular-nums">{estimated == null ? "—" : formatSignedCents(estimated - item.observedCents)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{outcome.customerDifferenceCents == null ? "—" : formatSignedCents(outcome.customerDifferenceCents)}</td><td className="px-3 py-2 text-right tabular-nums">{formatCents(outcome.bonusCents)}</td><td className="px-3 py-2">{item.cost?.orderRef ?? "—"}</td>
                    </tr>
                  )
                })}</tbody>
              </table>
            </div>
          </details>
          {table ? <details className="mt-3">
            <summary className="cursor-pointer text-sm font-bold text-white/80 hover:text-sky-300">Límites de los escalones</summary>
            <ul className="mt-2 space-y-1 text-sm text-white/75">{table.boundaries.map((item) => <li key={item.maxWeightG}>Hasta {formatKg(item.maxWeightG)}: {item.observedUpToG == null ? "sin cotizaciones" : `comprobado hasta ${formatKg(item.observedUpToG)}`}{item.nextFromG == null ? "" : `; el importe siguiente aparece desde ${formatKg(item.nextFromG)}`}.</li>)}</ul>
          </details> : null}
        </div>
      ) : null}
    </div>
  )
}
