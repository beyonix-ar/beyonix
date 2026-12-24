"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import { FilePlus2, Minus, PackagePlus, Plus, RotateCcw, Save, Search, Trash2 } from "lucide-react"

import { adminControlClassName, AdminButton, AdminInfoBlock, AdminModal, AdminSection, AdminSelect } from "@/app/admin/components/admin-controls"
import type { OverviewResponse, QuoteResponse, SaveSimulationResponse } from "@/lib/correo-argentino/simulator/api-types"
import { compareWithObservation, formatDeviation } from "@/lib/correo-argentino/simulator/calibration"
import { coverageNotice } from "@/lib/correo-argentino/simulator/evidence"
import { CORREO_ARGENTINO_PROVINCE_CODES } from "@/lib/correo-argentino/provinces"
import {
  CORREO_SIM_DELIVERY_MODE_LABELS,
  CORREO_SIM_DELIVERY_MODES,
  CORREO_SIM_SERVICE_LABELS,
  CORREO_SIM_SERVICES,
  type CorreoSimDeliveryMode,
  type CorreoSimService,
  type QuoteResult,
} from "@/lib/correo-argentino/simulator/types"
import type { CatalogProductView } from "@/lib/correo-argentino/simulator/server"
import {
  initialSession,
  observationIsStale,
  planSession,
  scenarioKind,
  type ManualFields,
  type PackageDraft,
  type PolicyField,
  type PolicyState,
  type ScenarioKind,
  type SessionAction,
  type SimulationSession,
} from "@/lib/correo-argentino/simulator/scenario-state"
import {
  adminJson,
  defaultTariffId,
  errorMessage,
  formatCents,
  formatGrams,
  formatNumber,
  formatSignedCents,
  newIdempotencyKey,
  parseDecimal,
  parseInteger,
  percentToBp,
  pesosToCents,
  provinceFromTariff,
  RequestError,
  SIM_API,
} from "./correo-sim-client"
import { CoveragePending, EvidenceNote } from "./coverage-table"
import { RegisterQuoteButton } from "./register-quote"
import { KeyValue, StatusBadge } from "./sim-ui"

const PROVINCES = Object.entries(CORREO_ARGENTINO_PROVINCE_CODES)

function buildPolicy(policy: PolicyState) {
  const cents = (text: string) => pesosToCents(text)
  const bp = (text: string) => (text.trim() ? percentToBp(text) : null)
  return {
    fixedBonusCents: cents(policy.fixedBonus) ?? 0,
    percentBonusBp: bp(policy.percentBonus) ?? 0,
    maxBonusCents: cents(policy.maxBonus),
    freeShippingThresholdCents: cents(policy.freeThreshold),
    safetyMarginBp: bp(policy.safetyMargin) ?? 0,
    minCustomerChargeCents: cents(policy.minCharge) ?? 0,
    maxProfitShareBp: bp(policy.maxProfitShare),
    knownCommissionsCents: cents(policy.commissions),
    packagingCostCents: cents(policy.packagingCost),
    discountsCents: cents(policy.discounts) ?? 0,
  }
}

const KIND_LABELS: Record<ScenarioKind, string> = {
  empty: "Sin escenario",
  catalog: "Productos del catálogo",
  catalog_with_corrections: "Productos del catálogo con correcciones manuales",
  physical_package: "Paquete físico medido",
}

interface DuplicateWarning { message: string; observedOn: string | null }
/**
 * Aviso o mensaje ligado al contexto exacto (escenario, cotización y datos de la
 * observación) en que se produjo: si cualquiera de esos datos cambia, deja de mostrarse.
 */
interface InContext<T> { context: string; value: T }
/** Transición que descarta datos cargados: se aplica sólo si el administrador confirma. */
interface PendingTransition { losses: string[]; run: () => void }

export function SimulatorTab({ overview, onSaved, readyTariff = null, onEvidenceSaved = onSaved, packageDraft = null }: { overview: OverviewResponse; onSaved: () => Promise<void>; readyTariff?: { id: string; at: number } | null; onEvidenceSaved?: () => Promise<void>; /** Armado calculado arriba, listo para guardar o comparar. */ packageDraft?: PackageDraft | null }) {
  const today = overview.today
  const selectable = overview.tariffs.filter((tariff) => tariff.status !== "archived")
  const [tariffId, setTariffId] = useState(readyTariff?.id ?? defaultTariffId(overview) ?? "")
  const [seenReady, setSeenReady] = useState(readyTariff)
  if (readyTariff !== seenReady) {
    setSeenReady(readyTariff)
    if (readyTariff) setTariffId(readyTariff.id)
  }
  // Escenario y política experimental en un solo estado: se cambian juntos (F-01).
  const [session, setSession] = useState<SimulationSession>(() => initialSession(today))
  const [pendingTransition, setPendingTransition] = useState<PendingTransition | null>(null)
  const [search, setSearch] = useState("")
  const [results, setResults] = useState<CatalogProductView[]>([])
  const [searching, setSearching] = useState(false)
  const [searchError, setSearchError] = useState("")
  // Cotización etiquetada con la clave exacta de la solicitud: sólo se muestra (y se guarda) si coincide con el escenario actual.
  const [quote, setQuote] = useState<{ key: string; data: QuoteResponse } | null>(null)
  const [quoting, setQuoting] = useState(false)
  const [quoteError, setQuoteError] = useState<{ key: string; message: string } | null>(null)
  const quoteSequence = useRef(0)
  const [saving, setSaving] = useState(false)
  const [saveMessage, setSaveMessage] = useState<InContext<string> | null>(null)
  const [saveError, setSaveError] = useState("")
  const [duplicate, setDuplicate] = useState<InContext<DuplicateWarning> | null>(null)
  // Claves de idempotencia por contexto: un reintento del mismo envío reutiliza su clave; datos distintos, clave nueva.
  const saveKeys = useRef<{ context: string; plain: string; repeat: string | null } | null>(null)

  const { scenario, policy } = session
  const { simulationMode, items, manual, destination, service, deliveryMode, observation } = scenario
  const kind = scenarioKind(scenario)
  const disabled = overview.settings.mode !== "simulation"
  const selectedTariff = overview.tariffs.find((tariff) => tariff.id === tariffId) ?? null

  /** Resultados, avisos y claves de la simulación anterior: no pertenecen a un escenario recién iniciado. */
  const clearOutcomes = () => {
    quoteSequence.current += 1
    setQuote(null)
    setQuoteError(null)
    setQuoting(false)
    setSaveMessage(null)
    setSaveError("")
    setDuplicate(null)
    saveKeys.current = null
  }
  /**
   * Única puerta de cambio de escenario y política. Si la transición descarta datos cargados
   * por el administrador, pide confirmación; al cancelar no cambia nada.
   */
  const apply = (action: SessionAction, after?: () => void) => {
    const transition = planSession(session, action, today)
    if (transition.session === session) return
    const run = () => {
      setSession(transition.session)
      if (transition.fresh) clearOutcomes()
      after?.()
    }
    if (transition.losses.length > 0) setPendingTransition({ losses: transition.losses, run })
    else run()
  }
  const setManualField = (field: keyof ManualFields, value: string) => apply({ type: "set_manual", field, value })
  const setPolicyField = (field: PolicyField) => (value: string) => apply({ type: "set_policy", field, value })
  const resetAll = () => {
    if (planSession(session, { type: "reset" }, today).session === session) { setSearch(""); clearOutcomes(); return }
    apply({ type: "reset" }, () => setSearch(""))
  }
  const confirmTransition = () => {
    pendingTransition?.run()
    setPendingTransition(null)
  }

  const manualOverrides = useMemo(() => ({
    lengthCm: parseDecimal(manual.lengthCm),
    widthCm: parseDecimal(manual.widthCm),
    heightCm: parseDecimal(manual.heightCm),
    weightG: parseInteger(manual.weightG),
    declaredValueCents: pesosToCents(manual.declaredValue),
    parcels: parseInteger(manual.parcels),
  }), [manual])

  const request = useMemo(() => ({
    tariffId,
    destination: { provinceCode: destination.provinceCode, postalCode: destination.postalCode.trim(), locality: destination.locality.trim() || null },
    service,
    deliveryMode,
    simulationMode,
    overrides: simulationMode === "manual" ? manualOverrides : null,
    items: items.map((item) => ({ productId: item.productId, variantId: item.variantId, quantity: item.quantity, unitCostCents: pesosToCents(item.unitCost) })),
    policy: buildPolicy(policy),
  }), [tariffId, destination, service, deliveryMode, simulationMode, manualOverrides, items, policy])
  const requestKey = useMemo(() => JSON.stringify(request), [request])

  // Campos con texto que no se puede interpretar: se avisan (y se ignoran) en vez de adivinar un valor.
  const invalidFields = useMemo(() => {
    const labels: string[] = []
    const check = (text: string, valid: boolean, label: string) => { if (text.trim() && !valid) labels.push(label) }
    const money = (text: string) => pesosToCents(text) != null
    const percent = (text: string) => percentToBp(text) != null
    check(policy.fixedBonus, money(policy.fixedBonus), "bonificación fija")
    check(policy.percentBonus, percent(policy.percentBonus), "bonificación %")
    check(policy.maxBonus, money(policy.maxBonus), "tope")
    check(policy.freeThreshold, money(policy.freeThreshold), "umbral")
    check(policy.safetyMargin, percent(policy.safetyMargin), "margen de seguridad")
    check(policy.minCharge, money(policy.minCharge), "mínimo a cobrar")
    check(policy.maxProfitShare, percent(policy.maxProfitShare), "máx. del margen")
    check(policy.commissions, money(policy.commissions), "comisiones")
    check(policy.packagingCost, money(policy.packagingCost), "embalaje")
    check(policy.discounts, money(policy.discounts), "descuentos")
    if (simulationMode === "manual") {
      check(manual.lengthCm, manualOverrides.lengthCm != null, "largo")
      check(manual.widthCm, manualOverrides.widthCm != null, "ancho")
      check(manual.heightCm, manualOverrides.heightCm != null, "alto")
      check(manual.weightG, manualOverrides.weightG != null && manualOverrides.weightG > 0, "peso")
      check(manual.declaredValue, manualOverrides.declaredValueCents != null, "valor declarado")
      check(manual.parcels, manualOverrides.parcels != null && manualOverrides.parcels > 0, "bultos")
    }
    for (const item of items) check(item.unitCost, money(item.unitCost), `costo de ${item.name}`)
    return labels
  }, [policy, manual, manualOverrides, simulationMode, items])

  const ready = !disabled && invalidFields.length === 0 && Boolean(tariffId) && /^([A-HJ-NP-Z]?\d{4}([A-Z]{3})?)$/i.test(request.destination.postalCode) &&
    (items.length > 0 || (simulationMode === "manual" && manualOverrides.weightG != null && manualOverrides.lengthCm != null && manualOverrides.widthCm != null && manualOverrides.heightCm != null))

  // Recalcula sin recargar la página: espera 350 ms sin cambios y cancela la consulta anterior.
  // Una respuesta que llega tarde (de una solicitud anterior) se descarta por número de secuencia.
  useEffect(() => {
    if (!ready) return
    const sequence = ++quoteSequence.current
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      setQuoting(true)
      adminJson<QuoteResponse>(`${SIM_API}/quote`, { method: "POST", body: requestKey, signal: controller.signal })
        .then((data) => {
          if (sequence !== quoteSequence.current) return
          setQuote({ key: requestKey, data })
          setQuoteError(null)
        })
        .catch((cause) => { if (sequence === quoteSequence.current && !controller.signal.aborted) setQuoteError({ key: requestKey, message: errorMessage(cause, "No se pudo calcular la simulación.") }) })
        .finally(() => { if (sequence === quoteSequence.current) setQuoting(false) })
    }, 350)
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [ready, requestKey])

  // Búsqueda de catálogo con espera corta y cancelación.
  useEffect(() => {
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      setSearching(true)
      adminJson<{ products: CatalogProductView[] }>(`${SIM_API}/catalog?q=${encodeURIComponent(search)}`, { signal: controller.signal })
        .then((data) => { setResults(data.products); setSearchError("") })
        .catch((cause) => { if (!controller.signal.aborted) setSearchError(errorMessage(cause, "No se pudo buscar en el catálogo.")) })
        .finally(() => { if (!controller.signal.aborted) setSearching(false) })
    }, 300)
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [search])

  const subtotal = items.reduce((sum, item) => sum + item.priceCents * item.quantity, 0)
  const totalWeight = items.every((item) => item.weightG != null) ? items.reduce((sum, item) => sum + (item.weightG ?? 0) * item.quantity, 0) : null
  const current = ready && quote?.key === requestKey ? quote.data : null
  const result = current?.result ?? null
  const currentError = ready && quoteError?.key === requestKey ? quoteError.message : ""
  const staleObservation = observationIsStale(scenario)
  const referenceCents = pesosToCents(observation.amount)
  const comparison = result?.price && referenceCents && referenceCents > 0 && !staleObservation
    ? compareWithObservation(result.price.carrierCostCents, referenceCents, result.price.customerAmountCents)
    : null
  // Contexto que determina la equivalencia de lo que se guardaría: escenario/servicio/modalidad (requestKey),
  // cotización mostrada y todos los datos de la observación (F-03).
  const saveContext = JSON.stringify([requestKey, current ? quote?.key ?? null : null, referenceCents, observation.observedOn, observation.source, observation.notes, observation.minDays, observation.maxDays])
  const visibleDuplicate = duplicate?.context === saveContext ? duplicate.value : null
  const visibleSaveMessage = saveMessage?.context === saveContext ? saveMessage.value : ""
  const keyFor = (context: string, confirmRepeat: boolean) => {
    if (saveKeys.current?.context !== context) saveKeys.current = { context, plain: newIdempotencyKey("sim"), repeat: null }
    if (!confirmRepeat) return saveKeys.current.plain
    saveKeys.current.repeat ??= newIdempotencyKey("sim")
    return saveKeys.current.repeat
  }

  const save = async (confirmRepeat = false) => {
    if (!result || result.status !== "quoted" || saving || staleObservation) return
    // La confirmación sólo vale para el contexto exacto que originó el 409.
    if (confirmRepeat && !visibleDuplicate) return
    const context = saveContext
    setSaving(true)
    setSaveError("")
    setSaveMessage(null)
    try {
      const body = {
        quote: request,
        idempotencyKey: keyFor(context, confirmRepeat),
        observation: referenceCents && referenceCents > 0 ? {
          observedAmountCents: referenceCents,
          observedOn: observation.observedOn,
          source: observation.source,
          notes: observation.notes || null,
          observedMinDays: parseInteger(observation.minDays),
          observedMaxDays: parseInteger(observation.maxDays),
          confirmRepeat,
        } : null,
      }
      const saved = await adminJson<SaveSimulationResponse>(`${SIM_API}/simulations`, { method: "POST", body: JSON.stringify(body) })
      setDuplicate(null)
      // El mensaje sale de lo que el servidor efectivamente persistió, no de lo que se pidió.
      setSaveMessage({ context, value: savedMessage(saved) })
      await onSaved()
    } catch (cause) {
      const duplicateBody = cause instanceof RequestError ? readDuplicate(cause.body) : null
      if (duplicateBody) setDuplicate({ context, value: duplicateBody })
      else setSaveError(errorMessage(cause, "No se pudo guardar la simulación."))
    } finally {
      setSaving(false)
    }
  }

  const input = (value: string, onChange: (value: string) => void, label: string, props: { inputMode?: "decimal" | "numeric" | "text"; placeholder?: string; suffix?: string } = {}) => (
    <label className="block min-w-0"><span className="mb-1 block text-10px font-black uppercase tracking-wider text-white/55">{label}{props.suffix ? ` (${props.suffix})` : ""}</span>
      <input value={value} inputMode={props.inputMode ?? "decimal"} placeholder={props.placeholder} onChange={(event) => onChange(event.target.value)} className={`${adminControlClassName} h-9 px-3 tabular-nums`} />
    </label>
  )

  return (
    <div className="space-y-5">
      {disabled ? <AdminInfoBlock tone="warning">El simulador está desactivado. Activalo en Resumen para cotizar y guardar.</AdminInfoBlock> : null}
      {packageDraft ? (
        <div className="flex flex-wrap items-center gap-3">
          <AdminButton variant="primary" size="sm" icon={<PackagePlus className="size-3.5" />} onClick={() => apply({ type: "load_package", draft: packageDraft }, () => setTariffId(packageDraft.tariffId))}>Usar el armado de arriba</AdminButton>
          <p className="text-sm text-white/70">Trae sus productos, medidas, peso y destino para guardarlo o compararlo con MiCorreo.</p>
        </div>
      ) : null}
      {selectable.length === 0 ? <AdminInfoBlock tone="warning">No hay tarifas para simular. Generá o cargá una en Tarifas.</AdminInfoBlock> : null}

      <AdminSection title="Parámetros" eyebrow="Simulación" compact actions={<div className="flex flex-wrap gap-2"><AdminButton size="sm" variant="ghost" icon={<FilePlus2 className="size-3.5" />} onClick={resetAll}>Nueva simulación</AdminButton><AdminButton size="sm" variant="ghost" onClick={() => apply({ type: "load_reference" })}>Cargar caso Rosario → CABA (MiCorreo 21/12/2026)</AdminButton></div>}>
        <p className="mb-3 text-sm text-white/70" data-scenario-kind={kind}>Modalidad: <strong className="text-white">{KIND_LABELS[kind]}</strong>{scenario.referenceCase ? " · caso de referencia" : ""}</p>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div><span className="mb-1 block text-10px font-black uppercase tracking-wider text-white/55">Versión de tarifa</span>
            <AdminSelect title="Versión de tarifa" value={tariffId} onChange={setTariffId}>
              {selectable.map((tariff) => <option key={tariff.id} value={tariff.id}>{tariff.name} · v{tariff.versionNumber}{tariff.status === "draft" ? " (borrador)" : ""}{tariff.id === overview.settings.activeTariffVersionId ? " · vigente" : ""}</option>)}
            </AdminSelect>
          </div>
          <div><span className="mb-1 block text-10px font-black uppercase tracking-wider text-white/55">Servicio</span>
            <AdminSelect title="Servicio" value={service} onChange={(value) => apply({ type: "set_service", service: value as CorreoSimService })}>{CORREO_SIM_SERVICES.map((value) => <option key={value} value={value}>{CORREO_SIM_SERVICE_LABELS[value]}</option>)}</AdminSelect>
          </div>
          <div><span className="mb-1 block text-10px font-black uppercase tracking-wider text-white/55">Modalidad</span>
            <AdminSelect title="Modalidad de entrega" value={deliveryMode} onChange={(value) => apply({ type: "set_delivery_mode", deliveryMode: value as CorreoSimDeliveryMode })}>{CORREO_SIM_DELIVERY_MODES.map((value) => <option key={value} value={value}>{CORREO_SIM_DELIVERY_MODE_LABELS[value]}</option>)}</AdminSelect>
          </div>
          <div role="radiogroup" aria-label="Tipo de simulación"><span className="mb-1 block text-10px font-black uppercase tracking-wider text-white/55">Tipo</span>
            <div className="flex gap-2">
              {(["automatic", "manual"] as const).map((value) => (
                <button key={value} type="button" role="radio" aria-checked={simulationMode === value} onClick={() => apply({ type: "set_mode", mode: value })}
                  className={`min-h-9 flex-1 rounded-lg border px-3 text-sm font-bold transition-colors ${simulationMode === value ? "border-sky-300/45 bg-sky-400/14 text-white" : "border-white/10 bg-white/4 text-white/65 hover:bg-white/8 hover:text-white"}`}>
                  {value === "automatic" ? "Automática" : "Manual"}
                </button>
              ))}
            </div>
          </div>
          <div><span className="mb-1 block text-10px font-black uppercase tracking-wider text-white/55">Provincia de destino</span>
            <AdminSelect title="Provincia de destino" value={destination.provinceCode} searchable onChange={(value) => apply({ type: "set_destination", patch: { provinceCode: value } })}>{PROVINCES.map(([code, name]) => <option key={code} value={code}>{name}</option>)}</AdminSelect>
          </div>
          {input(destination.postalCode, (value) => {
            const known = provinceFromTariff(overview, tariffId, value)
            apply({ type: "set_destination", patch: { postalCode: value, ...(known ? { provinceCode: known } : {}) } })
          }, "Código postal", { inputMode: "text", placeholder: "1193" })}
          {input(destination.locality, (value) => apply({ type: "set_destination", patch: { locality: value } }), "Localidad (opcional)", { inputMode: "text" })}
          {selectedTariff ? <div className="flex items-end gap-2 pb-2 text-sm text-white/65">Estado: <StatusBadge status={selectedTariff.status} /></div> : null}
        </div>
      </AdminSection>

      <AdminSection title="Productos del catálogo" eyebrow="Carrito simulado" compact description="Precio y datos logísticos se leen del catálogo en el servidor. Nada de lo que hagas acá modifica los productos.">
        <label className="relative block">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-white/40" aria-hidden />
          <span className="sr-only">Buscar productos</span>
          <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Buscar por nombre o SKU…" className={`${adminControlClassName} h-10 pl-9`} />
        </label>
        {searchError ? <p role="alert" className="mt-2 text-sm text-red-200">{searchError}</p> : null}
        <div className="mt-2 max-h-64 overflow-y-auto rounded-xl border border-white/8" aria-busy={searching}>
          {results.length === 0 ? <p className="p-3 text-sm text-white/55">{searching ? "Buscando…" : "Sin resultados."}</p> : (
            <ul>
              {results.map((product) => (
                <li key={product.id} className="border-t border-white/8 px-3 py-2 first:border-t-0">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-bold text-white">{product.name}{!product.active ? <span className="ml-2 text-xs text-white/50">(inactivo)</span> : null}</p>
                      <p className="text-xs text-white/55">{formatCents(product.priceCents)} · {product.weightG == null ? "sin peso" : formatGrams(product.weightG)} · {product.lengthCm && product.widthCm && product.heightCm ? `${formatNumber(product.lengthCm)} × ${formatNumber(product.widthCm)} × ${formatNumber(product.heightCm)} cm` : "sin medidas"}{product.sku ? ` · ${product.sku}` : ""}</p>
                    </div>
                    {product.variants.length === 0 ? <AdminButton size="sm" icon={<PackagePlus className="size-3.5" />} onClick={() => apply({ type: "add_item", product, variantId: null })}>Agregar</AdminButton> : null}
                  </div>
                  {product.variants.length > 0 ? (
                    <div className="mt-1.5 flex flex-wrap gap-1.5">
                      {product.variants.map((variant) => (
                        <AdminButton key={variant.id} size="sm" variant="ghost" onClick={() => apply({ type: "add_item", product, variantId: variant.id })}>+ {variant.name}{variant.weightG == null ? " (sin peso)" : ""}</AdminButton>
                      ))}
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </div>

        {items.length === 0 ? <p className="mt-3 text-sm text-white/55">Sin productos agregados.{simulationMode === "manual" ? " En modo manual podés simular un paquete físico medido cargando medidas y peso." : ""}</p> : (
          <div className="relative mt-3 overflow-x-auto rounded-xl border border-white/8">
            <table className="w-full min-w-[760px] border-collapse text-left text-sm">
              <thead><tr className="bg-white/[0.04] text-10px font-black uppercase tracking-widest text-white/60">
                <th scope="col" className="px-3 py-2">Producto</th><th scope="col" className="px-3 py-2 text-right">Precio</th><th scope="col" className="px-3 py-2">Medidas</th><th scope="col" className="px-3 py-2 text-right">Peso</th><th scope="col" className="px-3 py-2">Cantidad</th><th scope="col" className="px-3 py-2">Costo unit. (opcional)</th><th scope="col" className="px-3 py-2"><span className="sr-only">Quitar</span></th>
              </tr></thead>
              <tbody>
                {items.map((item) => (
                  <tr key={item.key} className="border-t border-white/8 text-white/85">
                    <td className="px-3 py-2 font-bold text-white">{item.name}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{formatCents(item.priceCents)}</td>
                    <td className="px-3 py-2 tabular-nums">{item.lengthCm && item.widthCm && item.heightCm ? `${formatNumber(item.lengthCm)} × ${formatNumber(item.widthCm)} × ${formatNumber(item.heightCm)} cm` : <span className="text-amber-200">Incompletas</span>}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{item.weightG == null ? <span className="text-amber-200">Sin peso</span> : formatGrams(item.weightG)}</td>
                    <td className="px-3 py-2">
                      <div className="flex items-center gap-1">
                        <AdminButton size="icon" variant="ghost" aria-label={`Restar una unidad de ${item.name}`} disabled={item.quantity <= 1} onClick={() => apply({ type: "set_quantity", key: item.key, quantity: item.quantity - 1 })}><Minus className="size-3.5" /></AdminButton>
                        <span className="w-8 text-center tabular-nums" aria-label={`Cantidad de ${item.name}`}>{item.quantity}</span>
                        <AdminButton size="icon" variant="ghost" aria-label={`Sumar una unidad de ${item.name}`} disabled={item.quantity >= 999} onClick={() => apply({ type: "set_quantity", key: item.key, quantity: item.quantity + 1 })}><Plus className="size-3.5" /></AdminButton>
                      </div>
                    </td>
                    <td className="px-3 py-2"><input aria-label={`Costo unitario de ${item.name}`} value={item.unitCost} inputMode="decimal" placeholder="Sin dato" onChange={(event) => apply({ type: "set_unit_cost", key: item.key, value: event.target.value })} className={`${adminControlClassName} h-8 w-28 px-2 text-xs`} /></td>
                    <td className="px-3 py-2 text-right"><AdminButton size="icon" variant="ghost" aria-label={`Quitar ${item.name}`} onClick={() => apply({ type: "remove_item", key: item.key })}><Trash2 className="size-4" /></AdminButton></td>
                  </tr>
                ))}
              </tbody>
              <tfoot><tr className="border-t border-white/12 text-sm font-black text-white">
                <td className="px-3 py-2">Subtotal</td><td className="px-3 py-2 text-right tabular-nums">{formatCents(subtotal)}</td><td /><td className="px-3 py-2 text-right tabular-nums">{totalWeight == null ? "—" : formatGrams(totalWeight)}</td><td colSpan={3} />
              </tr></tfoot>
            </table>
          </div>
        )}
      </AdminSection>

      {simulationMode === "manual" ? (
        <AdminSection
          title={items.length === 0 ? "Paquete físico medido" : "Correcciones manuales"}
          eyebrow={items.length === 0 ? "Sin productos del catálogo" : "Basada en productos reales"}
          compact
          description={items.length === 0
            ? "Simulación de un paquete que mediste y pesaste: no se valida contenido porque no hay productos seleccionados."
            : "Se toman como finales (sin embalaje adicional) pero NO anulan los controles: varios bultos, productos fuera de límite, paquetes donde algún producto no entra o pesos menores a los productos se rechazan. No modifican el catálogo."}
          actions={<AdminButton size="sm" variant="ghost" icon={<RotateCcw className="size-3.5" />} onClick={() => apply({ type: "reset_manual" })}>Restablecer valores automáticos</AdminButton>}>
          <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-6">
            {input(manual.lengthCm, (value) => setManualField("lengthCm", value), "Largo", { suffix: "cm" })}
            {input(manual.widthCm, (value) => setManualField("widthCm", value), "Ancho", { suffix: "cm" })}
            {input(manual.heightCm, (value) => setManualField("heightCm", value), "Alto", { suffix: "cm" })}
            {input(manual.weightG, (value) => setManualField("weightG", value), "Peso", { suffix: "g", inputMode: "numeric" })}
            {input(manual.declaredValue, (value) => setManualField("declaredValue", value), "Valor declarado", { suffix: "$" })}
            {input(manual.parcels, (value) => setManualField("parcels", value), "Bultos", { inputMode: "numeric" })}
          </div>
          <p className="mt-2 text-xs text-white/45">{items.length === 0 ? "Cargá largo, ancho, alto y peso del paquete." : "Dejá vacías las medidas para usar las estimadas del catálogo."} Con más de un bulto no se estima importe (no hay política validada).</p>
        </AdminSection>
      ) : null}

      <details className="rounded-2xl border border-white/10 bg-white/3 p-4">
        <summary className="cursor-pointer text-sm font-black text-white">Política comercial experimental (bonificaciones y rentabilidad)</summary>
        <div className="mt-2 space-y-1 text-xs text-white/60">
          <p><strong className="text-amber-200">Configuración comercial vigente no verificada.</strong> El simulador no lee ni modifica la configuración comercial de la tienda (envío gratis, bonificaciones, Envío BEYONIX).</p>
          <p>Los valores de esta sección son <strong className="text-white/80">parámetros experimentales</strong> que cargás vos para evaluar escenarios: no son reglas vigentes.</p>
        </div>
        <div className="mt-3 grid gap-3 sm:grid-cols-3 lg:grid-cols-5">
          {input(policy.fixedBonus, setPolicyField("fixedBonus"), "Bonificación fija", { suffix: "$" })}
          {input(policy.percentBonus, setPolicyField("percentBonus"), "Bonificación", { suffix: "%" })}
          {input(policy.maxBonus, setPolicyField("maxBonus"), "Tope de bonificación", { suffix: "$" })}
          {input(policy.freeThreshold, setPolicyField("freeThreshold"), "Umbral envío gratis", { suffix: "$" })}
          {input(policy.safetyMargin, setPolicyField("safetyMargin"), "Margen de seguridad", { suffix: "%" })}
          {input(policy.minCharge, setPolicyField("minCharge"), "Mínimo a cobrar", { suffix: "$" })}
          {input(policy.maxProfitShare, setPolicyField("maxProfitShare"), "Máx. del margen para el envío", { suffix: "%" })}
          {input(policy.commissions, setPolicyField("commissions"), "Comisiones conocidas", { suffix: "$" })}
          {input(policy.packagingCost, setPolicyField("packagingCost"), "Costo de embalaje", { suffix: "$" })}
          {input(policy.discounts, setPolicyField("discounts"), "Descuentos aplicados", { suffix: "$" })}
        </div>
      </details>

      <AdminSection title="Resultado" eyebrow="Estimación" compact aria-live="polite">
        {invalidFields.length > 0 ? <p role="alert" className="text-sm text-red-200">Revisá estos valores: {invalidFields.join(", ")}.</p>
          : !ready ? <p className="text-sm text-white/55">Completá tarifa, código postal y productos (o medidas manuales) para calcular.</p>
          : !result && !currentError ? <p role="status" className="text-sm text-white/60">Calculando…</p>
          : currentError ? <p role="alert" className="text-sm text-red-200">{currentError}</p>
          : result ? <div className="space-y-4">
            {current?.evidence ? <EvidenceNote evidence={current.evidence} /> : null}
            <QuoteResultView result={result} quoting={quoting} />
            {(result.parcel?.parcels ?? manualOverrides.parcels ?? 1) === 1 ? <RegisterQuoteButton overview={overview} onSaved={onEvidenceSaved} scenario={{
              tariffId, service, deliveryMode, postalCode: request.destination.postalCode, provinceCode: destination.provinceCode, contentValueCents: result.declaredValueCents,
              dims: result.parcel?.dims ?? (manualOverrides.lengthCm && manualOverrides.widthCm && manualOverrides.heightCm ? [manualOverrides.lengthCm, manualOverrides.widthCm, manualOverrides.heightCm] : null),
              weightG: result.parcel?.realWeightG ?? manualOverrides.weightG,
            }} /> : null}
          </div> : null}
      </AdminSection>

      <AdminSection title="Comparar con MiCorreo y guardar" eyebrow="Calibración" compact>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
          {input(observation.amount, (value) => apply({ type: "set_observation", patch: { amount: value } }), "Importe observado en MiCorreo", { suffix: "$", placeholder: "Ej.: 11.785" })}
          {input(observation.observedOn, (value) => apply({ type: "set_observation", patch: { observedOn: value } }), "Fecha de la cotización", { inputMode: "text", placeholder: "AAAA-MM-DD" })}
          {input(observation.source, (value) => apply({ type: "set_observation", patch: { source: value } }), "Fuente", { inputMode: "text" })}
          {input(observation.minDays, (value) => apply({ type: "set_observation", patch: { minDays: value } }), "Plazo informado mín.", { suffix: "días", inputMode: "numeric" })}
          {input(observation.maxDays, (value) => apply({ type: "set_observation", patch: { maxDays: value } }), "Plazo informado máx.", { suffix: "días", inputMode: "numeric" })}
        </div>
        <label className="mt-3 block"><span className="mb-1 block text-10px font-black uppercase tracking-wider text-white/55">Notas</span>
          <input value={observation.notes} maxLength={1000} onChange={(event) => apply({ type: "set_observation", patch: { notes: event.target.value } })} className={`${adminControlClassName} h-9 px-3`} />
        </label>
        {staleObservation ? (
          <div role="alert" className="mt-3 flex flex-wrap items-center gap-3 rounded-xl border border-amber-300/30 bg-amber-400/8 p-3 text-sm text-amber-100">
            <span>El importe observado se cargó para otro escenario (cambiaron destino, contenido, servicio o medidas). No se compara ni se guarda hasta confirmarlo.</span>
            <AdminButton size="sm" variant="ghost" onClick={() => apply({ type: "confirm_observation_scenario" })}>Corresponde a este escenario</AdminButton>
          </div>
        ) : null}
        {comparison && result?.price ? (
          <div className="mt-4 grid gap-4 rounded-xl border border-white/8 p-3 sm:grid-cols-3 lg:grid-cols-6">
            <KeyValue label="Estimación BEYONIX" value={formatCents(result.price.carrierCostCents)} help="Costo estimado Correo (sin margen)" />
            <KeyValue label="Cotización MiCorreo" value={formatCents(referenceCents)} help="Observada manualmente" />
            <KeyValue label="Diferencia" value={formatSignedCents(comparison.differenceCents)} />
            <KeyValue label="Desviación" value={formatDeviation(comparison.deviationBp)} />
            <KeyValue label="Resultado" value={comparison.direction === "over" ? "Sobreestimación" : comparison.direction === "under" ? "Subestimación" : "Coincide"} />
            <KeyValue label="Absorbería BEYONIX" value={formatCents(comparison.absorbedCents)} help="Observado − importe al cliente" />
          </div>
        ) : null}
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <AdminButton variant="primary" icon={<Save className="size-4" />} disabled={!result || result.status !== "quoted" || saving || quoting || staleObservation || selectedTariff?.status === "draft"} onClick={() => void save()}>
            {saving ? "Guardando…" : referenceCents ? "Guardar simulación y observación" : "Guardar simulación"}
          </AdminButton>
          {selectedTariff?.status === "draft" ? <p className="text-sm text-amber-200">Con un borrador sólo se previsualiza: publicá la tarifa para guardar.</p> : null}
          {visibleSaveMessage ? <p role="status" data-save-message className="text-sm text-emerald-200">{visibleSaveMessage}</p> : null}
          {saveError ? <p role="alert" className="text-sm text-red-200">{saveError}</p> : null}
        </div>
        {visibleDuplicate ? (
          <div role="alert" data-duplicate-warning className="mt-3 rounded-xl border border-amber-300/30 bg-amber-400/8 p-3 text-sm text-amber-100">
            <p><strong>Posible duplicado.</strong> {visibleDuplicate.message}</p>
            <p className="mt-1 text-amber-100/80">Si es una nueva medición legítima (otra consulta a MiCorreo), registrala como repetición confirmada: se conserva, se identifica como repetición y las métricas ponderadas por escenario no la cuentan dos veces.</p>
            <div className="mt-2 flex flex-wrap gap-2">
              <AdminButton size="sm" variant="ghost" onClick={() => setDuplicate(null)}>No guardar</AdminButton>
              <AdminButton size="sm" disabled={saving} onClick={() => void save(true)}>Registrar como repetición confirmada</AdminButton>
            </div>
          </div>
        ) : null}
      </AdminSection>

      <AdminModal
        open={pendingTransition !== null}
        title="Se van a descartar datos"
        description="Este cambio no es compatible con los datos cargados."
        compact
        onClose={() => setPendingTransition(null)}
        footer={
          <div className="flex flex-wrap justify-end gap-2">
            <AdminButton variant="ghost" onClick={() => setPendingTransition(null)}>Cancelar</AdminButton>
            <AdminButton variant="primary" onClick={confirmTransition}>Descartar y continuar</AdminButton>
          </div>
        }
      >
        <ul className="list-disc space-y-1 pl-5 text-sm text-white/80">
          {pendingTransition?.losses.map((loss) => <li key={loss}>Se descartan {loss}.</li>)}
        </ul>
      </AdminModal>
    </div>
  )
}

/** Mensaje según lo que el servidor persistió (F-03). */
function savedMessage(saved: SaveSimulationResponse): string {
  if (saved.replayed) return "Esta solicitud ya se había procesado: no se guardó nada nuevo."
  if (!saved.observationId) return "Simulación guardada en el historial."
  if (saved.repeatOfObservationId) return "Simulación guardada y cotización registrada como repetición confirmada de una observación anterior."
  return "Simulación y cotización observada nueva guardadas en el historial."
}

/** Respuesta 409 de posible duplicado de una cotización observada. */
function readDuplicate(body: unknown): DuplicateWarning | null {
  if (typeof body !== "object" || body === null || !("code" in body) || body.code !== "OBSERVATION_POSSIBLE_DUPLICATE") return null
  const message = "error" in body && typeof body.error === "string" ? body.error : "Ya hay una cotización equivalente registrada."
  const observedOn = "duplicate" in body && typeof body.duplicate === "object" && body.duplicate !== null && "observedOn" in body.duplicate && typeof body.duplicate.observedOn === "string" ? body.duplicate.observedOn : null
  return { message, observedOn }
}

const STATUS_LABELS: Record<QuoteResult["status"], string> = {
  quoted: "Estimación calculada",
  insufficient_configuration: "Configuración insuficiente",
  unsupported: "Escenario no soportado",
  invalid_input: "Datos inválidos",
}

export function QuoteResultView({ result, quoting = false }: { result: QuoteResult; quoting?: boolean }) {
  const price = result.price
  const parcel = result.parcel
  const pending = coverageNotice(result)
  return (
    <div className={`space-y-4 ${quoting ? "opacity-70" : ""}`}>
      <p className={`text-sm font-black ${result.status === "quoted" ? "text-emerald-200" : "text-amber-200"}`}>{STATUS_LABELS[result.status]}{quoting ? " · recalculando…" : ""}</p>
      {pending ? <CoveragePending message={pending} /> : result.errors.length > 0 ? <ul className="space-y-1">{result.errors.map((issue) => <li key={issue.code} className="text-sm text-red-200">{issue.message}</li>)}</ul> : null}
      {price ? (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
          <KeyValue label="1 · Costo estimado Correo" value={formatCents(price.carrierCostCents)} help="Comparable con MiCorreo" />
          <KeyValue label="2 · Margen de seguridad" value={formatCents(price.safetyMarginCents)} />
          <KeyValue label="Costo logístico estimado" value={formatCents(price.logisticCostCents)} />
          <KeyValue label="3 · Bonificación BEYONIX" value={formatCents(price.bonusCents)} help={price.bonusReason === "none" ? "Sin bonificación" : price.bonusReason === "free_shipping_threshold" ? "Por umbral de envío gratis" : price.bonusReason === "fixed" ? "Bonificación fija" : "Bonificación porcentual"} />
          <KeyValue label="4 · Importe estimado al cliente" value={formatCents(price.customerAmountCents)} />
        </div>
      ) : null}
      <div className="grid gap-4 sm:grid-cols-3 lg:grid-cols-6">
        <KeyValue label="Zona" value={result.zone ? `${result.zone.name}` : "—"} help={result.zone ? `Regla ${result.zone.ruleId}` : undefined} />
        <KeyValue label="Modalidad" value={parcel ? (parcel.basis === "physical_package" ? "Paquete físico medido" : "Productos del catálogo") : "—"} />
        <KeyValue label="Regla tarifaria" value={result.rateRuleId ?? "—"} />
        <KeyValue label="Peso de productos" value={parcel?.basis === "physical_package" ? "—" : formatGrams(parcel?.productsWeightG)} />
        <KeyValue label="Peso de embalaje" value={parcel?.basis === "physical_package" ? "—" : formatGrams(parcel?.packagingWeightG)} help={parcel?.weightSource === "manual" ? "Implícito en el peso manual" : undefined} />
        <KeyValue label="Peso final" value={formatGrams(parcel?.realWeightG)} help={parcel ? (parcel.weightSource === "manual" ? "Cargado manualmente" : "Catálogo + embalaje") : undefined} />
        <KeyValue label="Peso volumétrico" value={formatGrams(parcel?.volumetricWeightG)} />
        <KeyValue label="Peso facturable" value={formatGrams(parcel?.billableWeightG)} />
        <KeyValue label="Volumen" value={parcel ? `${formatNumber(parcel.volumeCm3)} cm³` : "—"} />
        <KeyValue label="Medidas a declarar" value={parcel ? `${parcel.dims.map(formatNumber).join(" × ")} cm` : "—"} help={parcel ? `${parcel.source === "manual" ? "Corregidas manualmente" : parcel.source === "box" ? `Caja ${parcel.boxCode}` : parcel.approximate ? "Estimación aproximada" : "Catálogo"}${parcel.physicalDims && parcel.physicalDims.join() !== parcel.dims.join() ? ` · físicas ${parcel.physicalDims.map(formatNumber).join(" × ")} cm` : ""}` : undefined} />
        <KeyValue label="Bultos" value={parcel?.parcels ?? "—"} />
        <KeyValue label="Valor declarado" value={formatCents(result.declaredValueCents)} />
        <KeyValue label="Plazo configurado" value={result.eta && (result.eta.minDays != null || result.eta.maxDays != null) ? `${result.eta.minDays ?? "?"} a ${result.eta.maxDays ?? "?"} días hábiles` : "—"} />
        <KeyValue label="Tarifa" value={`${result.tariff.name}${result.tariff.versionNumber ? ` v${result.tariff.versionNumber}` : ""}`} />
        {price ? <KeyValue label="Base + recargos + seguro" value={`${formatCents(price.baseCents)} + ${formatCents(price.extraWeightCents + price.fixedSurchargeCents + price.percentSurchargeCents + price.additionalCostCents)} + ${formatCents(price.insuranceCents)}`} /> : null}
      </div>
      {result.profitability ? (
        <div className="rounded-xl border border-white/8 p-3">
          <p className="mb-2 text-xs font-black uppercase tracking-wider text-white/60">Rentabilidad estimada {result.profitability.status === "incomplete" ? <span className="text-amber-200">· información incompleta</span> : null}</p>
          <div className="grid gap-3 sm:grid-cols-4 lg:grid-cols-8">
            <KeyValue label="Subtotal de venta" value={formatCents(result.profitability.salesSubtotalCents)} />
            <KeyValue label="Costo de adquisición" value={formatCents(result.profitability.acquisitionCostCents)} />
            <KeyValue label="Descuentos" value={formatCents(result.profitability.discountsCents)} />
            <KeyValue label="Margen bruto" value={formatCents(result.profitability.grossMarginCents)} />
            <KeyValue label="Comisiones" value={formatCents(result.profitability.commissionsCents)} />
            <KeyValue label="Embalaje" value={formatCents(result.profitability.packagingCents)} />
            <KeyValue label="Bonificación logística" value={formatCents(result.profitability.shippingBonusCents)} />
            <KeyValue label="Margen restante" value={formatCents(result.profitability.remainingMarginCents)} />
          </div>
          {result.profitability.missing.length > 0 ? <p className="mt-2 text-xs text-amber-200">Falta: {result.profitability.missing.join(", ")}.</p> : null}
        </div>
      ) : null}
      {result.zone ? (
        <details className="rounded-xl border border-white/8 p-3">
          <summary className="cursor-pointer text-sm font-black text-white">Regla geográfica aplicada</summary>
          <p className="mt-2 text-sm text-white/75">{result.zone.explanation}</p>
          {result.zone.discarded.length > 0 ? (
            <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-white/60">
              {result.zone.discarded.map((item) => <li key={item.rule}>Descartada: {item.rule} — {item.reason}.</li>)}
            </ul>
          ) : <p className="mt-2 text-xs text-white/50">Ninguna otra regla coincidía con el destino.</p>}
        </details>
      ) : null}
      {result.warnings.length > 0 ? <ul className="space-y-1">{result.warnings.map((issue) => <li key={issue.code} className="text-xs text-amber-200">{issue.message}</li>)}</ul> : null}
      <details className="rounded-xl border border-white/8 p-3">
        <summary className="cursor-pointer text-sm font-black text-white">Procedimiento de cálculo</summary>
        <ol className="mt-2 list-decimal space-y-1 pl-5 text-sm text-white/75">{result.steps.map((step, index) => <li key={index}>{step}</li>)}</ol>
        <p className="mt-2 text-xs text-white/45">Importes calculados en centavos enteros, sin redondeos de coma flotante.</p>
      </details>
    </div>
  )
}
