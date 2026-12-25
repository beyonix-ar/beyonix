"use client"

import { useSyncExternalStore } from "react"
import { createPortal } from "react-dom"

import { AdminButton, AdminModal } from "@/app/admin/components/admin-controls"
import { EXCLUSION_CONFIRMATION, type LiftedExclusion } from "@/lib/correo-argentino/simulator/exclusions"
import { adminJson, RequestError } from "./correo-sim-client"

/**
 * Volver a habilitar un destino excluido se confirma siempre, venga de donde
 * venga (reglas, provincias, origen, tarifa vigente). Decide el servidor: si
 * responde que el cambio levanta exclusiones, se muestran y, sólo si el
 * administrador acepta, se repite el pedido nombrándolas.
 */

interface Pending { exclusions: LiftedExclusion[]; answer: (accepted: boolean) => void }
let pending: Pending | null = null
const listeners = new Set<() => void>()
const publish = (next: Pending | null) => { pending = next; listeners.forEach((listener) => listener()) }
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }

/** Sin el diálogo en pantalla no hay a quién preguntarle: no se levanta nada. */
function confirmLifting(exclusions: LiftedExclusion[]) {
  if (listeners.size === 0) return Promise.resolve(false)
  pending?.answer(false)
  return new Promise<boolean>((resolve) => publish({ exclusions, answer: (accepted) => { publish(null); resolve(accepted) } }))
}

function liftedIn(cause: unknown): LiftedExclusion[] | null {
  if (!(cause instanceof RequestError) || !cause.body || typeof cause.body !== "object" || Reflect.get(cause.body, "code") !== EXCLUSION_CONFIRMATION) return null
  const list: unknown = Reflect.get(cause.body, "exclusions")
  return Array.isArray(list) ? list as LiftedExclusion[] : null
}

export async function sendConfirmingExclusions<T>(url: string, method: "POST" | "PUT" | "PATCH", body: Record<string, unknown>): Promise<T> {
  let confirmedExclusions: string[] | undefined
  for (;;) {
    try {
      return await adminJson<T>(url, { method, body: JSON.stringify({ ...body, ...(confirmedExclusions ? { confirmedExclusions } : {}) }) })
    } catch (cause) {
      const exclusions = liftedIn(cause)
      if (!exclusions) throw cause
      if (!await confirmLifting(exclusions)) throw new RequestError("No se aplicó el cambio: los destinos siguen excluidos.", 422, null)
      confirmedExclusions = exclusions.map(({ id }) => id)
    }
  }
}

export function ExclusionConfirmHost() {
  const request = useSyncExternalStore(subscribe, () => pending, () => null)
  if (!request) return null
  const cancel = () => request.answer(false)
  // Fuera de la sección: puede abrirse sobre otra ventana (activar, o guardar antes de salir).
  return createPortal(
    <AdminModal
      open
      compact
      title="Levantar exclusiones"
      description="Este cambio vuelve a cotizar destinos que la administración había excluido."
      onClose={cancel}
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          <AdminButton variant="ghost" onClick={cancel}>Mantener excluidos</AdminButton>
          <AdminButton variant="destructive" onClick={() => request.answer(true)}>Levantar y guardar</AdminButton>
        </div>
      }
    >
      <div className="space-y-3 text-sm text-white/80" data-lifted-exclusions>
        <ul className="custom-scrollbar max-h-64 list-disc space-y-1 overflow-y-auto pl-5">{request.exclusions.map(({ id, label }) => <li key={id} className="font-bold text-white">{label}</li>)}</ul>
        <p>Queda registrado en el historial de cambios.</p>
      </div>
    </AdminModal>,
    document.body,
  )
}
