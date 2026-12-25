import type { ReactNode } from "react"

import { formatPrice } from "@/app/admin/sections/productos/helpers"
import { shippingResult, type ShippingBreakdown } from "@/lib/shipping/shipping-breakdown"

const number = (value: number, digits = 2) => new Intl.NumberFormat("es-AR", { maximumFractionDigits: digits }).format(value)
const money = (value: number) => `$\u00a0${new Intl.NumberFormat("es-AR", { minimumFractionDigits: Number.isInteger(value) ? 0 : 2, maximumFractionDigits: 2 }).format(Math.abs(value))}`
const signed = (value: number) => (value === 0 ? formatPrice(0) : `${value > 0 ? "+" : "−"} ${money(value)}`)
const kg = (grams: number) => `${number(grams / 1000, 3)} kg`

/** Cálculo del envío tal como lo hizo el servidor: acá sólo se le da formato. */
export function ShippingBreakdownDetails({ breakdown, open = false }: { breakdown: ShippingBreakdown; open?: boolean }) {
  const { price, parcels, weightRange } = breakdown
  const several = parcels.length > 1
  const amounts: Array<[string, string]> = [
    [breakdown.freeThreshold === null ? "Tarifa original" : "Tarifa configurada", money(price.baseAmount)],
    ...(price.markupPercent === null ? [] : [[`Recargo logístico (${number(price.markupPercent)} %)`, signed(price.markupAmount)], ["Ajuste por redondeo", signed(price.roundingAmount)]] as Array<[string, string]>),
    ...(price.bonusAmount > 0 ? [[price.bonusKind === "subsidy" ? "Subsidio de envío" : "Bonificación", `− ${money(price.bonusAmount)}`]] as Array<[string, string]> : []),
  ]
  const result = shippingResult(price)
  const facts: Array<[string, ReactNode]> = [
    ["Transportista", breakdown.carrier],
    ["Modalidad", breakdown.modality],
    ["Fuente", breakdown.source],
    ...parcels.flatMap((parcel, index): Array<[string, ReactNode]> => {
      const suffix = several ? ` (bulto ${index + 1})` : ""
      return [
        [`Medidas${suffix}`, `${parcel.dims.map((side) => number(side)).join(" × ")} cm`],
        [`Peso físico${suffix}`, kg(parcel.realWeightG)],
        ...(parcel.volumetricWeightG === null ? [] : [[`Peso volumétrico${suffix}`, kg(parcel.volumetricWeightG)] as [string, string]]),
        ...(parcel.billableWeightG === null ? [] : [[`Peso facturable${suffix}`, kg(parcel.billableWeightG)] as [string, string]]),
      ]
    }),
    ...(breakdown.zone ? [["Zona tarifaria", breakdown.zone] as [string, string]] : []),
    ...(breakdown.zoneSource ? [["Origen de la zona", breakdown.zoneSource.label] as [string, string]] : []),
    ...(weightRange ? [["Escalón de peso", `${kg(weightRange.minWeightG)} a ${kg(weightRange.maxWeightG)}`] as [string, string]] : []),
    ...(breakdown.referenceDate ? [["Fecha de referencia", breakdown.referenceDate.split("-").reverse().join("/")] as [string, string]] : []),
    ...(breakdown.freeThreshold !== null ? [["Gratis desde", money(breakdown.freeThreshold)] as [string, string]] : []),
    ...(breakdown.evidence ? [["Respaldo", breakdown.evidence.message] as [string, string]] : []),
  ]
  return (
    <details className="text-sm text-white/75" data-shipping-breakdown={breakdown.carrier} open={open || undefined}>
      <summary className="cursor-pointer font-bold text-beyonix-cyan hover:text-white">Ver desglose del envío</summary>
      <div className="mt-3 grid gap-x-8 gap-y-4 md:grid-cols-2">
        <dl className="space-y-1.5" data-breakdown-price>
          {amounts.map(([label, value]) => <div key={label} className="flex justify-between gap-4"><dt>{label}</dt><dd className="whitespace-nowrap font-semibold tabular-nums text-white">{value}</dd></div>)}
          <div className="flex justify-between gap-4 border-t border-white/10 pt-1.5 font-black text-white"><dt>Paga el cliente</dt><dd className="whitespace-nowrap tabular-nums">{price.finalAmount === 0 ? "Gratis" : money(price.finalAmount)}</dd></div>
          {result ? <>
            <div className="flex justify-between gap-4 pt-1.5"><dt>Costo estimado del transportista</dt><dd className="whitespace-nowrap font-semibold tabular-nums text-white">{money(result.carrierCost)}</dd></div>
            <div className="flex justify-between gap-4" data-breakdown-absorbed><dt>{result.absorbed > 0 ? "Costo estimado que absorbe BEYONIX" : "Diferencia sobre ese costo"}</dt><dd className="whitespace-nowrap font-semibold tabular-nums text-white">{result.absorbed > 0 ? money(result.absorbed) : signed(result.difference)}</dd></div>
            <p className="text-xs text-white/65">Es una estimación, no la ganancia: no descuenta embalaje, comisiones ni impuestos.</p>
          </> : null}
        </dl>
        <dl className="space-y-1.5" data-breakdown-facts>
          {facts.map(([label, value]) => <div key={label} className="flex justify-between gap-4"><dt className="shrink-0">{label}</dt><dd className="min-w-0 text-right font-semibold text-white">{value}</dd></div>)}
        </dl>
      </div>
      {breakdown.warnings.length > 0 ? <ul className="mt-3 list-disc space-y-1 pl-5 text-xs text-white/65">{breakdown.warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul> : null}
    </details>
  )
}
