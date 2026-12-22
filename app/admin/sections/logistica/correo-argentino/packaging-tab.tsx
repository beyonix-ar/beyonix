"use client"

import { Plus, Trash2 } from "lucide-react"

import { AdminButton, AdminInfoBlock, AdminSection, AdminSelect } from "@/app/admin/components/admin-controls"
import {
  BILLABLE_WEIGHT_METHOD_LABELS,
  BILLABLE_WEIGHT_METHODS,
  CORREO_SIM_SERVICE_LABELS,
  CORREO_SIM_SERVICES,
  ROUNDING_METHOD_LABELS,
  ROUNDING_METHODS,
  type BillableWeightMethod,
  type CorreoSimService,
  type PackagingBox,
  type PackagingParams,
  type RoundingMethod,
} from "@/lib/correo-argentino/simulator/types"
import { secureShortId } from "@/lib/correo-argentino/simulator/ids"
import { bpToPercentInput, centsToPesosInput, decimalInput, parseDecimal, parseInteger, percentToBp, pesosToCents } from "./correo-sim-client"
import { CommitInput, DraftBar, NoTariffSelected, ok, parseWith } from "./sim-ui"
import type { TariffEditor } from "./use-tariff-editor"

const intParser = parseWith(parseInteger)
const optionalInt = parseWith(parseInteger, true)
const optionalMoney = parseWith(pesosToCents, true)
const cmParser = (text: string) => {
  if (!text.trim()) return ok(0)
  const value = text.trim().replace(",", ".")
  return /^\d{1,3}(\.\d{1,2})?$/.test(value) ? ok(Number(value)) : { ok: false as const }
}

export function PackagingTab({ editor }: { editor: TariffEditor }) {
  const document = editor.document
  if (!editor.tariff || !document) return <NoTariffSelected />
  const packaging = document.packaging
  const insurance = document.insurance
  const readOnly = editor.readOnly
  const set = (patch: Partial<PackagingParams>) => editor.updateDocument((doc) => ({ ...doc, packaging: { ...doc.packaging, ...patch } }))
  const setBoxes = (updater: (boxes: PackagingBox[]) => PackagingBox[]) => set({ boxes: updater(packaging.boxes) })
  const setServiceLimit = (service: CorreoSimService, field: "maxWeightG" | "maxSideCm" | "maxSidesSumCm", value: number | null) => {
    const current = packaging.serviceLimits[service] ?? { maxWeightG: null, maxSideCm: null, maxSidesSumCm: null }
    const next = { ...current, [field]: value }
    const limits = { ...packaging.serviceLimits }
    if (next.maxWeightG == null && next.maxSideCm == null && next.maxSidesSumCm == null) delete limits[service]
    else limits[service] = next
    set({ serviceLimits: limits })
  }

  return (
    <>
      <DraftBar editor={editor} />
      <AdminInfoBlock tone="info">
        Las medidas y pesos del catálogo ya son las de la <strong>unidad lista para despacho</strong> (con su embalaje). Por eso el embalaje adicional está desactivado por defecto: activalo sólo si comprobás que falta.
      </AdminInfoBlock>

      <AdminSection title="Peso facturable" eyebrow="Volumetría" compact description="Peso volumétrico = largo × ancho × alto (cm³) / divisor. No se asume ningún divisor oficial: configurá el que verifiques.">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div><span className="mb-1 block text-10px font-black uppercase tracking-wider text-white/55">Método</span>
            <AdminSelect title="Método de peso facturable" value={packaging.billableWeightMethod} disabled={readOnly} onChange={(value) => set({ billableWeightMethod: value as BillableWeightMethod })}>{BILLABLE_WEIGHT_METHODS.map((value) => <option key={value} value={value}>{BILLABLE_WEIGHT_METHOD_LABELS[value]}</option>)}</AdminSelect>
          </div>
          <CommitInput key={`div-${packaging.volumetricDivisor}`} label="Divisor volumétrico" suffix="cm³/kg" initial={packaging.volumetricDivisor == null ? "" : String(packaging.volumetricDivisor)} placeholder="Sin configurar" inputMode="numeric" disabled={readOnly}
            parse={(text) => { if (!text.trim()) return ok<number | null>(null); const value = parseInteger(text); return value != null && value >= 100 && value <= 20_000 ? ok<number | null>(value) : { ok: false as const } }}
            invalidMessage="Entero entre 100 y 20.000" onCommit={(volumetricDivisor) => set({ volumetricDivisor })} />
          <CommitInput key={`adj-${packaging.volumetricAdjustmentBp}`} label="Factor de ajuste volumétrico" suffix="%" initial={bpToPercentInput(packaging.volumetricAdjustmentBp)} disabled={readOnly}
            parse={(text) => { const value = percentToBp(text); return value != null && value >= 5_000 && value <= 30_000 ? ok(value) : { ok: false as const } }}
            invalidMessage="Entre 50 % y 300 %" onCommit={(volumetricAdjustmentBp) => set({ volumetricAdjustmentBp })} />
          <CommitInput key={`min-${packaging.minBillableWeightG}`} label="Peso mínimo facturable" suffix="g" initial={String(packaging.minBillableWeightG)} inputMode="numeric" disabled={readOnly} parse={intParser} onCommit={(value) => value != null && set({ minBillableWeightG: value })} />
          <div><span className="mb-1 block text-10px font-black uppercase tracking-wider text-white/55">Redondeo</span>
            <AdminSelect title="Método de redondeo" value={packaging.roundingMethod} disabled={readOnly} onChange={(value) => set({ roundingMethod: value as RoundingMethod })}>{ROUNDING_METHODS.map((value) => <option key={value} value={value}>{ROUNDING_METHOD_LABELS[value]}</option>)}</AdminSelect>
          </div>
          <CommitInput key={`step-${packaging.roundingStepG}`} label="Fracción mínima facturable" suffix="g" initial={String(packaging.roundingStepG)} inputMode="numeric" disabled={readOnly}
            parse={(text) => { const value = parseInteger(text); return value != null && value >= 1 && value <= 10_000 ? ok(value) : { ok: false as const } }} invalidMessage="Entre 1 y 10.000 g" onCommit={(roundingStepG) => set({ roundingStepG })} />
        </div>
      </AdminSection>

      <AdminSection title="Embalaje adicional" eyebrow="Embalaje" compact description="Se aplica sólo al bulto estimado sin caja. Nunca se suma a medidas corregidas manualmente ni a una caja configurada.">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
          <div><span className="mb-1 block text-10px font-black uppercase tracking-wider text-white/55">Aplicar</span>
            <AdminSelect title="Aplicar embalaje adicional" value={packaging.extraPackaging} disabled={readOnly} onChange={(value) => set({ extraPackaging: value as "never" | "always" })}><option value="never">No (predeterminado)</option><option value="always">Sí, siempre</option></AdminSelect>
          </div>
          <CommitInput key={`ew-${packaging.extraPackagingWeightG}`} label="Peso adicional" suffix="g" initial={String(packaging.extraPackagingWeightG)} inputMode="numeric" disabled={readOnly} parse={intParser} onCommit={(value) => value != null && set({ extraPackagingWeightG: value })} />
          <CommitInput key={`el-${packaging.extraLengthCm}`} label="Margen de largo" suffix="cm" initial={decimalInput(packaging.extraLengthCm)} disabled={readOnly} parse={cmParser} onCommit={(extraLengthCm) => set({ extraLengthCm })} />
          <CommitInput key={`ewd-${packaging.extraWidthCm}`} label="Margen de ancho" suffix="cm" initial={decimalInput(packaging.extraWidthCm)} disabled={readOnly} parse={cmParser} onCommit={(extraWidthCm) => set({ extraWidthCm })} />
          <CommitInput key={`eh-${packaging.extraHeightCm}`} label="Margen de alto" suffix="cm" initial={decimalInput(packaging.extraHeightCm)} disabled={readOnly} parse={cmParser} onCommit={(extraHeightCm) => set({ extraHeightCm })} />
        </div>
      </AdminSection>

      <AdminSection title="Límites" eyebrow="Restricciones" compact description="Límites generales (por defecto, los de cotización MiCorreo documentados en el repositorio) y, opcionalmente, más estrictos por servicio.">
        <div className="grid gap-3 sm:grid-cols-3">
          <CommitInput key={`mw-${packaging.maxWeightG}`} label="Peso máximo" suffix="g" initial={String(packaging.maxWeightG)} inputMode="numeric" disabled={readOnly} parse={intParser} onCommit={(value) => value != null && value > 0 && set({ maxWeightG: value })} />
          <CommitInput key={`ms-${packaging.maxSideCm}`} label="Lado máximo" suffix="cm" initial={String(packaging.maxSideCm)} inputMode="numeric" disabled={readOnly} parse={intParser} onCommit={(value) => value != null && value > 0 && set({ maxSideCm: value })} />
          <CommitInput key={`msum-${packaging.maxSidesSumCm}`} label="Suma máxima de lados" suffix="cm" initial={String(packaging.maxSidesSumCm)} inputMode="numeric" disabled={readOnly} parse={intParser} onCommit={(value) => value != null && value > 0 && set({ maxSidesSumCm: value })} />
        </div>
        <div className="mt-4 space-y-2">
          {CORREO_SIM_SERVICES.map((service) => {
            const limits = packaging.serviceLimits[service]
            return (
              <div key={service} className="grid gap-3 sm:grid-cols-[160px_repeat(3,minmax(0,1fr))] sm:items-end">
                <p className="pb-2 text-sm font-bold text-white">{CORREO_SIM_SERVICE_LABELS[service]}</p>
                <CommitInput key={`${service}-w-${limits?.maxWeightG}`} label="Peso máx. del servicio" suffix="g" initial={limits?.maxWeightG == null ? "" : String(limits.maxWeightG)} placeholder="Usa el general" inputMode="numeric" disabled={readOnly} parse={optionalInt} onCommit={(value) => setServiceLimit(service, "maxWeightG", value)} />
                <CommitInput key={`${service}-s-${limits?.maxSideCm}`} label="Lado máx." suffix="cm" initial={limits?.maxSideCm == null ? "" : String(limits.maxSideCm)} placeholder="Usa el general" inputMode="numeric" disabled={readOnly} parse={optionalInt} onCommit={(value) => setServiceLimit(service, "maxSideCm", value)} />
                <CommitInput key={`${service}-sum-${limits?.maxSidesSumCm}`} label="Suma máx." suffix="cm" initial={limits?.maxSidesSumCm == null ? "" : String(limits.maxSidesSumCm)} placeholder="Usa el general" inputMode="numeric" disabled={readOnly} parse={optionalInt} onCommit={(value) => setServiceLimit(service, "maxSidesSumCm", value)} />
              </div>
            )
          })}
        </div>
      </AdminSection>

      <AdminSection title="Cajas disponibles" eyebrow="Opcional" compact description="Con selección activa se usa la caja más chica que contiene el bulto estimado; su tara se suma y no se agregan márgenes.">
        <div className="mb-3 w-full sm:w-72">
          <AdminSelect title="Selección de caja" value={packaging.boxSelection} disabled={readOnly} onChange={(value) => set({ boxSelection: value as "none" | "smallest_fitting" })}><option value="none">No usar cajas</option><option value="smallest_fitting">Caja más chica que contenga el bulto</option></AdminSelect>
        </div>
        {packaging.boxes.length === 0 ? <p className="text-sm text-white/55">Sin cajas configuradas.</p> : (
          <div className="space-y-2">
            {packaging.boxes.map((box) => (
              <div key={box.code} className="grid gap-2 rounded-xl border border-white/8 p-2 sm:grid-cols-[minmax(0,1.4fr)_repeat(4,minmax(0,1fr))_auto] sm:items-end">
                <CommitInput key={`bl-${box.label}`} label="Nombre" initial={box.label} inputMode="text" disabled={readOnly} parse={(text) => (text.trim() ? ok(text.trim().slice(0, 80)) : { ok: false as const })} onCommit={(label) => setBoxes((boxes) => boxes.map((item) => (item.code === box.code ? { ...item, label } : item)))} />
                {(["lengthCm", "widthCm", "heightCm"] as const).map((field) => (
                  <CommitInput key={`${box.code}-${field}-${box[field]}`} label={field === "lengthCm" ? "Largo" : field === "widthCm" ? "Ancho" : "Alto"} suffix="cm" initial={decimalInput(box[field])} disabled={readOnly} parse={parseWith(parseDecimal)} onCommit={(value) => value != null && setBoxes((boxes) => boxes.map((item) => (item.code === box.code ? { ...item, [field]: value } : item)))} />
                ))}
                <CommitInput key={`bt-${box.tareWeightG}`} label="Tara" suffix="g" initial={String(box.tareWeightG)} inputMode="numeric" disabled={readOnly} parse={intParser} onCommit={(value) => value != null && setBoxes((boxes) => boxes.map((item) => (item.code === box.code ? { ...item, tareWeightG: value } : item)))} />
                {!readOnly ? <AdminButton size="icon" variant="ghost" aria-label={`Eliminar caja ${box.label}`} onClick={() => setBoxes((boxes) => boxes.filter((item) => item.code !== box.code))}><Trash2 className="size-4" /></AdminButton> : <span />}
              </div>
            ))}
          </div>
        )}
        {!readOnly ? <AdminButton className="mt-3" size="sm" icon={<Plus className="size-3.5" />} disabled={packaging.boxes.length >= 40} onClick={() => setBoxes((boxes) => [...boxes, { code: secureShortId("caja", new Set(boxes.map((box) => box.code))), label: `Caja ${boxes.length + 1}`, lengthCm: 20, widthCm: 15, heightCm: 10, tareWeightG: 0 }])}>Agregar caja</AdminButton> : null}
      </AdminSection>

      <AdminSection title="Cargo por valor declarado" eyebrow="Seguro" compact description="Sólo si Correo Argentino lo cobra en tu contrato; no se asume ningún porcentaje.">
        <div className="grid gap-3 sm:grid-cols-4">
          <div><span className="mb-1 block text-10px font-black uppercase tracking-wider text-white/55">Modo</span>
            <AdminSelect title="Cargo por valor declarado" value={insurance.mode} disabled={readOnly} onChange={(value) => editor.updateDocument((doc) => ({ ...doc, insurance: { ...doc.insurance, mode: value as "none" | "percent" } }))}><option value="none">No aplica</option><option value="percent">Porcentaje del valor declarado</option></AdminSelect>
          </div>
          <CommitInput key={`ip-${insurance.percentBp}`} label="Porcentaje" suffix="%" initial={bpToPercentInput(insurance.percentBp)} disabled={readOnly || insurance.mode === "none"} parse={(text) => { const value = percentToBp(text); return value != null && value <= 10_000 ? ok(value) : { ok: false as const } }} onCommit={(percentBp) => editor.updateDocument((doc) => ({ ...doc, insurance: { ...doc.insurance, percentBp } }))} />
          <CommitInput key={`imin-${insurance.minCents}`} label="Mínimo" suffix="$" initial={centsToPesosInput(insurance.minCents)} disabled={readOnly || insurance.mode === "none"} parse={(text) => { if (!text.trim()) return ok<number | null>(0); const value = pesosToCents(text); return value == null ? { ok: false as const } : ok<number | null>(value) }} onCommit={(value) => editor.updateDocument((doc) => ({ ...doc, insurance: { ...doc.insurance, minCents: value ?? 0 } }))} />
          <CommitInput key={`imax-${insurance.maxCents}`} label="Tope (opcional)" suffix="$" initial={centsToPesosInput(insurance.maxCents)} disabled={readOnly || insurance.mode === "none"} parse={optionalMoney} onCommit={(maxCents) => editor.updateDocument((doc) => ({ ...doc, insurance: { ...doc.insurance, maxCents } }))} />
        </div>
      </AdminSection>
    </>
  )
}
