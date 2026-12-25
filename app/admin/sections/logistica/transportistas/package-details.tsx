"use client"

import { lazy, Suspense, useState } from "react"

import { AdminSelect, AdminSkeleton } from "@/app/admin/components/admin-controls"
import { formatDims, formatWeight } from "@/lib/packing/units"
import type { PreviewResponse } from "@/lib/shipping/multicarrier/admin-types"

const PackageViewer = lazy(() => import("../correo-argentino/packing/package-viewer"))

/** «Ver armado del paquete»: el resultado del motor de armado, con la misma vista 3D. No calcula nada. */
export function PackageDetails({ data }: { data: PreviewResponse }) {
  const [opened, setOpened] = useState(false)
  return (
    // El borde va en el contenedor: el tema pinta los <details> con borde.
    <div className="mt-5 border-t border-white/8 pt-4">
      <details data-package-details onToggle={(event) => { if (event.currentTarget.open) setOpened(true) }}>
        <summary className="cursor-pointer text-sm font-black text-white hover:text-beyonix-cyan">Ver armado del paquete</summary>
        {opened ? <div className="mt-4 space-y-5"><Assembly data={data} /><AndreaniParcels data={data} /></div> : null}
      </details>
    </div>
  )
}

function Assembly({ data: { packing } }: { data: PreviewResponse }) {
  const [chosen, setChosen] = useState<{ alternative: string; pack: number } | null>(null)
  if (!packing || packing.plan.alternatives.length === 0) {
    return <p className="text-sm text-white/75">{packing?.plan.issues[0]?.message ?? "No se pudo calcular el armado."}</p>
  }
  const { plan, logistics, forCorreo } = packing
  const alternative = plan.alternatives.find((item) => item.id === chosen?.alternative) ?? plan.alternatives.find((item) => item.id === plan.recommendedId) ?? plan.alternatives[0]
  const pack = alternative.packages[chosen?.alternative === alternative.id ? chosen.pack : 0] ?? alternative.packages[0]
  const billing = logistics[alternative.id]?.billing?.[alternative.packages.indexOf(pack)] ?? null
  const recommended = alternative.id === plan.recommendedId
  const facts: Array<[string, string]> = [
    ["Embalaje", pack.containerLabel],
    ["Medidas exteriores", formatDims(pack.finalOuter)],
    ["Se declara", `${formatDims(pack.declared.dims)} · ${formatWeight(pack.declared.weightG)}`],
    ["Peso físico", formatWeight(pack.weightG)],
    ["Peso del embalaje", formatWeight(pack.packagingWeightG)],
    ...(billing ? [["Peso volumétrico", formatWeight(billing.volumetricWeightG)], ["Peso facturable", formatWeight(billing.billableWeightG)]] as Array<[string, string]> : []),
    ["Unidades", String(pack.units)],
  ]
  return (
    <section className="space-y-4" aria-label="Armado calculado" data-package-assembly={alternative.id}>
      <p className="text-sm text-white/75" data-package-owner>
        {forCorreo
          ? recommended ? "Es el armado que se usó para cotizar Correo Argentino." : "Alternativa al armado que se usó para cotizar Correo Argentino."
          : "Armado sugerido por el motor propio. No se usó para cotizar: ningún precio de esta simulación depende de él."}
      </p>
      <div className="flex flex-wrap gap-3">
        {plan.alternatives.length > 1 ? <div className="w-full sm:w-72"><AdminSelect title="Alternativa de armado" value={alternative.id} onChange={(id) => setChosen({ alternative: id, pack: 0 })}>{plan.alternatives.map((item) => <option key={item.id} value={item.id}>{item.label}{item.id === plan.recommendedId ? " (recomendada)" : ""}</option>)}</AdminSelect></div> : null}
        {alternative.packages.length > 1 ? <div className="w-full sm:w-44"><AdminSelect title="Bulto" value={String(alternative.packages.indexOf(pack))} onChange={(value) => setChosen({ alternative: alternative.id, pack: Number(value) })}>{alternative.packages.map((item, index) => <option key={item.index} value={String(index)}>Bulto {index + 1} de {alternative.packages.length}</option>)}</AdminSelect></div> : null}
      </div>
      <div className="grid grid-cols-1 gap-5 2xl:grid-cols-[minmax(0,1fr)_280px]">
        <Suspense fallback={<AdminSkeleton className="h-64" />}><PackageViewer key={`${alternative.id}-${pack.index}-${pack.signature}`} pack={pack} items={plan.items} /></Suspense>
        <dl className="space-y-1.5 text-sm text-white/75">{facts.map(([label, value]) => <div key={label} className="flex justify-between gap-4"><dt className="shrink-0">{label}</dt><dd className="min-w-0 text-right font-semibold text-white">{value}</dd></div>)}</dl>
      </div>
    </section>
  )
}

/** Andreani estima sus propios bultos: se muestran aparte para no mezclar pesos. */
function AndreaniParcels({ data }: { data: PreviewResponse }) {
  const parcels = data.options.map((option) => (option.provider === "andreani" ? data.breakdowns[option.key] : undefined)).find((item) => item)?.parcels
  if (!parcels) return null
  return (
    <section className="text-sm text-white/75" aria-label="Paquete cotizado con Andreani" data-package-andreani>
      <p className="mb-1 font-bold text-white">Con Andreani se cotizó otro paquete</p>
      <ul className="space-y-1">{parcels.map((parcel, index) => <li key={index}>{parcels.length > 1 ? `Bulto ${index + 1}: ` : ""}{formatDims([parcel.dims[0], parcel.dims[1], parcel.dims[2]])} · {formatWeight(parcel.realWeightG)}{parcel.billableWeightG === null ? "" : ` · facturable ${formatWeight(parcel.billableWeightG)}`}</li>)}</ul>
    </section>
  )
}
