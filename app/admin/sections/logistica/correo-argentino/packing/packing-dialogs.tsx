"use client"

import { useState, type ReactNode } from "react"
import { Pencil, Plus, Trash2 } from "lucide-react"

import { adminControlClassName, AdminBadge, AdminButton, AdminInfoBlock, AdminModal, AdminSelect } from "@/app/admin/components/admin-controls"
import { EMPTY_RULE, PACKAGING_LABELS, PROFILE_LABELS } from "@/lib/packing/config"
import { INDIVIDUAL_PACKAGING, PRODUCT_AXES, PROFILE_IDS, type IndividualPackaging, type LogisticsCorrection, type PackingRuleValues, type ProductAxis, type ProfileId, type ResolvedItem, type StockBox } from "@/lib/packing/types"
import { formatDims, formatWeight } from "@/lib/packing/units"
import { decimalInput, parseDecimal, parseInteger } from "../correo-sim-client"
import type { PackingConfigStore } from "./use-packing-config"

export interface PackingLine {
  productId: number
  variantId: number | null
  categoryId: number | null
  name: string
  imageUrl: string | null
  quantity: number
  priceCents: number
  catalog: { weightG: number | null; lengthCm: number | null; widthCm: number | null; heightCm: number | null }
  variants: Array<{ id: number; name: string; imageUrl: string | null; catalog: PackingLine["catalog"] }>
  simulationRule: PackingRuleValues | null
}

export function Field({ label, value, onChange, invalid = false, placeholder, inputMode = "decimal", disabled }: {
  label: string; value: string; onChange: (value: string) => void; invalid?: boolean; placeholder?: string; inputMode?: "decimal" | "numeric" | "text"; disabled?: boolean
}) {
  return (
    <label className="block min-w-0"><span className="mb-1 block text-10px font-black uppercase tracking-wider text-white/55">{label}</span>
      <input value={value} inputMode={inputMode} placeholder={placeholder} disabled={disabled} aria-invalid={invalid || undefined} onChange={(event) => onChange(event.target.value)} className={`${adminControlClassName} h-9 px-3 tabular-nums ${invalid ? "border-red-400/70" : ""}`} />
    </label>
  )
}
export const Labeled = ({ label, children }: { label: string; children: ReactNode }) => <div><span className="mb-1 block text-10px font-black uppercase tracking-wider text-white/55">{label}</span>{children}</div>
export const Problem = ({ text }: { text: string }) => (text ? <p role="alert" className="mt-3 text-sm font-bold text-red-200">{text}</p> : null)
const bad = (text: string, parsed: number | null) => text.trim() !== "" && parsed == null

/** Medidas o peso corregidos sólo dentro del simulador. */
export function CorrectionDialog({ line, store, onClose }: { line: PackingLine; store: PackingConfigStore; onClose: () => void }) {
  const existing = store.config?.corrections.find((item) => item.productId === line.productId && item.variantId === line.variantId)
  const [form, setForm] = useState({ weight: existing?.weightG?.toString() ?? "", length: decimalInput(existing?.lengthCm), width: decimalInput(existing?.widthCm), height: decimalInput(existing?.heightCm) })
  const [error, setError] = useState("")
  const parsed = { weightG: parseInteger(form.weight), lengthCm: parseDecimal(form.length), widthCm: parseDecimal(form.width), heightCm: parseDecimal(form.height) }
  const invalid = { weight: bad(form.weight, parsed.weightG) || parsed.weightG === 0, length: bad(form.length, parsed.lengthCm), width: bad(form.width, parsed.widthCm), height: bad(form.height, parsed.heightCm) }
  const set = (field: keyof typeof form) => (value: string) => setForm((current) => ({ ...current, [field]: value }))
  const persist = async (next: LogisticsCorrection | null) => {
    const problem = await store.save((config) => ({
      ...config, corrections: [...config.corrections.filter((item) => item.productId !== line.productId || item.variantId !== line.variantId), ...(next ? [next] : [])],
    }))
    if (problem) setError(problem)
    else onClose()
  }
  const { catalog } = line
  const hint = (value: number | null, unit: string) => (value == null ? "Falta en el catálogo" : `${decimalInput(value)} ${unit} (catálogo)`)
  const empty = Object.values(parsed).every((value) => value == null)
  return (
    <AdminModal open title="Corregir datos logísticos" eyebrow={line.name} description="Se usan sólo en este simulador. El catálogo no cambia. Los campos vacíos usan el dato del catálogo." onClose={onClose}
      footer={<div className="flex flex-wrap justify-end gap-2">
        {existing ? <AdminButton variant="ghost" disabled={store.saving} onClick={() => void persist(null)}>Volver al catálogo</AdminButton> : null}
        <AdminButton variant="ghost" onClick={onClose}>Cancelar</AdminButton>
        <AdminButton variant="primary" disabled={store.saving || empty || Object.values(invalid).some(Boolean)} onClick={() => void persist({ productId: line.productId, variantId: line.variantId, ...parsed })}>{store.saving ? "Guardando…" : "Guardar corrección"}</AdminButton>
      </div>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Peso listo para despacho (g)" value={form.weight} onChange={set("weight")} invalid={invalid.weight} inputMode="numeric" placeholder={hint(catalog.weightG, "g")} />
        <Field label="Largo (cm)" value={form.length} onChange={set("length")} invalid={invalid.length} placeholder={hint(catalog.lengthCm, "cm")} />
        <Field label="Ancho (cm)" value={form.width} onChange={set("width")} invalid={invalid.width} placeholder={hint(catalog.widthCm, "cm")} />
        <Field label="Alto (cm)" value={form.height} onChange={set("height")} invalid={invalid.height} placeholder={hint(catalog.heightCm, "cm")} />
      </div>
      <Problem text={error} />
    </AdminModal>
  )
}

type Tri = "" | "yes" | "no"
const toTri = (value: boolean | null): Tri => (value == null ? "" : value ? "yes" : "no")
const fromTri = (value: Tri) => (value === "" ? null : value === "yes")
const AXIS_OPTIONS: Record<ProductAxis, string> = { height: "Apoyado normal (alto hacia arriba)", length: "Parado (largo hacia arriba)", width: "De canto (ancho hacia arriba)" }

type RuleScope = "simulation" | "product" | "category"

export function RuleDialog({ line, item, others, store, onSimulationRule, onClose }: {
  /** Otros productos del pedido: los que se pueden marcar para no compartir caja. */
  others: ReadonlyArray<{ productId: number; name: string }>
  line: PackingLine; item: ResolvedItem | null; store: PackingConfigStore; onSimulationRule: (rule: PackingRuleValues | null) => void; onClose: () => void
}) {
  const stored = (scope: RuleScope) => scope === "simulation" ? line.simulationRule
    : store.config?.rules.find((rule) => rule.scope === scope && rule.targetId === (scope === "product" ? line.productId : line.categoryId))?.values ?? null
  const [scope, setScope] = useState<RuleScope>(line.simulationRule ? "simulation" : "product")
  const toForm = (values: PackingRuleValues) => ({
    fragile: toTri(values.fragile), bottomOnly: toTri(values.bottomOnly), shipAlone: toTri(values.shipAlone),
    load: values.maxTopLoadG?.toString() ?? "", protection: values.protectionCm === 0 ? "0" : decimalInput(values.protectionCm), axes: values.verticalAxes ?? [...PRODUCT_AXES],
    packaging: (values.individualPackaging ?? "") as "" | IndividualPackaging, profile: (values.profile ?? "") as "" | ProfileId, levels: values.maxStackLevels?.toString() ?? "", apart: values.incompatibleWith ?? [],
  })
  // Al abrir se proponen los cuidados que ya se aplican por precaución: quedan confirmados recién al guardar. El embalaje sugerido sólo se menciona.
  const suggested = Object.fromEntries((item?.suggestions ?? []).filter((entry) => entry.applied && entry.value != null).map((entry) => [entry.field, entry.value]))
  const [form, setForm] = useState(() => toForm(stored(line.simulationRule ? "simulation" : "product") ?? { ...EMPTY_RULE, ...suggested }))
  const [axesTouched, setAxesTouched] = useState(false)
  const [error, setError] = useState("")
  const load = parseInteger(form.load)
  const protection = form.protection.trim() === "0" ? 0 : parseDecimal(form.protection)
  const levels = parseInteger(form.levels)
  const invalidLevels = bad(form.levels, levels) || (levels ?? 0) > 50
  const invalidLoad = bad(form.load, load)
  const invalidProtection = bad(form.protection, protection) || (protection ?? 0) > 20
  // Con las tres posiciones marcadas a mano se confirma "cualquiera"; sin tocar nada, decide el motor.
  const anyAxis = axesTouched || stored(scope)?.verticalAxes?.length === PRODUCT_AXES.length
  const values: PackingRuleValues = {
    fragile: fromTri(form.fragile), bottomOnly: fromTri(form.bottomOnly), shipAlone: fromTri(form.shipAlone), maxTopLoadG: load, protectionCm: protection,
    verticalAxes: form.axes.length === PRODUCT_AXES.length && !anyAxis ? null : form.axes,
    individualPackaging: form.packaging || null, profile: form.profile || null, maxStackLevels: levels, incompatibleWith: form.apart.length > 0 ? form.apart : null,
  }
  const changeScope = (next: RuleScope) => { setScope(next); setForm(toForm(stored(next) ?? EMPTY_RULE)); setAxesTouched(false); setError("") }
  const persist = async (next: PackingRuleValues | null) => {
    if (scope === "simulation") { onSimulationRule(next); onClose(); return }
    const targetId = scope === "product" ? line.productId : line.categoryId!
    const problem = await store.save((config) => ({
      ...config, rules: [...config.rules.filter((rule) => rule.scope !== scope || rule.targetId !== targetId),
        ...(next ? [{ scope, targetId, label: scope === "product" ? line.name.slice(0, 200) : `Categoría de ${line.name}`.slice(0, 200), values: next }] : [])],
    }))
    if (problem) setError(problem)
    else onClose()
  }
  const tri = (label: string, field: "fragile" | "bottomOnly" | "shipAlone") => (
    <Labeled label={label}><AdminSelect title={label} value={form[field]} onChange={(value) => setForm((current) => ({ ...current, [field]: value as Tri }))}><option value="">Sin definir</option><option value="yes">Sí</option><option value="no">No</option></AdminSelect></Labeled>
  )
  return (
    <AdminModal open title="Cuidados al embalar" eyebrow={line.name} description="Lo que guardes acá queda confirmado y reemplaza las sugerencias automáticas." onClose={onClose}
      footer={<div className="flex flex-wrap justify-end gap-2">
        {stored(scope) ? <AdminButton variant="ghost" disabled={store.saving} onClick={() => void persist(null)}>Quitar regla</AdminButton> : null}
        <AdminButton variant="ghost" onClick={onClose}>Cancelar</AdminButton>
        <AdminButton variant="primary" disabled={store.saving || invalidLoad || invalidLevels || invalidProtection || form.axes.length === 0} onClick={() => void persist(values)}>{store.saving ? "Guardando…" : "Confirmar cuidados"}</AdminButton>
      </div>}>
      {item?.suggestions.length ? <AdminInfoBlock tone="warning" className="mb-4"><strong>Sugerido, sin confirmar:</strong> {item.suggestions.map((entry) => entry.reason).join(" ")}</AdminInfoBlock> : null}
      <div className="grid gap-3 sm:grid-cols-2">
        <Labeled label="Aplicar a"><AdminSelect title="Aplicar a" value={scope} onChange={(value) => changeScope(value as RuleScope)}>
          <option value="product">Este producto</option>
          {line.categoryId != null ? <option value="category">Toda su categoría</option> : null}
          <option value="simulation">Sólo esta simulación</option>
        </AdminSelect></Labeled>
        <Labeled label="Perfil de embalaje"><AdminSelect title="Perfil de embalaje" value={form.profile} onChange={(value) => setForm((current) => ({ ...current, profile: value as "" | ProfileId }))}>
          <option value="">Automático{item ? ` (${PROFILE_LABELS[item.rule.values.profile].toLocaleLowerCase("es-AR")})` : ""}</option>{PROFILE_IDS.map((id) => <option key={id} value={id}>{PROFILE_LABELS[id]}</option>)}
        </AdminSelect></Labeled>
        {tri("Es frágil", "fragile")}
        <Labeled label="Cómo viene embalado"><AdminSelect title="Cómo viene embalado" value={form.packaging} onChange={(value) => setForm((current) => ({ ...current, packaging: value as "" | IndividualPackaging }))}>
          <option value="">Sin definir</option>{INDIVIDUAL_PACKAGING.map((id) => <option key={id} value={id}>{PACKAGING_LABELS[id]}</option>)}
        </AdminSelect></Labeled>
        <Field label="Peso máximo encima (g)" value={form.load} inputMode="numeric" invalid={invalidLoad} placeholder={item ? `${item.rule.values.maxTopLoadG} g en uso` : "Automático"} onChange={(value) => setForm((current) => ({ ...current, load: value }))} />
        <Field label="Niveles que admite encima" value={form.levels} inputMode="numeric" invalid={invalidLevels} placeholder={item ? `${item.rule.values.maxStackLevels} en uso` : "Automático"} onChange={(value) => setForm((current) => ({ ...current, levels: value }))} />
        <Field label="Protección adicional por lado (cm)" value={form.protection} invalid={invalidProtection} placeholder={item ? `${decimalInput(item.rule.values.protectionCm)} cm en uso` : "Automático"} onChange={(value) => setForm((current) => ({ ...current, protection: value }))} />
        {tri("Siempre en el fondo", "bottomOnly")}
        {tri("Viaja solo, sin otros productos", "shipAlone")}
      </div>
      <fieldset className="mt-4"><legend className="mb-2 text-10px font-black uppercase tracking-wider text-white/55">Posiciones permitidas</legend>
        <div className="grid gap-2 sm:grid-cols-3">
          {(["height", "length", "width"] as const).map((axis) => (
            <label key={axis} className="flex cursor-pointer items-start gap-2 text-sm text-white/80"><input type="checkbox" className="mt-0.5 size-4 cursor-pointer accent-sky-400" checked={form.axes.includes(axis)}
              onChange={(event) => { setAxesTouched(true); setForm((current) => ({ ...current, axes: event.target.checked ? [...current.axes, axis] : current.axes.filter((value) => value !== axis) })) }} />{AXIS_OPTIONS[axis]}</label>
          ))}
        </div>
        {form.axes.length === 0 ? <p role="alert" className="mt-2 text-sm text-red-200">Elegí al menos una posición.</p> : null}
      </fieldset>
      {others.length > 0 ? (
        <fieldset className="mt-4"><legend className="mb-2 text-10px font-black uppercase tracking-wider text-white/55">No mezclar en la misma caja con</legend>
          <div className="grid gap-2 sm:grid-cols-2">
            {others.map((other) => (
              <label key={other.productId} className="flex cursor-pointer items-start gap-2 text-sm text-white/80"><input type="checkbox" className="mt-0.5 size-4 cursor-pointer accent-sky-400" checked={form.apart.includes(other.productId)}
                onChange={(event) => { const { checked } = event.target; setForm((current) => ({ ...current, apart: checked ? [...current.apart, other.productId] : current.apart.filter((id) => id !== other.productId) })) }} />{other.name}</label>
            ))}
          </div>
        </fieldset>
      ) : null}
      <Problem text={error} />
    </AdminModal>
  )
}

const BLANK_BOX = { id: "", label: "", inner: ["", "", ""], outer: ["", "", ""], tare: "", max: "", confirmed: true }
type BoxForm = typeof BLANK_BOX

export function BoxesDialog({ store, onClose }: { store: PackingConfigStore; onClose: () => void }) {
  const [form, setForm] = useState<BoxForm | null>(null)
  const [error, setError] = useState("")
  const boxes = store.config?.boxes ?? []
  const update = async (change: (boxes: StockBox[]) => StockBox[]) => {
    const problem = await store.save((config) => ({ ...config, boxes: change(config.boxes) }))
    setError(problem ?? "")
    return !problem
  }
  const edit = (box: StockBox) => setForm({ id: box.id, label: box.label, inner: box.inner.map(decimalInput), outer: box.outer.map(decimalInput), tare: String(box.tareG), max: box.maxContentG?.toString() ?? "", confirmed: box.status === "confirmed" })
  const submit = async () => {
    if (!form) return
    const inner = form.inner.map(parseDecimal)
    const outer = form.outer.map(parseDecimal)
    const tareG = parseInteger(form.tare)
    const maxContentG = parseInteger(form.max)
    if (!form.label.trim() || [...inner, ...outer].some((value) => value == null) || tareG == null || (form.max.trim() !== "" && !maxContentG)) { setError("Completá nombre, medidas interiores y exteriores, y peso de la caja vacía."); return }
    const box: StockBox = {
      id: form.id || `caja-${Date.now().toString(36)}`, label: form.label, inner: inner as StockBox["inner"], outer: outer as StockBox["outer"], tareG, maxContentG,
      status: form.confirmed ? "confirmed" : "example", active: boxes.find((item) => item.id === form.id)?.active ?? true,
    }
    if (await update((current) => (form.id ? current.map((item) => (item.id === box.id ? box : item)) : [...current, box]))) setForm(null)
  }
  const side = (group: "inner" | "outer", index: number, label: string) => (
    <Field label={label} value={form![group][index]} onChange={(value) => setForm((current) => current && { ...current, [group]: current[group].map((item, position) => (position === index ? value : item)) })} />
  )
  return (
    <AdminModal open wide title="Cajas disponibles" description="Las cajas de ejemplo son medidas orientativas para comparar. Editalas con las medidas reales o desactivalas." onClose={onClose} footer={<div className="flex justify-end"><AdminButton variant="ghost" onClick={onClose}>Cerrar</AdminButton></div>}>
      {form ? (
        <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); void submit() }}>
          <Field label="Nombre" value={form.label} inputMode="text" onChange={(value) => setForm((current) => current && { ...current, label: value })} />
          <div className="grid grid-cols-3 gap-3">{side("inner", 0, "Largo interior (cm)")}{side("inner", 1, "Ancho interior (cm)")}{side("inner", 2, "Alto interior (cm)")}</div>
          <div className="grid grid-cols-3 gap-3">{side("outer", 0, "Largo exterior (cm)")}{side("outer", 1, "Ancho exterior (cm)")}{side("outer", 2, "Alto exterior (cm)")}</div>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Peso de la caja vacía (g)" value={form.tare} inputMode="numeric" onChange={(value) => setForm((current) => current && { ...current, tare: value })} />
            <Field label="Carga máxima (g)" value={form.max} inputMode="numeric" placeholder="Sin límite propio" onChange={(value) => setForm((current) => current && { ...current, max: value })} />
          </div>
          <label className="flex cursor-pointer items-center gap-2 text-sm text-white/80"><input type="checkbox" className="size-4 cursor-pointer accent-sky-400" checked={form.confirmed} onChange={(event) => setForm((current) => current && { ...current, confirmed: event.target.checked })} />Es una caja real que tenemos disponible</label>
          <div className="flex justify-end gap-2"><AdminButton type="button" variant="ghost" onClick={() => { setForm(null); setError("") }}>Cancelar</AdminButton><AdminButton type="submit" variant="primary" disabled={store.saving}>{store.saving ? "Guardando…" : "Guardar caja"}</AdminButton></div>
        </form>
      ) : (
        <>
          <ul className="divide-y divide-white/8">
            {boxes.map((box) => (
              <li key={box.id} className="flex flex-wrap items-center justify-between gap-3 py-2.5">
                <div className={`min-w-0 ${box.active ? "" : "opacity-50"}`}>
                  <p className="text-sm font-bold text-white">{box.label} <AdminBadge className="tracking-wider" tone={box.status === "confirmed" ? "success" : "warning"}>{box.status === "confirmed" ? "Confirmada" : "Ejemplo"}</AdminBadge></p>
                  <p className="text-xs text-white/60">Interior {formatDims(box.inner)} · vacía {formatWeight(box.tareG)}{box.maxContentG ? ` · hasta ${formatWeight(box.maxContentG)}` : ""}</p>
                </div>
                <div className="flex items-center gap-2">
                  <label className="flex cursor-pointer items-center gap-2 text-xs font-bold text-white/75"><input type="checkbox" className="size-4 cursor-pointer accent-sky-400" checked={box.active} disabled={store.saving} onChange={(event) => { const active = event.target.checked; void update((current) => current.map((item) => (item.id === box.id ? { ...item, active } : item))) }} />Usar</label>
                  <AdminButton size="sm" variant="ghost" aria-label={`Editar ${box.label}`} title="Editar" onClick={() => edit(box)}><Pencil className="size-3.5" /></AdminButton>
                  <AdminButton size="sm" variant="ghost" aria-label={`Eliminar ${box.label}`} title="Eliminar" disabled={store.saving} onClick={() => void update((current) => current.filter((item) => item.id !== box.id))}><Trash2 className="size-3.5" /></AdminButton>
                </div>
              </li>
            ))}
          </ul>
          {boxes.length === 0 ? <p className="py-4 text-sm text-white/60">No hay cajas cargadas.</p> : null}
          <AdminButton className="mt-3" size="sm" icon={<Plus className="size-3.5" />} onClick={() => setForm(BLANK_BOX)}>Agregar caja</AdminButton>
        </>
      )}
      <Problem text={error} />
    </AdminModal>
  )
}
