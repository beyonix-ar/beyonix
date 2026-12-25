"use client"

import { AdminSection } from "@/app/admin/components/admin-controls"
import type { CarrierModalities, RuledCarrier } from "@/lib/shipping/multicarrier/modalities"
import { SaveBar, Switch } from "./carriers-ui"
import type { Change, ChangeRequest } from "./change-confirm"
import type { Editor } from "./use-logistics-document"

const NAMES: Record<RuledCarrier, string> = { andreani: "Andreani", correoArgentino: "Correo Argentino" }
const MODALITIES = [["home", "a domicilio"], ["branch", "en sucursal"]] as const
const state = (enabled: boolean) => (enabled ? "Disponible" : "No disponible")

const modalityChanges = (carrier: RuledCarrier, before: CarrierModalities, after: CarrierModalities): Change[] =>
  MODALITIES.flatMap(([modality, label]) => (before[modality] === after[modality] ? [] : [{ label: `${NAMES[carrier]} ${label}`, before: state(before[modality]), after: state(after[modality]) }]))

/**
 * Modalidades de un operador. Siempre se confirman: con la base multitransporte
 * apagada no cambian la tienda, pero quedan listas para cuando se habilite.
 */
export function ModalitiesBlock<M extends CarrierModalities>({ carrier, editor, live, branchPending = false, confirmChange }: {
  carrier: RuledCarrier
  editor: Editor<M>
  live: boolean
  /** Sin tarifa ni sucursales verificadas: no se puede ofrecer. */
  branchPending?: boolean
  confirmChange: (request: ChangeRequest) => void
}) {
  const { draft } = editor
  const set = (patch: Partial<CarrierModalities>) => editor.change({ ...draft, ...patch })
  const save = () => {
    confirmChange({
      title: `Cambiar modalidades de ${NAMES[carrier]}`,
      changes: modalityChanges(carrier, editor.saved.document, draft),
      consequence: !draft.home && !draft.branch ? "Sin ninguna modalidad, los clientes dejan de verlo. Los pedidos ya vendidos no cambian." : "Los clientes sólo pueden elegir las modalidades disponibles. Los pedidos ya vendidos no cambian.",
      live, confirmLabel: "Guardar modalidades",
      action: async () => { await editor.save() },
    })
  }
  return (
    <AdminSection title="Modalidades" description={live ? "Lo que pueden elegir los clientes." : "Se guardan, pero la tienda todavía no las usa: requieren habilitación técnica."} data-modalities={carrier} data-scope={live ? "live" : "experimental"}>
      <div className="space-y-3">
        <div className="grid gap-2 sm:grid-cols-2">
          <Switch label="A domicilio" checked={draft.home} onChange={(home) => set({ home })} />
          <Switch label="Retiro en sucursal" description={branchPending ? "Pendiente: todavía no hay tarifa ni sucursales verificadas." : undefined} disabled={branchPending} checked={draft.branch && !branchPending} onChange={(branch) => set({ branch })} />
        </div>
        <SaveBar editor={editor} onSave={save} />
      </div>
    </AdminSection>
  )
}
