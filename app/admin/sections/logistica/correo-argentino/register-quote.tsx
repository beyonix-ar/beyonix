"use client"

import { useEffect, useRef, useState } from "react"
import { ReceiptText } from "lucide-react"

import { AdminButton, AdminInfoBlock, AdminModal, AdminSelect } from "@/app/admin/components/admin-controls"
import type { EvidenceResponse, OverviewResponse } from "@/lib/correo-argentino/simulator/api-types"
import { costOutcome } from "@/lib/correo-argentino/simulator/cost-metrics"
import { formatDeviation } from "@/lib/correo-argentino/simulator/calibration"
import { secureRandomUuid } from "@/lib/correo-argentino/simulator/ids"
import { CORREO_ARGENTINO_PROVINCE_CODES } from "@/lib/correo-argentino/provinces"
import { CORREO_SIM_DELIVERY_MODE_LABELS, CORREO_SIM_DELIVERY_MODES, CORREO_SIM_SERVICE_LABELS, CORREO_SIM_SERVICES } from "@/lib/correo-argentino/simulator/types"
import { normalizePostalCode } from "@/lib/correo-argentino/simulator/zones"
import { adminJson, decimalInput, errorMessage, formatBp, formatCents, formatDate, formatKg, formatNumber, formatSignedCents, parseDecimal, parseInteger, pesosToCents, SIM_API } from "./correo-sim-client"
import { Field, Labeled } from "./packing/packing-dialogs"
import { KeyValue } from "./sim-ui"

/** Lo que ya se sabe del envío en pantalla. Lo que falte se completa en el formulario. */
export interface QuoteScenario {
  tariffId: string
  service: string
  deliveryMode: string
  postalCode: string
  provinceCode: string
  dims: readonly number[] | null
  weightG: number | null
  contentValueCents?: number | null
  locality?: string | null
}

const PROVINCES = Object.entries(CORREO_ARGENTINO_PROVINCE_CODES)
const pesosInput = (cents: number | null | undefined) => (cents ? decimalInput(cents / 100) : "")

export function RegisterQuoteButton({ overview, scenario, disabled = false, onSaved }: { overview: OverviewResponse; scenario: QuoteScenario; disabled?: boolean; onSaved: () => Promise<void> }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <AdminButton size="sm" icon={<ReceiptText className="size-3.5" />} disabled={disabled || !scenario.tariffId} onClick={() => setOpen(true)}>Registrar cotización de MiCorreo</AdminButton>
      {open ? <RegisterQuoteDialog overview={overview} scenario={scenario} onSaved={onSaved} onClose={() => setOpen(false)} /> : null}
    </>
  )
}

function RegisterQuoteDialog({ overview, scenario, onSaved, onClose }: { overview: OverviewResponse; scenario: QuoteScenario; onSaved: () => Promise<void>; onClose: () => void }) {
  // El formulario parte del envío que estaba en pantalla al abrir y no cambia si éste se recalcula.
  const [form, setForm] = useState({
    amount: "", observedOn: overview.today, content: pesosInput(scenario.contentValueCents), notes: "", locality: scenario.locality ?? "", orderRef: "", charged: "", bonus: "",
    postalCode: scenario.postalCode, provinceCode: scenario.provinceCode, service: scenario.service, deliveryMode: scenario.deliveryMode,
    length: decimalInput(scenario.dims?.[0]), width: decimalInput(scenario.dims?.[1]), height: decimalInput(scenario.dims?.[2]), weight: scenario.weightG ? String(scenario.weightG) : "",
  })
  const [compared, setCompared] = useState<{ key: string; data: EvidenceResponse } | null>(null)
  const [error, setError] = useState<{ key: string; message: string } | null>(null)
  const [saving, setSaving] = useState(false)
  // Un reintento de los mismos datos lleva el mismo identificador: no se registra dos veces.
  const identity = useRef({ key: "", id: "" })
  const set = (field: keyof typeof form) => (value: string) => setForm((current) => ({ ...current, [field]: value }))

  const postal = normalizePostalCode(form.postalCode)
  const dims = [form.length, form.width, form.height].map(parseDecimal)
  const weightG = parseInteger(form.weight)
  const amount = pesosToCents(form.amount)
  const content = form.content.trim() ? pesosToCents(form.content) : null
  const packageReady = Boolean(postal && form.provinceCode && weightG && dims.every((side) => side != null))
  const contentOk = !form.content.trim() || content != null
  const charged = form.charged.trim() ? pesosToCents(form.charged) : null
  const bonus = form.bonus.trim() ? pesosToCents(form.bonus) : null
  const costOk = (!form.charged.trim() || charged != null) && (!form.bonus.trim() || bonus != null)
  const orderRef = form.orderRef.trim() || null
  const [startedComplete] = useState(packageReady)
  const key = packageReady && amount && amount > 0 && contentOk && costOk && /^\d{4}-\d{2}-\d{2}$/.test(form.observedOn) ? JSON.stringify({
    service: form.service, deliveryMode: form.deliveryMode, postalCode: postal!.postalCode, provinceCode: form.provinceCode, locality: form.locality.trim() || null, dims, weightG,
    contentValueCents: content, observedCents: amount, observedOn: form.observedOn, source: "MiCorreo", notes: form.notes.trim() || null,
    ...(orderRef || charged != null || bonus != null ? { cost: { orderRef, chargedCents: charged, bonusCents: bonus } } : {}),
  }) : null

  const send = async (body: string, save: boolean, signal?: AbortSignal) => {
    if (identity.current.key !== body) identity.current = { key: body, id: secureRandomUuid() }
    return adminJson<EvidenceResponse>(`${SIM_API}/evidence`, { method: "POST", signal, body: JSON.stringify({ tariffId: scenario.tariffId, save, observation: { ...JSON.parse(body), id: identity.current.id } }) })
  }

  const saved = compared?.data.saved ?? null
  useEffect(() => {
    if (!key || saved) return
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      send(key, false, controller.signal)
        .then((data) => { if (!controller.signal.aborted) setCompared({ key, data }) })
        .catch((cause) => { if (!controller.signal.aborted) setError({ key, message: errorMessage(cause, "No se pudo comparar.") }) })
    }, 350)
    return () => { controller.abort(); window.clearTimeout(timer) }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `send` sólo depende de la tarifa, fija mientras el diálogo está abierto.
  }, [key, saved])

  const submit = async () => {
    if (!key || saving || saved) return
    setSaving(true)
    setError(null)
    try {
      setCompared({ key, data: await send(key, true) })
      await onSaved()
    } catch (cause) {
      setError({ key, message: errorMessage(cause, "No se pudo registrar la cotización.") })
    } finally {
      setSaving(false)
    }
  }

  const comparison = compared && compared.key === key ? compared.data.comparison : null
  const cost = compared && compared.key === key ? compared.data.cost : null
  const outcome = comparison && amount ? costOutcome({ estimatedCents: comparison.estimatedCents, observedCents: amount, cost: cost ?? undefined }) : null
  const message = error && error.key === key ? error.message : ""
  return (
    <AdminModal open wide title={saved ? "Cotización registrada" : "Registrar cotización de MiCorreo"} description={saved ? undefined : "Escribí el importe que te dio MiCorreo para este mismo envío."} onClose={onClose}
      footer={<div className="flex flex-wrap justify-end gap-2">
        <AdminButton onClick={onClose}>{saved ? "Cerrar" : "Cancelar"}</AdminButton>
        {saved ? null : <AdminButton variant="primary" type="submit" form="register-quote" disabled={!key || saving}>{saving ? "Registrando…" : "Registrar"}</AdminButton>}
      </div>}>
      <form id="register-quote" className="space-y-4" data-register-quote onSubmit={(event) => { event.preventDefault(); void submit() }}>
        {saved ? <p role="status" className="text-sm text-white/80">Quedó en {saved.name}, versión {saved.versionNumber}{saved.otherVersion ? " (borrador: la versión elegida no se puede editar)" : ""}. No cambió zonas ni importes: si hay una corrección para proponer, aparece en Calibración.</p> : <>
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Importe en MiCorreo ($)" value={form.amount} placeholder="11.785" invalid={form.amount.trim() !== "" && !amount} onChange={set("amount")} />
            <Field label="Valor del contenido ($)" value={form.content} placeholder="Opcional" invalid={!contentOk} onChange={set("content")} />
            <Labeled label="Fecha"><input type="date" aria-label="Fecha de la cotización" value={form.observedOn} max={overview.today} onChange={(event) => set("observedOn")(event.target.value)} className="admin-control-input admin-ds-control h-9 w-full px-3 text-sm" /></Labeled>
          </div>
          {packageReady ? <p className="text-sm text-white/75">CP {postal!.postalCode} · {dims.map(formatNumber).join(" × ")} cm · {formatKg(weightG)} · {CORREO_SIM_SERVICES.filter((value) => value === form.service).map((value) => CORREO_SIM_SERVICE_LABELS[value])}</p> : <p className="text-sm text-amber-200">Completá el destino y el paquete que cotizaste.</p>}
          <details open={!startedComplete}>
            <summary className="cursor-pointer text-sm font-bold text-white/80 hover:text-sky-300">Destino, paquete y servicio</summary>
            <div className="mt-3 grid grid-cols-2 gap-3 md:grid-cols-4">
              <Field label="Código postal" inputMode="text" value={form.postalCode} invalid={form.postalCode.trim() !== "" && !postal} onChange={set("postalCode")} />
              <Labeled label="Provincia"><AdminSelect title="Provincia de la cotización" searchable value={form.provinceCode} onChange={set("provinceCode")}><option value="">Elegir…</option>{PROVINCES.map(([code, name]) => <option key={code} value={code}>{name}</option>)}</AdminSelect></Labeled>
              <Field label="Localidad" inputMode="text" value={form.locality} placeholder="Opcional" onChange={set("locality")} />
              <Labeled label="Servicio"><AdminSelect title="Servicio de la cotización" value={form.service} onChange={set("service")}>{CORREO_SIM_SERVICES.map((value) => <option key={value} value={value}>{CORREO_SIM_SERVICE_LABELS[value]}</option>)}</AdminSelect></Labeled>
              <Labeled label="Entrega"><AdminSelect title="Entrega de la cotización" value={form.deliveryMode} onChange={set("deliveryMode")}>{CORREO_SIM_DELIVERY_MODES.map((value) => <option key={value} value={value}>{CORREO_SIM_DELIVERY_MODE_LABELS[value]}</option>)}</AdminSelect></Labeled>
              <Field label="Largo (cm)" value={form.length} onChange={set("length")} />
              <Field label="Ancho (cm)" value={form.width} onChange={set("width")} />
              <Field label="Alto (cm)" value={form.height} onChange={set("height")} />
              <Field label="Peso (g)" inputMode="numeric" value={form.weight} onChange={set("weight")} />
            </div>
          </details>
          <details data-quote-cost>
            <summary className="cursor-pointer text-sm font-bold text-white/80 hover:text-sky-300">Pedido, cobro y notas (opcional)</summary>
            <div className="mt-3 grid gap-3 sm:grid-cols-3">
              <Field label="Pedido" inputMode="text" value={form.orderRef} placeholder="Referencia" onChange={(value) => set("orderRef")(value.slice(0, 60))} />
              <Field label="Cobrado al cliente ($)" value={form.charged} placeholder="0 si fue gratis" invalid={form.charged.trim() !== "" && charged == null} onChange={set("charged")} />
              <Field label="Bonificado por BEYONIX ($)" value={form.bonus} invalid={form.bonus.trim() !== "" && bonus == null} onChange={set("bonus")} />
              <div className="sm:col-span-3"><Field label="Notas" inputMode="text" value={form.notes} onChange={set("notes")} /></div>
            </div>
          </details>
        </>}
        {comparison ? (
          <div className="space-y-3 border-t border-white/10 pt-4" data-comparison aria-live="polite">
            <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
              <KeyValue label="Calculado" value={formatCents(comparison.estimatedCents)} help={comparison.zoneName ?? "Sin zona asignada"} />
              <KeyValue label="Observado" value={formatCents(amount)} help={formatDate(form.observedOn)} />
              <KeyValue label="Diferencia" value={comparison.differenceCents == null ? "—" : formatSignedCents(comparison.differenceCents)} help={comparison.deviationBp == null ? undefined : formatDeviation(comparison.deviationBp)} />
              <KeyValue label="Peso facturable" value={formatKg(comparison.billableWeightG)} />
            </div>
            {cost ? <div className="grid grid-cols-2 gap-4 md:grid-cols-4" data-quote-commercial>
              <KeyValue label="Precio comercial" value={formatCents(cost.commercialCents)} help={cost.markupBp == null ? "Recargo no disponible" : `Con el recargo actual del ${formatBp(cost.markupBp)}`} />
              <KeyValue label="Peso volumétrico" value={formatKg(cost.volumetricWeightG)} />
              <KeyValue label="Cobro menos costo real" value={outcome?.customerDifferenceCents == null ? "—" : formatSignedCents(outcome.customerDifferenceCents)} help={outcome?.customerDifferenceCents == null ? "Falta lo cobrado" : undefined} />
              <KeyValue label="Bonificación" value={formatCents(outcome?.bonusCents)} help="Decisión comercial, no error de tarifa" />
            </div> : null}
            <AdminInfoBlock tone={comparison.cause.code === "exact" ? "success" : "warning"}>{comparison.cause.message}</AdminInfoBlock>
            {comparison.compatible.length > 0 && comparison.cause.code !== "exact" ? <p className="text-sm text-white/75">Compatible con: {comparison.compatible.map((item) => `${item.zoneName}, ${formatKg(item.minWeightG)} a ${formatKg(item.maxWeightG)}`).join("; ")}.</p> : null}
          </div>
        ) : null}
        {message ? <p role="alert" className="text-sm font-bold text-red-200">{message}</p> : null}
      </form>
    </AdminModal>
  )
}
