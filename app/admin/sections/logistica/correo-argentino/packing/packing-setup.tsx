"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import { Download, FileUp, Trash2 } from "lucide-react"

import { adminControlClassName, AdminBadge, AdminButton, AdminInfoBlock, AdminModal, AdminSelect } from "@/app/admin/components/admin-controls"
import { calibrate, MIN_DISTINCT, MIN_OBSERVATIONS } from "@/lib/packing/calibration"
import type { CatalogProductView } from "@/lib/correo-argentino/simulator/server"
import { EMPTY_RULE, PACKAGING_LABELS, parseParams, PROFILE_LABELS } from "@/lib/packing/config"
import { diffConfigs, importConfigText, paramLabel, SECTION_LABELS, type ConfigDifference } from "@/lib/packing/local-config"
import { looksFragile, resolveItem } from "@/lib/packing/rules"
import { PROFILE_IDS, type IndividualPackaging, type PackagingProfile, type PackingConfig, type PackingParams, type PackingRuleValues, type ProfileId } from "@/lib/packing/types"
import { formatDims, formatNumber, formatWeight } from "@/lib/packing/units"
import { adminJson, decimalInput, errorMessage, parseInteger, SIM_API } from "../correo-sim-client"
import { CommitInput, fail, ok } from "../sim-ui"
import { Field, Labeled, Problem } from "./packing-dialogs"
import { downloadConfig, downloadText, type PackingConfigStore } from "./use-packing-config"

const checkbox = "size-4 shrink-0 cursor-pointer accent-sky-400"

// ---------------------------------------------------------------------------
// Copias locales
// ---------------------------------------------------------------------------

interface Source { title: string; description: string; config: PackingConfig; differences: ConfigDifference[]; key: string | null; raw: string }

function DifferencesDialog({ source, store, onClose }: { source: Source; store: PackingConfigStore; onClose: () => void }) {
  // Lo que la base no tiene se propone; lo que pisaría un valor de la base se elige a mano.
  const [chosen, setChosen] = useState(() => new Set(source.differences.filter((item) => item.kind === "added").map((item) => item.id)))
  const [error, setError] = useState("")
  const toggle = (id: string) => setChosen((current) => { const next = new Set(current); if (!next.delete(id)) next.add(id); return next })
  const differences = store.config ? diffConfigs(source.config, store.config) : source.differences
  const selected = differences.filter((item) => chosen.has(item.id))
  const submit = async () => {
    const problem = await store.importConfig(source.config, new Set(selected.map((item) => item.id)))
    if (problem) { setError(problem); return }
    // Comprobado en la base: la copia se borra sólo si no queda nada sin importar.
    if (source.key && selected.length === differences.length) store.removeCopy({ key: source.key, raw: source.raw })
    onClose()
  }
  return (
    <AdminModal open wide title={source.title} description={source.description} onClose={onClose}
      footer={<div className="flex flex-wrap justify-end gap-2">
        <AdminButton variant="ghost" icon={<Download className="size-3.5" />} onClick={() => downloadConfig(source.config)}>Exportar copia</AdminButton>
        <AdminButton variant="ghost" onClick={onClose}>Cancelar</AdminButton>
        <AdminButton variant="primary" disabled={store.saving || selected.length === 0} onClick={() => void submit()}>{store.saving ? "Guardando…" : `Importar ${selected.length} ${selected.length === 1 ? "cambio" : "cambios"}`}</AdminButton>
      </div>}>
      {differences.length === 0 ? <p className="text-sm text-white/75">No hay diferencias con la configuración actual.</p> : null}
      <ul className="divide-y divide-white/8" aria-label="Diferencias">
        {differences.map((item) => (
          <li key={item.id}>
            <label className="flex cursor-pointer items-start gap-3 py-2.5 text-sm hover:bg-sky-400/14">
              <input type="checkbox" className={`${checkbox} mt-0.5`} checked={chosen.has(item.id)} onChange={() => toggle(item.id)} />
              <span className="min-w-0"><span className="font-bold text-white">{SECTION_LABELS[item.section]}: {item.label}</span>{" "}
                <AdminBadge className="tracking-wider" tone={item.kind === "added" ? "info" : "warning"}>{item.kind === "added" ? "Nuevo" : "Reemplaza"}</AdminBadge>
                {item.remote !== null ? <span className="block text-white/60">Actual: {item.remote}</span> : null}
                <span className="block text-white/75">{item.remote !== null ? "Copia: " : ""}{item.local}</span></span>
            </label>
          </li>
        ))}
      </ul>
      <Problem text={error} />
    </AdminModal>
  )
}

/** Aviso de copias guardadas en este navegador que la configuración actual no contiene. */
export function LocalCopiesBanner({ store }: { store: PackingConfigStore }) {
  const [open, setOpen] = useState<Source | null>(null)
  const [removing, setRemoving] = useState<string | null>(null)
  const discard = (key: string, raw: string) => {
    if (removing !== key) { setRemoving(key); return }
    store.removeCopy({ key, raw })
    setRemoving(null)
  }
  const discardButton = (key: string, raw: string) => <AdminButton size="sm" variant="ghost" icon={<Trash2 className="size-3.5" />} onClick={() => discard(key, raw)}>{removing === key ? "Confirmar: eliminar copia" : "Eliminar copia"}</AdminButton>
  if (store.copies.length === 0 && store.damaged.length === 0 && !store.notice) return null
  return (
    <div className="space-y-2" data-local-copies>
      {store.notice ? <AdminInfoBlock tone="warning"><p role="alert">{store.notice}</p>{store.config ? <AdminButton className="mt-2" size="sm" icon={<Download className="size-3.5" />} onClick={() => downloadConfig(store.config!)}>Exportar configuración</AdminButton> : null}</AdminInfoBlock> : null}
      {store.copies.map((copy) => (
        <AdminInfoBlock key={copy.key} tone="warning">
          <p><strong>{copy.origin === "own" ? "Tenés cambios guardados en este navegador que no están en la base." : "Hay una configuración anterior en este navegador y no se sabe quién la guardó."}</strong> {copy.differences.length} {copy.differences.length === 1 ? "diferencia" : "diferencias"}. No se aplica nada hasta que lo confirmes.</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <AdminButton size="sm" variant="primary" onClick={() => setOpen({
              title: "Recuperar configuración", key: copy.key, raw: copy.raw, config: copy.config, differences: copy.differences,
              description: copy.origin === "own" ? "Elegí qué pasar a la configuración actual. Lo que no elijas no cambia." : "Puede ser de otra persona que usó este navegador. Importá sólo lo que reconozcas.",
            })}>Revisar diferencias</AdminButton>
            <AdminButton size="sm" variant="ghost" icon={<Download className="size-3.5" />} onClick={() => downloadConfig(copy.config)}>Exportar</AdminButton>
            {discardButton(copy.key, copy.raw)}
          </div>
        </AdminInfoBlock>
      ))}
      {store.damaged.map((copy) => (
        <AdminInfoBlock key={copy.key} tone="danger">
          <p>Hay una copia dañada en este navegador que no se puede leer. Se conserva sin cambios.</p>
          <div className="mt-2 flex flex-wrap gap-2"><AdminButton size="sm" icon={<Download className="size-3.5" />} onClick={() => downloadText(copy.raw, "beyonix-embalaje-copia-danada.txt")}>Exportar contenido</AdminButton>{discardButton(copy.key, copy.raw)}</div>
        </AdminInfoBlock>
      ))}
      {open ? <DifferencesDialog source={open} store={store} onClose={() => setOpen(null)} /> : null}
    </div>
  )
}

export function ConfigFileActions({ store }: { store: PackingConfigStore }) {
  const input = useRef<HTMLInputElement>(null)
  const [source, setSource] = useState<Source | null>(null)
  const [error, setError] = useState("")
  const read = async (file: File) => {
    setError("")
    try {
      if (file.size > 2_000_000) throw new Error("demasiado grande")
      const config = importConfigText(await file.text())
      setSource({ title: "Importar configuración", description: `Archivo ${file.name}. Elegí qué cambios aplicar.`, config, differences: diffConfigs(config, store.config!), key: null, raw: "" })
    } catch {
      setError("El archivo no es una configuración de embalaje válida.")
    }
  }
  if (!store.config) return null
  return (
    <>
      <AdminButton size="sm" variant="ghost" icon={<Download className="size-3.5" />} onClick={() => downloadConfig(store.config!)}>Exportar</AdminButton>
      <AdminButton size="sm" variant="ghost" icon={<FileUp className="size-3.5" />} onClick={() => input.current?.click()}>Importar</AdminButton>
      <input ref={input} type="file" accept="application/json,.json" className="hidden" aria-label="Archivo de configuración" onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ""; if (file) void read(file) }} />
      {error ? <p role="alert" className="w-full text-sm font-bold text-red-200">{error}</p> : null}
      {source ? <DifferencesDialog source={source} store={store} onClose={() => setSource(null)} /> : null}
    </>
  )
}

// ---------------------------------------------------------------------------
// Revisión de cuidados para muchos productos
// ---------------------------------------------------------------------------

type Choice = "" | "auto" | "yes" | "no"
const NO_CHANGES = { fragile: "" as Choice, packaging: "" as "" | "auto" | IndividualPackaging, profile: "" as "" | ProfileId, load: "" }

const ruleText = (values: PackingRuleValues) => [
  values.fragile === null ? null : values.fragile ? "frágil" : "no frágil",
  values.individualPackaging && PACKAGING_LABELS[values.individualPackaging].toLocaleLowerCase("es-AR"),
  values.profile && `perfil ${PROFILE_LABELS[values.profile].toLocaleLowerCase("es-AR")}`,
  values.maxTopLoadG === null ? null : `soporta ${formatWeight(values.maxTopLoadG)}`,
].filter(Boolean).join(", ") || "sin confirmar"

/** Confirma cuidados de varios productos o categorías desde una sola pantalla, con vista previa. */
export function ReviewDialog({ store, onClose }: { store: PackingConfigStore; onClose: () => void }) {
  const [products, setProducts] = useState<CatalogProductView[] | null>(null)
  const [search, setSearch] = useState("")
  const [onlyPending, setOnlyPending] = useState(true)
  const [selected, setSelected] = useState<ReadonlySet<number>>(new Set())
  const [scope, setScope] = useState<"product" | "category">("product")
  const [changes, setChanges] = useState(NO_CHANGES)
  const [preview, setPreview] = useState(false)
  const [error, setError] = useState("")
  const { config } = store

  useEffect(() => {
    const controller = new AbortController()
    adminJson<{ products: CatalogProductView[] }>(`${SIM_API}/catalog?all=1`, { signal: controller.signal })
      .then((data) => setProducts(data.products))
      .catch((cause) => { if (!controller.signal.aborted) setError(errorMessage(cause, "No se pudo leer el catálogo.")) })
    return () => controller.abort()
  }, [])

  const rows = useMemo(() => (config && products ? products.map((product, index) => {
    const source = product.weightG != null ? product : product.variants.find((variant) => variant.active) ?? product
    return {
      product,
      item: resolveItem({
        productId: product.id, variantId: null, name: product.name, categoryId: product.categoryId, imageUrl: null, quantity: 1, simulationRule: null,
        weightG: source.weightG, lengthCm: source.lengthCm, widthCm: source.widthCm, heightCm: source.heightCm,
      }, index, config, 0),
    }
  }) : []), [products, config])
  const query = search.trim().toLocaleLowerCase("es-AR")
  const visible = rows.filter(({ product, item }) => (!onlyPending || item.pending.length > 0) && (!query || `${product.name} ${product.sku ?? ""}`.toLocaleLowerCase("es-AR").includes(query)))
  const chosen = rows.filter(({ product }) => selected.has(product.id))
  const load = parseInteger(changes.load)
  const invalidLoad = changes.load.trim() !== "" && load === null
  const nothing = !changes.fragile && !changes.packaging && !changes.profile && load === null

  /** Para una categoría vale sólo si todos los productos elegidos de ella sugieren lo mismo. */
  const suggestedPackaging = (targetId: number): IndividualPackaging | null => {
    const values = new Set(chosen.filter(({ product }) => (scope === "product" ? product.id : product.categoryId) === targetId).map(({ item }) => item.suggestions.find((entry) => entry.field === "individualPackaging")?.value ?? null))
    const [only] = values
    return values.size === 1 && typeof only === "string" && only in PACKAGING_LABELS ? only as IndividualPackaging : null
  }

  // Un destino por producto o por categoría. Lo que no se cambia conserva la regla que ya tenía.
  const targets = new Map<string, { scope: "product" | "category"; targetId: number; label: string; before: PackingRuleValues; after: PackingRuleValues }>()
  for (const { product } of chosen) {
    const targetId = scope === "product" ? product.id : product.categoryId
    if (targetId == null || targets.has(`${scope}:${targetId}`)) continue
    const before = config?.rules.find((rule) => rule.scope === scope && rule.targetId === targetId)?.values ?? EMPTY_RULE
    targets.set(`${scope}:${targetId}`, {
      scope, targetId, before, label: scope === "product" ? product.name.slice(0, 200) : `Categoría de ${product.name}`.slice(0, 200),
      after: {
        ...before,
        ...(changes.fragile ? { fragile: changes.fragile === "auto" ? looksFragile(product.name) : changes.fragile === "yes" } : {}),
        ...(changes.packaging === "auto" ? { individualPackaging: suggestedPackaging(targetId) ?? before.individualPackaging } : changes.packaging ? { individualPackaging: changes.packaging } : {}),
        ...(changes.profile ? { profile: changes.profile } : {}),
        ...(load !== null ? { maxTopLoadG: load } : {}),
      },
    })
  }
  const confirm = async () => {
    const problem = await store.save((current) => ({
      ...current,
      rules: [...current.rules.filter((rule) => !targets.has(`${rule.scope}:${rule.targetId}`)), ...[...targets.values()].map((target) => ({ scope: target.scope, targetId: target.targetId, label: target.label, values: target.after }))],
    }))
    if (problem) { setError(problem); return }
    setError("")
    setPreview(false)
    setSelected(new Set())
    setChanges(NO_CHANGES)
  }
  const toggle = (id: number) => setSelected((current) => { const next = new Set(current); if (!next.delete(id)) next.add(id); return next })
  const allVisible = visible.length > 0 && visible.every(({ product }) => selected.has(product.id))
  const pendingCount = rows.filter(({ item }) => item.pending.length > 0).length

  return (
    <AdminModal open wide title="Revisar cuidados" description="Opcional: sin confirmar, el motor usa un criterio conservador. Elegí productos y confirmá varios juntos." onClose={onClose}
      footer={<div className="flex flex-wrap items-center justify-end gap-2">
        <span className="mr-auto text-sm text-white/65" role="status">{selected.size} seleccionados · {pendingCount} pendientes</span>
        {preview
          ? <><AdminButton variant="ghost" onClick={() => setPreview(false)}>Volver</AdminButton><AdminButton variant="primary" disabled={store.saving || targets.size === 0} onClick={() => void confirm()}>{store.saving ? "Guardando…" : `Confirmar ${targets.size}`}</AdminButton></>
          : <><AdminButton variant="ghost" onClick={onClose}>Cerrar</AdminButton><AdminButton variant="primary" disabled={selected.size === 0 || nothing || invalidLoad} onClick={() => setPreview(true)}>Ver cambios</AdminButton></>}
      </div>}>
      {preview ? (
        <ul className="divide-y divide-white/8" aria-label="Vista previa de cambios">
          {[...targets.values()].map((target) => (
            <li key={target.targetId} className="py-2 text-sm"><p className="font-bold text-white">{target.label}</p><p className="text-white/60">Antes: {ruleText(target.before)}</p><p className="text-white/75">Después: {ruleText(target.after)}</p></li>
          ))}
          {targets.size === 0 ? <li className="py-2 text-sm text-white/65">Los productos elegidos no tienen categoría.</li> : null}
        </ul>
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <Labeled label="Guardar para"><AdminSelect title="Guardar para" value={scope} onChange={(value) => setScope(value === "category" ? "category" : "product")}><option value="product">Productos elegidos</option><option value="category">Toda su categoría</option></AdminSelect></Labeled>
            <Labeled label="Frágil"><AdminSelect title="Fragilidad" value={changes.fragile} onChange={(value) => setChanges((current) => ({ ...current, fragile: value as Choice }))}><option value="">No cambiar</option><option value="auto">Aceptar lo sugerido</option><option value="yes">Sí</option><option value="no">No</option></AdminSelect></Labeled>
            <Labeled label="Cómo viene embalado"><AdminSelect title="Embalaje individual" value={changes.packaging} onChange={(value) => setChanges((current) => ({ ...current, packaging: value as typeof NO_CHANGES.packaging }))}><option value="">No cambiar</option><option value="auto">Aceptar lo sugerido</option>{(Object.keys(PACKAGING_LABELS) as IndividualPackaging[]).map((id) => <option key={id} value={id}>{PACKAGING_LABELS[id]}</option>)}</AdminSelect></Labeled>
            <Labeled label="Perfil"><AdminSelect title="Perfil de embalaje" value={changes.profile} onChange={(value) => setChanges((current) => ({ ...current, profile: value as "" | ProfileId }))}><option value="">No cambiar</option>{PROFILE_IDS.map((id) => <option key={id} value={id}>{PROFILE_LABELS[id]}</option>)}</AdminSelect></Labeled>
            <Field label="Peso máximo encima (g)" inputMode="numeric" value={changes.load} invalid={invalidLoad} placeholder="No cambiar" onChange={(value) => setChanges((current) => ({ ...current, load: value }))} />
          </div>
          <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2">
            <input aria-label="Filtrar productos" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Filtrar…" className={`${adminControlClassName} h-9 px-3 sm:max-w-56`} />
            <label className="flex cursor-pointer items-center gap-2 text-sm text-white/80"><input type="checkbox" className={checkbox} checked={onlyPending} onChange={(event) => setOnlyPending(event.target.checked)} />Sólo pendientes</label>
            <label className="flex cursor-pointer items-center gap-2 text-sm text-white/80"><input type="checkbox" className={checkbox} checked={allVisible} onChange={() => setSelected((current) => { const next = new Set(current); for (const { product } of visible) { if (allVisible) next.delete(product.id); else next.add(product.id) } return next })} />Elegir todos</label>
          </div>
          <ul className="mt-2 max-h-80 divide-y divide-white/8 overflow-y-auto" aria-label="Productos para revisar">
            {visible.map(({ product, item }) => (
              <li key={product.id}><label className="flex cursor-pointer items-start gap-3 px-1 py-2 text-sm hover:bg-sky-400/14">
                <input type="checkbox" className={`${checkbox} mt-0.5`} checked={selected.has(product.id)} onChange={() => toggle(product.id)} />
                <span className="min-w-0"><span className="font-bold text-white">{product.name}</span>
                  <span className="block text-xs text-white/60">{item.dims && item.weightG != null ? `${formatDims(item.dims)} · ${formatWeight(item.weightG)}` : "Faltan medidas o peso"} · perfil {PROFILE_LABELS[item.rule.values.profile].toLocaleLowerCase("es-AR")}{item.pending.length ? ` · falta confirmar ${item.pending.join(", ")}` : " · confirmado"}{item.suggestions.filter((entry) => entry.field === "individualPackaging").map((entry) => <span key="packaging" className="block">Sugerido: {PACKAGING_LABELS[entry.value as IndividualPackaging].toLocaleLowerCase("es-AR")}</span>)}</span></span>
              </label></li>
            ))}
            {products && visible.length === 0 ? <li className="py-3 text-sm text-white/65">No hay productos para mostrar.</li> : null}
            {!products && !error ? <li className="py-3 text-sm text-white/65">Leyendo catálogo…</li> : null}
          </ul>
        </>
      )}
      <Problem text={error} />
    </AdminModal>
  )
}

// ---------------------------------------------------------------------------
// Perfiles y supuestos
// ---------------------------------------------------------------------------

const PROFILE_FIELDS = [["sideCm", "Costados"], ["bottomCm", "Base"], ["topCm", "Tapa"], ["betweenCm", "Entre productos"], ["clearanceCm", "Holgura"]] as const
const numeric = (text: string) => { const value = Number(text.trim().replace(",", ".")); return text.trim() !== "" && Number.isFinite(value) ? value : null }

/** Compara los armados reales con lo estimado y ofrece ajustes. Nada cambia sin que alguien lo aplique. */
export function CalibrationPanel({ config, store, onError }: { config: PackingConfig; store: PackingConfigStore; onError: (message: string) => void }) {
  const report = useMemo(() => calibrate(config), [config])
  const apply = async () => onError(await store.save((current) => ({ ...current, params: { ...current.params, ...Object.fromEntries(report.suggestions.map((item) => [item.field, item.suggested])) } })) ?? "")
  return (
    <section data-calibration aria-label="Calibración con armados reales">
      <h3 className="text-sm font-bold text-white">Calibración con armados reales</h3>
      <p className="mt-1 text-sm text-white/70">
        {report.packagingRatio === null && report.outerDeltaCm === null
          ? `Hay ${report.observations} de ${MIN_OBSERVATIONS} mediciones (${report.distinct} de ${MIN_DISTINCT} armados distintos). Con esa cantidad se empiezan a sugerir ajustes.`
          : <>{report.packagingRatio !== null ? `En ${report.observations} armados reales, el embalaje pesó ${formatNumber(report.packagingRatio * 100)} % de lo estimado. ` : ""}{report.outerDeltaCm !== null ? `Diferencia típica de medidas: ${formatDims(report.outerDeltaCm)}. ` : ""}{report.inconsistent ? "Las mediciones no coinciden entre sí: revisalas antes de ajustar." : report.suggestions.length === 0 ? "Los supuestos actuales coinciden con lo medido." : ""}</>}
      </p>
      {report.suggestions.length > 0 ? (
        <>
          <ul className="mt-2 space-y-1 text-sm text-white/80" aria-label="Ajustes sugeridos">{report.suggestions.map((item) => <li key={item.field}>{paramLabel(item.field)}: {formatNumber(item.current)} → <strong className="text-white">{formatNumber(item.suggested)}</strong></li>)}</ul>
          <AdminButton className="mt-2" size="sm" disabled={store.saving} onClick={() => void apply()}>Aplicar ajustes sugeridos</AdminButton>
          <p className="mt-1 text-xs text-white/60">No cambia reglas de seguridad. Los pesos ya medidos pasan al historial, porque cambia la estimación de materiales.</p>
        </>
      ) : null}
    </section>
  )
}

/** Perfiles y supuestos del motor. Todos son valores experimentales y editables. */
export function AssumptionsEditor({ config, store, onError }: { config: PackingConfig; store: PackingConfigStore; onError: (message: string) => void }) {
  const saveProfile = async (id: ProfileId, change: Partial<PackagingProfile>) => onError(await store.save((current) => ({ ...current, profiles: current.profiles.map((profile) => (profile.id === id ? { ...profile, ...change } : profile)) })) ?? "")
  const saveParam = async (params: PackingParams) => onError(await store.save((current) => ({ ...current, params })) ?? "")
  return (
    <div className="space-y-4">
      <p className="text-sm text-white/70">Valores experimentales: no salen de mediciones de BEYONIX. Ajustalos cuando armes y peses paquetes reales.</p>
      {config.profiles.filter((profile) => profile.id !== "ready").map((profile) => (
        <fieldset key={JSON.stringify(profile)}><legend className="mb-2 text-sm font-bold text-white">{PROFILE_LABELS[profile.id]} <span className="font-normal text-white/60">(cm)</span></legend>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
            {PROFILE_FIELDS.map(([field, label]) => <CommitInput key={field} label={label} initial={profile[field] === 0 ? "0" : decimalInput(profile[field])} disabled={store.saving} parse={(text) => { const value = numeric(text); return value !== null && value >= 0 && value <= 20 ? ok(value) : fail }} onCommit={(value: number) => void saveProfile(profile.id, { [field]: value })} />)}
            <label className="flex cursor-pointer items-center gap-2 self-end pb-2 text-sm text-white/80"><input type="checkbox" className={checkbox} checked={profile.separators} disabled={store.saving} onChange={(event) => void saveProfile(profile.id, { separators: event.target.checked })} />Separadores</label>
          </div>
        </fieldset>
      ))}
      <fieldset><legend className="mb-2 text-sm font-bold text-white">Materiales y seguridad</legend>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4" key={JSON.stringify(config.params)}>
          {(Object.keys(config.params) as Array<keyof PackingParams>).map((field) => (
            <CommitInput key={field} label={paramLabel(field)} initial={config.params[field] === 0 ? "0" : decimalInput(config.params[field])} disabled={store.saving}
              parse={(text) => { const value = numeric(text); if (value === null) return fail; try { return ok(parseParams({ ...config.params, [field]: value })) } catch { return fail } }} onCommit={(params: PackingParams) => void saveParam(params)} />
          ))}
        </div>
      </fieldset>
    </div>
  )
}
