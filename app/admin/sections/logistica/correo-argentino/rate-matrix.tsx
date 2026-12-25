"use client"

import { useMemo, useState } from "react"
import { Copy, Plus, Trash2 } from "lucide-react"

import { adminControlClassName, AdminButton, AdminSelect } from "@/app/admin/components/admin-controls"
import { useConfirmDialog } from "@/app/admin/components/confirm-dialog"
import {
  CORREO_SIM_DELIVERY_MODE_LABELS,
  CORREO_SIM_DELIVERY_MODES,
  CORREO_SIM_SERVICE_LABELS,
  CORREO_SIM_SERVICES,
  type CorreoSimDeliveryMode,
  type CorreoSimService,
  type RateRule,
} from "@/lib/correo-argentino/simulator/types"
import { secureShortId } from "@/lib/correo-argentino/simulator/ids"
import { bpToPercentInput, centsToPesosInput, decimalInput, formatGrams, parseInteger, percentToBp, pesosToCents } from "./correo-sim-client"
import { CommitInput, ok, parseWith } from "./sim-ui"
import type { TariffEditor } from "./use-tariff-editor"

const newRateId = (rates: readonly RateRule[]) => secureShortId("r", new Set(rates.map((rate) => rate.id)))

function blankRate(rates: readonly RateRule[], zoneCode: string, service: CorreoSimService, deliveryMode: CorreoSimDeliveryMode, minWeightG: number, maxWeightG: number, baseCents: number): RateRule {
  return {
    id: newRateId(rates), zoneCode, service, deliveryMode, minWeightG, maxWeightG, minVolumeCm3: null, maxVolumeCm3: null,
    baseCents, extraPerKgCents: 0, extraFromWeightG: null, fixedSurchargeCents: 0, percentSurchargeBp: 0,
    additionalCostCents: 0, minDays: null, maxDays: null, active: true, notes: null,
  }
}

const centsParser = parseWith(pesosToCents)
const optionalInt = parseWith(parseInteger, true)

/**
 * Matriz compacta: rangos de peso en filas y zonas en columnas, por servicio y
 * modalidad. Cada celda es el importe base; una celda vacía es "sin tarifa"
 * (nunca envío gratis). El detalle de recargos y plazos va debajo.
 */
export function RateMatrix({ editor }: { editor: TariffEditor }) {
  const [service, setService] = useState<CorreoSimService>("paqar_clasico")
  const [mode, setMode] = useState<CorreoSimDeliveryMode>("home")
  const [newMin, setNewMin] = useState("")
  const [newMax, setNewMax] = useState("")
  const [rangeError, setRangeError] = useState("")
  const [confirmDialog, ask] = useConfirmDialog()
  // Filas nuevas sin importes: sólo locales hasta cargar una celda (no crean reglas en 0).
  const [pendingRanges, setPendingRanges] = useState<Array<{ service: CorreoSimService; mode: CorreoSimDeliveryMode; min: number; max: number }>>([])
  const document = editor.document
  const readOnly = editor.readOnly

  const scope = useMemo(
    () => (document?.rates ?? []).filter((rate) => rate.service === service && rate.deliveryMode === mode),
    [document, service, mode],
  )
  const ranges = useMemo(() => {
    const keys = new Map<string, { min: number; max: number }>()
    for (const rate of scope) keys.set(`${rate.minWeightG}-${rate.maxWeightG}`, { min: rate.minWeightG, max: rate.maxWeightG })
    for (const pending of pendingRanges) {
      if (pending.service === service && pending.mode === mode) keys.set(`${pending.min}-${pending.max}`, { min: pending.min, max: pending.max })
    }
    return [...keys.values()].sort((a, b) => a.min - b.min || a.max - b.max)
  }, [scope, pendingRanges, service, mode])

  if (!document) return null
  const zones = document.zones

  const setRates = (updater: (rates: RateRule[]) => RateRule[]) => editor.updateDocument((current) => ({ ...current, rates: updater(current.rates) }))
  const cellRate = (zoneCode: string, min: number, max: number) =>
    scope.find((rate) => rate.zoneCode === zoneCode && rate.minWeightG === min && rate.maxWeightG === max)

  const commitCell = (zoneCode: string, min: number, max: number, cents: number | null) => {
    const existing = cellRate(zoneCode, min, max)
    if (existing && cents == null) setRates((rates) => rates.filter((rate) => rate.id !== existing.id))
    else if (existing && cents != null) setRates((rates) => rates.map((rate) => (rate.id === existing.id ? { ...rate, baseCents: cents } : rate)))
    else if (cents != null) setRates((rates) => [...rates, blankRate(rates, zoneCode, service, mode, min, max, cents)])
  }

  const addRange = () => {
    const min = parseInteger(newMin)
    const max = parseInteger(newMax)
    if (min == null || max == null || min >= max) { setRangeError("Ingresá un rango válido en gramos (mínimo menor que máximo)."); return }
    if (ranges.some((range) => range.min === min && range.max === max)) { setRangeError("Ese rango ya existe."); return }
    if (zones.length === 0) { setRangeError("Primero creá zonas en Configuración avanzada → Cobertura y zonas."); return }
    setRangeError("")
    setPendingRanges((current) => [...current, { service, mode, min, max }])
    setNewMin("")
    setNewMax("")
  }

  const askRemoveRange = (min: number, max: number) => ask({
    title: "Eliminar rango de peso", confirmLabel: "Eliminar rango", tone: "destructive",
    description: `Se quitan los importes de ${formatGrams(min)} a ${formatGrams(max)} en todas las zonas de este borrador. Se aplica al guardar.`,
    action: () => removeRange(min, max),
  })

  const removeRange = (min: number, max: number) => {
    setPendingRanges((current) => current.filter((pending) => !(pending.service === service && pending.mode === mode && pending.min === min && pending.max === max)))
    if (scope.some((rate) => rate.minWeightG === min && rate.maxWeightG === max)) {
      setRates((rates) => rates.filter((rate) => !(rate.service === service && rate.deliveryMode === mode && rate.minWeightG === min && rate.maxWeightG === max)))
    }
  }

  const updateRate = (id: string, patch: Partial<RateRule>) => setRates((rates) => rates.map((rate) => (rate.id === id ? { ...rate, ...patch } : rate)))
  const duplicateRate = (rate: RateRule) => setRates((rates) => [...rates, { ...rate, id: newRateId(rates), active: false, notes: `Copia de ${rate.id}` }])
  const removeRate = (id: string) => setRates((rates) => rates.filter((rate) => rate.id !== id))

  return (
    <div className="space-y-4">
      {confirmDialog}
      <div className="flex flex-wrap gap-3">
        <div className="w-full sm:w-56"><AdminSelect title="Servicio" value={service} onChange={(value) => setService(value as CorreoSimService)}>{CORREO_SIM_SERVICES.map((value) => <option key={value} value={value}>{CORREO_SIM_SERVICE_LABELS[value]}</option>)}</AdminSelect></div>
        <div className="w-full sm:w-56"><AdminSelect title="Modalidad" value={mode} onChange={(value) => setMode(value as CorreoSimDeliveryMode)}>{CORREO_SIM_DELIVERY_MODES.map((value) => <option key={value} value={value}>{CORREO_SIM_DELIVERY_MODE_LABELS[value]}</option>)}</AdminSelect></div>
      </div>

      {zones.length === 0 ? (
        <p className="text-sm text-white/60">No hay zonas: creá al menos una en <strong className="text-white">Configuración avanzada → Cobertura y zonas</strong> para cargar importes.</p>
      ) : (
        <div className="relative overflow-x-auto rounded-xl border border-white/8">
          <table className="w-full min-w-[560px] border-collapse text-left text-sm">
            <caption className="sr-only">Importe base por rango de peso y zona — {CORREO_SIM_SERVICE_LABELS[service]}, {CORREO_SIM_DELIVERY_MODE_LABELS[mode]}</caption>
            <thead>
              <tr className="bg-white/[0.04] text-10px font-black uppercase tracking-widest text-white/60">
                <th scope="col" className="px-3 py-2">Peso facturable (min, máx]</th>
                {zones.map((zone) => <th key={zone.code} scope="col" className="px-3 py-2">{zone.name}</th>)}
                {!readOnly ? <th scope="col" className="px-3 py-2"><span className="sr-only">Acciones</span></th> : null}
              </tr>
            </thead>
            <tbody>
              {ranges.length === 0 ? (
                <tr><td colSpan={zones.length + 2} className="px-3 py-4 text-white/55">Sin rangos para este servicio y modalidad.</td></tr>
              ) : ranges.map((range) => (
                <tr key={`${range.min}-${range.max}`} className="border-t border-white/8">
                  <th scope="row" className="whitespace-nowrap px-3 py-2 font-bold tabular-nums text-white">{formatGrams(range.min)} – {formatGrams(range.max)}</th>
                  {zones.map((zone) => {
                    const rate = cellRate(zone.code, range.min, range.max)
                    const label = `Importe base ${zone.name}, ${formatGrams(range.min)} a ${formatGrams(range.max)}`
                    return (
                      <td key={zone.code} className="px-2 py-1.5">
                        <CommitInput
                          key={`${rate?.id ?? "none"}-${rate?.baseCents ?? ""}`}
                          label={label}
                          hideLabel
                          initial={rate ? centsToPesosInput(rate.baseCents) : ""}
                          placeholder="Sin tarifa"
                          disabled={readOnly}
                          invalidMessage="Importe inválido"
                          parse={(text) => (text.trim() ? centsParser(text) : ok<number | null>(null))}
                          onCommit={(cents) => commitCell(zone.code, range.min, range.max, cents)}
                        />
                      </td>
                    )
                  })}
                  {!readOnly ? <td className="px-2 py-1.5 text-right"><AdminButton size="icon" variant="ghost" aria-label={`Eliminar rango ${range.min}–${range.max} g`} onClick={() => askRemoveRange(range.min, range.max)}><Trash2 className="size-4" /></AdminButton></td> : null}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {!readOnly && zones.length > 0 ? (
        <div className="flex flex-wrap items-end gap-2">
          <label className="block w-36"><span className="mb-1 block text-10px font-black uppercase tracking-wider text-white/55">Nuevo rango desde (g)</span><input value={newMin} inputMode="numeric" onChange={(event) => setNewMin(event.target.value)} className={`${adminControlClassName} h-9 px-3 tabular-nums`} /></label>
          <label className="block w-36"><span className="mb-1 block text-10px font-black uppercase tracking-wider text-white/55">hasta (g)</span><input value={newMax} inputMode="numeric" onChange={(event) => setNewMax(event.target.value)} className={`${adminControlClassName} h-9 px-3 tabular-nums`} /></label>
          <AdminButton size="sm" icon={<Plus className="size-3.5" />} onClick={addRange}>Agregar rango</AdminButton>
          {rangeError ? <p role="alert" className="w-full text-sm text-red-200">{rangeError}</p> : null}
          <p className="w-full text-xs text-white/45">Convención: el mínimo es exclusivo (salvo 0) y el máximo inclusivo. Ej.: 0–1000 g incluye 1000 g; 1000–5000 g empieza en 1001 g.</p>
        </div>
      ) : null}

      <details className="rounded-xl border border-white/8 p-3">
        <summary className="cursor-pointer text-sm font-black text-white">Detalle de reglas ({scope.length}): recargos, adicionales, volumen y plazos</summary>
        <div className="relative mt-3 overflow-x-auto">
          <table className="w-full min-w-[1280px] border-collapse text-left text-xs">
            <thead><tr className="text-10px font-black uppercase tracking-wider text-white/55">
              {["Zona", "Peso", "Base", "$ por kg adic.", "Desde (g)", "Recargo fijo", "Recargo %", "Costos adic.", "Vol. mín.", "Vol. máx.", "Días mín.", "Días máx.", "Activa", "Observaciones", ""].map((header, index) => <th key={`${header}-${index}`} scope="col" className="px-2 py-1.5">{header}</th>)}
            </tr></thead>
            <tbody>
              {scope.map((rate) => (
                <tr key={rate.id} className="border-t border-white/8 align-top">
                  <td className="px-2 py-1.5">
                    <AdminSelect title="Zona" value={rate.zoneCode} disabled={readOnly} compact onChange={(zoneCode) => updateRate(rate.id, { zoneCode })}>{zones.map((zone) => <option key={zone.code} value={zone.code}>{zone.name}</option>)}</AdminSelect>
                  </td>
                  <td className="whitespace-nowrap px-2 py-1.5 tabular-nums">{rate.minWeightG}–{rate.maxWeightG} g</td>
                  <td className="px-2 py-1.5"><CommitInput key={`b-${rate.baseCents}`} label="Base" hideLabel initial={centsToPesosInput(rate.baseCents)} disabled={readOnly} parse={centsParser} onCommit={(value) => value != null && updateRate(rate.id, { baseCents: value })} className="w-28" /></td>
                  <td className="px-2 py-1.5"><CommitInput key={`e-${rate.extraPerKgCents}`} label="Importe por kg adicional" hideLabel initial={centsToPesosInput(rate.extraPerKgCents)} disabled={readOnly} parse={(text) => (text.trim() ? centsParser(text) : ok<number | null>(0))} onCommit={(value) => updateRate(rate.id, { extraPerKgCents: value ?? 0 })} className="w-24" /></td>
                  <td className="px-2 py-1.5"><CommitInput key={`ef-${rate.extraFromWeightG}`} label="Adicional desde (g)" hideLabel initial={rate.extraFromWeightG == null ? "" : String(rate.extraFromWeightG)} inputMode="numeric" disabled={readOnly} parse={optionalInt} onCommit={(value) => updateRate(rate.id, { extraFromWeightG: value })} className="w-24" /></td>
                  <td className="px-2 py-1.5"><CommitInput key={`f-${rate.fixedSurchargeCents}`} label="Recargo fijo" hideLabel initial={centsToPesosInput(rate.fixedSurchargeCents)} disabled={readOnly} parse={(text) => (text.trim() ? centsParser(text) : ok<number | null>(0))} onCommit={(value) => updateRate(rate.id, { fixedSurchargeCents: value ?? 0 })} className="w-24" /></td>
                  <td className="px-2 py-1.5"><CommitInput key={`p-${rate.percentSurchargeBp}`} label="Recargo porcentual" hideLabel initial={bpToPercentInput(rate.percentSurchargeBp)} disabled={readOnly} parse={(text) => (text.trim() ? parseWith(percentToBp)(text) : ok<number | null>(0))} onCommit={(value) => updateRate(rate.id, { percentSurchargeBp: value ?? 0 })} className="w-20" /></td>
                  <td className="px-2 py-1.5"><CommitInput key={`a-${rate.additionalCostCents}`} label="Costos adicionales" hideLabel initial={centsToPesosInput(rate.additionalCostCents)} disabled={readOnly} parse={(text) => (text.trim() ? centsParser(text) : ok<number | null>(0))} onCommit={(value) => updateRate(rate.id, { additionalCostCents: value ?? 0 })} className="w-24" /></td>
                  <td className="px-2 py-1.5"><CommitInput key={`vm-${rate.minVolumeCm3}`} label="Volumen mínimo (cm³)" hideLabel initial={decimalInput(rate.minVolumeCm3)} inputMode="numeric" disabled={readOnly} parse={optionalInt} onCommit={(value) => updateRate(rate.id, { minVolumeCm3: value })} className="w-24" /></td>
                  <td className="px-2 py-1.5"><CommitInput key={`vx-${rate.maxVolumeCm3}`} label="Volumen máximo (cm³)" hideLabel initial={decimalInput(rate.maxVolumeCm3)} inputMode="numeric" disabled={readOnly} parse={optionalInt} onCommit={(value) => updateRate(rate.id, { maxVolumeCm3: value })} className="w-24" /></td>
                  <td className="px-2 py-1.5"><CommitInput key={`dm-${rate.minDays}`} label="Días mínimos" hideLabel initial={rate.minDays == null ? "" : String(rate.minDays)} inputMode="numeric" disabled={readOnly} parse={optionalInt} onCommit={(value) => updateRate(rate.id, { minDays: value })} className="w-16" /></td>
                  <td className="px-2 py-1.5"><CommitInput key={`dx-${rate.maxDays}`} label="Días máximos" hideLabel initial={rate.maxDays == null ? "" : String(rate.maxDays)} inputMode="numeric" disabled={readOnly} parse={optionalInt} onCommit={(value) => updateRate(rate.id, { maxDays: value })} className="w-16" /></td>
                  <td className="px-2 py-1.5"><input type="checkbox" aria-label={`Regla ${rate.id} activa`} checked={rate.active} disabled={readOnly} onChange={(event) => updateRate(rate.id, { active: event.target.checked })} className="size-4 accent-sky-400" /></td>
                  <td className="px-2 py-1.5"><CommitInput key={`n-${rate.notes}`} label="Observaciones" hideLabel initial={rate.notes ?? ""} inputMode="text" disabled={readOnly} parse={(text) => ok(text.trim() ? text.trim().slice(0, 300) : null)} onCommit={(value) => updateRate(rate.id, { notes: value })} className="w-40" /></td>
                  <td className="whitespace-nowrap px-2 py-1.5">
                    {!readOnly ? <>
                      <AdminButton size="icon" variant="ghost" aria-label={`Duplicar regla ${rate.id}`} onClick={() => duplicateRate(rate)}><Copy className="size-4" /></AdminButton>
                      <AdminButton size="icon" variant="ghost" aria-label={`Eliminar regla ${rate.id}`} onClick={() => removeRate(rate.id)}><Trash2 className="size-4" /></AdminButton>
                    </> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="mt-2 text-xs text-white/45">El recargo porcentual se aplica sobre base + adicional por kg. Una regla duplicada nace desactivada para no superponerse.</p>
        </div>
      </details>
    </div>
  )
}
