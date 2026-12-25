"use client"

import type { ReactNode } from "react"
import { ArrowLeft, Calculator } from "lucide-react"

import { AdminButton, AdminSection } from "@/app/admin/components/admin-controls"
import { AndreaniIntegrationCard } from "@/app/admin/sections/modificaciones/andreani-integration-card"
import { AndreaniOperationsControl } from "@/app/admin/sections/modificaciones/andreani-operations-control"
import { ConfigChip, formatARS } from "@/app/admin/sections/modificaciones/config-ui"
import { CarrierCapabilities } from "@/app/admin/sections/modificaciones/shipping-carriers-section"
import { LocalDeliverySection } from "@/app/admin/sections/modificaciones/store-config-sections"
import type { AdminSettingsState } from "@/app/admin/sections/modificaciones/use-admin-settings"
import type { LocalDeliverySettings } from "@/lib/shipping/local-delivery"
import { scheduleChanges, type LocalDeliverySchedule } from "@/lib/shipping/local-delivery-schedule"
import type { CarriersOverview } from "@/lib/shipping/multicarrier/admin-types"
import type { CarrierModalities } from "@/lib/shipping/multicarrier/modalities"
import { simulatorPlace, type PanelPlace } from "@/lib/shipping/multicarrier/panel-places"
import { CARRIER_STATUS_LABELS, type CarrierState } from "@/lib/shipping/multicarrier/store-status"
import { cn } from "@/lib/utils"
import { SaveBar } from "./carriers-ui"
import type { Change, ChangeRequest } from "./change-confirm"
import { ModalitiesBlock } from "./modalities-block"
import { SaleControl } from "./sale-control"
import { ExceptionsBlock, HoursBlock, SchedulePreview } from "./schedule-tab"
import type { Editor } from "./use-logistics-document"

const CHIP_TONES = { active: "success", disabled: "neutral", simulation: "info", pending: "warning", suspended: "danger" } as const

interface ViewProps { overview: CarriersOverview; settings: AdminSettingsState; navigate: (place: PanelPlace) => void; confirmChange: (request: ChangeRequest) => void; onChanged: () => Promise<void> }

/** Encabezado común de la configuración de un operador. */
export function CarrierHeader({ name, state, navigate }: { name: string; state: CarrierState; navigate: (place: PanelPlace) => void }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3" data-carrier-view={name}>
      <div className="flex flex-wrap items-center gap-3">
        <AdminButton size="sm" variant="ghost" icon={<ArrowLeft className="size-3.5" />} onClick={() => navigate({ view: "transportistas" })}>Transportistas</AdminButton>
        <h2 className="text-xl font-black text-white">{name}</h2>
        <ConfigChip tone={CHIP_TONES[state.status]}>{CARRIER_STATUS_LABELS[state.status]}</ConfigChip>
      </div>
      <AdminButton size="sm" icon={<Calculator className="size-3.5" />} onClick={() => navigate(simulatorPlace(state))}>{state.status === "active" ? "Simular envío" : "Comparar con otros transportistas"}</AdminButton>
    </div>
  )
}

export function AndreaniView({ overview, settings, rules, navigate, confirmChange, onChanged }: ViewProps & { rules: Editor<CarrierModalities> }) {
  const capabilities = settings.shippingCarriers?.carriers.find((carrier) => carrier.id === "andreani")
  return (
    <>
      <CarrierHeader name="Andreani" state={overview.store.carriers.andreani} navigate={navigate} />
      <div className="grid items-start gap-4 lg:grid-cols-2">
        <div className="space-y-4">
          <AdminSection title="Ventas nuevas" description="Si lo desactivás, los clientes dejan de verlo. Los pedidos ya vendidos se siguen despachando.">
            <SaleControl carrier="andreani" enabled={overview.andreani.enabled} confirmChange={confirmChange} onChanged={onChanged} />
          </AdminSection>
          <ModalitiesBlock carrier="andreani" editor={rules} live={overview.flags.multicarrier} confirmChange={confirmChange} />
          <AdminSection title="Operación de envíos" description="Es distinto de vender: suspenderla frena también los pedidos ya vendidos. Usalo sólo ante un problema con Andreani.">
            <div className="flex flex-wrap items-center gap-2"><AndreaniOperationsControl onChanged={() => void onChanged()} /></div>
          </AdminSection>
        </div>
        <div className="space-y-4">
          <AdminSection title="Cobertura y precio">
            <ul className="space-y-1.5 text-sm text-white/75">
              <li>Llega a los destinos que informa Andreani al momento de cotizar.</li>
              <li>El precio es la tarifa de Andreani más el recargo logístico, con la bonificación nacional si corresponde.</li>
              <li>Andreani no informa un plazo de entrega al cotizar: no se muestra ninguno.</li>
            </ul>
          </AdminSection>
          <AndreaniIntegrationCard />
          {capabilities ? <CarrierCapabilities carrier={capabilities} /> : null}
        </div>
      </div>
    </>
  )
}

const BEYONIX_TOOLS = [["general", "General"], ["horarios", "Días y horarios"], ["excepciones", "Excepciones"], ["previa", "Vista previa"]] as const
type BeyonixTool = (typeof BEYONIX_TOOLS)[number][0]

const codes = (value: readonly string[]) => value.join(", ") || "Ninguno"
function localChanges(before: LocalDeliverySettings, after: LocalDeliverySettings): Change[] {
  const rows: Array<[string, string, string]> = [
    ["Costo al cliente", formatARS(before.customerPrice), formatARS(after.customerPrice)],
    ["Gratis desde", formatARS(before.freeThreshold), formatARS(after.freeThreshold)],
    ["Códigos postales", codes(before.postalCodes), codes(after.postalCodes)],
    ["Costo interno", formatARS(before.internalDeliveryCost), formatARS(after.internalDeliveryCost)],
    ["Días de reserva por devolución", String(before.returnReservationDays), String(after.returnReservationDays)],
  ]
  return rows.flatMap(([label, left, right]) => (left === right ? [] : [{ label, before: left, after: right }]))
}

export function BeyonixView({ overview, settings, schedule, scheduleError, tool, navigate, confirmChange, onChanged }: ViewProps & { schedule: Editor<LocalDeliverySchedule>; scheduleError: string | null; tool?: string }) {
  const current: BeyonixTool = BEYONIX_TOOLS.find(([value]) => value === tool)?.[0] ?? "general"
  const live = overview.flags.multicarrier
  const saveSchedule = () => {
    confirmChange({
      title: "Cambiar el calendario de cadetería",
      changes: scheduleChanges(schedule.saved.document, schedule.draft),
      consequence: live ? "Cambia los plazos que se informan desde ahora, también en los pedidos locales acreditados sin entregar." : "Se guardan juntos los horarios y las excepciones de la lista.",
      live, confirmLabel: "Guardar calendario",
      action: async () => { await schedule.save() },
    })
  }
  return (
    <>
      <CarrierHeader name="Envío BEYONIX" state={overview.store.carriers.beyonix} navigate={navigate} />
      <nav aria-label="Configuración de Envío BEYONIX" className="flex flex-wrap gap-x-5 gap-y-1 border-b border-white/10">
        {BEYONIX_TOOLS.map(([value, label]) => (
          <button key={value} type="button" aria-current={current === value ? "page" : undefined} onClick={() => navigate({ view: "beyonix", tool: value })}
            className={cn("-mb-px border-b-2 px-0.5 py-2 text-sm font-bold transition-colors", current === value ? "border-beyonix-cyan text-white" : "border-transparent text-white/65 hover:text-beyonix-cyan")}>
            {label}{schedule.dirty && value !== "general" && value !== "previa" ? <span className="text-amber-200" aria-label=" (cambios pendientes)"> •</span> : null}
          </button>
        ))}
      </nav>
      {current === "general" ? null : <SaveBar editor={schedule} error={scheduleError} onSave={saveSchedule} note={live ? "Se aplica en la tienda al guardar." : "Se guarda, pero la tienda todavía no usa el calendario: requiere habilitación técnica."} />}
      {/* Oculto en lugar de desmontado: cambiar de sección no pierde lo editado. */}
      <Tool shown={current === "general"}>
        <div className="grid items-start gap-4 lg:grid-cols-2">
          <AdminSection title="Venta" description="Entrega propia en Rosario, Santa Fe.">
            <SaleControl carrier="beyonix" enabled={overview.local.enabled} confirmChange={confirmChange} onChanged={onChanged} />
          </AdminSection>
          <LocalDeliverySection
            key={`local-delivery-${settings.revisions.localDelivery}`}
            saved={settings.localDelivery}
            version={settings.localDeliveryVersion}
            {...settings.sectionProps("localDelivery")}
            onSave={(next, version) => confirmChange({
              title: "Cambiar precio y cobertura de Envío BEYONIX",
              changes: localChanges(settings.localDelivery, next),
              consequence: "Se aplica a las próximas compras. Los pedidos ya creados no cambian.",
              live: true, effect: overview.local.enabled ? undefined : "No afecta a los clientes por ahora: la venta está desactivada.", confirmLabel: "Guardar cambios",
              action: async () => { if (await settings.save("localDelivery", { localDelivery: next, localDeliveryVersion: version })) await onChanged() },
            })}
          />
        </div>
      </Tool>
      <Tool shown={current === "horarios"}><HoursBlock editor={schedule} /></Tool>
      <Tool shown={current === "excepciones"}><ExceptionsBlock editor={schedule} now={overview.serverNow} /></Tool>
      <Tool shown={current === "previa"}><SchedulePreview schedule={schedule.draft} error={scheduleError} now={overview.serverNow} /></Tool>
    </>
  )
}

const Tool = ({ shown, children }: { shown: boolean; children: ReactNode }) => <div hidden={!shown}>{children}</div>
