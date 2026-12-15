"use client"

import { useCallback, useEffect, useState } from "react"
import { CheckCircle2, Mail, Upload } from "lucide-react"

import { AdminBadge, AdminButton, AdminPagination, AdminPrimaryButton, AdminSection, AdminTextarea, AdminTextInput } from "@/app/admin/components/admin-controls"
import { orderCode } from "@/lib/admin/dispatch"
import type { CorreoArgentinoDispatchAction, CorreoArgentinoDispatchRow, CorreoArgentinoDispatchStage, CorreoArgentinoDispatchView, CorreoArgentinoExceptionsPage, CorreoArgentinoInconsistency } from "@/lib/correo-argentino/dispatch"
import { dispatchRequest } from "./dispatch-request"

type BadgeTone = "neutral" | "info" | "success" | "warning" | "danger"

const STAGES: Record<CorreoArgentinoDispatchStage, { label: string; tone: BadgeTone }> = {
  preparation: { label: "En preparación", tone: "neutral" },
  ready: { label: "Lista para importar", tone: "info" },
  importing: { label: "Importando", tone: "info" },
  rejected: { label: "Rechazada: corregir y reintentar", tone: "warning" },
  uncertain: { label: "Resultado incierto", tone: "danger" },
  verification_required: { label: "Verificar en MiCorreo", tone: "danger" },
  conflict: { label: "Conflicto en MiCorreo", tone: "danger" },
  imported: { label: "Importada · falta seguimiento", tone: "warning" },
  tracking_registered: { label: "Con seguimiento", tone: "success" },
  inconsistent: { label: "Despacho inconsistente", tone: "danger" },
}

const SERVICE_LABELS = { clasico: "Clásico", expreso: "Expreso" } as const

const INCONSISTENCY_LABELS: Record<CorreoArgentinoInconsistency, string> = {
  no_import: "Marcado como despachado sin importación en MiCorreo",
  import_not_confirmed: "Marcado como despachado con la importación sin confirmar",
  missing_tracking: "Marcado como despachado sin seguimiento registrado en la importación",
  tracking_mismatch: "El seguimiento del pedido no coincide con el de la importación",
}

/**
 * Correo Argentino (API MiCorreo): importación, reconciliación de resultados
 * inciertos y registro del seguimiento. La etiqueta, la cancelación y el
 * número de envío no están en la API MiCorreo: se gestionan en la plataforma
 * MiCorreo. Sólo se muestra si hay pedidos de Correo Argentino.
 */
export function CorreoArgentinoDispatchPanel({ refreshSignal }: { refreshSignal?: unknown }) {
  const [orders, setOrders] = useState<CorreoArgentinoDispatchRow[] | null>(null)
  const [exceptionsPage, setExceptionsPage] = useState(1)
  const [exceptionsMeta, setExceptionsMeta] = useState<CorreoArgentinoExceptionsPage | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<number | null>(null)
  const [form, setForm] = useState<{ orderId: number; action: Exclude<CorreoArgentinoDispatchAction, "import">; note: string; trackingNumber: string } | null>(null)

  const load = useCallback(async () => {
    try {
      const data = await dispatchRequest<CorreoArgentinoDispatchView>(`/correo-argentino?exceptionsPage=${exceptionsPage}`)
      setOrders(data.orders)
      setExceptionsMeta(data.exceptions)
      // El servidor corrige una página fuera de rango.
      if (data.exceptions.page !== exceptionsPage) setExceptionsPage(data.exceptions.page)
      setError(null)
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "No se pudieron cargar los envíos de Correo Argentino.")
    }
  }, [exceptionsPage])

  useEffect(() => { void load() }, [load, refreshSignal])

  async function run(orderId: number, action: CorreoArgentinoDispatchAction, extra: { note?: string; trackingNumber?: string } = {}) {
    if (busyId !== null) return
    setBusyId(orderId)
    setNotice(null)
    setError(null)
    try {
      const response = await dispatchRequest<{ result?: { outcome: string; message?: string } }>("/correo-argentino", { orderId, action, ...extra })
      const outcome = response.result?.outcome
      setNotice(
        action !== "import" ? `${orderCode(orderId)}: operación registrada.`
          : outcome === "imported" || outcome === "already_imported" ? `${orderCode(orderId)}: importado en MiCorreo. Cargá el número de seguimiento desde MiCorreo.`
            : response.result?.message ? `${orderCode(orderId)}: ${response.result.message}`
              : `${orderCode(orderId)}: no se importó (${outcome === "not_eligible" ? "el pedido todavía no está listo" : outcome === "in_progress" ? "hay otra importación en curso" : "requiere verificación"}).`,
      )
      setForm(null)
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : "No se pudo completar la operación.")
    } finally {
      setBusyId(null)
      await load()
    }
  }

  if (!orders?.length && !error) return null

  // Entregados inconsistentes: fuera de la cola operativa, como excepción.
  const exceptionOrders = (orders ?? []).filter((order) => order.delivered)
  const queueOrders = (orders ?? []).filter((order) => !order.delivered)
  const renderOrder = (order: CorreoArgentinoDispatchRow) => {
    const stage = STAGES[order.stage]
    const busy = busyId === order.orderId
    const open = form?.orderId === order.orderId ? form : null
    return (
      <li key={order.orderId} className="rounded-xl border border-white/10 p-3" data-correo-argentino-order={order.orderId} data-stage={order.stage}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <p className="text-sm font-bold text-white">{orderCode(order.orderId)} · {order.customerName ?? "Sin nombre"}</p>
            <p className="text-xs text-white/65">
              {order.modality === "sucursal" ? `Sucursal ${order.branch?.name ?? ""} (${order.branch?.code ?? "?"})` : "Domicilio"}
              {order.service ? ` · ${SERVICE_LABELS[order.service]}` : ""} · {order.destination}
            </p>
            {order.trackingNumber && <p className="text-xs text-white/80">Seguimiento: <span data-correo-argentino-tracking="">{order.trackingNumber}</span></p>}
            {order.inconsistency && <p className="text-xs font-bold text-red-200" data-correo-argentino-inconsistency={order.inconsistency}>Motivo: {INCONSISTENCY_LABELS[order.inconsistency]}</p>}
            {order.pending.length > 0 && <p className="text-xs text-amber-200">Falta: {order.pending.join(" · ")}</p>}
            {order.lastError && order.stage !== "tracking_registered" && <p className="text-xs text-white/60">{order.lastError}</p>}
          </div>
          <AdminBadge tone={stage.tone} data-tone={stage.tone}>{stage.label}</AdminBadge>
        </div>
        {order.actions.length > 0 && !open && (
          <div className="mt-2 flex flex-wrap gap-2">
            {order.actions.includes("import") && (
              <AdminPrimaryButton size="sm" disabled={busyId !== null} icon={<Upload className="size-4" />} onClick={() => void run(order.orderId, "import")}>
                Importar en MiCorreo
              </AdminPrimaryButton>
            )}
            {order.actions.includes("confirm") && (
              <AdminButton size="sm" disabled={busyId !== null} icon={<CheckCircle2 className="size-4" />} onClick={() => setForm({ orderId: order.orderId, action: "confirm", note: "", trackingNumber: "" })}>
                Figura en MiCorreo
              </AdminButton>
            )}
            {order.actions.includes("release") && (
              <AdminButton size="sm" disabled={busyId !== null} onClick={() => setForm({ orderId: order.orderId, action: "release", note: "", trackingNumber: "" })}>
                No figura en MiCorreo
              </AdminButton>
            )}
            {order.actions.includes("tracking") && (
              <AdminButton size="sm" disabled={busyId !== null} onClick={() => setForm({ orderId: order.orderId, action: "tracking", note: "", trackingNumber: "" })}>
                Registrar seguimiento
              </AdminButton>
            )}
          </div>
        )}
        {open && (
          <form
            className="mt-3 space-y-2"
            data-correo-argentino-form={open.action}
            onSubmit={(event) => {
              event.preventDefault()
              void run(order.orderId, open.action, { note: open.note, trackingNumber: open.trackingNumber })
            }}
          >
            {open.action !== "tracking" && (
              <AdminTextarea
                title={open.action === "confirm" ? "Qué verificaste en MiCorreo (coinciden destinatario, servicio y bulto)" : "Qué verificaste en MiCorreo (el envío no existe)"}
                value={open.note}
                maxLength={500}
                onChange={(note) => setForm({ ...open, note })}
              />
            )}
            {open.action !== "release" && (
              <AdminTextInput
                title="Número de seguimiento (MiCorreo)"
                placeholder="Número de seguimiento"
                value={open.trackingNumber}
                maxLength={40}
                onChange={(trackingNumber) => setForm({ ...open, trackingNumber })}
              />
            )}
            <div className="flex gap-2">
              <AdminPrimaryButton size="sm" type="submit" disabled={busy}>Registrar</AdminPrimaryButton>
              <AdminButton size="sm" type="button" disabled={busy} onClick={() => setForm(null)}>Cancelar</AdminButton>
            </div>
          </form>
        )}
      </li>
    )
  }


  return (
    <AdminSection compact className="dispatch-surface" title="Correo Argentino · MiCorreo" icon={<Mail className="size-4" />} data-correo-argentino-dispatch="">
      {error && <div role="alert" className="mb-3 rounded-xl border border-red-500/35 bg-red-950 p-3 text-sm text-white">{error}</div>}
      {notice && <p role="status" className="mb-3 text-sm font-bold text-amber-200" data-correo-argentino-notice="">{notice}</p>}
      <p className="mb-3 text-xs text-white/60">
        Etiqueta, cancelación y número de envío se gestionan en la plataforma MiCorreo (la API no los ofrece). Un resultado incierto nunca se reenvía solo: verificalo en MiCorreo y confirmalo o liberalo.
      </p>
      {exceptionOrders.length > 0 && (
        <div className="mb-4 space-y-2" data-correo-argentino-exceptions="">
          <p role="alert" className="text-sm font-bold text-red-200">
            Excepciones ({exceptionsMeta?.total ?? exceptionOrders.length}): pedidos entregados sin importación confirmada o con seguimiento inconsistente. Su estado no se modifica; reconciliá en MiCorreo.
          </p>
          <ul className="space-y-2">{exceptionOrders.map(renderOrder)}</ul>
          {exceptionsMeta && exceptionsMeta.pageCount > 1 && (
            <AdminPagination page={exceptionsMeta.page} pageCount={exceptionsMeta.pageCount} onPageChange={setExceptionsPage} />
          )}
        </div>
      )}
      <ul className="space-y-2">{queueOrders.map(renderOrder)}</ul>
    </AdminSection>
  )
}
