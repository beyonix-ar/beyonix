"use client"

import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react"
import { ChevronLeft, ChevronRight, RotateCcw, ZoomIn, ZoomOut } from "lucide-react"

import { AdminButton } from "@/app/admin/components/admin-controls"
import { describeOrientation } from "@/lib/packing/assembly"
import { cellCuboids, outerCuboid, placementCuboids, SEPARATOR_COLOR, SEPARATOR_ID, separatorCuboids } from "@/lib/packing/print"
import type { PackedPackage, ResolvedItem } from "@/lib/packing/types"
import { formatDims, formatNumber, formatWeight } from "@/lib/packing/units"
import { backToFront, buildTree, DEFAULT_CAMERA, facesOf, frameRadius, freeSpaces, itemColor, project, shade, viewDirection, type Camera, type Cuboid } from "@/lib/packing/view3d"

const MIN_ZOOM = 0.6
const MAX_ZOOM = 4
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))
const toPoints = (points: Array<[number, number]>) => points.map((point) => point.map((value) => value.toFixed(3)).join(",")).join(" ")

type Layer = "products" | "outer" | "inner" | "protection" | "separators" | "free" | "dims"
/** Alto de la vista sobre su ancho. */
const VIEW_RATIO = 0.72

const LAYERS: ReadonlyArray<[Layer, string]> = [["products", "Productos"], ["outer", "Caja exterior"], ["inner", "Espacio interior"], ["protection", "Protección"], ["separators", "Separadores"], ["free", "Espacio libre"], ["dims", "Medidas"]]
const PROTECTION_COLOR = "#38BDF8"

/** Vista interactiva de un paquete: dibuja exactamente las posiciones que calculó el motor. */
export default function PackageViewer({ pack, items }: { pack: PackedPackage; items: readonly ResolvedItem[] }) {
  const [camera, setCamera] = useState<Camera>(DEFAULT_CAMERA)
  const [zoom, setZoom] = useState(1)
  const [layers, setLayers] = useState<Record<Layer, boolean>>({ products: true, outer: true, inner: true, protection: false, separators: true, free: false, dims: true })
  const [cursor, setCursor] = useState(1)
  const [selected, setSelected] = useState<number | null>(null)
  const [step, setStep] = useState(pack.placements.length)
  const drag = useRef<{ x: number; y: number; moved: boolean } | null>(null)
  const svgRef = useRef<SVGSVGElement>(null)
  const listRef = useRef<HTMLUListElement>(null)

  const cuboids = useMemo(() => placementCuboids(pack, step), [pack, step])
  const cells = useMemo(() => cellCuboids(pack, step), [pack, step])
  // Los separadores se dibujan como lo que son: planchas con espesor, ordenadas junto con los productos.
  const panels = useMemo(() => separatorCuboids(pack, step), [pack, step])
  const free = useMemo(() => (layers.free ? freeSpaces([...cells, ...panels], pack.inner) : []), [layers.free, cells, panels, pack.inner])
  const tree = useMemo(() => buildTree([...(layers.products ? cuboids : []), ...(layers.separators ? panels : []), ...free]), [layers.products, layers.separators, cuboids, panels, free])
  const whole = useMemo(() => new Map([...cuboids, ...panels, ...free].map((item) => [item.id, item])), [cuboids, panels, free])
  const placements = useMemo(() => new Map(pack.placements.map((item) => [item.step, item])), [pack])
  const units = useMemo(() => {
    const totals = new Map<number, number>()
    const seen = new Map<number, number>()
    for (const item of pack.placements) totals.set(item.itemIndex, (totals.get(item.itemIndex) ?? 0) + 1)
    return pack.placements.map((item) => {
      const order = (seen.get(item.itemIndex) ?? 0) + 1
      seen.set(item.itemIndex, order)
      const total = totals.get(item.itemIndex)!
      return { step: item.step, itemIndex: item.itemIndex, name: items[item.itemIndex].name, suffix: total > 1 ? `unidad ${order} de ${total}` : "" }
    })
  }, [pack, items])

  const box: Cuboid = { id: 0, min: [0, 0, 0], max: pack.inner }
  const own = pack.container === "own_packaging"
  const outer = outerCuboid(pack)
  const { padding } = pack
  const content: Cuboid = { id: 0, min: [padding.sideCm, padding.sideCm, padding.bottomCm], max: [pack.inner[0] - padding.sideCm, pack.inner[1] - padding.sideCm, pack.inner[2] - padding.topCm] }
  const available = LAYERS.filter(([layer]) => layer === "products" || layer === "dims" || (!own && (layer !== "separators" || pack.separators.length > 0)))
  const direction = viewDirection(camera)
  const radius = frameRadius(pack.outer, camera, VIEW_RATIO) / zoom
  const [centerX, centerY] = project(pack.inner.map((side) => side / 2), camera)
  const stroke = radius / 220
  const selectedPlacement = selected == null ? null : placements.get(selected) ?? null
  const selectedItem = selectedPlacement ? items[selectedPlacement.itemIndex] : null

  // La rueda acerca sólo con la vista enfocada: si no, la página se desplaza como siempre.
  useEffect(() => {
    const svg = svgRef.current
    if (!svg) return
    const onWheel = (event: WheelEvent) => {
      if (document.activeElement !== svg && !event.ctrlKey) return
      event.preventDefault()
      setZoom((current) => clamp(current * (event.deltaY < 0 ? 1.12 : 1 / 1.12), MIN_ZOOM, MAX_ZOOM))
    }
    svg.addEventListener("wheel", onWheel, { passive: false })
    return () => svg.removeEventListener("wheel", onWheel)
  }, [])

  const rotate = (yaw: number, pitch: number) => setCamera((current) => ({ yaw: current.yaw + yaw, pitch: clamp(current.pitch + pitch, 0.05, 1.5) }))
  const zoomBy = (factor: number) => setZoom((current) => clamp(current * factor, MIN_ZOOM, MAX_ZOOM))
  const reset = () => { setCamera(DEFAULT_CAMERA); setZoom(1); setSelected(null) }

  const onPointerDown = (event: PointerEvent<SVGSVGElement>) => { drag.current = { x: event.clientX, y: event.clientY, moved: false } }
  const onPointerMove = (event: PointerEvent<SVGSVGElement>) => {
    const start = drag.current
    if (!start) return
    const dx = event.clientX - start.x
    const dy = event.clientY - start.y
    if (!start.moved && Math.hypot(dx, dy) < 4) return
    // Se captura recién al arrastrar: un clic simple sigue llegando al producto.
    if (!start.moved) event.currentTarget.setPointerCapture?.(event.pointerId)
    drag.current = { x: event.clientX, y: event.clientY, moved: true }
    rotate(dx * 0.01, dy * 0.01)
  }
  const endDrag = () => { window.setTimeout(() => { drag.current = null }, 0) }
  const select = (id: number | null) => {
    setSelected((current) => (current === id ? null : id))
    if (id === null) return
    setCursor(id)
    setStep((current) => Math.max(current, id))
    // Mantiene a la vista la unidad en la lista, sin mover la página.
    const list = listRef.current
    const option = list?.querySelector<HTMLElement>(`[data-unit="${id}"]`)
    if (list && option) {
      if (option.offsetTop < list.scrollTop) list.scrollTop = option.offsetTop
      else if (option.offsetTop + option.offsetHeight > list.scrollTop + list.clientHeight) list.scrollTop = option.offsetTop + option.offsetHeight - list.clientHeight
    }
  }
  const pick = (id: number | null) => { if (!drag.current?.moved) select(id) }
  const onListKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
    const targets: Record<string, number> = { ArrowDown: cursor + 1, ArrowRight: cursor + 1, ArrowUp: cursor - 1, ArrowLeft: cursor - 1, Home: 1, End: units.length }
    if (event.key === "Enter" || event.key === " ") { event.preventDefault(); select(cursor); return }
    if (event.key === "Escape") { setSelected(null); return }
    const target = targets[event.key]
    if (target === undefined) return
    event.preventDefault()
    const next = clamp(target, 1, units.length)
    setCursor(next)
    listRef.current?.querySelector<HTMLElement>(`[data-unit="${next}"]`)?.focus()
  }
  const onKeyDown = (event: KeyboardEvent<SVGSVGElement>) => {
    const actions: Record<string, () => void> = {
      ArrowLeft: () => rotate(-0.12, 0), ArrowRight: () => rotate(0.12, 0), ArrowUp: () => rotate(0, 0.1), ArrowDown: () => rotate(0, -0.1),
      "+": () => zoomBy(1.2), "=": () => zoomBy(1.2), "-": () => zoomBy(1 / 1.2), "0": reset, Escape: () => setSelected(null),
    }
    const action = actions[event.key]
    if (!action) return
    event.preventDefault()
    action()
  }

  const [length, width, height] = pack.inner
  const nearX = direction[0] > 0 ? 0 : length
  const nearY = direction[1] > 0 ? 0 : width
  const labels = [
    { text: `${formatNumber(pack.outer[0])} cm`, at: [length / 2, nearY, 0] },
    { text: `${formatNumber(pack.outer[1])} cm`, at: [nearX, width / 2, 0] },
    { text: `${formatNumber(pack.outer[2])} cm`, at: [nearX, width - nearY, height / 2] },
  ].map((label) => {
    const [x, y] = project(label.at, camera)
    const distance = Math.hypot(x - centerX, y - centerY) || 1
    const push = radius * 0.11
    return { text: label.text, x: x + ((x - centerX) / distance) * push, y: y + ((y - centerY) / distance) * push }
  })
  const total = pack.placements.length

  return (
    <div data-package-viewer>
      <div className="relative overflow-hidden rounded-xl border border-white/10 bg-white/4">
        <svg
          ref={svgRef}
          viewBox={[centerX - radius, centerY - radius * VIEW_RATIO, radius * 2, radius * 2 * VIEW_RATIO].map((value) => value.toFixed(3)).join(" ")}
          role="application"
          aria-label={`Vista 3D del paquete ${pack.index}. Flechas para rotar, más y menos para acercar, cero para restablecer. Las unidades se eligen en la lista de abajo.`}
          tabIndex={0}
          className="block h-72 w-full cursor-grab touch-none select-none text-white outline-none focus-visible:ring-2 focus-visible:ring-sky-300/60 active:cursor-grabbing sm:h-96"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onKeyDown={onKeyDown}
          onClick={(event) => { if (event.target === event.currentTarget) pick(null) }}
        >
          {layers.outer && !own ? facesOf(outer, camera, outer, "back").map((face) => (
            <polygon key={`outer-${face.axis}`} points={toPoints(face.points)} fill="currentColor" fillOpacity={0.03} stroke="currentColor" strokeOpacity={0.3} strokeWidth={stroke} pointerEvents="none" />
          )) : null}
          {layers.inner || own ? facesOf(box, camera, box, "back").map((face) => (
            <polygon key={`back-${face.axis}`} points={toPoints(face.points)} fill="currentColor" fillOpacity={0.05} stroke="currentColor" strokeOpacity={0.35} strokeWidth={stroke} pointerEvents="none" />
          )) : null}
          {backToFront(tree, direction).map((piece, order) => {
            if (piece.id < 0) {
              return facesOf(piece, camera, whole.get(piece.id)).map((face) => (
                <polygon key={`${piece.id}-${order}-${face.axis}`} data-layer="free" points={toPoints(face.points)} fill="currentColor" fillOpacity={0.08} stroke="currentColor" strokeOpacity={0.3} strokeWidth={stroke * 0.7} pointerEvents="none" />
              ))
            }
            if (piece.id >= SEPARATOR_ID) {
              return facesOf(piece, camera, whole.get(piece.id)).map((face) => (
                <g key={`${piece.id}-${order}-${face.axis}`} data-layer="separators" data-separator={piece.id - SEPARATOR_ID} pointerEvents="none">
                  <polygon points={toPoints(face.points)} fill={shade(SEPARATOR_COLOR, face.axis)} />
                  {face.edges.map(([from, to], index) => <line key={index} x1={from[0]} y1={from[1]} x2={to[0]} y2={to[1]} stroke="#112A43" strokeWidth={stroke * 0.7} />)}
                </g>
              ))
            }
            const placement = placements.get(piece.id)!
            const color = itemColor(placement.itemIndex)
            const dimmed = selected != null && selected !== piece.id
            return (
              <g key={`${piece.id}-${order}`} data-placement={piece.id} data-selected={selected === piece.id || undefined} className="cursor-pointer" opacity={dimmed ? 0.45 : 1} onClick={() => pick(piece.id)}>
                {facesOf(piece, camera, whole.get(piece.id)).map((face) => (
                  <g key={face.axis}>
                    <polygon points={toPoints(face.points)} fill={shade(color, face.axis)} />
                    {face.edges.map(([from, to], index) => <line key={index} x1={from[0]} y1={from[1]} x2={to[0]} y2={to[1]} stroke={selected === piece.id ? "#ffffff" : "#112A43"} strokeWidth={selected === piece.id ? stroke * 2.2 : stroke} strokeLinecap="round" />)}
                  </g>
                ))}
              </g>
            )
          })}
          {layers.protection && !own ? [content, ...cells.filter((_, index) => pack.placements[index].protectionCm > 0)].flatMap((cell, position) => facesOf(cell, camera).map((face) => (
            <polygon key={`protection-${position}-${face.axis}`} data-layer="protection" points={toPoints(face.points)} fill={PROTECTION_COLOR} fillOpacity={position === 0 ? 0.04 : 0.1} stroke={PROTECTION_COLOR} strokeOpacity={0.7} strokeWidth={stroke * 0.8} strokeDasharray={`${stroke * 3} ${stroke * 2}`} pointerEvents="none" />
          ))) : null}
          {layers.outer && !own ? facesOf(outer, camera).flatMap((face) => face.edges.map(([from, to], index) => (
            <line key={`shell-${face.axis}-${index}`} data-layer="outer" x1={from[0]} y1={from[1]} x2={to[0]} y2={to[1]} stroke="currentColor" strokeOpacity={0.7} strokeWidth={stroke} pointerEvents="none" />
          ))) : null}
          {layers.inner || own ? facesOf(box, camera).flatMap((face) => face.edges.map(([from, to], index) => (
            <line key={`front-${face.axis}-${index}`} x1={from[0]} y1={from[1]} x2={to[0]} y2={to[1]} stroke="currentColor" strokeOpacity={0.45} strokeWidth={stroke} strokeDasharray={`${stroke * 5} ${stroke * 4}`} pointerEvents="none" />
          ))) : null}
          {layers.dims ? labels.map((label, index) => (
            <text key={index} x={label.x} y={label.y} fontSize={radius * 0.062} fontWeight={700} textAnchor="middle" dominantBaseline="middle" fill="currentColor" pointerEvents="none">{label.text}</text>
          )) : null}
        </svg>
        <div className="absolute right-2 top-2 flex gap-1.5">
          <AdminButton size="sm" aria-label="Acercar" title="Acercar" onClick={() => zoomBy(1.2)}><ZoomIn className="size-4" /></AdminButton>
          <AdminButton size="sm" aria-label="Alejar" title="Alejar" onClick={() => zoomBy(1 / 1.2)}><ZoomOut className="size-4" /></AdminButton>
          <AdminButton size="sm" aria-label="Restablecer cámara" title="Restablecer cámara" onClick={reset}><RotateCcw className="size-4" /></AdminButton>
        </div>
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-2">
        <div role="group" aria-label="Capas de la vista 3D" className="flex flex-wrap gap-1.5">
          {available.map(([layer, label]) => (
            <button key={layer} type="button" aria-pressed={layers[layer]} onClick={() => setLayers((current) => ({ ...current, [layer]: !current[layer] }))}
              className={`min-h-8 cursor-pointer rounded-lg border px-2.5 text-xs font-bold outline-none transition-colors focus-visible:ring-2 focus-visible:ring-sky-300/60 ${layers[layer] ? "border-sky-300/45 bg-sky-400/14 text-white" : "border-white/10 bg-white/4 text-white/65 hover:bg-sky-400/14 hover:text-white"}`}>{label}</button>
          ))}
        </div>
        {total > 1 ? (
          <div className="flex min-w-56 flex-1 items-center gap-2">
            <AdminButton size="sm" variant="ghost" aria-label="Paso anterior" title="Paso anterior" disabled={step <= 1} onClick={() => setStep((current) => current - 1)}><ChevronLeft className="size-4" /></AdminButton>
            <input type="range" min={1} max={total} value={step} aria-label="Orden de armado" aria-valuetext={`${step} de ${total} colocados`} onChange={(event) => setStep(Number(event.target.value))} className="h-6 min-w-0 flex-1 cursor-pointer accent-sky-400" />
            <AdminButton size="sm" variant="ghost" aria-label="Paso siguiente" title="Paso siguiente" disabled={step >= total} onClick={() => setStep((current) => current + 1)}><ChevronRight className="size-4" /></AdminButton>
            <span className="whitespace-nowrap text-xs font-bold tabular-nums text-white/65">Armado {step}/{total}</span>
          </div>
        ) : null}
      </div>

      <ul ref={listRef} role="listbox" aria-label={`Unidades del paquete ${pack.index}`} onKeyDown={onListKeyDown} className="relative mt-2 grid max-h-44 gap-1 overflow-y-auto sm:grid-cols-2">
        {units.map((unit) => {
          const active = selected === unit.step
          return (
            <li key={unit.step} role="option" aria-selected={active} data-unit={unit.step} tabIndex={unit.step === cursor ? 0 : -1} onClick={() => select(unit.step)} onFocus={() => setCursor(unit.step)}
              className={`flex cursor-pointer items-center gap-2 rounded-lg border px-2 py-1.5 text-sm outline-none transition-colors hover:bg-sky-400/14 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sky-300 ${active ? "border-sky-300/45 bg-sky-400/14 font-bold text-white" : "border-transparent text-white/75"}`}>
              <span aria-hidden className="size-3 shrink-0 rounded-xs" style={{ backgroundColor: itemColor(unit.itemIndex) }} />
              <span className="min-w-0 truncate">{unit.name}</span>{unit.suffix ? <span className="shrink-0"><span className="sr-only">, </span>{unit.suffix}</span> : null}
            </li>
          )
        })}
      </ul>
      <p className="mt-2 min-h-5 text-sm text-white/70" role="status">
        {selectedPlacement && selectedItem?.dims
          ? <><strong className="text-white">{selectedItem.name}{units[selectedPlacement.step - 1].suffix ? ` (${units[selectedPlacement.step - 1].suffix})` : ""}</strong>: {formatDims(selectedItem.dims)}, {formatWeight(selectedItem.weightG ?? 0)}. Va {describeOrientation(selectedPlacement.axes, selectedItem.dims)}. {selectedPlacement.maxTopLoadG === 0 ? "No lleva nada encima." : <>Tiene {formatWeight(selectedPlacement.loadG)} encima (máximo {formatWeight(selectedPlacement.maxTopLoadG)}).</>}{selectedPlacement.unconfirmedSupport ? " Se apoya en un producto cuya resistencia no está confirmada." : ""}</>
          : "Arrastrá para rotar. Elegí una unidad en la vista o en la lista para ver cómo va ubicada."}
      </p>
    </div>
  )
}
