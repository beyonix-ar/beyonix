"use client"

import { useEffect, useState } from "react"
import Link from "next/link"
import { Minus, Plus, Trash2 } from "lucide-react"

import { AdminTerritorialFields } from "@/app/admin/components/territorial-fields"
import { AdminButton, AdminInfoBlock, AdminSection, AdminSelect } from "@/app/admin/components/admin-controls"
import { adminJson } from "@/app/admin/sections/facturacion-manual/manual-invoice-client"
import { CarrierBranchList } from "@/components/checkout/carrier-branch-list"
import { ShippingSelector } from "@/components/checkout/shipping-selector"
import { useTerritorialSelector } from "@/hooks/use-territorial-selector"
import { normalizePostalCode } from "@/lib/correo-argentino/simulator/zones"
import type { CatalogProductView } from "@/lib/correo-argentino/simulator/server"
import { formatWholeARS } from "@/lib/legal/shipping-terms"
import type { CheckoutShippingOptionKey, CheckoutShippingProvider } from "@/lib/shipping/checkout-shipping-options"
import { toLocalClock, type LocalDeliverySchedule } from "@/lib/shipping/local-delivery-schedule"
import type { PreviewRequest, PreviewResponse } from "@/lib/shipping/multicarrier/admin-types"
import { CARRIER_ISSUES } from "@/lib/shipping/multicarrier/carrier-issues"
import type { CarrierRules } from "@/lib/shipping/multicarrier/modalities"
import { buildShippingOptionGroups, keepShippingSelection, SHIPPING_PROVIDER_NAMES } from "@/lib/shipping/multicarrier/option-cards"
import { cn } from "@/lib/utils"
import { ShippingBreakdownDetails } from "../shipping-breakdown-details"
import type { CarriersTabId } from "./carriers-api"
import { Field, Input, Switch } from "./carriers-ui"

interface Line { productId: number; variantId: number | null; name: string; quantity: number }
const PROVIDERS: CheckoutShippingProvider[] = ["beyonix", "correo_argentino", "andreani"]
const INITIAL_DESTINATION = { province: "SANTA FE", locality: "Rosario", postalCode: "2000" }

export function PreviewTab({ rules, schedule, scheduleError, now, goTo }: { rules: CarrierRules; schedule: LocalDeliverySchedule; scheduleError: string | null; now: string; goTo: (tab: CarriersTabId) => void }) {
  const [lines, setLines] = useState<Line[]>([])
  const territorial = useTerritorialSelector(INITIAL_DESTINATION)
  const destination = { provincia: territorial.province, localidad: territorial.locality, cpDestino: normalizePostalCode(territorial.postalCode)?.postalCode ?? "" }
  const [enabled, setEnabled] = useState<Record<CheckoutShippingProvider, boolean>>({ beyonix: true, correo_argentino: true, andreani: true })
  const [simulatedNow, setSimulatedNow] = useState(() => { const clock = toLocalClock(new Date(now)); return `${clock.date}T${clock.time}` })
  const [accreditedAt, setAccreditedAt] = useState("")
  const [payment, setPayment] = useState<PreviewRequest["payment"]>("mercadopago")
  const [mobile, setMobile] = useState(false)
  const [selected, setSelected] = useState<CheckoutShippingOptionKey | null>(null)
  // La sucursal elegida vale sólo para el destino en que se eligió.
  const [chosenBranch, setChosenBranch] = useState<{ destination: string; id: string } | null>(null)
  const destinationKey = JSON.stringify(destination)
  const branch = chosenBranch?.destination === destinationKey ? chosenBranch.id : null
  const setBranch = (id: string | null) => setChosenBranch(id === null ? null : { destination: destinationKey, id })
  const [answer, setAnswer] = useState<{ key: string; data: PreviewResponse | null; error: string } | null>(null)

  const request: PreviewRequest = {
    items: lines.map(({ productId, variantId, quantity }) => ({ productId, variantId, quantity })), destination, now: simulatedNow, accreditedAt: accreditedAt || null, payment, rules, schedule,
    carriers: { ...enabled, correo_argentino: enabled.correo_argentino && rules.correoArgentino.preview },
  }
  const complete = lines.length > 0 && Boolean(destination.provincia && destination.localidad && /^\d{4}$/.test(destination.cpDestino) && simulatedNow) && !scheduleError
  const key = complete ? JSON.stringify(request) : ""

  // Se recalcula solo; cada cambio cancela la consulta anterior.
  useEffect(() => {
    if (!key) return
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      adminJson<PreviewResponse>("/api/admin/logistics/carriers/preview", { method: "POST", body: key, signal: controller.signal })
        .then((data) => {
          setAnswer({ key, data, error: "" })
          setSelected((current) => keepShippingSelection(current, data.options))
        })
        .catch((cause: unknown) => { if (!controller.signal.aborted) setAnswer({ key, data: null, error: cause instanceof Error ? cause.message : "No se pudo armar la vista previa." }) })
    }, 450)
    return () => { window.clearTimeout(timer); controller.abort() }
  }, [key])

  const current = key && answer?.key === key ? answer : null
  const loading = Boolean(key) && !current
  const data = current?.data ?? null
  const option = data?.options.find((item) => item.key === selected) ?? null
  const branches = option?.modality === "sucursal" ? data?.branches[option.key] ?? [] : []

  return (
    <>
      <AdminInfoBlock tone="info">Usa productos y precios reales, sin crear pedidos, pagos ni envíos. Incluye los cambios de las otras pestañas aunque no estén guardados.</AdminInfoBlock>
      <div className="grid gap-5 xl:grid-cols-[minmax(0,420px)_minmax(0,1fr)]">
        <div className="space-y-5">
          <AdminSection title="Carrito"><Cart lines={lines} onChange={setLines} /></AdminSection>
          <AdminSection title="Destino"><AdminTerritorialFields id="preview" territorial={territorial} /></AdminSection>
          <AdminSection title="Momento y pago">
            <div className="space-y-4">
              <Field label="Fecha y hora de la visita"><Input type="datetime-local" value={simulatedNow} onChange={(event) => setSimulatedNow(event.target.value)} /></Field>
              <div><p className="mb-1 text-xs font-bold text-white/60">Medio de pago</p><AdminSelect title="Medio de pago" value={payment} onChange={(value) => setPayment(value === "transferencia" ? "transferencia" : "mercadopago")}><option value="mercadopago">Mercado Pago</option><option value="transferencia">Transferencia</option></AdminSelect></div>
              <Field label="Pago acreditado (vacío = pendiente)"><Input type="datetime-local" value={accreditedAt} onChange={(event) => setAccreditedAt(event.target.value)} /></Field>
            </div>
          </AdminSection>
          <AdminSection title="Transportistas a comparar"><div className="space-y-2">{PROVIDERS.map((provider) => {
            const blocked = provider === "correo_argentino" && !rules.correoArgentino.preview
            return <Switch key={provider} label={SHIPPING_PROVIDER_NAMES[provider]} description={blocked ? "Habilitalo en la pestaña Transportistas." : undefined} disabled={blocked} checked={enabled[provider] && !blocked} onChange={(on) => setEnabled({ ...enabled, [provider]: on })} />
          })}</div></AdminSection>
        </div>
        <AdminSection title="Así lo ve el cliente" className="self-start xl:sticky xl:top-6" actions={<div className="flex gap-2"><AdminButton size="sm" variant={mobile ? "ghost" : "primary"} aria-pressed={!mobile} onClick={() => setMobile(false)}>Escritorio</AdminButton><AdminButton size="sm" variant={mobile ? "primary" : "ghost"} aria-pressed={mobile} onClick={() => setMobile(true)}>Celular</AdminButton></div>}>
          <div className={cn("space-y-4", mobile && "shipping-preview-mobile mx-auto max-w-[358px]")} data-checkout-preview={mobile ? "mobile" : "desktop"}>
            {scheduleError ? <p role="alert" className="text-sm font-bold text-red-300">Corregí el calendario de cadetería: {scheduleError}</p> : !key ? <p className="text-sm text-white/65">Agregá un producto y completá el destino para comparar los envíos.</p> : null}
            {current?.error ? <p role="alert" className="text-sm font-bold text-red-300">{current.error}</p> : null}
            {loading || data ? <ShippingSelector groups={buildShippingOptionGroups(data?.options ?? [])} selectedKey={selected} loading={loading} onSelect={(next) => { if (next !== selected) setBranch(null); setSelected(next) }} /> : null}
            {data && data.options.length === 0 ? <p className="text-sm text-white/65">Ningún transportista ofrece envíos para este destino.</p> : null}
            {branches.length ? <CarrierBranchList branches={branches} selectedId={branch} onSelect={setBranch} /> : null}
            {data ? <Summary data={data} shipping={option?.finalPrice ?? null} localSelected={option?.provider === "beyonix"} /> : null}
          </div>
          {data ? <CarrierResults data={data} goTo={goTo} /> : null}
        </AdminSection>
      </div>
    </>
  )
}

/** Resultado por transportista: importe con su desglose, o qué falta y dónde se resuelve. */
function CarrierResults({ data, goTo }: { data: PreviewResponse; goTo: (tab: CarriersTabId) => void }) {
  return (
    <section className="mt-5 border-t border-white/8 pt-4" aria-label="Detalle para administración">
      <h3 className="mb-3 text-sm font-black text-white">Detalle para administración</h3>
      <ul className="space-y-4">
        {data.carriers.map((carrier) => {
          const issue = carrier.issue ? CARRIER_ISSUES[carrier.issue] : null
          const breakdowns = data.options.flatMap((option) => (option.provider === carrier.provider && data.breakdowns[option.key] ? [{ key: option.key, breakdown: data.breakdowns[option.key] }] : []))
          return (
            <li key={carrier.provider} className="space-y-2 text-sm" data-preview-carrier={carrier.provider} data-status={carrier.status} data-issue={carrier.issue ?? undefined}>
              <p className="text-white/70"><strong className="text-white">{SHIPPING_PROVIDER_NAMES[carrier.provider]}{issue ? `: ${issue.title}.` : "."}</strong> {carrier.message}{" "}
                {!issue?.action ? null : "href" in issue.action
                  ? <Link href={issue.action.href} className="font-bold text-beyonix-cyan hover:underline">{issue.action.label}</Link>
                  : <button type="button" className="font-bold text-beyonix-cyan hover:underline" onClick={() => { if (issue.action && "tab" in issue.action) goTo(issue.action.tab) }}>{issue.action.label}</button>}
              </p>
              {breakdowns.map(({ key, breakdown }) => (
                <div key={key} className="pl-3">
                  {breakdowns.length > 1 ? <p className="mb-1 font-semibold text-white">{breakdown.modality}</p> : null}
                  <ShippingBreakdownDetails breakdown={breakdown} />
                </div>
              ))}
            </li>
          )
        })}
      </ul>
    </section>
  )
}

function Summary({ data, shipping, localSelected }: { data: PreviewResponse; shipping: number | null; localSelected: boolean }) {
  const rows: Array<[string, string]> = [["Productos", formatWholeARS(data.productsTotal)], ...(data.paymentDiscount > 0 ? [["Descuento por transferencia", `- ${formatWholeARS(data.paymentDiscount)}`] as [string, string]] : []), ["Envío", shipping === null ? "Elegí una opción" : shipping === 0 ? "Gratis" : formatWholeARS(shipping)]]
  return (
    <div className="space-y-2 text-sm text-white/75" data-preview-summary="">
      <dl className="space-y-1.5">{rows.map(([label, value]) => <div key={label} className="flex justify-between gap-4"><dt>{label}</dt><dd className="font-semibold tabular-nums text-white">{value}</dd></div>)}
        <div className="flex justify-between gap-4 border-t border-white/10 pt-2 text-base font-black text-white"><dt>Total</dt><dd className="tabular-nums">{shipping === null ? "—" : formatWholeARS(data.productsTotal - data.paymentDiscount + shipping)}</dd></div>
      </dl>
      {localSelected ? <p data-preview-delivery="">{data.delivery ? <>{data.delivery.text}{data.delivery.sameDayPossible ? " Podría entregarse el mismo día, según disponibilidad." : ""}</> : "Pago pendiente: el plazo empieza a contar cuando se acredite."}</p> : null}
    </div>
  )
}

function Cart({ lines, onChange }: { lines: Line[]; onChange: (lines: Line[]) => void }) {
  const [query, setQuery] = useState("")
  const [results, setResults] = useState<{ query: string; products: CatalogProductView[]; error: string } | null>(null)
  const text = query.trim()
  useEffect(() => {
    if (text.length < 2) return
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      adminJson<{ products: CatalogProductView[] }>(`/api/admin/logistics/correo-argentino-simulator/catalog?q=${encodeURIComponent(text)}`, { signal: controller.signal })
        .then(({ products }) => setResults({ query: text, products: products.filter((product) => product.active), error: "" }))
        .catch(() => { if (!controller.signal.aborted) setResults({ query: text, products: [], error: "No se pudo buscar en el catálogo." }) })
    }, 250)
    return () => { window.clearTimeout(timer); controller.abort() }
  }, [text])
  const current = text.length >= 2 && results?.query === text ? results : null
  const choices = (current?.products ?? []).flatMap((product): Array<Omit<Line, "quantity"> & { price: number }> => {
    const variants = product.variants.filter((variant) => variant.active)
    return variants.length ? variants.map((variant) => ({ productId: product.id, variantId: variant.id, name: `${product.name} — ${variant.name}`, price: product.priceCents })) : [{ productId: product.id, variantId: null, name: product.name, price: product.priceCents }]
  }).slice(0, 12)
  const add = (choice: Omit<Line, "quantity">) => {
    const same = (line: Line) => line.productId === choice.productId && line.variantId === choice.variantId
    onChange(lines.some(same) ? lines.map((line) => (same(line) ? { ...line, quantity: Math.min(99, line.quantity + 1) } : line)) : [...lines, { productId: choice.productId, variantId: choice.variantId, name: choice.name, quantity: 1 }])
    setQuery("")
  }
  const setQuantity = (index: number, quantity: number) => onChange(lines.map((line, position) => (position === index ? { ...line, quantity } : line)))
  return (
    <div className="space-y-3">
      <Input type="search" aria-label="Buscar producto" placeholder="Buscar producto o SKU" value={query} onChange={(event) => setQuery(event.target.value)} />
      {current?.error ? <p role="alert" className="text-sm font-bold text-red-300">{current.error}</p> : null}
      {current && !current.error ? choices.length ? <ul className="custom-scrollbar max-h-60 space-y-1 overflow-y-auto">{choices.map((choice) => <li key={`${choice.productId}:${choice.variantId}`}><button type="button" onClick={() => add(choice)} className="flex w-full justify-between gap-3 rounded-lg px-3 py-2 text-left text-sm text-white hover:bg-beyonix-blue/40"><span>{choice.name}</span><span className="shrink-0 tabular-nums text-white/65">{formatWholeARS(choice.price / 100)}</span></button></li>)}</ul> : <p className="text-sm text-white/60">No hay productos activos con ese nombre.</p> : null}
      <ul className="space-y-2">{lines.map((line, index) => (
        <li key={`${line.productId}:${line.variantId}`} className="flex items-center gap-2 text-sm text-white">
          <span className="min-w-0 flex-1">{line.name}</span>
          <AdminButton size="icon" variant="ghost" aria-label={`Quitar uno de ${line.name}`} disabled={line.quantity <= 1} onClick={() => setQuantity(index, line.quantity - 1)}><Minus className="size-3.5" /></AdminButton>
          <span className="w-6 text-center font-bold tabular-nums">{line.quantity}</span>
          <AdminButton size="icon" variant="ghost" aria-label={`Agregar uno de ${line.name}`} disabled={line.quantity >= 99} onClick={() => setQuantity(index, line.quantity + 1)}><Plus className="size-3.5" /></AdminButton>
          <AdminButton size="icon" variant="ghost" aria-label={`Eliminar ${line.name}`} onClick={() => onChange(lines.filter((_, position) => position !== index))}><Trash2 className="size-4" /></AdminButton>
        </li>
      ))}</ul>
    </div>
  )
}
