"use client"

import { useCallback, useEffect, useState } from "react"
import { Filter, RefreshCw, Scale } from "lucide-react"

import { adminControlClassName, AdminButton, AdminEmptyState, AdminModal, AdminSection, AdminSelect, AdminStatCard } from "@/app/admin/components/admin-controls"
import type { ComparisonResponse, ObservationsCursor, ObservationsResponse, OverviewResponse, ReproductionResponse } from "@/lib/correo-argentino/simulator/api-types"
import { formatDeviation } from "@/lib/correo-argentino/simulator/calibration"
import type { ObservationView } from "@/lib/correo-argentino/simulator/history"
import { CORREO_ARGENTINO_PROVINCE_CODES } from "@/lib/correo-argentino/provinces"
import {
  CORREO_SIM_DELIVERY_MODE_LABELS,
  CORREO_SIM_DELIVERY_MODES,
  CORREO_SIM_SERVICE_LABELS,
  CORREO_SIM_SERVICES,
} from "@/lib/correo-argentino/simulator/types"
import { adminJson, errorMessage, formatBp, formatCents, formatDate, formatGrams, formatNumber, formatSignedCents, newIdempotencyKey, SIM_API } from "./correo-sim-client"
import { KeyValue } from "./sim-ui"
import { QuoteResultView } from "./simulator-tab"

const EMPTY_FILTERS = { from: "", to: "", postalCode: "", provinceCode: "", locality: "", zoneCode: "", service: "", deliveryMode: "", minWeightG: "", maxWeightG: "", minVolumeCm3: "", maxVolumeCm3: "", tariffVersionId: "" }
type Filters = typeof EMPTY_FILTERS

export function CalibrationTab({ overview, onChanged }: { overview: OverviewResponse; onChanged: () => Promise<void> }) {
  const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS)
  const [applied, setApplied] = useState<Filters>(EMPTY_FILTERS)
  const [data, setData] = useState<ObservationsResponse | null>(null)
  const [error, setError] = useState("")
  const [loading, setLoading] = useState(false)
  const [selected, setSelected] = useState<ObservationView | null>(null)

  /** Primera página (cursor null) o la siguiente: las métricas siempre son del filtro completo. */
  const load = useCallback(async (cursor: ObservationsCursor | null, signal?: AbortSignal) => {
    setLoading(true)
    try {
      const query = new URLSearchParams(Object.entries(applied).filter(([, value]) => value.trim() !== ""))
      if (cursor) {
        query.set("cursorOn", cursor.observedOn)
        query.set("cursorAt", cursor.createdAt)
        query.set("cursorId", cursor.id)
      }
      const body = await adminJson<ObservationsResponse>(`${SIM_API}/observations?${query}`, { signal })
      setData((current) => (cursor && current ? { ...body, observations: [...current.observations, ...body.observations] } : body))
      setError("")
    } catch (cause) {
      if (!signal?.aborted) setError(errorMessage(cause, "No se pudo cargar el historial."))
    } finally {
      if (!signal?.aborted) setLoading(false)
    }
  }, [applied])

  useEffect(() => {
    const controller = new AbortController()
    void load(null, controller.signal)
    return () => controller.abort()
  }, [load])

  const field = (key: keyof Filters, label: string, props: { placeholder?: string; inputMode?: "numeric" | "text" } = {}) => (
    <label className="block min-w-0"><span className="mb-1 block text-10px font-black uppercase tracking-wider text-white/55">{label}</span>
      <input value={filters[key]} inputMode={props.inputMode ?? "text"} placeholder={props.placeholder} onChange={(event) => setFilters((current) => ({ ...current, [key]: event.target.value }))} className={`${adminControlClassName} h-9 px-3`} />
    </label>
  )
  const metrics = data?.metrics
  const tariffLabel = (id: string) => {
    const tariff = overview.tariffs.find((item) => item.id === id)
    return tariff ? `${tariff.name} v${tariff.versionNumber}` : "—"
  }

  return (
    <div className="space-y-5">
      <AdminSection title="Filtros" eyebrow="Historial" compact>
        <form className="grid gap-3 sm:grid-cols-3 lg:grid-cols-6" onSubmit={(event) => { event.preventDefault(); setApplied(filters) }}>
          {field("from", "Desde", { placeholder: "AAAA-MM-DD" })}
          {field("to", "Hasta", { placeholder: "AAAA-MM-DD" })}
          {field("postalCode", "Código postal", { inputMode: "numeric" })}
          {field("locality", "Localidad")}
          <div><span className="mb-1 block text-10px font-black uppercase tracking-wider text-white/55">Provincia</span>
            <AdminSelect title="Provincia" value={filters.provinceCode} searchable onChange={(value) => setFilters((current) => ({ ...current, provinceCode: value }))}><option value="">Todas</option>{Object.entries(CORREO_ARGENTINO_PROVINCE_CODES).map(([code, name]) => <option key={code} value={code}>{name}</option>)}</AdminSelect>
          </div>
          {field("zoneCode", "Zona (código)")}
          <div><span className="mb-1 block text-10px font-black uppercase tracking-wider text-white/55">Servicio</span>
            <AdminSelect title="Servicio" value={filters.service} onChange={(value) => setFilters((current) => ({ ...current, service: value }))}><option value="">Todos</option>{CORREO_SIM_SERVICES.map((value) => <option key={value} value={value}>{CORREO_SIM_SERVICE_LABELS[value]}</option>)}</AdminSelect>
          </div>
          <div><span className="mb-1 block text-10px font-black uppercase tracking-wider text-white/55">Modalidad</span>
            <AdminSelect title="Modalidad" value={filters.deliveryMode} onChange={(value) => setFilters((current) => ({ ...current, deliveryMode: value }))}><option value="">Todas</option>{CORREO_SIM_DELIVERY_MODES.map((value) => <option key={value} value={value}>{CORREO_SIM_DELIVERY_MODE_LABELS[value]}</option>)}</AdminSelect>
          </div>
          {field("minWeightG", "Peso fact. desde (g)", { inputMode: "numeric" })}
          {field("maxWeightG", "Peso fact. hasta (g)", { inputMode: "numeric" })}
          {field("minVolumeCm3", "Volumen desde (cm³)", { inputMode: "numeric" })}
          {field("maxVolumeCm3", "Volumen hasta (cm³)", { inputMode: "numeric" })}
          <div><span className="mb-1 block text-10px font-black uppercase tracking-wider text-white/55">Versión de tarifa</span>
            <AdminSelect title="Versión de tarifa" value={filters.tariffVersionId} onChange={(value) => setFilters((current) => ({ ...current, tariffVersionId: value }))}><option value="">Todas</option>{overview.tariffs.map((tariff) => <option key={tariff.id} value={tariff.id}>{tariff.name} v{tariff.versionNumber}</option>)}</AdminSelect>
          </div>
          <div className="flex items-end gap-2 sm:col-span-3 lg:col-span-6">
            <AdminButton type="submit" size="sm" variant="primary" icon={<Filter className="size-3.5" />}>Aplicar filtros</AdminButton>
            <AdminButton type="button" size="sm" variant="ghost" onClick={() => { setFilters(EMPTY_FILTERS); setApplied(EMPTY_FILTERS) }}>Limpiar</AdminButton>
            <AdminButton type="button" size="sm" variant="ghost" icon={<RefreshCw className="size-3.5" />} disabled={loading} onClick={() => void load(null)}>Actualizar</AdminButton>
          </div>
        </form>
      </AdminSection>

      {error ? <p role="alert" className="text-sm font-bold text-red-200">{error}</p> : null}

      {metrics ? (
        <div className="grid gap-3 sm:grid-cols-3 xl:grid-cols-6">
          <AdminStatCard title="Observaciones (filtro completo)" value={metrics.count} />
          <AdminStatCard title="Error absoluto medio" value={formatCents(metrics.meanAbsoluteErrorCents)} />
          <AdminStatCard title="Error % absoluto medio" value={formatBp(metrics.meanAbsolutePercentErrorBp)} />
          <AdminStatCard title="Mayor diferencia" value={formatCents(metrics.maxAbsoluteDifferenceCents)} />
          <AdminStatCard title="Subestimaciones" value={metrics.underestimates} tone={metrics.underestimates > 0 ? "warning" : "neutral"} />
          <AdminStatCard title="Sobreestimaciones" value={metrics.overestimates} />
        </div>
      ) : null}

      {data ? (
        <AdminSection title="Repeticiones y escenarios" eyebrow="Observaciones repetidas" compact
          description="Las métricas de arriba cuentan todas las observaciones del filtro. Las ponderadas cuentan cada escenario comparable (tarifa, destino, servicio, modalidad y paquete) una sola vez: promedio por escenario y luego promedio de escenarios.">
          <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-5" data-repetitions>
            <KeyValue label="Total de observaciones" value={data.repetitions.total} />
            <KeyValue label="Originales" value={data.repetitions.originals} />
            <KeyValue label="Repeticiones confirmadas" value={data.repetitions.confirmedRepeats} />
            <KeyValue label="Posibles duplicados" value={data.repetitions.possibleDuplicates} help="Mismo escenario, fecha e importe sin confirmar" />
            <KeyValue label="Escenarios independientes" value={data.repetitions.scenarios} />
          </div>
          <div className="mt-3 grid gap-3 sm:grid-cols-3" data-weighted>
            <KeyValue label="Error absoluto medio (por escenario)" value={formatCents(data.weighted.meanAbsoluteErrorCents)} />
            <KeyValue label="Error % absoluto medio (por escenario)" value={formatBp(data.weighted.meanAbsolutePercentErrorBp)} />
            <KeyValue label="Desvío medio (por escenario)" value={data.weighted.meanDeviationBp == null ? "—" : formatDeviation(data.weighted.meanDeviationBp)} />
          </div>
        </AdminSection>
      ) : null}

      {data && data.suggestions.length > 0 ? (
        <AdminSection title="Sugerencias informativas" eyebrow="Calibración" compact description="Se basan en al menos 3 observaciones con el mismo sesgo. Nunca cambian la tarifa: revisá y editá manualmente.">
          <ul className="space-y-1.5 text-sm text-white/80">
            {data.suggestions.map((suggestion) => (
              <li key={`${suggestion.zoneCode}-${suggestion.service}-${suggestion.deliveryMode}`}>
                <strong className="text-white">Zona {suggestion.zoneCode ?? "—"} · {CORREO_SIM_SERVICE_LABELS[suggestion.service]} · {CORREO_SIM_DELIVERY_MODE_LABELS[suggestion.deliveryMode]}:</strong> {suggestion.message}
              </li>
            ))}
          </ul>
        </AdminSection>
      ) : null}

      <AdminSection title="Observaciones" eyebrow="Cotización observada vs. estimación" compact description="Cotización observada = importe ingresado manualmente desde MiCorreo. Estimación = tarifa configurada. Los costos reales pagados se incorporarán en etapas futuras.">
        {!data ? (loading ? <p role="status" className="text-sm text-white/60">Cargando…</p> : null) : data.observations.length === 0 ? (
          <AdminEmptyState icon={<Scale className="size-6" />} title="Sin observaciones" description="Guardá una simulación con el importe observado en MiCorreo para empezar a calibrar." />
        ) : (
          <div className="relative overflow-x-auto rounded-xl border border-white/8">
            <table className="w-full min-w-[1180px] border-collapse text-left text-sm">
              <thead><tr className="bg-white/[0.04] text-10px font-black uppercase tracking-widest text-white/60">
                {["Fecha", "Destino", "Zona", "Servicio", "Peso fact.", "Volumen", "Estimación", "MiCorreo", "Diferencia", "Desvío", "Absorbería", "Tarifa", "Fuente", ""].map((header, index) => <th key={`${header}-${index}`} scope="col" className="whitespace-nowrap px-3 py-2">{header}</th>)}
              </tr></thead>
              <tbody>
                {data.observations.map((row) => (
                  <tr key={row.id} className="border-t border-white/8 text-white/85">
                    <td className="whitespace-nowrap px-3 py-2 tabular-nums">{formatDate(row.observedOn)}{row.repeatOfObservationId ? <span className="ml-1.5 block text-xs font-bold text-sky-200">Repetición confirmada</span> : row.possibleDuplicate ? <span className="ml-1.5 block text-xs font-bold text-amber-200">Posible duplicado</span> : null}</td>
                    <td className="whitespace-nowrap px-3 py-2">CP {row.simulation.postalCode} · {row.simulation.provinceCode}</td>
                    <td className="px-3 py-2">{row.simulation.zoneCode}</td>
                    <td className="whitespace-nowrap px-3 py-2">{CORREO_SIM_SERVICE_LABELS[row.simulation.service]} · {row.simulation.deliveryMode === "home" ? "Domicilio" : "Sucursal"}</td>
                    <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums">{formatGrams(row.simulation.billableWeightG)}</td>
                    <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums">{formatNumber(row.simulation.volumeCm3)} cm³</td>
                    <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums">{formatCents(row.estimatedCostCents)}</td>
                    <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums">{formatCents(row.observedAmountCents)}</td>
                    <td className={`whitespace-nowrap px-3 py-2 text-right font-bold tabular-nums ${row.differenceCents < 0 ? "text-red-200" : row.differenceCents > 0 ? "text-amber-200" : "text-emerald-200"}`}>{formatSignedCents(row.differenceCents)}</td>
                    <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums">{formatDeviation(row.deviationBp)} <span className="text-xs text-white/50">{row.differenceCents > 0 ? "sobre" : row.differenceCents < 0 ? "sub" : ""}</span></td>
                    <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums">{formatCents(row.absorbedCents)}</td>
                    <td className="whitespace-nowrap px-3 py-2">{tariffLabel(row.simulation.tariffVersionId)}</td>
                    <td className="max-w-48 truncate px-3 py-2 text-white/60" title={row.source}>{row.source}</td>
                    <td className="whitespace-nowrap px-3 py-2"><AdminButton size="sm" variant="ghost" onClick={() => setSelected(row)}>Reproducir o comparar</AdminButton></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {data && data.total > 0 ? (
          <div className="mt-3 flex flex-wrap items-center gap-3 text-sm text-white/65">
            <span aria-live="polite">Mostrando {data.observations.length} de {data.total} observaciones. Las métricas consideran las {data.total}.</span>
            {data.nextCursor ? <AdminButton size="sm" disabled={loading} onClick={() => void load(data.nextCursor)}>{loading ? "Cargando…" : "Cargar más"}</AdminButton> : null}
          </div>
        ) : null}
      </AdminSection>

      <HistoryActionsModal observation={selected} overview={overview} onClose={() => setSelected(null)} onSaved={async () => { await onChanged(); await load(null) }} />
    </div>
  )
}

function HistoryActionsModal({ observation, overview, onClose, onSaved }: { observation: ObservationView | null; overview: OverviewResponse; onClose: () => void; onSaved: () => Promise<void> }) {
  const published = overview.tariffs.filter((tariff) => tariff.status !== "draft")
  const [mode, setMode] = useState<"reproduce" | "compare">("reproduce")
  const [tariffId, setTariffId] = useState("")
  const [comparisonDate, setComparisonDate] = useState(overview.today)
  const [originCode, setOriginCode] = useState("")
  const [reproduction, setReproduction] = useState<ReproductionResponse | null>(null)
  const [comparison, setComparison] = useState<ComparisonResponse | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [message, setMessage] = useState("")
  const [key, setKey] = useState(() => newIdempotencyKey("compare"))

  const reset = () => { setReproduction(null); setComparison(null); setError(""); setMessage("") }
  const close = () => { reset(); setTariffId(""); setOriginCode(""); setComparisonDate(overview.today); setMode("reproduce"); onClose() }

  const reproduce = async () => {
    if (!observation || busy) return
    setBusy(true)
    reset()
    try {
      setReproduction(await adminJson<ReproductionResponse>(`${SIM_API}/simulations/${observation.simulationId}/reproduce`, { method: "POST", body: "{}" }))
    } catch (cause) {
      setError(errorMessage(cause, "No se pudo reproducir la simulación."))
    } finally {
      setBusy(false)
    }
  }

  const compare = async (save: boolean) => {
    if (!observation || !tariffId || busy) return
    setBusy(true)
    setError("")
    try {
      const body = await adminJson<ComparisonResponse>(`${SIM_API}/simulations/${observation.simulationId}/compare`, {
        method: "POST",
        body: JSON.stringify({ tariffId, comparisonDate, originCode: originCode.trim() || null, save, idempotencyKey: save ? key : undefined }),
      })
      setComparison(body)
      if (save) {
        setMessage(body.saved?.replayed ? "La comparación ya estaba guardada." : "Comparación guardada como registro nuevo enlazado. La simulación original no cambió.")
        setKey(newIdempotencyKey("compare"))
        await onSaved()
      } else {
        setMessage("")
      }
    } catch (cause) {
      setError(errorMessage(cause, "No se pudo comparar la simulación."))
    } finally {
      setBusy(false)
    }
  }

  const tariffLabel = (id: string) => {
    const tariff = overview.tariffs.find((item) => item.id === id)
    return tariff ? `${tariff.name} v${tariff.versionNumber}` : id.slice(0, 8)
  }
  const amount = (value: number | null) => (value == null ? "Sin importe" : formatCents(value))

  return (
    <AdminModal open={observation !== null} title="Simulación histórica" description="Reproducir usa exactamente los datos guardados. Comparar recalcula el mismo escenario con otra versión, fecha u origen." wide onClose={close}
      footer={<div className="flex flex-wrap justify-end gap-2">
        <AdminButton variant="ghost" onClick={close}>Cerrar</AdminButton>
        {mode === "reproduce" ? <AdminButton variant="primary" disabled={busy} onClick={() => void reproduce()}>{busy ? "Reproduciendo…" : "Reproducir simulación original"}</AdminButton> : (
          <>
            <AdminButton disabled={!tariffId || busy} onClick={() => void compare(false)}>Comparar</AdminButton>
            <AdminButton variant="primary" disabled={!tariffId || busy || !comparison || comparison.result.status !== "quoted"} onClick={() => void compare(true)}>Guardar comparación</AdminButton>
          </>
        )}
      </div>}>
      {observation ? (
        <div className="space-y-4">
          <div role="radiogroup" aria-label="Acción" className="flex flex-wrap gap-2">
            {([["reproduce", "A · Reproducir original"], ["compare", "B · Comparar con otra versión"]] as const).map(([value, label]) => (
              <button key={value} type="button" role="radio" aria-checked={mode === value} onClick={() => { setMode(value); reset() }}
                className={`min-h-9 rounded-lg border px-3 text-sm font-bold transition-colors ${mode === value ? "border-sky-300/45 bg-sky-400/14 text-white" : "border-white/10 bg-white/4 text-white/65 hover:bg-white/8 hover:text-white"}`}>{label}</button>
            ))}
          </div>
          <div className="grid gap-3 sm:grid-cols-4">
            <KeyValue label="Estimación guardada" value={formatCents(observation.estimatedCostCents)} />
            <KeyValue label="Observado en MiCorreo" value={formatCents(observation.observedAmountCents)} />
            <KeyValue label="Desvío guardado" value={formatDeviation(observation.deviationBp)} />
            <KeyValue label="Tarifa original" value={tariffLabel(observation.simulation.tariffVersionId)} />
          </div>

          {mode === "compare" ? (
            <div className="grid gap-3 sm:grid-cols-3">
              <div><span className="mb-1 block text-10px font-black uppercase tracking-wider text-white/55">Nueva versión</span>
                <AdminSelect title="Versión de tarifa" value={tariffId} onChange={(value) => { setTariffId(value); setComparison(null) }}>
                  <option value="">Elegí una versión publicada…</option>
                  {published.map((tariff) => <option key={tariff.id} value={tariff.id}>{tariff.name} · v{tariff.versionNumber}</option>)}
                </AdminSelect>
              </div>
              <label className="block"><span className="mb-1 block text-10px font-black uppercase tracking-wider text-white/55">Fecha de comparación</span>
                <input type="date" value={comparisonDate} max={overview.today} onChange={(event) => { setComparisonDate(event.target.value); setComparison(null) }} className={`${adminControlClassName} h-9 px-3`} />
              </label>
              <label className="block"><span className="mb-1 block text-10px font-black uppercase tracking-wider text-white/55">Origen (opcional)</span>
                <input value={originCode} maxLength={40} placeholder="El de la nueva versión" onChange={(event) => { setOriginCode(event.target.value); setComparison(null) }} className={`${adminControlClassName} h-9 px-3`} />
              </label>
            </div>
          ) : null}

          {error ? <p role="alert" className="text-sm text-red-200">{error}</p> : null}
          {message ? <p role="status" className="text-sm text-emerald-200">{message}</p> : null}

          {reproduction ? (
            <div className="space-y-3 rounded-xl border border-white/8 p-3" aria-live="polite">
              <p data-reproduction-mode={reproduction.reproduction.mode} className={`text-sm font-black ${reproduction.reproduction.exact ? "text-emerald-200" : "text-amber-200"}`}>
                {reproduction.reproduction.mode === "original_only" ? "Sin reproducción: versión del motor no disponible. Se muestra el resultado original guardado; no es una reproducción exacta."
                  : reproduction.reproduction.exact ? "Reproducción exacta: mismo resultado con los datos originales."
                  : reproduction.reproduction.completeness === "incomplete" ? "Reproducción INCOMPLETA: faltan datos originales; el resultado no es una reproducción exacta."
                  : "Reproducción con diferencias: los datos están completos pero el resultado cambió."}
              </p>
              <div className="grid gap-3 sm:grid-cols-4">
                <KeyValue label="Fecha original de cálculo" value={formatDate(reproduction.reproduction.quoteDate)} />
                <KeyValue label="Origen original" value={reproduction.reproduction.originCode} />
                <KeyValue label="Tarifa" value={`${reproduction.tariff.name} v${reproduction.tariff.versionNumber}`} />
                <KeyValue label="Motor" value={`v${reproduction.reproduction.engine.original ?? "?"} → v${reproduction.reproduction.engine.current}`} help={reproduction.reproduction.engine.reproducible ? "Compatible" : "No reproducible"} />
                <KeyValue label="Costo guardado" value={amount(reproduction.reproduction.original.carrierCostCents)} />
                <KeyValue label="Costo reproducido" value={reproduction.reproduction.recalculated ? amount(reproduction.reproduction.recalculated.carrierCostCents) : "No recalculado"} />
              </div>
              {reproduction.reproduction.gaps.length > 0 ? <ul className="list-disc space-y-1 pl-5 text-xs text-amber-200">{reproduction.reproduction.gaps.map((gap) => <li key={gap.field}>{gap.message}</li>)}</ul> : null}
              {reproduction.reproduction.differences.length > 0 ? <ul className="list-disc space-y-1 pl-5 text-xs text-white/70">{reproduction.reproduction.differences.map((diff) => <li key={diff.field}>{diff.field}: {String(diff.original ?? "—")} → {String(diff.recalculated ?? "—")}</li>)}</ul> : null}
              {reproduction.reproduction.mode === "original_only" ? <p className="text-xs text-amber-200">{reproduction.reproduction.engine.message}</p> : null}
              {reproduction.result ? <QuoteResultView result={reproduction.result} /> : null}
            </div>
          ) : null}

          {comparison ? (
            <div className="space-y-3 rounded-xl border border-white/8 p-3" aria-live="polite">
              <div className="relative overflow-x-auto">
                <table className="w-full min-w-[520px] border-collapse text-left text-sm">
                  <thead><tr className="text-10px font-black uppercase tracking-widest text-white/55"><th scope="col" className="px-2 py-1.5"></th><th scope="col" className="px-2 py-1.5">Original</th><th scope="col" className="px-2 py-1.5">Recalculado</th></tr></thead>
                  <tbody className="text-white/85">
                    <tr className="border-t border-white/8"><th scope="row" className="px-2 py-1.5 font-bold">Versión</th><td className="px-2 py-1.5">{comparison.originalTariff ? `${comparison.originalTariff.name} v${comparison.originalTariff.versionNumber}` : "No disponible"}</td><td className="px-2 py-1.5">{comparison.newTariff.name} v{comparison.newTariff.versionNumber}</td></tr>
                    <tr className="border-t border-white/8"><th scope="row" className="px-2 py-1.5 font-bold">Fecha</th><td className="px-2 py-1.5">{formatDate(comparison.comparison.original.quoteDate)}</td><td className="px-2 py-1.5">{formatDate(comparison.comparison.recalculated.quoteDate)}</td></tr>
                    <tr className="border-t border-white/8"><th scope="row" className="px-2 py-1.5 font-bold">Origen</th><td className="px-2 py-1.5">{comparison.comparison.original.originCode}</td><td className="px-2 py-1.5">{comparison.comparison.recalculated.originCode}{comparison.comparison.originChanged ? <span className="ml-1 text-amber-200">(cambió)</span> : null}</td></tr>
                    <tr className="border-t border-white/8"><th scope="row" className="px-2 py-1.5 font-bold">Costo estimado Correo</th><td className="px-2 py-1.5 tabular-nums">{amount(comparison.comparison.original.carrierCostCents)}</td><td className="px-2 py-1.5 tabular-nums">{amount(comparison.comparison.recalculated.carrierCostCents)}</td></tr>
                    <tr className="border-t border-white/8"><th scope="row" className="px-2 py-1.5 font-bold">Zona / regla</th><td className="px-2 py-1.5">{comparison.comparison.original.zoneCode ?? "—"} / {comparison.comparison.original.rateRuleId ?? "—"}</td><td className="px-2 py-1.5">{comparison.comparison.recalculated.zoneCode ?? "—"} / {comparison.comparison.recalculated.rateRuleId ?? "—"}</td></tr>
                  </tbody>
                </table>
              </div>
              <div className="grid gap-3 sm:grid-cols-3">
                <KeyValue label="Diferencia" value={comparison.comparison.differenceCents == null ? "No calculable" : formatSignedCents(comparison.comparison.differenceCents)} />
                <KeyValue label="Diferencia %" value={comparison.comparison.differenceBp == null ? "No calculable" : formatDeviation(comparison.comparison.differenceBp)} />
                <KeyValue label="Cambios de parámetros" value={comparison.comparison.parameterChanges.length} help={comparison.originalTariff ? undefined : "Sin la versión original no se pueden listar"} />
              </div>
              {comparison.comparison.parameterChanges.length > 0 ? (
                <details><summary className="cursor-pointer text-sm font-bold text-white">Ver cambios de parámetros</summary>
                  <ul className="mt-2 max-h-48 space-y-1 overflow-y-auto text-xs text-white/70">{comparison.comparison.parameterChanges.map((change, index) => <li key={`${change.section}-${change.key}-${index}`}><span className="font-mono">{change.section} · {change.key}</span>: {change.kind === "added" ? "agregado" : change.kind === "removed" ? "eliminado" : "modificado"}</li>)}</ul>
                </details>
              ) : null}
              <p className="text-xs text-white/60" data-comparison-engine>Comparación con el motor actual v{comparison.comparison.engine.current}{comparison.comparison.engine.reproducible ? "" : ` (el original se calculó con ${comparison.comparison.engine.original == null ? "una versión desconocida" : `v${comparison.comparison.engine.original}`})`}: es una operación distinta de la reproducción y no modifica el registro original.</p>
              {comparison.comparison.gaps.length > 0 ? <ul className="list-disc space-y-1 pl-5 text-xs text-amber-200">{comparison.comparison.gaps.map((gap) => <li key={gap.field}>{gap.message}</li>)}</ul> : null}
              <QuoteResultView result={comparison.result} />
            </div>
          ) : null}
        </div>
      ) : null}
    </AdminModal>
  )
}
