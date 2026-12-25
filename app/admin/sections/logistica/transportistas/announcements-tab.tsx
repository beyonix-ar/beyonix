"use client"

import { useState } from "react"
import { ArrowDown, ArrowUp, Pencil, Plus, RotateCcw, Trash2 } from "lucide-react"

import { AdminBadge, AdminButton, AdminModal, AdminSection, AdminSelect } from "@/app/admin/components/admin-controls"
import { AnnouncementBarView } from "@/components/announcement-bar"
import {
  ANNOUNCEMENT_MAX_ITEMS, ANNOUNCEMENT_MAX_LENGTH, ANNOUNCEMENT_SEPARATORS, ANNOUNCEMENT_SPEEDS, announcementTextProblem, AUTO_ANNOUNCEMENTS, DEFAULT_ANNOUNCEMENT_BAR, resolveAnnouncements,
  type Announcement, type AnnouncementBarConfig, type AnnouncementSeparator, type AnnouncementSpeed,
} from "@/lib/announcements/announcement-bar"
import { commercialFacts } from "@/lib/announcements/commercial-facts"
import { isInternalDestination } from "@/lib/banners/site-banners"
import { toLocalClock, type LocalDeliverySchedule } from "@/lib/shipping/local-delivery-schedule"
import type { CarriersOverview } from "@/lib/shipping/multicarrier/admin-types"
import type { CarrierRules } from "@/lib/shipping/multicarrier/modalities"
import { ConfigChip } from "@/app/admin/sections/modificaciones/config-ui"
import type { BarStatus } from "@/lib/shipping/multicarrier/store-status"
import { Field, Input, SaveBar, Switch } from "./carriers-ui"
import { useChangeConfirm } from "./change-confirm"
import type { Editor } from "./use-logistics-document"

type CustomAnnouncement = Extract<Announcement, { kind: "custom" }>

const BAR_TONES: Record<BarStatus, "success" | "neutral" | "warning" | "danger"> = { visible: "success", empty: "neutral", blocked: "warning", off: "neutral", error: "danger" }
const BAR_LABELS: Record<BarStatus, string> = { visible: "Visible", empty: "Sin anuncios", blocked: "Pendiente", off: "Apagada", error: "Con problemas" }
const onOff = (enabled: boolean) => (enabled ? "Encendida" : "Apagada")

export function AnnouncementsTab({ overview, editor, error, rules, schedule }: { overview: CarriersOverview; editor: Editor<AnnouncementBarConfig>; error: string | null; rules: CarrierRules; schedule: LocalDeliverySchedule }) {
  const { draft, change } = editor
  const [editing, setEditing] = useState<CustomAnnouncement | null>(null)
  const [deleting, setDeleting] = useState<CustomAnnouncement | null>(null)
  const [resetting, setResetting] = useState(false)
  const [mobile, setMobile] = useState(false)
  const [confirmDialog, confirmChange] = useChangeConfirm()
  const now = new Date(overview.serverNow)
  // Mismas condiciones que usa la tienda, con el borrador de este panel.
  const facts = commercialFacts({ shipping: overview.shipping, andreaniEnabled: overview.andreani.enabled, local: overview.local, schedule, rules }, now)
  const { bar } = overview.store
  // Encender o apagar la barra se confirma; el resto se guarda directo.
  const toggled = draft.enabled !== editor.saved.document.enabled
  const save = () => (toggled ? confirmChange({
    title: draft.enabled ? "Encender la barra de anuncios" : "Apagar la barra de anuncios",
    changes: [{ label: "Barra en el Home", before: onOff(!draft.enabled), after: onOff(draft.enabled) }],
    consequence: draft.enabled ? "Se muestran los anuncios activos que tengan condiciones vigentes." : "Deja de mostrarse. Los anuncios se conservan.",
    live: overview.flags.announcementBar, confirmLabel: draft.enabled ? "Encender" : "Apagar",
    action: async () => { await editor.save() },
  }) : void editor.save())
  const resolved = resolveAnnouncements(draft, facts, toLocalClock(now))
  const visible = new Map(resolved.visible.map((item) => [item.id, item]))
  const hidden = new Map(resolved.hidden.map((item) => [item.id, item.reason]))
  const setItems = (items: Announcement[]) => change({ ...draft, items })
  const replace = (next: Announcement) => setItems(draft.items.some((item) => item.id === next.id) ? draft.items.map((item) => (item.id === next.id ? next : item)) : [...draft.items, next])
  const move = (index: number, delta: number) => {
    const items = [...draft.items]
    const [item] = items.splice(index, 1)
    items.splice(index + delta, 0, item)
    setItems(items)
  }

  return (
    <>
      {confirmDialog}
      <p className="flex flex-wrap items-center gap-2 text-sm font-semibold text-white" data-bar-status={bar.status}><ConfigChip tone={BAR_TONES[bar.status]}>{BAR_LABELS[bar.status]}</ConfigChip><span>{bar.text}</span></p>
      <SaveBar editor={editor} error={error} onSave={save} />
      <AdminSection title="Vista previa" description={resolved.visible.length ? "Con la configuración y la hora actuales." : "Ahora no hay anuncios válidos: la barra no ocupa lugar."} actions={<div className="flex gap-2"><AdminButton size="sm" variant={mobile ? "ghost" : "primary"} aria-pressed={!mobile} onClick={() => setMobile(false)}>Escritorio</AdminButton><AdminButton size="sm" variant={mobile ? "primary" : "ghost"} aria-pressed={mobile} onClick={() => setMobile(true)}>Celular</AdminButton></div>}>
        {resolved.visible.length ? <div data-announcement-preview={mobile ? "mobile" : "desktop"} className={mobile ? "mx-auto w-full max-w-[390px]" : "w-full"}><AnnouncementBarView key={`${mobile}-${draft.speed}`} bar={{ items: resolved.visible, speed: draft.speed, separator: draft.separator, coverage: facts.local && { postalCodes: overview.local.postalCodes, price: overview.local.customerPrice, freeThreshold: overview.local.freeThreshold, deliveryText: facts.local.deliveryText } }} /></div> : null}
      </AdminSection>
      <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_340px]">
        <AdminSection title="Anuncios" description="Los automáticos toman precios, alcance, plazos y horarios de la configuración vigente. Los personalizados son sólo informativos." actions={<AdminButton size="sm" icon={<Plus className="size-3.5" />} disabled={draft.items.length >= ANNOUNCEMENT_MAX_ITEMS} onClick={() => setEditing({ id: `custom-${Date.now().toString(36)}`, kind: "custom", text: "", reviewedText: null, href: null, enabled: true, startsAt: null, endsAt: null })}>Nuevo anuncio</AdminButton>}>
          <ul className="space-y-3">
            {draft.items.map((item, index) => {
              const name = item.kind === "auto" ? AUTO_ANNOUNCEMENTS[item.auto].label : item.text
              return (
                <li key={item.id} data-announcement-row={item.id} className="flex flex-wrap items-center gap-3 border-b border-white/8 pb-3 last:border-b-0">
                  <span className="flex flex-col">
                    <button type="button" aria-label={`Subir “${name}”`} disabled={index === 0} onClick={() => move(index, -1)} className="p-0.5 text-white/70 hover:text-white disabled:cursor-not-allowed disabled:opacity-30"><ArrowUp className="size-4" /></button>
                    <button type="button" aria-label={`Bajar “${name}”`} disabled={index === draft.items.length - 1} onClick={() => move(index, 1)} className="p-0.5 text-white/70 hover:text-white disabled:cursor-not-allowed disabled:opacity-30"><ArrowDown className="size-4" /></button>
                  </span>
                  <span className="min-w-0 flex-1 basis-52">
                    <span className="flex flex-wrap items-center gap-2 text-sm font-bold text-white">{item.kind === "auto" ? name : "Personalizado"}<AdminBadge tone={visible.has(item.id) ? "success" : "neutral"}>{visible.has(item.id) ? "Visible" : "Oculto"}</AdminBadge></span>
                    <span className="mt-1 block text-sm text-white/65">{visible.get(item.id)?.text ?? hidden.get(item.id)}</span>
                  </span>
                  {item.kind === "custom" ? <><AdminButton size="icon" variant="ghost" aria-label={`Editar “${name}”`} onClick={() => setEditing(item)}><Pencil className="size-4" /></AdminButton><AdminButton size="icon" variant="ghost" aria-label={`Eliminar “${name}”`} onClick={() => setDeleting(item)}><Trash2 className="size-4" /></AdminButton></> : null}
                  <div className="w-36"><Switch label={item.enabled ? "Activo" : "Inactivo"} checked={item.enabled} onChange={(enabled) => replace({ ...item, enabled })} /></div>
                </li>
              )
            })}
          </ul>
        </AdminSection>
        <AdminSection title="Barra" actions={<AdminButton size="sm" variant="ghost" icon={<RotateCcw className="size-3.5" />} onClick={() => setResetting(true)}>Restablecer</AdminButton>}>
          <div className="space-y-4">
            <Switch label="Mostrar en el Home" checked={draft.enabled} onChange={(enabled) => change({ ...draft, enabled })} />
            <div><p className="mb-1 text-xs font-bold text-white/60">Velocidad</p><AdminSelect title="Velocidad" value={draft.speed} onChange={(speed) => change({ ...draft, speed: speed as AnnouncementSpeed })}>{Object.entries(ANNOUNCEMENT_SPEEDS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</AdminSelect></div>
            <div><p className="mb-1 text-xs font-bold text-white/60">Separador</p><AdminSelect title="Separador" value={draft.separator} onChange={(separator) => change({ ...draft, separator: separator as AnnouncementSeparator })}>{Object.entries(ANNOUNCEMENT_SEPARATORS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</AdminSelect></div>
          </div>
        </AdminSection>
      </div>
      {editing ? <EditDialog initial={editing} isNew={!draft.items.some((item) => item.id === editing.id)} onClose={() => setEditing(null)} onSave={(next) => { replace(next); setEditing(null) }} /> : null}
      <AdminModal open={deleting !== null} compact title="Eliminar anuncio" description={deleting ? `“${deleting.text}”. Se aplica al guardar.` : ""} onClose={() => setDeleting(null)}
        footer={<div className="flex justify-end gap-2"><AdminButton variant="ghost" onClick={() => setDeleting(null)}>Cancelar</AdminButton><AdminButton variant="destructive" onClick={() => { setItems(draft.items.filter((item) => item.id !== deleting?.id)); setDeleting(null) }}>Eliminar</AdminButton></div>}>{null}</AdminModal>
      <AdminModal open={resetting} compact title="Restablecer la barra" description="Vuelve a los anuncios automáticos y quita los personalizados. Se aplica al guardar." onClose={() => setResetting(false)}
        footer={<div className="flex justify-end gap-2"><AdminButton variant="ghost" onClick={() => setResetting(false)}>Cancelar</AdminButton><AdminButton variant="primary" onClick={() => { change({ ...DEFAULT_ANNOUNCEMENT_BAR, enabled: draft.enabled }); setResetting(false) }}>Restablecer</AdminButton></div>}>{null}</AdminModal>
    </>
  )
}

function EditDialog({ initial, isNew, onClose, onSave }: { initial: CustomAnnouncement; isNew: boolean; onClose: () => void; onSave: (item: CustomAnnouncement) => void }) {
  const [item, setItem] = useState(initial)
  const text = item.text.trim()
  const problem = text ? announcementTextProblem(text) : null
  const reviewed = text !== "" && item.reviewedText === text
  const linkProblem = item.href && !isInternalDestination(item.href) ? "El enlace tiene que empezar con /, por ejemplo /productos." : null
  const dateProblem = item.startsAt && item.endsAt && item.endsAt <= item.startsAt ? "El fin tiene que ser posterior al inicio." : null
  return (
    <AdminModal open title={isNew ? "Nuevo anuncio" : "Editar anuncio"} onClose={onClose}
      footer={<div className="flex justify-end gap-2"><AdminButton variant="ghost" onClick={onClose}>Cancelar</AdminButton><AdminButton variant="primary" disabled={!reviewed || Boolean(problem ?? linkProblem ?? dateProblem)} onClick={() => onSave({ ...item, text })}>Aplicar</AdminButton></div>}>
      <div className="space-y-4">
        <Field label={`Texto (${item.text.length}/${ANNOUNCEMENT_MAX_LENGTH})`}><Input value={item.text} maxLength={ANNOUNCEMENT_MAX_LENGTH} onChange={(event) => setItem({ ...item, text: event.target.value })} /></Field>
        <p className="text-sm text-white/65">Para envíos, precios, plazos o beneficios usá los anuncios automáticos: conocen el alcance y se ocultan solos.</p>
        <Field label="Enlace dentro de la tienda (opcional)"><Input value={item.href ?? ""} placeholder="/productos" maxLength={200} onChange={(event) => setItem({ ...item, href: event.target.value.trim() || null })} /></Field>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Mostrar desde (opcional)"><Input type="datetime-local" value={item.startsAt ?? ""} onChange={(event) => setItem({ ...item, startsAt: event.target.value || null })} /></Field>
          <Field label="Hasta (opcional)"><Input type="datetime-local" value={item.endsAt ?? ""} onChange={(event) => setItem({ ...item, endsAt: event.target.value || null })} /></Field>
        </div>
        <label className="flex cursor-pointer items-start gap-2 text-sm text-white/80">
          <input type="checkbox" className="mt-0.5 size-4 cursor-pointer accent-[#1E4D7B]" disabled={!text || problem !== null} checked={reviewed} onChange={(event) => setItem({ ...item, text, reviewedText: event.target.checked ? text : null })} />
          Revisé el texto: no promete envíos, plazos, precios ni beneficios.
        </label>
        {problem ?? linkProblem ?? dateProblem ? <p role="alert" className="text-sm font-bold text-red-300">{problem ?? linkProblem ?? dateProblem}</p> : null}
      </div>
    </AdminModal>
  )
}
