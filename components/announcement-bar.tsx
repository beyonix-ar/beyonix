"use client"

import Link from "next/link"
import { Fragment, useEffect, useRef, useState, type CSSProperties } from "react"
import { Pause, Play, X } from "lucide-react"

import { ANNOUNCEMENT_POLL_MS, LOCAL_ZONE_TEXT, type PublicAnnouncement, type PublicAnnouncementBar } from "@/lib/announcements/announcement-bar"
import { formatWholeARS } from "@/lib/legal/shipping-terms"
import { remainingMs, type RequestAnchor } from "@/lib/shipping/multicarrier/local-promise"

const readClocks = (): RequestAnchor => ({ wall: Date.now(), monotonic: performance.now() })

/** Píxeles por segundo y ancho medio de un carácter: la velocidad no depende de cuántos anuncios haya. */
const SPEED = { slow: 28, normal: 45, fast: 70 } as const
const CHARACTER_PX = 8.5

/**
 * Relee la barra al montar (el HTML puede venir de caché) y cuando algún
 * anuncio cambia por horario. Además quita cada anuncio en su vencimiento
 * absoluto, descontando lo que tardó la respuesta, aunque no se pueda releer.
 */
export function useAnnouncementBar(initial: PublicAnnouncementBar | null) {
  const [bar, setBar] = useState(initial)
  useEffect(() => {
    let cancelled = false
    let timer = 0
    let dueAt = 0
    let expiryTimer = 0
    let latest: { bar: PublicAnnouncementBar; anchor: RequestAnchor } | null = null
    /** Sin lo vencido; programa la próxima comprobación. */
    const alive = (): PublicAnnouncementBar | null => {
      window.clearTimeout(expiryTimer)
      if (!latest) return null
      const { bar: current, anchor } = latest
      const now = readClocks()
      const waits: number[] = []
      const items = current.items.filter((item) => {
        if (!item.expiresAt) return true
        const left = remainingMs(item.expiresAt, current.serverNow, anchor, now)
        if (left > 0) waits.push(left)
        return left > 0
      })
      if (waits.length) expiryTimer = window.setTimeout(() => { if (!cancelled) show(alive()) }, Math.min(...waits))
      return items.length ? { ...current, items } : null
    }
    const show = (next: PublicAnnouncementBar | null) => setBar((current) => (sameContent(current, next) ? current : next))
    const wait = (ms: number) => {
      dueAt = performance.now() + ms
      window.clearTimeout(timer)
      timer = window.setTimeout(refresh, ms)
    }
    async function refresh() {
      const anchor = readClocks()
      try {
        const response = await fetch("/api/store/announcements", { cache: "no-store", signal: AbortSignal.timeout(10_000) })
        if (!response.ok) throw new Error("ANNOUNCEMENTS_REFRESH_FAILED")
        const next = ((await response.json()) as { bar: PublicAnnouncementBar | null }).bar
        if (cancelled) return
        latest = next && { bar: next, anchor }
        show(alive())
        wait(next?.refreshInMs ?? ANNOUNCEMENT_POLL_MS)
      } catch {
        if (cancelled) return
        // Sin confirmar vigencia se deja de mostrar lo que depende de la hora o del precio.
        latest = null
        setBar(null)
        wait(ANNOUNCEMENT_POLL_MS)
      }
    }
    // Al volver de otra pestaña o de una suspensión los timers pudieron detenerse: siempre se relee.
    const onVisible = () => {
      if (document.visibilityState !== "visible") return
      if (latest) show(alive())
      if (latest || performance.now() >= dueAt) void refresh()
    }
    void refresh()
    document.addEventListener("visibilitychange", onVisible)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
      window.clearTimeout(expiryTimer)
      document.removeEventListener("visibilitychange", onVisible)
    }
  }, [])
  return bar
}

/** Sin cambios visibles no se vuelve a renderizar: el movimiento no se reinicia. */
function sameContent(left: PublicAnnouncementBar | null, right: PublicAnnouncementBar | null) {
  const key = (bar: PublicAnnouncementBar | null) => bar && JSON.stringify([bar.items.map(({ id, text, href, coverage }) => [id, text, href, coverage]), bar.speed, bar.separator, bar.coverage])
  return key(left) === key(right)
}

/** Barra fija debajo del header, sólo en el Home. Reserva su propio alto: sin anuncios no queda espacio. */
export function HomeAnnouncementBar({ initial }: { initial: PublicAnnouncementBar | null }) {
  const bar = useAnnouncementBar(initial)
  if (!bar || bar.items.length === 0) return null
  return (
    <div className="announcement-bar-slot">
      <AnnouncementBarView bar={bar} fixed />
    </div>
  )
}

/** Presentación pura; la vista previa de Admin usa la misma. */
export function AnnouncementBarView({ bar, fixed = false }: { bar: Pick<PublicAnnouncementBar, "items" | "speed" | "separator" | "coverage">; fixed?: boolean }) {
  const [paused, setPaused] = useState(false)
  const dialogRef = useRef<HTMLDialogElement>(null)
  const characters = bar.items.reduce((total, item) => total + item.text.length + 8, 0)
  const duration = Math.max(14, Math.round((characters * CHARACTER_PX) / SPEED[bar.speed]))
  const openCoverage = () => dialogRef.current?.showModal()

  const content = (item: PublicAnnouncement) => item.coverage && bar.coverage
    ? <button type="button" className="announcement-bar-action" onClick={openCoverage}>{item.text}<span className="announcement-bar-more">Ver zonas</span></button>
    : item.href
      ? <Link href={item.href} className="announcement-bar-action">{item.text}</Link>
      : item.text
  const list = (copy: boolean) => (
    // La copia sólo da continuidad al movimiento: no se lee ni recibe foco.
    <ul className="announcement-bar-list" aria-hidden={copy || undefined} inert={copy} data-announcement-copy={copy || undefined}>
      {bar.items.map((item) => (
        <Fragment key={item.id}>
          <li data-announcement={item.id}>{content(item)}</li>
          <li aria-hidden="true" className="announcement-bar-separator" data-separator={bar.separator} />
        </Fragment>
      ))}
    </ul>
  )

  return (
    // No es <section>: la tienda les fuerza fondo transparente (globals.css) y la barra es siempre negra.
    <div role="region" aria-label="Anuncios" className="announcement-bar" data-fixed={fixed || undefined} data-paused={paused || undefined} style={{ "--announcement-duration": `${duration}s` } as CSSProperties}>
      <div className="announcement-bar-viewport">
        <div className="announcement-bar-track">{list(false)}{list(true)}</div>
      </div>
      <button type="button" className="announcement-bar-toggle" aria-label={paused ? "Reanudar anuncios" : "Pausar anuncios"} onClick={() => setPaused((value) => !value)}>
        {paused ? <Play className="size-3.5" aria-hidden="true" /> : <Pause className="size-3.5" aria-hidden="true" />}
      </button>
      {bar.coverage ? (
        <dialog ref={dialogRef} className="announcement-coverage" aria-labelledby="announcement-coverage-title" onClick={(event) => { if (event.target === event.currentTarget) event.currentTarget.close() }}>
          <div>
            <div className="announcement-coverage-head">
              <h2 id="announcement-coverage-title">Envío BEYONIX en {LOCAL_ZONE_TEXT}</h2>
              <button type="button" aria-label="Cerrar" onClick={() => dialogRef.current?.close()}><X className="size-4" aria-hidden="true" /></button>
            </div>
            <p>Entregamos con cadetería propia en estos códigos postales:</p>
            <ul>{bar.coverage.postalCodes.map((code) => <li key={code}>{code}</li>)}</ul>
            <p>{bar.coverage.deliveryText}</p>
            <p>{bar.coverage.price > 0 ? `Costo: ${formatWholeARS(bar.coverage.price)}. Gratis en compras desde ${formatWholeARS(bar.coverage.freeThreshold)}.` : "Sin costo de envío."}</p>
          </div>
        </dialog>
      ) : null}
    </div>
  )
}
