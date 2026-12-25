"use client"

import type { ReactNode } from "react"
import { AlertTriangle, CheckCircle2, CircleDashed, CircleSlash, FlaskConical, Megaphone, PauseCircle, Settings2, Sparkles, Truck } from "lucide-react"

import { AdminButton, AdminInfoBlock, AdminSection } from "@/app/admin/components/admin-controls"
import { ConfigChip, formatARS, formatPercent } from "@/app/admin/sections/modificaciones/config-ui"
import { ShippingQuoteSection, ShippingSection } from "@/app/admin/sections/modificaciones/store-config-sections"
import type { AdminSettingsState } from "@/app/admin/sections/modificaciones/use-admin-settings"
import { formatDate } from "@/app/admin/sections/logistica/correo-argentino/correo-sim-client"
import { formatBusinessDays } from "@/lib/shipping/local-delivery-schedule"
import type { CarriersOverview } from "@/lib/shipping/multicarrier/admin-types"
import { simulatorPlace, type PanelPlace } from "@/lib/shipping/multicarrier/panel-places"
import { CARRIER_AVAILABILITY_LABELS, CARRIER_STATUS_LABELS, type CarrierState, type CarrierStatus } from "@/lib/shipping/multicarrier/store-status"
import type { ShippingBonusSettings } from "@/lib/store-config"
import type { Change, ChangeRequest } from "./change-confirm"

const TONES: Record<CarrierStatus, "success" | "neutral" | "warning" | "info" | "danger"> = { active: "success", disabled: "neutral", pending: "warning", simulation: "info", suspended: "danger" }
const ICONS: Record<CarrierStatus, typeof Truck> = { active: CheckCircle2, disabled: CircleSlash, pending: CircleDashed, simulation: FlaskConical, suspended: PauseCircle }

function CarrierStatusBadge({ status }: { status: CarrierStatus }) {
  const Icon = ICONS[status]
  return <ConfigChip tone={TONES[status]} data-carrier-status={status}><Icon className="mr-1 inline size-3.5 align-[-2px]" aria-hidden />{CARRIER_STATUS_LABELS[status]}</ConfigChip>
}

export function CarriersTab({ overview, navigate }: { overview: CarriersOverview; navigate: (place: PanelPlace) => void }) {
  const { store, local, correo } = overview
  const { carriers } = store
  return (
    <>
      <CustomerView overview={overview} navigate={navigate} />
      <div className="grid gap-4 lg:grid-cols-2 xl:grid-cols-3">
        <CarrierCard name="Andreani" state={carriers.andreani} navigate={navigate} view="andreani" rows={[
          ["Cobertura", "Todo el país, según Andreani"],
          ["Cotización", "En el momento, con Andreani"],
        ]} />
        <CarrierCard name="Correo Argentino" state={carriers.correo_argentino} navigate={navigate} view="correo" rows={[
          ["Cobertura", !correo.tariff ? "Sin tarifario vigente" : `${correo.tariff.national ? "Nacional" : "Destinos cargados"} · ${correo.tariff.zones} zonas`],
          ["Cotización", correo.tariff ? `Tarifario propio del ${formatDate(correo.tariff.validFrom)}` : "Tarifario propio"],
        ]} />
        <CarrierCard name="Envío BEYONIX" state={carriers.beyonix} navigate={navigate} view="beyonix" rows={[
          ["Cobertura", local.postalCodes.length ? `Rosario · CP ${local.postalCodes.slice(0, 4).join(", ")}${local.postalCodes.length > 4 ? ` y ${local.postalCodes.length - 4} más` : ""}` : "Sin códigos postales"],
          ["Cotización", `${formatARS(local.customerPrice)}, gratis desde ${formatARS(local.freeThreshold)}`],
          ["Entrega estimada", formatBusinessDays(overview.schedule.document)],
        ]} />
      </div>
    </>
  )
}

function CarrierCard({ name, state, rows, view, navigate }: { name: string; state: CarrierState; rows: Array<[string, string]>; view: "andreani" | "correo" | "beyonix"; navigate: (place: PanelPlace) => void }) {
  return (
    <AdminSection compact className="flex h-full flex-col [&>div:last-child]:flex-1" data-carrier-card={name}>
      <div className="flex h-full flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-lg font-black text-white">{name}</h2>
          <CarrierStatusBadge status={state.status} />
        </div>
        <div className="text-sm">
          <p className="font-bold text-white" data-carrier-availability>{CARRIER_AVAILABILITY_LABELS[state.status]}</p>
          <p className="text-white/70">{state.detail}</p>
        </div>
        <dl className="space-y-1.5 text-sm">
          {([["Modalidades", state.modalities.join(" y ") || "Ninguna"], ...rows] as Array<[string, string]>).map(([label, value]) => (
            <div key={label} className="flex justify-between gap-4"><dt className="shrink-0 text-white/60">{label}</dt><dd className="text-right font-semibold text-white">{value}</dd></div>
          ))}
        </dl>
        {state.warnings.map((warning) => (
          <p key={warning.text} className="flex items-start gap-2 text-sm text-amber-200" data-carrier-warning>
            <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
            <span>{warning.text}{warning.place ? <> <button type="button" className="font-bold underline hover:text-white" onClick={() => { if (warning.place) navigate(warning.place) }}>Resolver</button></> : null}</span>
          </p>
        ))}
        <div className="mt-auto flex flex-wrap gap-2 pt-1">
          <AdminButton size="sm" variant="primary" icon={<Settings2 className="size-3.5" />} onClick={() => navigate({ view })} aria-label={`Configurar ${name}`}>Configurar</AdminButton>
          <AdminButton size="sm" variant="ghost" onClick={() => navigate(simulatorPlace(state))} aria-label={`Simular envío con ${name}`}>Simular envío</AdminButton>
        </div>
      </div>
    </AdminSection>
  )
}

/** Resumen con las reglas de la tienda: qué se puede comprar hoy y qué quedó configurado sin efecto. */
function CustomerView({ overview, navigate }: { overview: CarriersOverview; navigate: (place: PanelPlace) => void }) {
  const { customer, bar } = overview.store
  return (
    <AdminSection compact title="Qué están viendo tus clientes" data-customer-view>
      {customer.shipping.length === 0 ? <AdminInfoBlock tone="danger" role="alert" className="mb-3"><span><strong>Los clientes no pueden elegir ningún envío.</strong> Activá la venta de al menos un transportista.</span></AdminInfoBlock> : null}
      <dl className="grid gap-x-8 gap-y-3 text-sm md:grid-cols-2 xl:grid-cols-4">
        <Fact icon={<Truck className="size-4" />} label="Envíos disponibles">
          {customer.shipping.length ? customer.shipping.map((item) => <span key={item.provider} className="block" data-customer-carrier={item.provider}><strong className="text-white">{item.name}</strong>: {item.modalities.join(" y ").toLocaleLowerCase("es-AR")}</span>) : "Ninguno"}
        </Fact>
        <Fact icon={<Sparkles className="size-4" />} label="Promociones de envío">
          {customer.promotions.length ? customer.promotions.map((text) => <span key={text} className="block">{text}</span>) : "Ninguna"}
        </Fact>
        <Fact icon={<Megaphone className="size-4" />} label="Barra de anuncios">
          <span data-customer-bar={bar.status}>{bar.text}</span> <button type="button" className="font-bold text-beyonix-cyan hover:underline" onClick={() => navigate({ view: "anuncios" })}>Administrar</button>
        </Fact>
        <Fact icon={<CircleDashed className="size-4" />} label="Pendiente de habilitación">
          {customer.pending.length ? customer.pending.map((text) => <span key={text} className="block" data-customer-pending>{text}</span>) : "Nada pendiente"}
        </Fact>
      </dl>
    </AdminSection>
  )
}

function Fact({ icon, label, children }: { icon: ReactNode; label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="mb-1 flex items-center gap-1.5 font-bold text-white/60">{icon}{label}</dt>
      <dd className="space-y-0.5 text-white/80">{children}</dd>
    </div>
  )
}

const bonusState = (mode: ShippingBonusSettings["freeShippingMode"]) => (mode === "full" ? "Activa" : "Desactivada")
function bonusChanges(before: ShippingBonusSettings, after: ShippingBonusSettings): Change[] {
  const rows: Array<[string, string, string]> = [
    ["Bonificación nacional", bonusState(before.freeShippingMode), bonusState(after.freeShippingMode)],
    ["Compra mínima", formatARS(before.freeShippingMinAmount), formatARS(after.freeShippingMinAmount)],
    ["Bonificación máxima", formatARS(before.shippingBonusMax), formatARS(after.shippingBonusMax)],
    ["Bonificación base", formatARS(before.logisticsBaseSubsidy), formatARS(after.logisticsBaseSubsidy)],
    ["Costo predeterminado", formatARS(before.defaultShippingCost), formatARS(after.defaultShippingCost)],
  ]
  return rows.flatMap(([label, left, right]) => (left === right ? [] : [{ label, before: left, after: right }]))
}

/** Lo que cambia el precio del envío nacional. Lo local vive en Envío BEYONIX. */
export function PricingBlock({ settings, confirmChange, onSaved }: { settings: AdminSettingsState; confirmChange: (request: ChangeRequest) => void; onSaved: () => Promise<void> }) {
  const { save, sectionProps, revisions, versions } = settings
  return (
    <section aria-labelledby="precios-envio" className="space-y-3" data-shipping-pricing>
      <h2 id="precios-envio" className="text-lg font-black text-white">Precios y promociones de envío</h2>
      <div className="grid items-start gap-4 lg:grid-cols-2">
        <ShippingQuoteSection
          key={`shipping-quote-${revisions.shippingQuote}`}
          saved={settings.shippingQuote}
          version={versions.shippingQuote}
          {...sectionProps("shippingQuote")}
          onSave={(next, version) => confirmChange({
            title: "Cambiar el recargo logístico",
            changes: [{ label: "Recargo logístico", before: formatPercent(settings.shippingQuote.logisticsMarkupPercent), after: formatPercent(next.logisticsMarkupPercent) }],
            consequence: "Cambia el precio de los envíos con transportistas externos en las próximas cotizaciones. Los pedidos ya creados conservan el suyo.",
            live: true, confirmLabel: "Guardar recargo",
            action: async () => { if (await save("shippingQuote", { shippingQuote: next, versions: { shippingQuote: version } })) await onSaved() },
          })}
        />
        <ShippingSection
          key={`shipping-${revisions.shipping}`}
          saved={settings.settings.shipping}
          version={versions.shipping}
          {...sectionProps("shipping")}
          onSave={(next, version) => confirmChange({
            title: "Cambiar la bonificación nacional",
            changes: bonusChanges(settings.settings.shipping, next),
            consequence: "Cambia lo que paga el cliente por los envíos nacionales en las próximas compras. Los pedidos ya creados no cambian.",
            live: true, confirmLabel: "Guardar bonificación",
            action: async () => { if (await save("shipping", { shipping: next, versions: { shipping: version } })) await onSaved() },
          })}
        />
      </div>
    </section>
  )
}
