"use client"

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { useRouter } from "next/navigation"
import { AlertTriangle } from "lucide-react"

import { AdminButton, AdminModal } from "@/app/admin/components/admin-controls"

/**
 * Protección centralizada de cambios sin guardar del simulador.
 *
 * Cada sección editable registra una "fuente" (dirty, guardar, descartar).
 * Toda acción que abandone la sección actual —cambiar de pestaña (mouse o
 * teclado), cambiar de versión, crear otra versión o navegar dentro de Admin—
 * pasa por `guard(acción)`: sin cambios se ejecuta directo; con cambios se
 * muestra UN diálogo con Guardar y continuar / Descartar cambios / Cancelar.
 * Si guardar falla, la acción no se ejecuta, los datos quedan y se puede
 * reintentar. Recarga y cierre de pestaña usan el aviso nativo del navegador.
 *
 * Atrás/Adelante (botones, atajos de teclado, gestos) — H-02. `popstate` no
 * es cancelable y el listener de Next.js corre siempre primero (en `window`
 * los listeners se ejecutan en orden de registro, con o sin captura: medido
 * en Edge), así que NO se intercepta `popstate` ni se manipula el historial:
 *   1. Navigation API (Chromium, Safari 26+): el evento `navigate` de tipo
 *      `traverse` se cancela ANTES de que ocurra. La URL y el historial no
 *      cambian; tras Guardar o Descartar se repite el recorrido exacto con
 *      `navigation.traverseTo(clave)` (sin entradas nuevas ni duplicadas).
 *   2. Cuando el navegador no deja cancelar (sin Navigation API, o Chromium
 *      ante un segundo Atrás sin interacción del usuario: protección contra
 *      "atrapar" el botón), la navegación ocurre y el borrador sin guardar se
 *      recupera al volver (draft-recovery.ts, en esta misma pestaña).
 * Un recorrido hacia un documento distinto (fuera de la app) lo cubre el
 * aviso nativo de `beforeunload`.
 */

interface TraverseNavigateEvent extends Event {
  navigationType: string
  destination: { key: string }
}

interface NavigationApi extends EventTarget {
  traverseTo: (key: string) => { finished?: Promise<unknown> }
}

function isNavigationApi(value: unknown): value is NavigationApi {
  return value instanceof EventTarget && typeof Reflect.get(value, "traverseTo") === "function"
}

function isTraverse(event: Event): event is TraverseNavigateEvent {
  const destination: unknown = Reflect.get(event, "destination")
  return Reflect.get(event, "navigationType") === "traverse" &&
    typeof destination === "object" && destination !== null && typeof Reflect.get(destination, "key") === "string"
}

export interface PendingSource {
  label: string
  dirty: boolean
  /**
   * Pestañas donde estos cambios siguen visibles y editables sin perderse
   * (p. ej. el borrador de tarifa se edita en Tarifas, Zonas y Embalaje).
   * Moverse dentro del alcance no pide confirmación; salir de él, sí.
   */
  scope?: readonly string[]
  /**
   * Bloques que siguen montados aunque se cambie de sección: sólo se pregunta
   * al abandonar la página.
   */
  leaveOnly?: boolean
  /** Sin `save`, el cambio se confirma en su propio bloque: el diálogo sólo permite volver o descartar. */
  save?: () => Promise<boolean>
  discard: () => void
}

interface PendingChangesContextValue {
  register: (id: string, source: PendingSource) => void
  unregister: (id: string) => void
  /** target: pestaña de destino (si la acción es un cambio de pestaña). */
  guard: (action: () => void, target?: string) => void
  hasPendingChanges: () => boolean
}

const PendingChangesContext = createContext<PendingChangesContextValue | null>(null)

export function usePendingChanges() {
  const context = useContext(PendingChangesContext)
  if (!context) throw new Error("usePendingChanges debe usarse dentro de PendingChangesProvider")
  return context
}

/** Registra una fuente editable mientras el componente está montado. */
export function usePendingSource(id: string, source: PendingSource) {
  const { register, unregister } = usePendingChanges()
  const { label, dirty, save, discard, scope, leaveOnly } = source
  const scopeKey = scope?.join("|") ?? ""
  useEffect(() => {
    register(id, { label, dirty, save, discard, leaveOnly, scope: scopeKey ? scopeKey.split("|") : undefined })
  }, [id, label, dirty, save, discard, scopeKey, leaveOnly, register])
  useEffect(() => () => unregister(id), [id, unregister])
}

function isInternalNavigation(event: MouseEvent): string | null {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return null
  const target = event.target instanceof Element ? event.target.closest("a[href]") : null
  if (!(target instanceof HTMLAnchorElement) || target.target === "_blank" || target.hasAttribute("download")) return null
  const url = new URL(target.href, window.location.href)
  if (url.origin !== window.location.origin) return null
  if (url.pathname === window.location.pathname && url.search === window.location.search) return null
  return `${url.pathname}${url.search}${url.hash}`
}

export function PendingChangesProvider({ children }: { children: ReactNode }) {
  const router = useRouter()
  const sources = useRef(new Map<string, PendingSource>())
  const [pendingAction, setPendingAction] = useState<(() => void) | null>(null)
  const [dirtyLabels, setDirtyLabels] = useState<string[]>([])
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState("")
  const [pendingTarget, setPendingTarget] = useState<string | undefined>(undefined)
  const [leaving, setLeaving] = useState(false)
  const [savable, setSavable] = useState(true)
  // Recorrido del historial autorizado (tras Guardar o Descartar): no se vuelve a interceptar.
  const allowTraversal = useRef(false)

  /** leave: se abandona la página, no sólo la sección. */
  const dirtySources = useCallback((target?: string, leave = false) => [...sources.current.values()]
    .filter((source) => source.dirty && (leave || !source.leaveOnly) && !(target && source.scope?.includes(target))), [])
  const hasPendingChanges = useCallback(() => dirtySources(undefined, true).length > 0, [dirtySources])

  const register = useCallback((id: string, source: PendingSource) => { sources.current.set(id, source) }, [])
  const unregister = useCallback((id: string) => { sources.current.delete(id) }, [])

  const ask = useCallback((action: () => void, target: string | undefined, leave: boolean) => {
    const dirty = dirtySources(target, leave)
    if (dirty.length === 0) {
      action()
      return
    }
    setSaveError("")
    setDirtyLabels(dirty.map((source) => source.label))
    // Una sola confirmación a la vez: una acción nueva reemplaza a la anterior.
    setPendingTarget(target)
    setLeaving(leave)
    setSavable(dirty.every((source) => source.save))
    setPendingAction(() => action)
  }, [dirtySources])
  const guard = useCallback((action: () => void, target?: string) => ask(action, target, false), [ask])
  const guardLeaving = useCallback((action: () => void) => ask(action, undefined, true), [ask])

  const close = () => {
    setPendingAction(null)
    setSaveError("")
  }

  const saveAndContinue = async () => {
    if (!pendingAction || saving) return
    setSaving(true)
    setSaveError("")
    try {
      for (const source of dirtySources(pendingTarget, leaving)) {
        const ok = await source.save?.()
        if (!ok) {
          setSaveError(`No se pudo guardar “${source.label}”. Tus cambios siguen acá: revisá el mensaje de la sección y reintentá.`)
          return
        }
      }
      const action = pendingAction
      setPendingAction(null)
      action()
    } finally {
      setSaving(false)
    }
  }

  const discardAndContinue = () => {
    if (!pendingAction) return
    for (const source of dirtySources(pendingTarget, leaving)) source.discard()
    const action = pendingAction
    setPendingAction(null)
    action()
  }

  // Navegación interna (menú de Admin, enlaces): se intercepta antes que el router.
  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      const href = isInternalNavigation(event)
      if (!href || !hasPendingChanges()) return
      event.preventDefault()
      event.stopPropagation()
      guardLeaving(() => router.push(href))
    }
    document.addEventListener("click", onClick, true)
    return () => document.removeEventListener("click", onClick, true)
  }, [guardLeaving, hasPendingChanges, router])

  // Atrás/Adelante: ver la explicación al inicio del archivo.
  useEffect(() => {
    const candidate: unknown = Reflect.get(window, "navigation")
    const navigation = isNavigationApi(candidate) ? candidate : null

    const traverseAuthorized = (run: () => void) => {
      allowTraversal.current = true
      try {
        run()
      } catch {
        allowTraversal.current = false
      }
    }

    const onNavigate = (event: Event) => {
      if (allowTraversal.current || !isTraverse(event) || !event.cancelable || !hasPendingChanges() || !navigation) return
      event.preventDefault()
      const key = event.destination.key
      guardLeaving(() => traverseAuthorized(() => {
        const result = navigation.traverseTo(key)
        // Si el recorrido no se concreta (entrada inexistente o cancelado por el navegador), se vuelve a proteger.
        result.finished?.catch(() => { allowTraversal.current = false })
      }))
    }

    // El recorrido autorizado termina con popstate (mismo documento): desde ahí se vuelve a proteger.
    const onPopState = () => { allowTraversal.current = false }

    navigation?.addEventListener("navigate", onNavigate)
    window.addEventListener("popstate", onPopState)
    return () => {
      navigation?.removeEventListener("navigate", onNavigate)
      window.removeEventListener("popstate", onPopState)
    }
  }, [guardLeaving, hasPendingChanges])

  // Recarga o cierre: el navegador muestra su propio aviso (no admite diálogos propios).
  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (allowTraversal.current || !hasPendingChanges()) return
      event.preventDefault()
      event.returnValue = ""
    }
    window.addEventListener("beforeunload", onBeforeUnload)
    return () => window.removeEventListener("beforeunload", onBeforeUnload)
  }, [hasPendingChanges])

  const value = useMemo(() => ({ register, unregister, guard, hasPendingChanges }), [register, unregister, guard, hasPendingChanges])

  return (
    <PendingChangesContext.Provider value={value}>
      {children}
      <AdminModal
        open={pendingAction !== null}
        title="Hay cambios sin guardar"
        description="Si continuás sin guardar, se pierden."
        compact
        onClose={() => { if (!saving) close() }}
        footer={
          <div className="flex flex-wrap justify-end gap-2">
            <AdminButton variant="ghost" disabled={saving} onClick={close}>Cancelar</AdminButton>
            <AdminButton disabled={saving} onClick={discardAndContinue}>Descartar cambios</AdminButton>
            {savable ? <AdminButton variant="primary" disabled={saving} onClick={() => void saveAndContinue()}>{saving ? "Guardando…" : "Guardar y continuar"}</AdminButton> : null}
          </div>
        }
      >
        <div className="space-y-3 text-sm text-white/80">
          <p>Secciones con cambios pendientes:</p>
          <ul className="list-disc space-y-1 pl-5">{dirtyLabels.map((label) => <li key={label}>{label}</li>)}</ul>
          {savable ? null : <p>Para guardarlos, cancelá y usá el botón Guardar de cada bloque.</p>}
          {saveError ? <p role="alert" className="flex items-start gap-2 font-bold text-red-200"><AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />{saveError}</p> : null}
        </div>
      </AdminModal>
    </PendingChangesContext.Provider>
  )
}
