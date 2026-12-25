"use client"

import { useCallback, useEffect, useState } from "react"
import { LoaderCircle } from "lucide-react"

import { adminJson } from "@/app/admin/sections/facturacion-manual/manual-invoice-client"
import { AdminModal, AdminPrimaryButton, AdminSecondaryButton } from "../../components/admin-controls"

const OPERATIONS_API = "/api/admin/integrations/andreani/operations"
interface OperationsStatus { suspended: boolean; legacy: boolean; pendingOrders: number | null }

/** Cuántos pedidos ya vendidos quedan alcanzados por la suspensión. */
export function pendingOrdersText(count: number | null) {
  if (count === null) return "No pudimos contar cuántos pedidos ya vendidos esperan su envío Andreani."
  if (count === 0) return "Ahora no hay pedidos vendidos esperando su envío Andreani."
  return count === 1 ? "Hay 1 pedido ya vendido esperando su envío Andreani." : `Hay ${count} pedidos ya vendidos esperando su envío Andreani.`
}

/**
 * Suspensión excepcional de la creación de envíos Andreani. Es independiente
 * de la venta: dejar de vender no frena los pedidos ya confirmados; esto sí.
 */
export function AndreaniOperationsControl({ onChanged }: { onChanged?: () => void }) {
  const [status, setStatus] = useState<OperationsStatus | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")

  const load = useCallback(async () => {
    try {
      setStatus(await adminJson<OperationsStatus>(OPERATIONS_API))
      setError("")
    } catch {
      setError("No se pudo consultar si la creación de envíos está suspendida.")
    }
  }, [])
  useEffect(() => { void load() }, [load])

  const open = () => { setConfirming(true); void load() }
  const save = async () => {
    if (!status || saving) return
    setSaving(true)
    setError("")
    try {
      setStatus(await adminJson<OperationsStatus>(OPERATIONS_API, { method: "PATCH", body: JSON.stringify({ suspended: !status.suspended }) }))
      setConfirming(false)
      onChanged?.()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "No se pudo guardar el cambio.")
    } finally {
      setSaving(false)
    }
  }

  return (
    // "contents": el botón comparte la fila de acciones; los avisos, sólo si hay algo que avisar, ocupan su propia línea.
    <div className="contents" data-andreani-operations={status ? (status.suspended ? "suspended" : "active") : "loading"}>
      {status?.legacy ? <p className="w-full text-12px leading-5 text-amber-200">Falta aplicar la migración de Transportistas: por ahora, desactivar la venta también frena la creación de envíos.</p> : (
        <AdminSecondaryButton type="button" size="sm" disabled={!status || saving} onClick={open} data-andreani-operations-toggle>
          {saving ? <LoaderCircle className="size-3.5 animate-spin" /> : null}
          {status?.suspended ? "Reanudar envíos" : "Suspender envíos"}
        </AdminSecondaryButton>
      )}
      {status?.suspended ? <p className="w-full text-12px font-semibold leading-5 text-amber-200">Creación de envíos suspendida, también para pedidos ya vendidos.</p> : null}
      {error && !confirming ? <p role="alert" className="w-full text-12px font-semibold text-red-300">{error} <button type="button" className="cursor-pointer underline" onClick={() => void load()}>Reintentar</button></p> : null}
      <AdminModal open={confirming} title={status?.suspended ? "Reanudar la creación de envíos" : "Suspender la creación de envíos"} onClose={() => { if (!saving) setConfirming(false) }}
        footer={<div className="flex gap-2"><AdminSecondaryButton disabled={saving} onClick={() => setConfirming(false)}>Cancelar</AdminSecondaryButton><AdminPrimaryButton disabled={saving} onClick={() => void save()}>{saving ? "Guardando…" : status?.suspended ? "Reanudar" : "Suspender"}</AdminPrimaryButton></div>}>
        <p>{status?.suspended
          ? "Se podrán volver a crear envíos de pedidos y reclamos."
          : "Usalo sólo ante un problema con Andreani. Nadie podrá crear envíos nuevos, tampoco de pedidos y reclamos ya confirmados, hasta que lo reanudes. No cambia la venta ni el seguimiento, las etiquetas o las cancelaciones de envíos ya creados."}</p>
        {status ? <p className="mt-2 font-semibold" data-andreani-pending-orders>{pendingOrdersText(status.pendingOrders)}</p> : null}
        {error ? <p role="alert">{error}</p> : null}
      </AdminModal>
    </div>
  )
}
