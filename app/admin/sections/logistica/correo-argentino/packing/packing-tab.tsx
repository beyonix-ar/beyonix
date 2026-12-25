"use client"

import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import Image from "next/image"
import { Boxes, ClipboardCheck, Columns3, Minus, Package, PencilRuler, Plus, Printer, RefreshCw, RotateCcw, Scale, Search, ShieldCheck, Trash2, TriangleAlert } from "lucide-react"

import { adminControlClassName, AdminBadge, AdminButton, AdminEmptyState, AdminInfoBlock, AdminSection, AdminSelect, AdminSkeleton } from "@/app/admin/components/admin-controls"
import { AdminTerritorialFields } from "@/app/admin/components/territorial-fields"
import { useTerritorialSelector } from "@/hooks/use-territorial-selector"
import { printHtmlDocument } from "@/lib/barcodes/print-labels"
import { toCorreoArgentinoProvinceCode } from "@/lib/correo-argentino/provinces"
import type { OverviewResponse } from "@/lib/correo-argentino/simulator/api-types"
import type { CatalogProductView } from "@/lib/correo-argentino/simulator/server"
import type { PackageDraft } from "@/lib/correo-argentino/simulator/scenario-state"
import { CORREO_SIM_DELIVERY_MODE_LABELS, CORREO_SIM_DELIVERY_MODES, CORREO_SIM_SERVICE_LABELS, CORREO_SIM_SERVICES } from "@/lib/correo-argentino/simulator/types"
import { normalizePostalCode } from "@/lib/correo-argentino/simulator/zones"
import type { PackingResponse } from "@/lib/packing/api-types"
import type { ShippingBreakdown } from "@/lib/shipping/shipping-breakdown"
import { buildAssemblyDocument, separatorList } from "@/lib/packing/print"
import { PROFILE_LABELS } from "@/lib/packing/config"
import { ASSESSMENT_LABELS, isPlausibleMeasurement, METHOD_LABELS, VOLUME_PARTS, WEIGHT_PARTS } from "@/lib/packing/summary"
import type { AssessmentLevel, ManualPackage, PackedPackage, PackingMode, PackingRuleValues } from "@/lib/packing/types"
import { formatDims, formatNumber, formatWeight } from "@/lib/packing/units"
import { adminJson, decimalInput, defaultTariffId, errorMessage, provinceFromTariff, formatCents, formatDateTime, parseDecimal, parseInteger, SIM_API } from "../correo-sim-client"
import { CoveragePending, EvidenceNote } from "../coverage-table"
import { RegisterQuoteButton } from "../register-quote"
import { KeyValue } from "../sim-ui"
import { BoxesDialog, CorrectionDialog, Field, RuleDialog, type PackingLine } from "./packing-dialogs"
import { AssumptionsEditor, CalibrationPanel, ConfigFileActions, LocalCopiesBanner, ReviewDialog } from "./packing-setup"
import { ShippingBreakdownDetails } from "../../shipping-breakdown-details"
import { usePackingConfig, type PackingConfigStore } from "./use-packing-config"

const PackageViewer = lazy(() => import("./package-viewer"))

const NO_MANUAL = { length: "", width: "", height: "", weight: "" }
const lineKey = (line: Pick<PackingLine, "productId" | "variantId">) => `${line.productId}:${line.variantId ?? "-"}`

/** Sólo casos inequívocos: CPA (la letra es la provincia) y el rango de CABA. Lo demás lo elige la persona. */
export function provinceFromPostalCode(value: string): string | null {
  const postal = normalizePostalCode(value)
  if (!postal) return null
  if (postal.provinceFromCpa) return postal.provinceFromCpa
  const code = Number(postal.postalCode)
  return code >= 1000 && code <= 1439 ? "C" : null
}

type Origin = "auto" | "estimated" | "edited" | "local" | "measured"
const ORIGIN: Record<Origin, { label: string; tone: "info" | "warning" | "success" }> = {
  auto: { label: "Automático", tone: "info" }, estimated: { label: "Estimado", tone: "warning" }, edited: { label: "Estimación manual", tone: "warning" }, local: { label: "Medición local", tone: "warning" }, measured: { label: "Medido", tone: "success" },
}
const LEVEL_TONE: Record<AssessmentLevel, "success" | "info" | "warning" | "danger"> = { confirmed: "success", estimated: "info", review: "warning", geometric: "danger" }

/** Destino y servicio de esta sesión del navegador, por administrador. No es configuración: si falla, se pide de nuevo. */
interface SessionDestination { postalCode: string; province: string; locality: string; service: string; deliveryMode: string }
const sessionKey = (owner: NonNullable<PackingConfigStore["owner"]>) => `beyonix-packing-destination:${owner.context}:${owner.adminId}`
function readDestination(owner: PackingConfigStore["owner"]): SessionDestination {
  const empty: SessionDestination = { postalCode: "", province: "", locality: "", service: CORREO_SIM_SERVICES[0], deliveryMode: CORREO_SIM_DELIVERY_MODES[0] }
  if (!owner) return empty
  try {
    const value: unknown = JSON.parse(window.sessionStorage.getItem(sessionKey(owner)) ?? "null")
    if (typeof value !== "object" || value === null) return empty
    const field = (name: keyof SessionDestination, allowed?: readonly string[]) => { const raw: unknown = Reflect.get(value, name); return typeof raw === "string" && raw.length <= 120 && (!allowed || allowed.includes(raw)) ? raw : empty[name] }
    return { postalCode: field("postalCode"), province: field("province"), locality: field("locality"), service: field("service", CORREO_SIM_SERVICES), deliveryMode: field("deliveryMode", CORREO_SIM_DELIVERY_MODES) }
  } catch {
    return empty
  }
}

const Metric = ({ label, value, origin, help }: { label: string; value: ReactNode; origin?: Origin; help?: string }) => (
  <KeyValue label={label} help={help} value={<span className="inline-flex flex-wrap items-center gap-1.5">{value}{origin ? <AdminBadge className="tracking-wider" tone={ORIGIN[origin].tone} data-origin={origin}>{ORIGIN[origin].label}</AdminBadge> : null}</span>} />
)

function Thumb({ src, name }: { src: string | null; name: string }) {
  return src
    ? <Image src={src} alt="" width={40} height={40} className="size-10 shrink-0 rounded-lg bg-white object-contain" />
    : <span role="img" aria-label={`${name}: sin imagen`} className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-white/8 text-white/40"><Package className="size-5" aria-hidden /></span>
}

const catalogOf = ({ weightG, lengthCm, widthCm, heightCm }: PackingLine["catalog"]) => ({ weightG, lengthCm, widthCm, heightCm })

function toLine(product: CatalogProductView): PackingLine {
  const variants = product.variants.filter((variant) => variant.active).map((variant) => ({ id: variant.id, name: variant.name, imageUrl: variant.imageUrl, catalog: catalogOf(variant) }))
  const first = variants[0]
  return {
    productId: product.id, variantId: first?.id ?? null, categoryId: product.categoryId, name: product.name, imageUrl: first?.imageUrl ?? product.imageUrl, quantity: 1, priceCents: product.priceCents,
    catalog: first?.catalog ?? catalogOf(product), variants, simulationRule: null,
  }
}

const NO_MEASURE = { weight: "", length: "", width: "", height: "", materials: "" }

/** Registro de un armado real. Lo firma el servidor y se reutiliza sólo en armados físicamente iguales. */
function MeasurementEditor({ pack, alternativeId, request, store }: { pack: PackedPackage; alternativeId: string; /** null mientras se recalcula. */ request: string | null; store: PackingConfigStore }) {
  const [form, setForm] = useState(NO_MEASURE)
  const [confirmed, setConfirmed] = useState(false)
  const [error, setError] = useState("")
  const weightG = parseInteger(form.weight)
  const sides = [form.length, form.width, form.height]
  const outer = sides.map(parseDecimal)
  const anySide = sides.some((side) => side.trim() !== "")
  const badSides = anySide && outer.some((side) => side == null)
  const { measured } = pack.weight
  const set = (field: keyof typeof NO_MEASURE) => (value: string) => setForm((current) => ({ ...current, [field]: value }))
  const submit = async () => {
    setError("")
    if (!weightG || !request) return
    if (!isPlausibleMeasurement(weightG, pack.productsWeightG, pack.container !== "own_packaging")) {
      setError(`No puede ser: los productos solos pesan ${formatWeight(pack.productsWeightG)}. Revisá la balanza o el peso del catálogo.`)
      return
    }
    const problem = await store.record({ request: JSON.parse(request), alternativeId, packageIndex: pack.index, signature: pack.signature, weightG, outer: anySide ? outer.map(Number) : null, materials: form.materials.trim() || null })
    if (problem) { setError(problem); return }
    setForm(NO_MEASURE)
    setConfirmed(false)
  }
  // No se borra: deja de aplicarse y queda en el historial.
  const discard = async () => setError(await store.save((current) => ({ ...current, measurements: current.measurements.map((item) => (item.signature === pack.signature ? { ...item, active: false } : item)) })) ?? "")
  return (
    <details className="mt-4 border-t border-white/10 pt-4" data-measurement>
      <summary className="cursor-pointer text-sm font-bold text-white/80 hover:text-sky-300">{measured ? (measured.origin === "server" ? "Medición registrada" : "Medición local, sin registrar") : "¿Ya lo armaste? Registrar peso y medidas reales"}</summary>
      <form className="mt-3 space-y-3" onSubmit={(event) => { event.preventDefault(); void submit() }}>
        <p className="text-sm text-white/70">{measured
          ? `${formatWeight(measured.weightG)}${measured.outer ? `, ${formatDims(measured.outer)}` : ""}, ${measured.origin === "server" ? `${METHOD_LABELS[measured.method]}${measured.recordedBy ? ` (${measured.recordedBy})` : ""} el ${formatDateTime(measured.recordedAt)}.` : "guardada sólo en este navegador. No está registrada en el sistema: nadie más la ve y no cuenta como comprobada."}`
          : "Pesalo completo, con caja y cinta. Se va a usar cada vez que se repita este mismo armado; si cambia un producto, la caja o los materiales, deja de usarse."}</p>
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          <Field label="Peso en balanza (g)" value={form.weight} inputMode="numeric" invalid={form.weight.trim() !== "" && !weightG} placeholder={String(pack.weightG)} onChange={set("weight")} />
          <Field label="Largo real (cm)" value={form.length} invalid={badSides && outer[0] == null} placeholder={decimalInput(pack.outer[0])} onChange={set("length")} />
          <Field label="Ancho real (cm)" value={form.width} invalid={badSides && outer[1] == null} placeholder={decimalInput(pack.outer[1])} onChange={set("width")} />
          <Field label="Alto real (cm)" value={form.height} invalid={badSides && outer[2] == null} placeholder={decimalInput(pack.outer[2])} onChange={set("height")} />
          <div className="col-span-2 md:col-span-4"><Field label="Materiales usados (opcional)" value={form.materials} inputMode="text" placeholder="Por ejemplo: papel kraft y burbuja" onChange={set("materials")} /></div>
        </div>
        <label className="flex cursor-pointer items-start gap-2 text-sm text-white/80"><input type="checkbox" className="mt-0.5 size-4 shrink-0 cursor-pointer accent-sky-400" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />{pack.container === "own_packaging" ? "Lo medí tal como se despacha, sin otra caja" : `Lo armé como indica la guía, en: ${pack.containerLabel}`}</label>
        <div className="flex flex-wrap gap-2">
          <AdminButton type="submit" size="sm" icon={<Scale className="size-3.5" />} disabled={!weightG || badSides || !confirmed || !request || store.saving}>Registrar medición</AdminButton>
          {measured ? <AdminButton type="button" size="sm" variant="ghost" disabled={store.saving} onClick={() => void discard()}>Dejar de usar</AdminButton> : null}
        </div>
        {error ? <p role="alert" className="text-sm font-bold text-red-200">{error}</p> : null}
      </form>
    </details>
  )
}

interface PackingTabProps {
  /** motor: ajustes y cajas (Configuración avanzada), con la misma configuración que usa el simulador. */
  view?: "simulador" | "motor"
  overview: OverviewResponse
  readyTariff?: { id: string; at: number } | null
  onEvidenceSaved: () => Promise<void>
  /** Armado vigente en pantalla, para guardarlo o compararlo. null: no hay uno listo. */
  onPackage?: (draft: PackageDraft | null) => void
  onNavigate?: (place: "motor") => void
}

export default function PackingTab(props: PackingTabProps) {
  const store = usePackingConfig()
  // El espacio de trabajo se monta con la configuración ya leída: así recupera el destino de la sesión.
  return store.config ? <PackingWorkspace {...props} store={store} /> : <AdminSkeleton rows={6} />
}

function PackingWorkspace({ view = "simulador", overview, store, readyTariff = null, onEvidenceSaved, onPackage, onNavigate }: PackingTabProps & { store: PackingConfigStore }) {
  const [session] = useState(() => readDestination(store.owner))
  const tariffs = overview.tariffs.filter((tariff) => tariff.status !== "archived")
  const [lines, setLines] = useState<PackingLine[]>([])
  const [search, setSearch] = useState("")
  const [results, setResults] = useState<{ query: string; products: CatalogProductView[] } | null>(null)
  const [searchError, setSearchError] = useState("")
  const territorial = useTerritorialSelector(session)
  const { postalCode, locality } = territorial
  const [tariffId, setTariffId] = useState(readyTariff?.id ?? defaultTariffId(overview) ?? "")
  const [seenReady, setSeenReady] = useState(readyTariff)
  if (readyTariff !== seenReady) {
    setSeenReady(readyTariff)
    if (readyTariff) setTariffId(readyTariff.id)
  }
  const [service, setService] = useState(session.service)
  const [deliveryMode, setDeliveryMode] = useState(session.deliveryMode)
  const [mode, setMode] = useState<PackingMode>("auto")
  const [boxId, setBoxId] = useState("")
  const [extraProtection, setExtraProtection] = useState("")
  const [editing, setEditing] = useState(false)
  const [manual, setManual] = useState(NO_MANUAL)
  const [comparing, setComparing] = useState(false)
  const [dialog, setDialog] = useState<{ kind: "rule" | "correction"; key: string } | { kind: "boxes" } | { kind: "review" } | null>(null)
  const [refreshCount, setRefreshCount] = useState(0)
  const [response, setResponse] = useState<{ key: string; data: PackingResponse<ShippingBreakdown> } | null>(null)
  const [failure, setFailure] = useState<{ key: string; message: string } | null>(null)
  const [chosen, setChosen] = useState<{ key: string; id: string } | null>(null)
  const [packageIndex, setPackageIndex] = useState(0)
  const [actionError, setActionError] = useState("")
  const sequence = useRef(0)

  const suggestedProvince = provinceFromPostalCode(postalCode) ?? provinceFromTariff(overview, tariffId, postalCode)
  // Sin provincia elegida (catálogo caído) alcanza con la que se deduce del código postal.
  const province = toCorreoArgentinoProvinceCode(territorial.province) ?? suggestedProvince ?? ""
  const parsedManual: ManualPackage = { lengthCm: parseDecimal(manual.length), widthCm: parseDecimal(manual.width), heightCm: parseDecimal(manual.height), weightG: parseInteger(manual.weight) }
  const parsedProtection = extraProtection.trim() === "" || extraProtection.trim() === "0" ? 0 : parseDecimal(extraProtection)
  const invalidManual = (manual.length.trim() !== "" && parsedManual.lengthCm == null) || (manual.width.trim() !== "" && parsedManual.widthCm == null) ||
    (manual.height.trim() !== "" && parsedManual.heightCm == null) || (manual.weight.trim() !== "" && !parsedManual.weightG)
  const invalidProtection = parsedProtection == null || parsedProtection > 20
  const hasManual = Object.values(manual).some((value) => value.trim() !== "")
  const edited = hasManual || boxId !== "" || extraProtection.trim() !== "" || lines.some((line) => line.simulationRule)
  const postal = normalizePostalCode(postalCode)

  const config = store.config!
  const { owner } = store
  useEffect(() => {
    if (!owner) return
    try { window.sessionStorage.setItem(sessionKey(owner), JSON.stringify({ postalCode, province: territorial.province, locality, service, deliveryMode })) } catch { /* Sin almacenamiento, el destino se vuelve a escribir. */ }
  }, [owner, postalCode, territorial.province, locality, service, deliveryMode])
  const requestKey = lines.length > 0 && !invalidManual && !invalidProtection ? JSON.stringify({
    items: lines.map((line) => ({ productId: line.productId, variantId: line.variantId, quantity: line.quantity, simulationRule: line.simulationRule })),
    mode, boxId: mode === "boxes" && boxId ? boxId : null, extraProtectionCm: parsedProtection, manual: hasManual ? parsedManual : null, config,
    quote: tariffId ? { tariffId, service, deliveryMode, destination: { postalCode: postal?.postalCode ?? "", provinceCode: province, locality: locality.trim() || null } } : null,
  }) : null

  // Recalcula con cada cambio: espera corta, cancela lo anterior y descarta respuestas viejas.
  useEffect(() => {
    if (!requestKey) return
    const current = ++sequence.current
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      adminJson<PackingResponse<ShippingBreakdown>>(`${SIM_API}/packing`, { method: "POST", body: requestKey, signal: controller.signal })
        .then((data) => { if (current === sequence.current) { setResponse({ key: requestKey, data }); setFailure(null) } })
        .catch((cause) => { if (current === sequence.current && !controller.signal.aborted) setFailure({ key: requestKey, message: errorMessage(cause, "No se pudo calcular el armado.") }) })
    }, 300)
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [requestKey, refreshCount])

  const query = search.trim()
  useEffect(() => {
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      adminJson<{ products: CatalogProductView[] }>(`${SIM_API}/catalog?q=${encodeURIComponent(query)}`, { signal: controller.signal })
        .then((data) => { setResults({ query, products: data.products }); setSearchError("") })
        .catch((cause) => { if (!controller.signal.aborted) setSearchError(errorMessage(cause, "No se pudo buscar en el catálogo.")) })
    }, 250)
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [query])

  const error = requestKey && failure?.key === requestKey ? failure.message : ""
  const fresh = requestKey !== null && response?.key === requestKey
  const loading = requestKey !== null && !fresh && !error
  // Mientras recalcula se conserva el resultado anterior, atenuado, para que la pantalla no salte.
  const data = lines.length > 0 && !error ? response?.data ?? null : null
  const plan = data?.plan ?? null
  const selectedId = chosen && chosen.key === response?.key ? chosen.id : plan?.recommendedId
  const alternative = plan?.alternatives.find((item) => item.id === selectedId) ?? null
  const logistics = alternative ? data!.logistics[alternative.id] : null
  const pendingCoverage = logistics?.quote?.message?.startsWith("Cobertura pendiente") ? logistics.quote.message : null
  const pack = alternative ? alternative.packages[Math.min(packageIndex, alternative.packages.length - 1)] : null
  const billing = pack && logistics?.billing ? logistics.billing[pack.index - 1] : null
  const manualIssue = plan?.issues.find((issue) => issue.code.startsWith("MANUAL_")) ?? null
  const blocking = plan && (plan.status !== "ok" || plan.partial) ? plan.issues.filter((issue) => issue !== manualIssue) : []
  const activeBoxes = useMemo(() => config.boxes.filter((box) => box.active), [config])

  const packageKey = fresh && pack && alternative?.packages.length === 1 && tariffId && postal && province ? JSON.stringify({
    tariffId, service, deliveryMode, destination: { provinceCode: province, postalCode: postal.postalCode, locality }, dims: pack.declared.dims, weightG: pack.declared.weightG,
    items: lines.map((line) => {
      const item = plan?.items.find((entry) => lineKey(entry) === lineKey(line))
      return {
        key: lineKey(line), productId: line.productId, variantId: line.variantId, name: item?.name ?? line.name, priceCents: line.priceCents, quantity: line.quantity, unitCost: "",
        weightG: item?.weightG ?? line.catalog.weightG, lengthCm: item?.dims?.[0] ?? line.catalog.lengthCm, widthCm: item?.dims?.[1] ?? line.catalog.widthCm, heightCm: item?.dims?.[2] ?? line.catalog.heightCm,
      }
    }),
  }) : null
  useEffect(() => { onPackage?.(packageKey ? JSON.parse(packageKey) as PackageDraft : null) }, [onPackage, packageKey])

  const updateLine = (key: string, change: Partial<PackingLine>) => setLines((current) => current.map((line) => (lineKey(line) === key ? { ...line, ...change } : line)))
  const addProduct = (product: CatalogProductView) => {
    const next = toLine(product)
    setLines((current) => current.some((line) => lineKey(line) === lineKey(next))
      ? current.map((line) => (lineKey(line) === lineKey(next) ? { ...line, quantity: Math.min(999, line.quantity + 1) } : line))
      : [...current, next])
    setSearch("")
  }
  const changeVariant = (line: PackingLine, variantId: number) => {
    const variant = line.variants.find((item) => item.id === variantId)
    if (!variant || variantId === line.variantId) return
    const next = { ...line, variantId, imageUrl: variant.imageUrl, catalog: variant.catalog }
    // Si esa variante ya estaba en el pedido, se suman las cantidades.
    setLines((current) => {
      const twin = current.find((item) => lineKey(item) === lineKey(next))
      if (!twin) return current.map((item) => (item === line ? next : item))
      return current.filter((item) => item !== line).map((item) => (item === twin ? { ...item, quantity: Math.min(999, item.quantity + line.quantity) } : item))
    })
  }
  const restoreAutomatic = () => {
    setMode("auto")
    setManual(NO_MANUAL)
    setBoxId("")
    setExtraProtection("")
    setChosen(null)
    setLines((current) => current.map((line) => (line.simulationRule ? { ...line, simulationRule: null } : line)))
  }
  const print = async () => {
    if (!plan || !alternative) return
    setActionError("")
    try {
      await printHtmlDocument(buildAssemblyDocument(plan, alternative, new Date().toLocaleString("es-AR", { timeZone: "America/Argentina/Buenos_Aires", dateStyle: "short", timeStyle: "short" })))
    } catch (cause) {
      setActionError(errorMessage(cause, "No se pudo imprimir la guía."))
    }
  }

  const dialogLine = dialog && (dialog.kind === "rule" || dialog.kind === "correction") ? lines.find((line) => lineKey(line) === dialog.key) ?? null : null
  const resolvedOf = (line: PackingLine) => plan?.items.find((item) => lineKey(item) === lineKey(line)) ?? null
  const showResults = query !== "" || lines.length === 0
  const weightOrigin: Origin = pack?.packagingWeightSource === "measured" || pack?.packagingWeightSource === "local" ? pack.packagingWeightSource : pack?.packagingWeightSource === "manual" ? "edited" : pack?.packagingWeightSource === "estimated" ? "estimated" : "auto"
  const sizeOrigin: Origin = pack?.weight.measured?.outer ? (pack.weight.measured.origin === "server" ? "measured" : "local") : pack?.container === "manual_box" ? "edited" : pack?.container === "estimated_box" ? "estimated" : "auto"
  const pendingItems = plan?.items.filter((item) => item.pending.length > 0) ?? []

  const motor = view === "motor"
  return (
    <div className="space-y-5" data-packing-tab>
      {store.loadError ? <p role="alert" className="text-sm font-bold text-red-300">{store.loadError} Se usan los valores iniciales. <button type="button" className="cursor-pointer underline hover:text-white" onClick={() => void store.reload()}>Reintentar</button></p> : null}
      <LocalCopiesBanner store={store} />
      <div hidden={motor}><div className="grid items-start gap-5 xl:grid-cols-[minmax(20rem,25rem)_minmax(0,1fr)]">
        <div className="space-y-5">
          <AdminSection compact eyebrow="Paso 1" title="Productos">
            <label className="relative block">
              <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-white/40" aria-hidden />
              <span className="sr-only">Buscar productos para embalar</span>
              <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Buscar por nombre o SKU…" className={`${adminControlClassName} h-10 pl-9`} />
            </label>
            {searchError ? <p role="alert" className="mt-2 text-sm text-red-200">{searchError}</p> : null}
            {showResults && !searchError ? (
              <ul className="mt-2 max-h-64 overflow-y-auto rounded-xl border border-white/8" aria-label="Resultados del catálogo" aria-busy={results?.query !== query}>
                {results?.products.map((product) => (
                  <li key={product.id} className="border-t border-white/8 first:border-t-0">
                    <button type="button" onClick={() => addProduct(product)} className="flex w-full cursor-pointer items-center gap-3 px-3 py-2 text-left transition-colors hover:bg-sky-400/14">
                      <Thumb src={product.imageUrl} name={product.name} />
                      <span className="min-w-0 flex-1 text-sm font-bold text-white">{product.name}{product.active ? "" : " (inactivo)"}</span>
                      <Plus className="size-4 shrink-0 text-white/60" aria-hidden />
                    </button>
                  </li>
                ))}
                {results && results.products.length === 0 ? <li className="p-3 text-sm text-white/55">Sin resultados.</li> : null}
                {!results ? <li className="p-3 text-sm text-white/55">Buscando…</li> : null}
              </ul>
            ) : null}

            <ul className="mt-3 divide-y divide-white/8" aria-label="Productos del pedido">
              {lines.map((line) => {
                const key = lineKey(line)
                const item = resolvedOf(line)
                const pending = item?.pending.length ?? 0
                return (
                  <li key={key} className="py-3">
                    <div className="flex items-start gap-3">
                      <Thumb src={line.imageUrl} name={line.name} />
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-bold text-white">{line.name}</p>
                        <p className="text-xs text-white/60">{item?.dims && item.weightG != null ? `${formatDims(item.dims)} · ${formatWeight(item.weightG)}` : item ? "Faltan datos logísticos" : "Leyendo datos…"}{item?.corrected.length ? " · corregido" : ""}</p>
                      </div>
                      <AdminButton size="sm" variant="ghost" aria-label={`Quitar ${line.name}`} title="Quitar" onClick={() => setLines((current) => current.filter((entry) => entry !== line))}><Trash2 className="size-3.5" /></AdminButton>
                    </div>
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      {line.variants.length > 1 ? <AdminSelect compact wrapperClassName="w-36" title={`Variante de ${line.name}`} value={String(line.variantId)} onChange={(value) => changeVariant(line, Number(value))}>{line.variants.map((variant) => <option key={variant.id} value={variant.id}>{variant.name}</option>)}</AdminSelect> : null}
                      <div className="flex items-center gap-1">
                        <AdminButton size="sm" variant="ghost" aria-label={`Restar ${line.name}`} disabled={line.quantity <= 1} onClick={() => updateLine(key, { quantity: line.quantity - 1 })}><Minus className="size-3.5" /></AdminButton>
                        <span className="block w-14"><input aria-label={`Cantidad de ${line.name}`} inputMode="numeric" value={line.quantity} onChange={(event) => { const value = parseInteger(event.target.value); if (value && value <= 999) updateLine(key, { quantity: value }) }} className={`${adminControlClassName} h-8 px-1 text-center tabular-nums`} /></span>
                        <AdminButton size="sm" variant="ghost" aria-label={`Sumar ${line.name}`} disabled={line.quantity >= 999} onClick={() => updateLine(key, { quantity: line.quantity + 1 })}><Plus className="size-3.5" /></AdminButton>
                      </div>
                      <AdminButton size="sm" variant="ghost" icon={pending ? <TriangleAlert className="size-3.5 text-amber-300" /> : <ShieldCheck className="size-3.5" />} onClick={() => setDialog({ kind: "rule", key })}>Cuidados{pending ? <span className="sr-only"> sin confirmar</span> : null}</AdminButton>
                      <AdminButton size="sm" variant={item?.missing.length ? "primary" : "ghost"} onClick={() => setDialog({ kind: "correction", key })}>{item?.missing.length ? "Completar datos" : "Corregir datos"}</AdminButton>
                    </div>
                  </li>
                )
              })}
            </ul>
            {pendingItems.length > 0 ? <AdminButton className="mt-1" size="sm" icon={<ClipboardCheck className="size-3.5" />} onClick={() => setDialog({ kind: "review" })}>Revisar cuidados de varios productos</AdminButton> : null}
          </AdminSection>

          <AdminSection compact eyebrow="Paso 2" title="Destino">
            <AdminTerritorialFields id="sim-destino" territorial={territorial} />
            <details className="mt-3">
              <summary className="cursor-pointer text-sm font-bold text-white/75 hover:text-sky-300">Opciones de cotización</summary>
              <div className="mt-3 space-y-3">
                <AdminSelect title="Tarifa para cotizar" value={tariffId} onChange={setTariffId}><option value="">Sin tarifa</option>{tariffs.map((tariff) => <option key={tariff.id} value={tariff.id}>{tariff.name} · v{tariff.versionNumber}{tariff.status === "draft" ? " (borrador)" : ""}</option>)}</AdminSelect>
                <AdminSelect title="Servicio para cotizar" value={service} onChange={setService}>{CORREO_SIM_SERVICES.map((value) => <option key={value} value={value}>{CORREO_SIM_SERVICE_LABELS[value]}</option>)}</AdminSelect>
                <AdminSelect title="Entrega para cotizar" value={deliveryMode} onChange={setDeliveryMode}>{CORREO_SIM_DELIVERY_MODES.map((value) => <option key={value} value={value}>{CORREO_SIM_DELIVERY_MODE_LABELS[value]}</option>)}</AdminSelect>
              </div>
            </details>
          </AdminSection>
        </div>

        <div className="min-w-0 space-y-5" aria-busy={loading}>
          <AdminSection compact eyebrow="Resultado" title={alternative ? `${alternative.label}${alternative.packages.length > 1 ? ` · ${alternative.packages.length} bultos` : ""}` : "Armado automático"}
            actions={<div role="radiogroup" aria-label="Tipo de caja" className="flex flex-wrap gap-2">
              {([["auto", "Automático"], ["optimized", "Caja a medida"], ["boxes", "Cajas disponibles"]] as const).map(([value, label]) => (
                <button key={value} type="button" role="radio" aria-checked={mode === value} onClick={() => { setMode(value); if (value !== "boxes") setBoxId("") }}
                  className={`min-h-8 cursor-pointer rounded-lg border px-3 text-xs font-bold transition-colors ${mode === value ? "border-sky-300/45 bg-sky-400/14 text-white" : "border-white/10 bg-white/4 text-white/65 hover:bg-sky-400/14 hover:text-white"}`}>{label}</button>
              ))}
            </div>}>
            {lines.length === 0 ? <AdminEmptyState icon={<Boxes className="size-6" />} title="Agregá productos para empezar" description="El paquete se calcula solo con las medidas y pesos del catálogo." /> : null}
            {error ? <p role="alert" className="text-sm font-bold text-red-200">{error} <button type="button" className="cursor-pointer underline hover:text-white" onClick={() => { setFailure(null); setRefreshCount((count) => count + 1) }}>Reintentar</button></p> : null}
            {lines.length > 0 && !plan && loading ? <AdminSkeleton rows={5} /> : null}
            {blocking.length > 0 ? (
              <AdminInfoBlock tone={plan?.partial && plan.status === "ok" ? "warning" : "danger"}><ul className="space-y-1">{blocking.map((issue, index) => <li key={index}>{issue.message}</li>)}</ul>
                {plan?.partial ? <p className="mt-2">Usá “Completar datos” o “Corregir datos” en el producto. El catálogo no se modifica.</p> : null}
              </AdminInfoBlock>
            ) : null}
            {alternative && pack && logistics && plan ? (
              <div className={`space-y-4 transition-opacity ${loading ? "opacity-60" : ""}`}>
                <div data-assessment={alternative.assessment.level}>
                  <AdminBadge className="tracking-wider" tone={LEVEL_TONE[alternative.assessment.level]}>{ASSESSMENT_LABELS[alternative.assessment.level]}</AdminBadge>
                  <ul className="mt-1.5 space-y-0.5 text-sm text-white/70">{alternative.assessment.reasons.map((reason) => <li key={reason}>{reason}</li>)}</ul>
                </div>
                {pack.obsoleteMeasurement ? <AdminInfoBlock tone="warning"><p data-obsolete-measurement>El peso medido de {formatWeight(pack.obsoleteMeasurement.weightG)} ({formatDateTime(pack.obsoleteMeasurement.recordedAt)}) no se usa: {pack.obsoleteMeasurement.reasons.join(", ")}. Se volvió al peso calculado.</p></AdminInfoBlock> : null}
                <div className="grid grid-cols-2 gap-x-4 gap-y-3 md:grid-cols-4" data-packing-metrics>
                  <Metric label={logistics.experimental ? "Costo experimental" : "Costo estimado"} value={logistics.quote?.status === "quoted" ? formatCents(logistics.quote.carrierCostCents) : "—"} help={pendingCoverage ? undefined : logistics.quote?.message ?? (logistics.quote?.zoneName ? `${logistics.quote.zoneName}, según tu tarifario` : data?.quoteNotice?.message)} />
                  <Metric label="Medidas exteriores" value={formatDims(pack.finalOuter)} origin={sizeOrigin} />
                  <Metric label={alternative.packages.length > 1 ? `Peso del bulto ${pack.index}` : "Peso total"} value={formatWeight(pack.weightG)} origin={weightOrigin} help={pack.weight.discrepancyBp !== 0 ? `${pack.weight.discrepancyBp > 0 ? "+" : "−"}${formatNumber(Math.abs(pack.weight.discrepancyBp) / 100)} % respecto de la estimación` : undefined} />
                  <Metric label="Peso de los productos" value={formatWeight(pack.productsWeightG)} />
                  <Metric label="Peso del embalaje" value={formatWeight(pack.packagingWeightG)} help={pack.container === "own_packaging" ? "Ya incluido en el producto" : undefined} />
                  <Metric label="Se declara" value={`${formatDims(pack.declared.dims)} · ${formatWeight(pack.declared.weightG)}`} />
                  <Metric label="Espacio aprovechado" value={`${formatNumber(pack.fillBp / 100)} %`} />
                  <Metric label="Caja recomendada" value={pack.containerLabel} />
                  {billing ? <Metric label="Peso volumétrico" value={formatWeight(billing.volumetricWeightG)} help={`Real: ${formatWeight(pack.declared.weightG)}`} /> : null}
                  {billing ? <Metric label="Peso facturable" value={formatWeight(billing.billableWeightG)} help={logistics.quote?.detail ? `Escalón de ${formatWeight(logistics.quote.detail.minWeightG)} a ${formatWeight(logistics.quote.detail.maxWeightG)}` : "El mayor de los dos"} /> : null}
                  {alternative.packages.length > 1 ? <Metric label="Total del pedido" value={`${alternative.packages.length} bultos · ${formatWeight(alternative.totalWeightG)}`} /> : null}
                </div>
                {logistics.breakdown ? <ShippingBreakdownDetails breakdown={logistics.breakdown} /> : null}
                {logistics.quote?.evidence ? <EvidenceNote evidence={logistics.quote.evidence} /> : null}
                {pendingCoverage ? <CoveragePending message={pendingCoverage} /> : null}
                {pack.excessNotes.map((note) => (
                  <p key={note} className="text-sm text-white/75" data-excess>{note} <button type="button" className="cursor-pointer font-bold text-white underline hover:text-sky-300" onClick={() => setDialog({ kind: "review" })}>Confirmar embalaje</button></p>
                ))}

                <details data-breakdown>
                  <summary className="cursor-pointer text-sm font-bold text-white/75 hover:text-sky-300">Detalle de peso y volumen</summary>
                  <div className="mt-2 grid gap-4 text-sm text-white/75 sm:grid-cols-2">
                    <dl data-weight-breakdown className="space-y-1">
                      {WEIGHT_PARTS.filter(([field]) => pack.weight[field] > 0).map(([field, label]) => <div key={field} className="flex justify-between gap-3"><dt>{label}</dt><dd className="tabular-nums">{formatWeight(pack.weight[field])}</dd></div>)}
                      <div className="flex justify-between gap-3 border-t border-white/10 pt-1 font-bold text-white"><dt>Peso estimado</dt><dd className="tabular-nums">{formatWeight(pack.weight.estimatedTotalG)}</dd></div>
                    </dl>
                    <dl data-volume-breakdown className="space-y-1">
                      {VOLUME_PARTS.filter(([field]) => pack.volume[field] > 0).map(([field, label]) => <div key={field} className="flex justify-between gap-3"><dt>{label}</dt><dd className="whitespace-nowrap tabular-nums">{formatNumber(Math.round(pack.volume[field]))} cm³</dd></div>)}
                      <div className="flex justify-between gap-3 border-t border-white/10 pt-1 font-bold text-white"><dt>Volumen declarado estimado</dt><dd className="whitespace-nowrap tabular-nums">{formatNumber(Math.round(VOLUME_PARTS.reduce((total, [field]) => total + pack.volume[field], 0)))} cm³</dd></div>
                    </dl>
                    <p className="sm:col-span-2">Perfil {PROFILE_LABELS[pack.padding.profile].toLocaleLowerCase("es-AR")}.{pack.separators.length > 0 ? ` Separadores: ${separatorList(pack.separators)}.` : ""}{billing ? ` Peso volumétrico ${formatWeight(billing.volumetricWeightG)}, con el divisor de la tarifa.` : ""}</p>
                  </div>
                </details>

                <div className="flex flex-wrap gap-2">
                  <AdminButton size="sm" variant={editing ? "primary" : "secondary"} aria-expanded={editing} icon={<PencilRuler className="size-3.5" />} onClick={() => setEditing((current) => !current)}>Editar manualmente</AdminButton>
                  <AdminButton size="sm" variant={comparing ? "primary" : "secondary"} aria-expanded={comparing} icon={<Columns3 className="size-3.5" />} onClick={() => setComparing((current) => !current)}>Comparar alternativas ({plan.alternatives.length})</AdminButton>
                  <AdminButton size="sm" icon={<RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />} disabled={loading} onClick={() => { setResponse((current) => current && { ...current, key: "" }); setRefreshCount((count) => count + 1) }}>Recalcular automáticamente</AdminButton>
                  <AdminButton size="sm" icon={<RotateCcw className="size-3.5" />} disabled={!edited} onClick={restoreAutomatic}>Restablecer valores automáticos</AdminButton>
                  <AdminButton size="sm" icon={<Printer className="size-3.5" />} disabled={!fresh} onClick={() => void print()}>Imprimir guía</AdminButton>
                  {tariffId && alternative.packages.length === 1 ? <RegisterQuoteButton overview={overview} disabled={!fresh || !postal} onSaved={onEvidenceSaved} scenario={{ tariffId, service, deliveryMode, postalCode: postal?.postalCode ?? "", provinceCode: province, locality: locality.trim() || null, dims: pack.declared.dims, weightG: pack.declared.weightG }} /> : null}
                </div>
              </div>
            ) : null}
            {actionError ? <p role="alert" className="mt-3 text-sm font-bold text-red-200">{actionError}</p> : null}

            {editing && lines.length > 0 ? (
              <div className="mt-4 border-t border-white/10 pt-4" data-manual-editor>
                <p className="mb-3 text-sm text-white/70">Es una estimación. Los campos vacíos siguen siendo automáticos y el motor comprueba que los productos entren en lo que cargues.</p>
                <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
                  <Field label="Largo final (cm)" value={manual.length} invalid={manual.length.trim() !== "" && parsedManual.lengthCm == null} placeholder={decimalInput(pack?.outer[0])} onChange={(value) => setManual((current) => ({ ...current, length: value }))} />
                  <Field label="Ancho final (cm)" value={manual.width} invalid={manual.width.trim() !== "" && parsedManual.widthCm == null} placeholder={decimalInput(pack?.outer[1])} onChange={(value) => setManual((current) => ({ ...current, width: value }))} />
                  <Field label="Alto final (cm)" value={manual.height} invalid={manual.height.trim() !== "" && parsedManual.heightCm == null} placeholder={decimalInput(pack?.outer[2])} onChange={(value) => setManual((current) => ({ ...current, height: value }))} />
                  <Field label="Peso estimado (g)" value={manual.weight} inputMode="numeric" invalid={manual.weight.trim() !== "" && !parsedManual.weightG} placeholder={pack ? String(pack.weightG) : undefined} onChange={(value) => setManual((current) => ({ ...current, weight: value }))} />
                  <Field label="Protección extra por lado (cm)" value={extraProtection} invalid={invalidProtection} placeholder="0" onChange={setExtraProtection} />
                  <div className="col-span-2"><span className="mb-1 block text-10px font-black uppercase tracking-wider text-white/55">Caja</span>
                    <AdminSelect title="Caja para este paquete" value={boxId} onChange={(value) => { setBoxId(value); if (value) setMode("boxes") }}><option value="">Elegir automáticamente</option>{activeBoxes.map((box) => <option key={box.id} value={box.id}>{box.label}{box.status === "example" ? " (ejemplo)" : ""}</option>)}</AdminSelect>
                  </div>
                </div>
                {invalidManual || invalidProtection ? <p role="alert" className="mt-2 text-sm text-red-200">Revisá los valores marcados: el cálculo espera números válidos.</p> : null}
                {manualIssue ? <p role="alert" className="mt-2 text-sm font-bold text-red-200">{manualIssue.message} Se mantiene el cálculo automático.</p> : null}
                <p className="mt-2 text-xs text-white/55">Para cambiar la orientación, la posición o separar un producto, usá “Cuidados” en ese producto.</p>
              </div>
            ) : null}

            {pack && alternative && plan && !plan.partial && alternative.kind !== "geometric" ? <MeasurementEditor key={pack.signature} pack={pack} alternativeId={alternative.id} request={fresh ? requestKey : null} store={store} /> : null}

            {comparing && plan && plan.alternatives.length > 0 ? (
              <ul className="mt-4 divide-y divide-white/8 border-t border-white/10" aria-label="Alternativas de armado">
                {plan.alternatives.map((item) => {
                  const quote = data!.logistics[item.id].quote
                  const active = item.id === alternative?.id
                  return (
                    <li key={item.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                      <div className="min-w-0">
                        <p className="text-sm font-bold text-white">{item.label} {item.id === plan.recommendedId ? <AdminBadge className="tracking-wider" tone="success">Recomendada</AdminBadge> : null} {item.usesExampleBox ? <AdminBadge className="tracking-wider" tone="warning">Caja de ejemplo</AdminBadge> : null} <AdminBadge className="tracking-wider" tone={LEVEL_TONE[item.assessment.level]}>{ASSESSMENT_LABELS[item.assessment.level]}</AdminBadge></p>
                        <p className="text-xs text-white/60">{item.packages.length === 1 ? formatDims(item.packages[0].outer) : `${item.packages.length} bultos`} · {formatWeight(item.totalWeightG)} · {formatNumber(item.totalVolumeCm3)} cm³ · {formatNumber(item.fillBp / 100)} % aprovechado{quote?.status === "quoted" ? ` · ${formatCents(quote.carrierCostCents)}` : ""}</p>
                        <p className="text-xs text-white/50">{item.detail}</p>
                      </div>
                      <AdminButton size="sm" variant={active ? "primary" : "secondary"} aria-pressed={active} disabled={!fresh || (item.kind === "geometric" && !active)} onClick={() => { setChosen({ key: requestKey!, id: item.id }); setPackageIndex(0) }}>{active ? "En uso" : item.kind === "geometric" ? "No recomendada" : "Usar esta"}</AdminButton>
                    </li>
                  )
                })}
              </ul>
            ) : null}
          </AdminSection>

          {alternative && pack && plan ? (
            <AdminSection compact eyebrow="Vista 3D" title={`Paquete ${pack.index} de ${alternative.packages.length}`} className={loading ? "opacity-60" : ""}
              actions={alternative.packages.length > 1 ? <AdminSelect compact wrapperClassName="w-40" title="Paquete a visualizar" value={String(pack.index - 1)} onChange={(value) => setPackageIndex(Number(value))}>{alternative.packages.map((item) => <option key={item.index} value={item.index - 1}>Paquete {item.index}</option>)}</AdminSelect> : undefined}>
              <Suspense fallback={<div className="h-72 animate-pulse rounded-xl bg-white/6 sm:h-96" role="status" aria-label="Cargando vista 3D" />}>
                <PackageViewer key={`${response!.key}-${alternative.id}-${pack.index}`} pack={pack} items={plan.items} />
              </Suspense>
            </AdminSection>
          ) : null}

          {alternative && pack && plan ? (
            <AdminSection compact eyebrow="Guía" title="Cómo armarlo">
              <ol className="space-y-3">
                {pack.assembly.map((step) => (
                  <li key={step.step} className="flex gap-3 text-sm"><span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-sky-400/14 text-xs font-black text-white">{step.step}</span>
                    <div>{step.separator ? <p className="text-white/75">{step.separator}</p> : null}<p className="font-bold text-white">{step.text}</p><p className="text-white/65">{step.orientation}{step.protection ? ` ${step.protection}` : ""}</p></div></li>
                ))}
              </ol>
              {plan.warnings.length > 0 ? <ul className="mt-4 space-y-1.5 border-t border-white/10 pt-3" aria-label="Advertencias">{plan.warnings.filter((warning) => warning.code !== "MEASUREMENT_OBSOLETE").map((warning, index) => <li key={index} className="flex items-start gap-2 text-sm text-white/75"><TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-amber-300" aria-hidden />{warning.message}</li>)}</ul> : null}
            </AdminSection>
          ) : null}
        </div>
      </div>
      {onNavigate ? <p className="mt-4 text-sm text-white/65">Los cuidados, las cajas y los supuestos del motor se ajustan en <button type="button" className="cursor-pointer font-bold text-beyonix-cyan hover:text-white" onClick={() => onNavigate("motor")}>Configuración avanzada → Motor de armado</button>.</p> : null}
      </div>

      <div hidden={!motor} data-packing-engine>
        <AdminSection compact title="Motor de armado" description="Cajas, cuidados y supuestos del cálculo 3D. Se aplican al simulador al guardar.">
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <AdminButton size="sm" icon={<Boxes className="size-3.5" />} onClick={() => setDialog({ kind: "boxes" })}>Cajas disponibles ({activeBoxes.length})</AdminButton>
            <AdminButton size="sm" icon={<ClipboardCheck className="size-3.5" />} onClick={() => setDialog({ kind: "review" })}>Revisar cuidados</AdminButton>
            <ConfigFileActions store={store} />
          </div>
          {store.storage === "browser" ? <p className="text-sm text-white/70">Por ahora esta configuración se guarda sólo en este navegador y para tu usuario.</p> : null}
          <CalibrationPanel config={config} store={store} onError={setActionError} />
          <AssumptionsEditor config={config} store={store} onError={setActionError} />
        </div>
        </AdminSection>
      </div>

      {dialog?.kind === "review" ? <ReviewDialog store={store} onClose={() => setDialog(null)} /> : null}
      {dialog?.kind === "boxes" ? <BoxesDialog store={store} onClose={() => setDialog(null)} /> : null}
      {dialog?.kind === "correction" && dialogLine ? <CorrectionDialog key={dialog.key} line={dialogLine} store={store} onClose={() => setDialog(null)} /> : null}
      {dialog?.kind === "rule" && dialogLine ? <RuleDialog key={dialog.key} line={dialogLine} item={resolvedOf(dialogLine)} others={lines.filter((line, index) => line.productId !== dialogLine.productId && lines.findIndex((entry) => entry.productId === line.productId) === index)} store={store} onSimulationRule={(rule: PackingRuleValues | null) => updateLine(dialog.key, { simulationRule: rule })} onClose={() => setDialog(null)} /> : null}
    </div>
  )
}
