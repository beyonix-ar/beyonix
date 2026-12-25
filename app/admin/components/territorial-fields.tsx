"use client"

import { useRef } from "react"

import { adminControlClassName } from "@/app/admin/components/admin-controls"
import { GeographicSelect } from "@/components/checkout/geographic-select"
import { PostalCodeMessages, PostalCodeSuggestions } from "@/components/checkout/postal-code-assist"
import type { TerritorialSelector } from "@/hooks/use-territorial-selector"

const labelClassName = "mb-1 block text-xs font-bold text-white/60"

/** Código postal, provincia y localidad con el mismo catálogo y reglas que la tienda. */
export function AdminTerritorialFields({ id, territorial }: { id: string; territorial: TerritorialSelector }) {
  const anchorRef = useRef<HTMLDivElement>(null)
  return (
    <div className="grid gap-3 sm:grid-cols-[8rem_minmax(0,1fr)]">
      <div className="min-w-0">
        <label htmlFor={`${id}-cp`} className={labelClassName}>Código postal</label>
        <div ref={anchorRef} className="relative">
          <input id={`${id}-cp`} inputMode="text" autoComplete="off" maxLength={8} placeholder="2000" value={territorial.postalCode} onChange={(event) => territorial.handlePostalCodeChange(event.target.value)} className={`${adminControlClassName} h-10 px-3 pr-10 tabular-nums`} />
          <div className="absolute inset-y-0 right-0.5 flex items-center">
            <PostalCodeSuggestions id={`${id}-cp`} anchorRef={anchorRef} value={territorial.postalCode} codes={territorial.postalCodeOptions} loading={territorial.postalCodesLoading} onSelect={territorial.handlePostalCodeSelect} />
          </div>
        </div>
      </div>
      <div className="min-w-0">
        <label htmlFor={`${id}-province`} className={labelClassName}>Provincia</label>
        <GeographicSelect id={`${id}-province`} ariaLabel="Provincia" placeholder="Seleccioná una provincia" value={territorial.province} options={territorial.provinceOptions} onChange={territorial.handleProvinceChange} />
      </div>
      <div className="min-w-0 sm:col-span-2">
        <label htmlFor={`${id}-locality`} className={labelClassName}>Localidad</label>
        {territorial.manualLocalityMode
          ? <input id={`${id}-locality`} maxLength={120} value={territorial.locality} onChange={(event) => territorial.setLocality(event.target.value)} className={`${adminControlClassName} h-10 px-3`} />
          : <GeographicSelect id={`${id}-locality`} ariaLabel="Localidad" placeholder="Seleccioná una localidad" searchable loading={territorial.localitiesLoading} loadingLabel="Cargando localidades…" disabled={!territorial.province} value={territorial.locality} options={territorial.localityOptions} errorMessage={territorial.localityLoadError} onChange={territorial.handleLocalityChange} />}
        {territorial.province ? (
          <p className="mt-1 text-xs text-white/75">
            {territorial.localityLoadError}{" "}
            <button type="button" className="cursor-pointer font-bold text-beyonix-cyan hover:text-white" onClick={territorial.manualLocalityMode ? territorial.disableManualLocality : territorial.enableManualLocality}>{territorial.manualLocalityMode ? "Elegir de la lista" : territorial.localityLoadError ? "Escribirla a mano" : "¿No está en la lista? Escribila a mano"}</button>
          </p>
        ) : null}
        <PostalCodeMessages tone="admin" state={territorial.postalAssist} current={{ province: territorial.province, locality: territorial.locality }} onChoose={territorial.choosePostalDestination} loadError={territorial.postalCodeLoadError} onRetry={territorial.retryPostalCodes} noCodes={territorial.noPostalCodes} />
      </div>
    </div>
  )
}
