"use client"

import { useEffect, useState } from "react"

import { remainingMs, type PublicLocalPromise, type RequestAnchor } from "@/lib/shipping/multicarrier/local-promise"

/** Los dos relojes del dispositivo. Se toma ANTES de pedir el dato. */
export const readClocks = (): RequestAnchor => ({ wall: Date.now(), monotonic: performance.now() })

export interface AnchoredPromise { promise: PublicLocalPromise; anchor: RequestAnchor }

/** Al recibirla: si la respuesta tardó más que la ventana, la entrega de hoy ya no se ofrece. */
export function anchorPromise(promise: PublicLocalPromise, anchor: RequestAnchor): AnchoredPromise {
  const expired = promise.sameDayExpiresAt !== null && remainingMs(promise.sameDayExpiresAt, promise.serverNow, anchor, readClocks()) <= 0
  return { anchor, promise: expired ? { ...promise, sameDay: null, sameDayExpiresAt: null } : promise }
}

/**
 * "Podrías recibirlo hoy" vigente, o null. Al llegar la hora límite el texto
 * desaparece solo; al volver de una pestaña en segundo plano o de una
 * suspensión del equipo se comprueba de nuevo.
 */
export function useSameDayNote(anchored: AnchoredPromise | null): string | null {
  const [expired, setExpired] = useState<AnchoredPromise | null>(null)
  useEffect(() => {
    const expiresAt = anchored?.promise.sameDayExpiresAt
    if (!anchored || !expiresAt) return
    let timer = 0
    const check = () => {
      window.clearTimeout(timer)
      const left = remainingMs(expiresAt, anchored.promise.serverNow, anchored.anchor, readClocks())
      if (left <= 0) setExpired(anchored)
      else timer = window.setTimeout(check, left)
    }
    timer = window.setTimeout(check, 0)
    const events = ["focus", "pageshow"] as const
    document.addEventListener("visibilitychange", check)
    for (const name of events) window.addEventListener(name, check)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener("visibilitychange", check)
      for (const name of events) window.removeEventListener(name, check)
    }
  }, [anchored])
  return anchored && expired !== anchored ? anchored.promise.sameDay : null
}
