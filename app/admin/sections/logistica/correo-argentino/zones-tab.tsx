"use client"

import { useMemo, useState } from "react"
import { LayoutGrid, Plus, Search, Trash2 } from "lucide-react"

import { adminControlClassName, AdminButton, AdminSection, AdminSelect } from "@/app/admin/components/admin-controls"
import { useConfirmDialog } from "@/app/admin/components/confirm-dialog"
import { CORREO_ARGENTINO_PROVINCE_CODES } from "@/lib/correo-argentino/provinces"
import {
  CORREO_SIM_DELIVERY_MODE_LABELS,
  CORREO_SIM_SERVICE_LABELS,
  GEO_RULE_KIND_LABELS,
  GEO_RULE_KINDS,
  type GeoRule,
  type GeoRuleKind,
} from "@/lib/correo-argentino/simulator/types"
import { zoneAssignment } from "@/lib/correo-argentino/simulator/national-coverage"
import { secureShortId } from "@/lib/correo-argentino/simulator/ids"
import { normalizePostalCode, resolveZone } from "@/lib/correo-argentino/simulator/zones"
import { formatCents, formatGrams } from "./correo-sim-client"
import { CoveragePanel, type CoverageActions } from "./coverage-panel"
import { CommitInput, DraftBar, NoTariffSelected, ok } from "./sim-ui"
import type { TariffEditor } from "./use-tariff-editor"

const PROVINCES = Object.entries(CORREO_ARGENTINO_PROVINCE_CODES)
const provinceName = (code: string | null) => (code ? CORREO_ARGENTINO_PROVINCE_CODES[code as keyof typeof CORREO_ARGENTINO_PROVINCE_CODES] ?? code : "—")

interface RuleForm {
  kind: GeoRuleKind
  effect: "include" | "exclude"
  zoneCode: string
  provinceCode: string
  locality: string
  postalCode: string
  postalFrom: string
  postalTo: string
  originSpecific: boolean
}

const EMPTY_FORM: RuleForm = { kind: "province", effect: "include", zoneCode: "", provinceCode: "", locality: "", postalCode: "", postalFrom: "", postalTo: "", originSpecific: false }

function describeRule(rule: GeoRule) {
  switch (rule.kind) {
    case "province": return provinceName(rule.provinceCode)
    case "locality": return `${rule.locality} (${provinceName(rule.provinceCode)})`
    case "postal_code": return `CP ${rule.postalCode}${rule.provinceCode ? ` · ${provinceName(rule.provinceCode)}` : ""}`
    case "postal_range": return `CP ${rule.postalFrom} a ${rule.postalTo}${rule.provinceCode ? ` · ${provinceName(rule.provinceCode)}` : ""}`
  }
}

export function ZonesTab({ editor, ...actions }: { editor: TariffEditor } & CoverageActions) {
  const [form, setForm] = useState<RuleForm>(EMPTY_FORM)
  const [formError, setFormError] = useState("")
  const [lookup, setLookup] = useState({ provinceCode: "C", postalCode: "", locality: "" })
  const [confirmDialog, ask] = useConfirmDialog()
  const document = editor.document
  const readOnly = editor.readOnly

  const lookupResult = useMemo(() => {
    if (!document) return null
    const postal = normalizePostalCode(lookup.postalCode)
    if (!postal) return null
    const destination = { provinceCode: postal.provinceFromCpa ?? lookup.provinceCode, postalCode: postal.postalCode, locality: lookup.locality || null }
    return resolveZone(document, destination, document.origin.code)
  }, [document, lookup])

  if (!editor.tariff || !document) return <NoTariffSelected />

  const national = document.coverage !== undefined
  const zones = document.zones
  const setZones = (updater: (current: typeof zones) => typeof zones) => editor.updateDocument((doc) => ({ ...doc, zones: updater(doc.zones) }))
  const setRules = (updater: (current: GeoRule[]) => GeoRule[]) => editor.updateDocument((doc) => ({ ...doc, geoRules: updater(doc.geoRules) }))

  const addZone = () => {
    let index = zones.length + 1
    while (zones.some((zone) => zone.code === `Z${index}`)) index += 1
    setZones((current) => [...current, { code: `Z${index}`, name: `Zona ${index}`, description: null }])
  }
  const addOrientativeZones = () => setZones(() => [1, 2, 3, 4].map((n) => ({ code: `Z${n}`, name: `Zona ${n}`, description: "Orientativa: asignale provincias, localidades o códigos postales verificados." })))
  const removeZone = (code: string) => {
    const used = document.rates.some((rate) => rate.zoneCode === code) || document.geoRules.some((rule) => rule.zoneCode === code)
    const remove = () => setZones((current) => current.filter((zone) => zone.code !== code))
    if (!used) return remove()
    ask({
      title: "Eliminar zona", confirmLabel: "Eliminar zona", tone: "destructive",
      description: "Tiene tarifas o reglas asociadas, que van a quedar inválidas hasta que las corrijas. Se aplica al guardar el borrador.",
      action: remove,
    })
  }

  const addRule = () => {
    const f = form
    const problem =
      (f.effect === "include" && !f.zoneCode) ? "Elegí la zona." :
      ((f.kind === "province" || f.kind === "locality") && !f.provinceCode) ? "Elegí la provincia." :
      (f.kind === "locality" && !f.locality.trim()) ? "Ingresá la localidad." :
      (f.kind === "postal_code" && !/^\d{4}$/.test(f.postalCode)) ? "El código postal debe tener 4 dígitos." :
      (f.kind === "postal_range" && (!/^\d{4}$/.test(f.postalFrom) || !/^\d{4}$/.test(f.postalTo) || Number(f.postalFrom) > Number(f.postalTo))) ? "Ingresá un rango válido de códigos postales de 4 dígitos." :
      null
    if (problem) { setFormError(problem); return }
    setFormError("")
    setRules((current) => [...current, {
      id: secureShortId("g", new Set(current.map((rule) => rule.id))),
      kind: f.kind,
      effect: f.effect,
      zoneCode: f.effect === "include" ? f.zoneCode : null,
      provinceCode: f.provinceCode || null,
      locality: f.kind === "locality" ? f.locality.trim().slice(0, 120) : null,
      postalCode: f.kind === "postal_code" ? f.postalCode : null,
      postalFrom: f.kind === "postal_range" ? f.postalFrom : null,
      postalTo: f.kind === "postal_range" ? f.postalTo : null,
      originCode: f.originSpecific ? document.origin.code : null,
      notes: null,
    }])
    setForm((current) => ({ ...EMPTY_FORM, kind: current.kind, effect: current.effect, zoneCode: current.zoneCode }))
  }

  const lookupPostal = normalizePostalCode(lookup.postalCode)
  const assignment = lookupResult?.ok && lookupPostal ? zoneAssignment(document, { postalCode: lookupPostal.postalCode, provinceCode: lookupPostal.provinceFromCpa ?? lookup.provinceCode }, { ruleId: lookupResult.rule.id, name: lookupResult.zone.name, sameOrigin: lookupResult.sameOrigin }) : null
  const lookupZone = lookupResult?.ok ? lookupResult.zone.code : null
  const lookupRates = lookupZone ? document.rates.filter((rate) => rate.zoneCode === lookupZone && rate.active) : []

  return (
    <>
      {confirmDialog}
      <DraftBar editor={editor} />
      <CoveragePanel editor={editor} tariff={editor.tariff} document={document} {...actions} />
      <details open={!national} className="space-y-5" data-advanced-rules>
      <summary className="cursor-pointer text-sm font-black text-white hover:text-sky-300">Nombres de zonas y todas las reglas</summary>
      <AdminSection title="Zonas" eyebrow="Zonificación" compact description="Cada zona cubre lo que le asignes con reglas.">
        {zones.length === 0 ? (
          <div className="flex flex-wrap items-center gap-3">
            <p className="text-sm text-white/60">Sin zonas.</p>
            {!readOnly ? <AdminButton size="sm" icon={<LayoutGrid className="size-3.5" />} onClick={addOrientativeZones}>Crear estructura de 4 zonas orientativas</AdminButton> : null}
          </div>
        ) : (
          <div className="grid gap-2 md:grid-cols-2">
            {zones.map((zone) => (
              <div key={zone.code} className="grid grid-cols-[80px_minmax(0,1fr)_auto] items-end gap-2 rounded-xl border border-white/8 p-2">
                <p className="pb-2 font-mono text-xs text-white/60">{zone.code}</p>
                <CommitInput key={`zn-${zone.name}`} label={`Nombre de ${zone.code}`} initial={zone.name} inputMode="text" disabled={readOnly} parse={(text) => (text.trim() ? ok(text.trim().slice(0, 80)) : { ok: false as const })} invalidMessage="Obligatorio" onCommit={(name) => setZones((current) => current.map((item) => (item.code === zone.code ? { ...item, name } : item)))} />
                {!readOnly ? <AdminButton size="icon" variant="ghost" aria-label={`Eliminar zona ${zone.name}`} onClick={() => removeZone(zone.code)}><Trash2 className="size-4" /></AdminButton> : <span />}
              </div>
            ))}
          </div>
        )}
        {!readOnly && zones.length > 0 ? <AdminButton className="mt-3" size="sm" icon={<Plus className="size-3.5" />} onClick={addZone}>Agregar zona</AdminButton> : null}
      </AdminSection>

      <AdminSection title="Reglas geográficas" eyebrow="Cobertura" compact description="Cada destino toma la zona de una sola regla.">
        <details className="mb-4 rounded-xl border border-white/8 p-3 text-sm text-white/75">
          <summary className="cursor-pointer font-black text-white">¿Cómo se elige la regla?</summary>
          {national ? <ol className="mt-2 list-decimal space-y-1 pl-5">
            <li><strong className="text-white">Exclusiones:</strong> si alguna coincide, el destino no se cotiza.</li>
            <li><strong className="text-white">Código postal</strong> exacto y, después, el rango más angosto.</li>
            <li><strong className="text-white">Localidad</strong> (provincia y nombre, sin distinguir tildes ni mayúsculas).</li>
            <li><strong className="text-white">Mismo código postal que el origen:</strong> {zones.find((zone) => zone.code === document.coverage?.sameOriginZoneCode)?.name ?? "—"}.</li>
            <li><strong className="text-white">Provincia.</strong> Sin ninguna regla, no se cotiza.</li>
          </ol> : null}
          <ol hidden={national} className="mt-2 list-decimal space-y-1 pl-5">
            <li><strong className="text-white">Código postal exacto</strong> gana sobre todo lo demás.</li>
            <li><strong className="text-white">Rango de códigos postales</strong>: si hay varios, el más angosto.</li>
            <li><strong className="text-white">Localidad</strong> (provincia + nombre, sin distinguir tildes ni mayúsculas).</li>
            <li><strong className="text-white">Provincia</strong> completa.</li>
          </ol>
          <ul className="mt-2 list-disc space-y-1 pl-5">
            <li><strong className="text-white">Origen específico:</strong> sólo desempata dentro del mismo tipo. Un CP exacto para cualquier origen gana sobre una provincia configurada sólo para el origen {document.origin.code}. Para cambiar la zona de ese CP en este origen, cargá el CP exacto con “Sólo para el origen”.</li>
            <li hidden={national}><strong className="text-white">Exclusiones:</strong> una regla “Excluir” que gana deja el destino sin cobertura; una regla de inclusión más específica funciona como excepción.</li>
            <li><strong className="text-white">Conflictos:</strong> si en el nivel ganador hay reglas con resultados distintos, no se cotiza (nunca se elige al azar).</li>
          </ul>
          <p className="mt-2 text-xs text-white/50">El buscador de abajo y el desglose del simulador muestran qué regla ganó y cuáles se descartaron.</p>
        </details>
        {document.geoRules.length === 0 ? <p className="text-sm text-white/55">Sin reglas: ningún destino tiene zona todavía.</p> : (
          <div className="relative overflow-x-auto rounded-xl border border-white/8">
            <table className="w-full min-w-[720px] border-collapse text-left text-sm">
              <thead><tr className="bg-white/[0.04] text-10px font-black uppercase tracking-widest text-white/60">
                <th scope="col" className="px-3 py-2">Tipo</th><th scope="col" className="px-3 py-2">Destino</th><th scope="col" className="px-3 py-2">Efecto</th><th scope="col" className="px-3 py-2">Origen</th><th scope="col" className="px-3 py-2"><span className="sr-only">Acciones</span></th>
              </tr></thead>
              <tbody>
                {document.geoRules.map((rule) => (
                  <tr key={rule.id} className="border-t border-white/8 text-white/85">
                    <td className="px-3 py-2">{GEO_RULE_KIND_LABELS[rule.kind]}</td>
                    <td className="px-3 py-2">{describeRule(rule)}</td>
                    <td className="px-3 py-2">{rule.effect === "exclude" ? <span className="text-amber-200">Excluir</span> : zones.find((zone) => zone.code === rule.zoneCode)?.name ?? <span className="text-red-200">Zona inexistente ({rule.zoneCode})</span>}</td>
                    <td className="px-3 py-2 text-white/60">{rule.originCode ?? "Cualquiera"}</td>
                    <td className="px-3 py-2 text-right">{!readOnly ? <AdminButton size="icon" variant="ghost" aria-label={`Eliminar regla ${describeRule(rule)}`} onClick={() => setRules((current) => current.filter((item) => item.id !== rule.id))}><Trash2 className="size-4" /></AdminButton> : null}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {!readOnly ? (
          <div className="mt-4 grid gap-3 rounded-xl border border-white/8 p-3 sm:grid-cols-2 lg:grid-cols-4">
            <div><span className="mb-1 block text-10px font-black uppercase tracking-wider text-white/55">Tipo</span>
              <AdminSelect title="Tipo de regla" value={form.kind} onChange={(value) => setForm((current) => ({ ...current, kind: value as GeoRuleKind }))}>{GEO_RULE_KINDS.map((kind) => <option key={kind} value={kind}>{GEO_RULE_KIND_LABELS[kind]}</option>)}</AdminSelect>
            </div>
            <div><span className="mb-1 block text-10px font-black uppercase tracking-wider text-white/55">Efecto</span>
              <AdminSelect title="Efecto" value={form.effect} onChange={(value) => setForm((current) => ({ ...current, effect: value as "include" | "exclude" }))}><option value="include">Asignar a zona</option><option value="exclude">Excluir (sin cobertura)</option></AdminSelect>
            </div>
            {form.effect === "include" ? <div><span className="mb-1 block text-10px font-black uppercase tracking-wider text-white/55">Zona</span>
              <AdminSelect title="Zona" value={form.zoneCode} onChange={(value) => setForm((current) => ({ ...current, zoneCode: value }))}><option value="">Elegí…</option>{zones.map((zone) => <option key={zone.code} value={zone.code}>{zone.name}</option>)}</AdminSelect>
            </div> : null}
            <div><span className="mb-1 block text-10px font-black uppercase tracking-wider text-white/55">Provincia{form.kind === "postal_code" || form.kind === "postal_range" ? " (opcional)" : ""}</span>
              <AdminSelect title="Provincia" value={form.provinceCode} searchable onChange={(value) => setForm((current) => ({ ...current, provinceCode: value }))}><option value="">—</option>{PROVINCES.map(([code, name]) => <option key={code} value={code}>{name}</option>)}</AdminSelect>
            </div>
            {form.kind === "locality" ? <label className="block"><span className="mb-1 block text-10px font-black uppercase tracking-wider text-white/55">Localidad</span><input value={form.locality} maxLength={120} onChange={(event) => setForm((current) => ({ ...current, locality: event.target.value }))} className={`${adminControlClassName} h-11`} /></label> : null}
            {form.kind === "postal_code" ? <label className="block"><span className="mb-1 block text-10px font-black uppercase tracking-wider text-white/55">Código postal</span><input value={form.postalCode} inputMode="numeric" maxLength={4} onChange={(event) => setForm((current) => ({ ...current, postalCode: event.target.value.trim() }))} className={`${adminControlClassName} h-11`} /></label> : null}
            {form.kind === "postal_range" ? <>
              <label className="block"><span className="mb-1 block text-10px font-black uppercase tracking-wider text-white/55">CP desde</span><input value={form.postalFrom} inputMode="numeric" maxLength={4} onChange={(event) => setForm((current) => ({ ...current, postalFrom: event.target.value.trim() }))} className={`${adminControlClassName} h-11`} /></label>
              <label className="block"><span className="mb-1 block text-10px font-black uppercase tracking-wider text-white/55">CP hasta</span><input value={form.postalTo} inputMode="numeric" maxLength={4} onChange={(event) => setForm((current) => ({ ...current, postalTo: event.target.value.trim() }))} className={`${adminControlClassName} h-11`} /></label>
            </> : null}
            <label className="flex items-center gap-2 self-end pb-3 text-sm text-white/75"><input type="checkbox" checked={form.originSpecific} onChange={(event) => setForm((current) => ({ ...current, originSpecific: event.target.checked }))} className="size-4 accent-sky-400" />Sólo para el origen {document.origin.code}</label>
            <div className="self-end"><AdminButton size="sm" variant="primary" icon={<Plus className="size-3.5" />} onClick={addRule}>Agregar regla</AdminButton></div>
            {formError ? <p role="alert" className="text-sm text-red-200 sm:col-span-2 lg:col-span-4">{formError}</p> : null}
          </div>
        ) : null}
      </AdminSection>

      </details>

      <AdminSection title="Comprobar un destino" eyebrow="Verificación" compact description="Muestra qué regla, zona y tarifas aplicarían con esta versión (incluye cambios sin guardar).">
        <div className="grid gap-3 sm:grid-cols-3">
          <div><span className="mb-1 block text-10px font-black uppercase tracking-wider text-white/55">Provincia</span>
            <AdminSelect title="Provincia a buscar" value={lookup.provinceCode} searchable onChange={(value) => setLookup((current) => ({ ...current, provinceCode: value }))}>{PROVINCES.map(([code, name]) => <option key={code} value={code}>{name}</option>)}</AdminSelect>
          </div>
          <label className="block"><span className="mb-1 block text-10px font-black uppercase tracking-wider text-white/55">Código postal o CPA</span><input value={lookup.postalCode} maxLength={8} onChange={(event) => setLookup((current) => ({ ...current, postalCode: event.target.value }))} placeholder="1193" className={`${adminControlClassName} h-11`} /></label>
          <label className="block"><span className="mb-1 block text-10px font-black uppercase tracking-wider text-white/55">Localidad (opcional)</span><input value={lookup.locality} maxLength={120} onChange={(event) => setLookup((current) => ({ ...current, locality: event.target.value }))} className={`${adminControlClassName} h-11`} /></label>
        </div>
        <div className="mt-3 text-sm" aria-live="polite">
          {!lookup.postalCode ? <p className="flex items-center gap-2 text-white/55"><Search className="size-4" />Ingresá un código postal.</p>
            : !lookupResult ? <p className="text-red-200">Código postal inválido.</p>
            : !lookupResult.ok ? <p className="text-amber-200">{lookupResult.message}{lookupResult.rule ? ` (regla: ${describeRule(lookupResult.rule)})` : ""}</p>
            : (
              <div className="space-y-2">
                <p className="text-white">Zona <strong>{lookupResult.zone.name}</strong> por la regla “{GEO_RULE_KIND_LABELS[lookupResult.rule.kind]}: {describeRule(lookupResult.rule)}”.</p>
                {assignment ? <p className="text-white/75" data-zone-assignment={assignment.source}><strong className="text-white">{assignment.label}.</strong> {assignment.detail}</p> : null}
                {lookupResult.trace.discarded.length > 0 ? (
                  <ul className="list-disc space-y-1 pl-5 text-xs text-white/60">{lookupResult.trace.discarded.map((item) => <li key={item.rule}>Descartada: {item.rule} — {item.reason}.</li>)}</ul>
                ) : null}
                {lookupRates.length === 0 ? <p className="text-amber-200">La zona no tiene tarifas activas.</p> : (
                  <ul className="space-y-1 text-white/75">
                    {lookupRates.map((rate) => <li key={rate.id}>{CORREO_SIM_SERVICE_LABELS[rate.service]} · {CORREO_SIM_DELIVERY_MODE_LABELS[rate.deliveryMode]} · {formatGrams(rate.minWeightG)}–{formatGrams(rate.maxWeightG)}: base {formatCents(rate.baseCents)}</li>)}
                  </ul>
                )}
              </div>
            )}
        </div>
      </AdminSection>
    </>
  )
}
