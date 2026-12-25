"use client"

import { useMemo, useRef, useState } from "react"

import { adminJson, RequestError } from "@/app/admin/sections/facturacion-manual/manual-invoice-client"
import type { AdminDocument, CarriersOverview } from "@/lib/shipping/multicarrier/admin-types"
import type { LogisticsDocuments, LogisticsSection } from "@/lib/shipping/multicarrier/config-server"
import type { CarrierRules, RuledCarrier } from "@/lib/shipping/multicarrier/modalities"
import { CARRIERS_API } from "./carriers-api"

/** Un documento editable: borrador, versión guardada y su resultado. */
export interface Editor<T> {
  saved: AdminDocument<T>
  draft: T
  dirty: boolean
  saving: boolean
  feedback: { tone: "success" | "danger"; text: string } | null
  /** Lo que guardó otra persona mientras se editaba; el borrador sigue intacto. */
  conflict: AdminDocument<T> | null
  change: (next: T) => void
  discard: () => void
  save: () => Promise<boolean>
  /** Ante un conflicto: seguir con el borrador sobre lo guardado ahora, o tomar lo guardado. */
  resolve: (keep: "mine" | "theirs") => void
}

/** Qué se edita: un documento entero o la parte de un transportista. */
interface Target<T> {
  /** Lo que identifica al guardado ante el servidor. */
  scope: { section: LogisticsSection; carrier?: RuledCarrier }
  /** Ese contenido dentro de la respuesta de un guardado. */
  saved: (document: unknown) => T
  /** Ese contenido dentro del resumen del panel. */
  latest: (overview: CarriersOverview) => AdminDocument<T>
}

const OVERVIEW_KEY = { local_schedule: "schedule", announcements: "announcements" } as const
const MAX_REBASES = 4
const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right)

/** `current`: lo último que informó el servidor. Sin cambios propios, la pantalla lo sigue. */
export function useLogisticsDocument<K extends keyof typeof OVERVIEW_KEY>(section: K, current: AdminDocument<LogisticsDocuments[K]>, reload: () => Promise<void>): Editor<LogisticsDocuments[K]> {
  return useEditor<LogisticsDocuments[K]>({
    scope: { section },
    saved: (document) => document as LogisticsDocuments[K],
    latest: (overview) => overview[OVERVIEW_KEY[section]] as AdminDocument<LogisticsDocuments[K]>,
  }, current, reload)
}

const partOf = <C extends RuledCarrier>(rules: AdminDocument<CarrierRules>, carrier: C): AdminDocument<CarrierRules[C]> => ({ ...rules, document: rules.document[carrier] })

/**
 * Modalidades de UN transportista. Comparten documento y versión con las del
 * otro, pero no borrador: se guarda, se descarta y entra en conflicto sólo lo propio.
 */
export function useCarrierRules<C extends RuledCarrier>(carrier: C, rules: AdminDocument<CarrierRules>, reload: () => Promise<void>): Editor<CarrierRules[C]> {
  const current = useMemo(() => partOf(rules, carrier), [rules, carrier])
  return useEditor<CarrierRules[C]>({
    scope: { section: "carriers", carrier },
    saved: (document) => (document as CarrierRules)[carrier],
    latest: (overview) => partOf(overview.carriers, carrier),
  }, current, reload)
}

function useEditor<Doc>(target: Target<Doc>, current: AdminDocument<Doc>, reload: () => Promise<void>): Editor<Doc> {
  const [saved, setSaved] = useState(current)
  const [draft, setDraft] = useState<Doc>(current.document)
  const [saving, setSaving] = useState(false)
  const [conflict, setConflict] = useState<AdminDocument<Doc> | null>(null)
  const [feedback, setFeedback] = useState<Editor<unknown>["feedback"]>(null)
  const running = useRef(false)
  const dirty = !same(draft, saved.document)

  if (!conflict && (current.rowVersion ?? 0) > (saved.rowVersion ?? 0)) {
    // Sin cambios propios se sigue al servidor. Con cambios, sólo si lo que se edita no cambió: avanza la versión y el borrador queda.
    if (!dirty) {
      setSaved(current)
      setDraft(current.document)
    } else if (same(current.document, saved.document)) setSaved(current)
  }

  return {
    saved, draft, dirty, saving, feedback, conflict,
    change: (next) => { setDraft(next); setFeedback(null) },
    discard: () => { setDraft(saved.document); setFeedback(null); setConflict(null) },
    resolve: (keep) => {
      if (!conflict) return
      setSaved(conflict)
      if (keep === "theirs") setDraft(conflict.document)
      setConflict(null)
      setFeedback(null)
    },
    save: async () => {
      if (running.current) return false
      running.current = true
      setSaving(true)
      setFeedback(null)
      try {
        let base = saved
        for (let rebases = 0; ; rebases += 1) {
          try {
            const result = await adminJson<{ document: unknown; rowVersion: number }>(CARRIERS_API, { method: "PUT", body: JSON.stringify({ ...target.scope, rowVersion: base.rowVersion, document: draft }) })
            const document = target.saved(result.document)
            setSaved({ document, rowVersion: result.rowVersion, error: null })
            setDraft(document)
            break
          } catch (cause) {
            if (!(cause instanceof RequestError) || cause.status !== 409) throw cause
            // Se trae lo que guardó la otra persona para poder decidir sin perder el borrador.
            const latest = await adminJson<CarriersOverview>(CARRIERS_API).then(target.latest).catch(() => null)
            if (!latest || latest.error) throw cause
            // Cambió otra parte del documento: lo propio sigue como se confirmó y se guarda sobre la versión nueva.
            if (rebases < MAX_REBASES && latest.rowVersion !== base.rowVersion && same(latest.document, base.document)) {
              base = latest
              continue
            }
            setConflict(latest)
            return false
          }
        }
        setFeedback({ tone: "success", text: "Guardado correctamente." })
        await reload()
        return true
      } catch (cause) {
        setFeedback({ tone: "danger", text: `Error al guardar: ${cause instanceof Error ? cause.message : "volvé a intentarlo."}` })
        return false
      } finally {
        running.current = false
        setSaving(false)
      }
    },
  }
}
