"use client"

import { useState } from "react"
import Link from "next/link"

import { AdminBadge, AdminButton, AdminInfoBlock, AdminModal, AdminSection } from "@/app/admin/components/admin-controls"
import { adminJson } from "@/app/admin/sections/facturacion-manual/manual-invoice-client"
import { formatWholeARS } from "@/lib/legal/shipping-terms"
import { formatBusinessDays, isSuspendedOn, toLocalClock, type LocalDeliverySchedule } from "@/lib/shipping/local-delivery-schedule"
import type { CarriersOverview } from "@/lib/shipping/multicarrier/admin-types"
import { CARRIER_ISSUES } from "@/lib/shipping/multicarrier/carrier-issues"
import { CARRIER_STATUS_LABELS, describeCarriers, sellableModalities, type CarrierRules, type CarrierState, type CarrierStatus } from "@/lib/shipping/multicarrier/modalities"
import { CARRIERS_API, type CarriersTabId } from "./carriers-api"
import { SaveBar, Switch, type Editor } from "./carriers-ui"

const TONES: Record<CarrierStatus, "success" | "neutral" | "warning" | "info"> = { active: "success", disabled: "neutral", incomplete: "warning", simulation: "info", unavailable: "warning", pending: "info" }

/** Venta de un operador: configuración vigente, afecta la tienda al confirmarla. */
interface PendingSwitch { name: string; carrier: "andreani" | "beyonix"; next: boolean }

/** Consecuencia real de cada cambio, sin prometer que "no pasa nada". */
function switchDescription({ carrier, next }: PendingSwitch) {
  if (next) return "Los clientes van a poder elegirlo desde ahora, en los destinos que cubre."
  return carrier === "andreani"
    ? "Los clientes dejan de verlo y quien ya lo tenga elegido va a tener que elegir otro envío. Los pedidos ya vendidos se siguen despachando: para frenarlos existe “Suspender envíos” en Configuración → Andreani."
    : "Los clientes dejan de verlo y quien ya lo tenga elegido va a tener que elegir otro envío. Los pedidos locales ya vendidos siguen en Despachos y hay que entregarlos. Precio, cobertura y umbral se conservan."
}

export function CarriersTab({ overview, rules, schedule, reload, goTo }: { overview: CarriersOverview; rules: Editor<CarrierRules>; schedule: LocalDeliverySchedule; reload: () => Promise<void>; goTo: (tab: CarriersTabId) => void }) {
  const [pending, setPending] = useState<PendingSwitch | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")
  const { local, facts } = overview
  // Con la bandera apagada el panel sólo simula: lo vigente se muestra, no se toca.
  const live = overview.flags.multicarrier
  const draft = rules.draft
  const allFacts = { ...facts, localEnabled: local.enabled, localHasPostalCodes: local.postalCodes.length > 0, localSuspended: isSuspendedOn(schedule, toLocalClock(new Date(overview.serverNow)).date) }
  const states = describeCarriers(draft, allFacts)
  const sellable = sellableModalities(draft, allFacts)
  const set = <K extends "andreani" | "correoArgentino">(carrier: K, patch: Partial<CarrierRules[K]>) => rules.change({ ...draft, [carrier]: { ...draft[carrier], ...patch } })

  const confirm = async () => {
    if (!pending || saving) return
    setSaving(true)
    setError("")
    try {
      await adminJson(CARRIERS_API, { method: "PATCH", body: JSON.stringify({ carrier: pending.carrier, enabled: pending.next }) })
      setPending(null)
      await reload()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "No se pudo guardar.")
    } finally {
      setSaving(false)
    }
  }

  return (
    <>
      {sellable.length === 0 ? <AdminInfoBlock tone="danger" role="alert"><strong>Los clientes no podrían elegir ningún envío.</strong> Activá al menos una modalidad antes de guardar.</AdminInfoBlock> : null}
      <SaveBar editor={rules} note={live ? "Las modalidades se aplican en la tienda al guardar." : "Las modalidades son experimentales: guardarlas no cambia la tienda."} />
      <div className="grid gap-5 xl:grid-cols-3">
        <CarrierCard name="Andreani" state={states.andreani} rows={[["Cobertura", "Todo el país, según Andreani"], ["Cotización", "API de Andreani, en el momento"], ["Plazo", "Andreani no lo informa al cotizar"]]}
          links={<><Link href="/admin/modificaciones">Configuración</Link><button type="button" onClick={() => goTo("previa")}>Previsualizar</button></>}>
          <LiveSale label="Vender con Andreani" live={live} enabled={facts.andreaniEnabled} onChange={(next) => setPending({ name: "Andreani", carrier: "andreani", next })} />
          <ScopeLabel live={live} />
          <Switch label="A domicilio" checked={draft.andreani.home} onChange={(home) => set("andreani", { home })} />
          <Switch label="Retiro en sucursal" checked={draft.andreani.branch} onChange={(branch) => set("andreani", { branch })} />
        </CarrierCard>
        <CarrierCard name="Correo Argentino" state={states.correo_argentino} rows={[["Cobertura", "Códigos postales del tarifario"], ["Cotización", "Tarifario propio PAQ.AR y armado 3D"], ["Plazo", "El del tarifario, si está cargado"]]}
          links={<><Link href="/admin/logistica/correo-argentino">Tarifario y simulador</Link><button type="button" onClick={() => goTo("previa")}>Previsualizar</button></>}>
          <ScopeLabel live={false} />
          <Switch label="Incluir en la vista previa" description="No lo vende: sólo lo muestra acá, en Admin." checked={draft.correoArgentino.preview} onChange={(preview) => set("correoArgentino", { preview })} />
          <Switch label="A domicilio" disabled={!draft.correoArgentino.preview} checked={draft.correoArgentino.home} onChange={(home) => set("correoArgentino", { home })} />
          <Switch label="Retiro en sucursal" description="Pendiente: todavía no hay tarifa ni sucursales verificadas." disabled checked={false} onChange={() => undefined} />
        </CarrierCard>
        <CarrierCard name="Envío BEYONIX" state={states.beyonix} rows={[
          ["Cobertura", local.postalCodes.length ? `Rosario, Santa Fe · CP ${local.postalCodes.join(", ")}` : "Sin códigos postales"],
          ["Cotización", `${formatWholeARS(local.customerPrice)}, gratis desde ${formatWholeARS(local.freeThreshold)}`],
          ["Plazo", formatBusinessDays(schedule)],
        ]}
          links={<><Link href="/admin/modificaciones">Precio y códigos postales</Link><button type="button" onClick={() => goTo("cadeteria")}>Calendario</button><button type="button" onClick={() => goTo("previa")}>Previsualizar</button></>}>
          <LiveSale label="Vender cadetería a domicilio" live={live} enabled={local.enabled} onChange={(next) => setPending({ name: "Envío BEYONIX", carrier: "beyonix", next })} />
        </CarrierCard>
      </div>
      <AdminModal
        open={pending !== null}
        compact
        title={pending ? `${pending.next ? "Activar" : "Desactivar"} ${pending.name}` : ""}
        description={pending ? switchDescription(pending) : ""}
        onClose={() => { if (!saving) { setPending(null); setError("") } }}
        footer={<div className="flex justify-end gap-2"><AdminButton variant="ghost" disabled={saving} onClick={() => setPending(null)}>Cancelar</AdminButton><AdminButton variant={pending?.next ? "primary" : "destructive"} disabled={saving} onClick={() => void confirm()}>{saving ? "Guardando…" : pending?.next ? "Activar" : "Desactivar"}</AdminButton></div>}
      >
        {error ? <p role="alert" className="text-sm font-bold text-red-300">{error}</p> : null}
      </AdminModal>
    </>
  )
}

/** Estado de venta vigente. Sólo se puede cambiar desde acá cuando el panel ya gobierna la tienda. */
function LiveSale({ label, live, enabled, onChange }: { label: string; live: boolean; enabled: boolean; onChange: (next: boolean) => void }) {
  return (
    <div className="space-y-2" data-live-sale={live ? "editable" : "readonly"}>
      <p className="text-xs font-bold text-white/60">Vigente en la tienda</p>
      {live ? <Switch label={label} description="Se aplica al confirmar." checked={enabled} onChange={onChange} /> : (
        <p className="flex items-center justify-between gap-3 text-sm font-bold text-white">
          <span>Venta {enabled ? "activada" : "desactivada"}</span>
          <Link href="/admin/modificaciones" className="text-beyonix-cyan hover:underline">Cambiar en Configuración</Link>
        </p>
      )}
    </div>
  )
}

const ScopeLabel = ({ live }: { live: boolean }) => <p className="pt-1 text-xs font-bold text-white/60" data-scope={live ? "live" : "experimental"}>{live ? "Modalidades en la tienda" : "Experimental: sólo en la vista previa"}</p>

function CarrierCard({ name, state, rows, links, children }: { name: string; state: CarrierState; rows: Array<[string, string]>; links: React.ReactNode; children: React.ReactNode }) {
  const fix = state.issue ? CARRIER_ISSUES[state.issue].action : null
  return (
    <AdminSection title={name} actions={<AdminBadge tone={TONES[state.status]} data-carrier-status={state.status}>{CARRIER_STATUS_LABELS[state.status]}</AdminBadge>} className="flex h-full flex-col" data-carrier-card={name}>
      <div className="space-y-4">
        <p className="text-sm text-white/70">{state.detail}{fix && "href" in fix ? <> <Link href={fix.href} className="font-bold text-beyonix-cyan hover:underline" data-carrier-fix={state.issue}>{fix.label}</Link></> : null}</p>
        <div className="space-y-2">{children}</div>
        <dl className="space-y-2 text-sm">
          {rows.map(([label, value]) => <div key={label} className="flex justify-between gap-4"><dt className="shrink-0 text-white/60">{label}</dt><dd className="text-right font-semibold text-white">{value}</dd></div>)}
        </dl>
        <div className="flex flex-wrap gap-x-4 gap-y-2 text-sm font-bold text-beyonix-cyan [&>*:hover]:underline">{links}</div>
      </div>
    </AdminSection>
  )
}
