"use client"

import { useCallback, useEffect, useState } from "react"
import { useRouter } from "next/navigation"
import { AlertTriangle, ExternalLink, FileText, IdCard, LoaderCircle, RefreshCw, ShieldAlert } from "lucide-react"

import { supabase } from "@/lib/supabase/client"
import { humanizeBillingError } from "@/lib/admin/billing-errors"
import { getArcaIssueBlockReason } from "@/lib/arca/configuration-view"
import { formatReceiverDocument, receiverDocTypeLabel, receiverVatConditionLabel } from "@/lib/arca/fiscal-receiver"
import { ArcaConfigurationPanel, useArcaConfigurationStatus } from "./arca-configuration-panel"
import { FiscalHistoryPanel } from "./fiscal-history-panel"
import { FiscalReceiverDialog } from "./fiscal-receiver-dialog"
import { InvoiceConflictDialog } from "./invoice-conflict-dialog"
import { VoucherEmailPanel } from "./voucher-email-panel"
import {
  adminPageClassName,
  AdminBadge,
  AdminEmptyState,
  AdminInfoBlock,
  AdminPageHeader,
  AdminPrimaryButton,
  AdminSearchInput,
  AdminSecondaryButton,
  AdminSkeleton,
  AdminTable,
  adminSurfaceLevel,
} from "../../components/admin-controls"
import { formatPrice } from "../productos/helpers"

interface PendingInvoiceOrder {
  id: number
  cliente_nombre?: string | null
  cliente_email?: string | null
  total: number
  paid_at?: string | null
  created_at: string
  payment_status?: string | null
  invoice_status?: "pending" | "processing" | "authorized" | "error" | null
  invoice_error?: string | null
  invoice_block_reason?: "fiscal_data_required" | "fiscal_data_invalid" | "reconciliation_conflict" | null
  invoice_requested_number?: number | null
  commercial_state?: "activa" | "cancelada" | "reintegro" | null
  is_test_order?: boolean | null
  fiscal_receiver_doc_type?: number | null
  fiscal_receiver_doc_number?: number | null
  fiscal_receiver_name?: string | null
  fiscal_receiver_vat_condition?: number | null
}

const BLOCK_REASON_LABELS: Readonly<Record<NonNullable<PendingInvoiceOrder["invoice_block_reason"]>, string>> = {
  fiscal_data_required: "Faltan datos fiscales",
  fiscal_data_invalid: "Datos fiscales inválidos",
  reconciliation_conflict: "Revisión de conciliación",
}

function getCommercialStateLabel(state?: PendingInvoiceOrder["commercial_state"]) {
  if (state === "cancelada") return "Venta cancelada"
  if (state === "reintegro") return "En reintegro"
  return null
}

function getFiscalReceiverText(order: PendingInvoiceOrder) {
  if (order.fiscal_receiver_doc_type == null || order.fiscal_receiver_doc_number == null) return ""
  const receiver = {
    docType: Number(order.fiscal_receiver_doc_type),
    docNumber: Number(order.fiscal_receiver_doc_number),
    name: order.fiscal_receiver_name ?? null,
    vatCondition: Number(order.fiscal_receiver_vat_condition),
  }
  return `${receiver.name ?? ""} · ${receiverDocTypeLabel(receiver.docType)} ${formatReceiverDocument(receiver)} · ${receiverVatConditionLabel(receiver.vatCondition)}`
}

type Notice = { type: "ok" | "error"; message: string } | null

function formatPublicOrderId(id: number) {
  return `BX-${1000 + id}`
}

function formatDate(value?: string | null) {
  if (!value) return "-"

  return new Intl.DateTimeFormat("es-AR", {
    dateStyle: "short",
    timeZone: "America/Argentina/Buenos_Aires",
  }).format(new Date(value))
}

function getInvoiceStatusLabel(status?: PendingInvoiceOrder["invoice_status"]) {
  if (status === "processing") return "Procesando"
  if (status === "error") return "Error"
  if (status === "pending") return "Pendiente"
  return "Pendiente"
}

function getInvoiceStatusTone(status?: PendingInvoiceOrder["invoice_status"]) {
  if (status === "processing") return "info"
  if (status === "error") return "danger"
  return "warning"
}

function getInvoiceErrorText(order: PendingInvoiceOrder) {
  // Bloqueos: el motivo lo redacta el servicio (sin datos técnicos) y es la instrucción a seguir.
  if (order.invoice_block_reason && order.invoice_error?.trim()) return order.invoice_error.trim()
  if (order.invoice_error?.trim()) return humanizeBillingError(order.invoice_error)
  if (order.invoice_status === "error") return "Error sin detalle registrado."
  return ""
}

export function AdminFacturacion() {
  const router = useRouter()
  const [activeTab, setActiveTab] = useState<"pending" | "invoice" | "credit_note">("pending")
  const [orders, setOrders] = useState<PendingInvoiceOrder[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState("")
  const [notice, setNotice] = useState<Notice>(null)
  const [search, setSearch] = useState("")
  const [issuingId, setIssuingId] = useState<number | null>(null)
  const [editingReceiver, setEditingReceiver] = useState<PendingInvoiceOrder | null>(null)
  const [resolvingConflict, setResolvingConflict] = useState<PendingInvoiceOrder | null>(null)
  const arca = useArcaConfigurationStatus()
  const issueBlockReason = getArcaIssueBlockReason(arca.status, arca.loadError)

  const loadOrders = useCallback(async ({ silent = false }: { silent?: boolean } = {}) => {
    try {
      if (!silent) setLoading(true)

      const {
        data: { session },
      } = await supabase.auth.getSession()

      if (!session?.access_token) {
        throw new Error("La sesión administrativa venció.")
      }

      const response = await fetch("/api/admin/facturacion", {
        signal: AbortSignal.timeout(25_000),
        headers: {
          Authorization: `Bearer ${session.access_token}`,
        },
      })
      const data = (await response.json()) as {
        orders?: PendingInvoiceOrder[]
        error?: string
      }

      if (!response.ok) {
        throw new Error(data.error || "No se pudieron cargar las facturas pendientes.")
      }

      setOrders(data.orders ?? [])
      setLoadError("")
    } catch (error) {
      setLoadError(error instanceof Error && /sesión/i.test(error.message) ? error.message : "No se pudieron cargar las facturas pendientes. Reintentá la consulta.")
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadOrders()
  }, [loadOrders])

  useEffect(() => {
    const channel = supabase
      .channel("admin-facturacion-live")
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "ordenes" },
        () => {
          void loadOrders({ silent: true })
        },
      )
      .subscribe()

    return () => {
      void supabase.removeChannel(channel)
    }
  }, [loadOrders])

  const filteredOrders = orders.filter((order) => {
    const normalizedSearch = search.trim().toLowerCase()
    if (!normalizedSearch) return true

    return [
      formatPublicOrderId(order.id),
      String(order.id),
      order.cliente_nombre ?? "",
      order.cliente_email ?? "",
      order.invoice_status ?? "",
      order.invoice_error ?? "",
      order.invoice_block_reason ? BLOCK_REASON_LABELS[order.invoice_block_reason] : "",
      getCommercialStateLabel(order.commercial_state) ?? "",
    ]
      .join(" ")
      .toLowerCase()
      .includes(normalizedSearch)
  })

  const handleIssueInvoice = async (order: PendingInvoiceOrder) => {
    if (issueBlockReason) return
    try {
      setIssuingId(order.id)
      setNotice(null)

      const {
        data: { session },
      } = await supabase.auth.getSession()

      if (!session?.access_token) {
        throw new Error("La sesión administrativa venció.")
      }

      const response = await fetch(`/api/admin/orders/${order.id}/invoice`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${session.access_token}`,
        },
      })
      const data = (await response.json()) as { error?: string; code?: string }

      if (!response.ok) {
        // El servidor rechazó por configuración: refresca el panel ARCA.
        if (response.status === 503) void arca.reload()
        if (data.code === "INVOICE_BLOCKED" && data.error) {
          setNotice({ type: "error", message: data.error })
          await loadOrders({ silent: true })
          return
        }
        throw new Error(data.error || "No se pudo emitir la factura.")
      }

      setNotice({
        type: "ok",
        message: `Factura emitida para el pedido ${formatPublicOrderId(order.id)}.`,
      })
      await loadOrders({ silent: true })
    } catch (error) {
      setNotice({
        type: "error",
        message:
          error instanceof Error
            ? humanizeBillingError(error)
            : "No se pudo emitir la factura.",
      })
      await loadOrders({ silent: true })
    } finally {
      setIssuingId(null)
    }
  }

  return (
    <section className={adminPageClassName}>
      <AdminPageHeader
        eyebrow="Facturación"
        title="Facturación"
        description={activeTab === "pending" ? "Ventas cobradas que necesitan Factura C, incluidas las canceladas o en reintegro." : "Comprobantes fiscales emitidos y consultables."}
        actions={activeTab === "pending" ?
          <div className="w-full min-w-80 sm:w-96">
            <AdminSearchInput
            title="Buscar factura pendiente"
            ariaLabel="Buscar factura pendiente"
            name="bx_fiscal_pending_search"
            autoComplete="off"
            value={search}
            placeholder="Buscar pedido, cliente o error"
            onChange={setSearch}
          />
          </div> : undefined
        }
      />

      <ArcaConfigurationPanel
        status={arca.status}
        loadError={arca.loadError}
        issueBlockReason={issueBlockReason}
      />

      {notice && (
        <AdminInfoBlock
          role="status"
          tone={notice.type === "ok" ? "success" : "danger"}
          icon={notice.type === "error" ? <AlertTriangle className="size-4" /> : null}
        >
          {notice.message}
        </AdminInfoBlock>
      )}

      <div role="tablist" aria-label="Secciones de Facturación" className="flex flex-wrap gap-2">
        {([
          ["pending", "Pendientes"],
          ["invoice", "Facturas"],
          ["credit_note", "Notas de crédito"],
        ] as const).map(([value, label]) => (
          <button key={value} type="button" role="tab" aria-selected={activeTab === value} onClick={() => setActiveTab(value)} className={`min-h-9 rounded-lg border px-3 py-1.5 text-sm font-bold transition-colors ${activeTab === value ? "border-sky-300/45 bg-sky-400/14 text-white" : "border-white/10 bg-white/4 text-white/65 hover:bg-white/8"}`}>{label}</button>
        ))}
      </div>

      {activeTab === "pending" ? <section data-arca-pending-surface className={`${adminSurfaceLevel.section} rounded-2xl border border-white/10 bg-white/3 p-3 sm:p-4`}>
        <h2 className="mb-3 px-1 text-sm font-black text-white">Pedidos pendientes</h2>
      <AdminTable className={adminSurfaceLevel.card}>
        <div className="hidden grid-cols-[1fr_1.8fr_1fr_1fr_1fr_1.8fr] gap-3 border-b border-white/8 px-4 py-3 text-11px font-black uppercase tracking-wide text-white/55 xl:grid">
          <span>Pedido</span>
          <span>Cliente</span>
          <span>Total</span>
          <span>Fecha de pago</span>
          <span>Estado</span>
          <span className="text-right">Acción</span>
        </div>

        {loading ? (
          <AdminSkeleton rows={8} className="p-3" />
        ) : loadError ? (
          <div role="alert" className="p-6 text-center"><p>{loadError}</p><AdminSecondaryButton className="mt-3" onClick={() => void loadOrders()}>Reintentar carga</AdminSecondaryButton></div>
        ) : filteredOrders.length === 0 ? (
          <AdminEmptyState
            icon={<FileText className="size-5" />}
            title="No hay facturas pendientes para los filtros seleccionados."
            className="rounded-none border-0 bg-transparent shadow-none"
          />
        ) : (
          <div className="divide-y divide-white/8">
            {filteredOrders.map((order) => {
              const isIssuing = issuingId === order.id
              const canRetry = order.invoice_status === "error"
              const isProcessing = order.invoice_status === "processing"
              const needsFiscalData =
                order.invoice_block_reason === "fiscal_data_required" || order.invoice_block_reason === "fiscal_data_invalid"
              const actionDisabled = isIssuing || isProcessing || Boolean(issueBlockReason) || needsFiscalData
              const errorText = getInvoiceErrorText(order)
              const commercialLabel = getCommercialStateLabel(order.commercial_state)
              const receiverText = getFiscalReceiverText(order)
              // El receptor queda fijo al pedir número a ARCA.
              const canEditReceiver = !isProcessing && order.invoice_requested_number == null

              return (
                <div
                  key={order.id}
                  className="grid gap-2 px-4 py-3 text-sm text-white/78 transition-colors hover:bg-white/3 xl:grid-cols-[1fr_1.8fr_1fr_1fr_1fr_1.8fr] xl:items-center"
                >
                  <div>
                    <p className="text-11px font-bold uppercase text-white/42 xl:hidden">Pedido</p>
                    <p className="font-black text-white">{formatPublicOrderId(order.id)}</p>
                  </div>

                  <div className="min-w-0">
                    <p className="text-11px font-bold uppercase text-white/42 xl:hidden">Cliente</p>
                    <p className="truncate font-semibold text-white">
                      {order.cliente_nombre || "Sin nombre"}
                    </p>
                    <p className="truncate text-xs text-white/45">
                      {order.cliente_email || "Sin email"}
                    </p>
                  </div>

                  <div>
                    <p className="text-11px font-bold uppercase text-white/42 xl:hidden">Total</p>
                    <p className="font-black text-white">{formatPrice(Number(order.total ?? 0))}</p>
                  </div>

                  <div>
                    <p className="text-11px font-bold uppercase text-white/42 xl:hidden">
                      Fecha de pago
                    </p>
                    <p>{formatDate(order.paid_at || order.created_at)}</p>
                  </div>

                  <div>
                    <p className="text-11px font-bold uppercase text-white/42 xl:hidden">Estado</p>
                    <div className="flex flex-wrap gap-1.5">
                      <AdminBadge tone={getInvoiceStatusTone(order.invoice_status)}>
                        {getInvoiceStatusLabel(order.invoice_status)}
                      </AdminBadge>
                      {order.invoice_block_reason && (
                        <AdminBadge tone="danger" data-arca-block-reason={order.invoice_block_reason}>
                          {BLOCK_REASON_LABELS[order.invoice_block_reason]}
                        </AdminBadge>
                      )}
                      {commercialLabel && (
                        <AdminBadge tone="neutral" data-arca-commercial-state={order.commercial_state}>
                          {commercialLabel}
                        </AdminBadge>
                      )}
                    </div>
                    {errorText && (
                      <p className="mt-1 line-clamp-2 text-xs leading-5 text-red-200/78 xl:hidden">
                        {errorText}
                      </p>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2 xl:justify-end">
                    <AdminPrimaryButton
                      disabled={actionDisabled}
                      size="sm"
                      title={issueBlockReason ?? (needsFiscalData ? "Completá los datos fiscales del receptor." : undefined)}
                      data-arca-issue-button
                      onClick={() => void handleIssueInvoice(order)}
                    >
                      {isIssuing || isProcessing ? (
                        <LoaderCircle className="size-4 animate-spin" />
                      ) : canRetry ? (
                        <RefreshCw className="size-4" />
                      ) : (
                        <FileText className="size-4" />
                      )}
                      {isIssuing || isProcessing
                        ? "Procesando..."
                        : canRetry
                          ? "Reintentar emisión"
                          : "Emitir factura"}
                    </AdminPrimaryButton>

                    {order.invoice_block_reason === "reconciliation_conflict" && !isProcessing && (
                      <AdminSecondaryButton size="sm" data-arca-conflict-button onClick={() => setResolvingConflict(order)}>
                        <ShieldAlert className="size-4" />
                        Resolver conflicto
                      </AdminSecondaryButton>
                    )}

                    {canEditReceiver && (
                      <AdminSecondaryButton size="sm" data-arca-fiscal-receiver-button onClick={() => setEditingReceiver(order)}>
                        <IdCard className="size-4" />
                        {needsFiscalData ? "Completar datos fiscales" : "Datos fiscales"}
                      </AdminSecondaryButton>
                    )}

                    <AdminSecondaryButton
                      size="sm"
                      onClick={() => router.push(`/admin/pedidos/${order.id}?tab=pago`)}
                    >
                      <ExternalLink className="size-4" />
                      Ver pedido
                    </AdminSecondaryButton>
                  </div>

                  {receiverText && (
                    <p className="min-w-0 truncate text-xs text-white/55 xl:col-span-6">
                      <span className="font-black text-white/70">Receptor fiscal informado: </span>
                      {receiverText}
                    </p>
                  )}

                  {errorText && (
                    <div className="min-w-0 rounded-lg border border-red-300/12 bg-red-400/5 px-3 py-2 text-xs leading-5 text-red-100/80 xl:col-span-6">
                      <span className="font-black text-red-100">Último error ARCA: </span>
                      {errorText}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </AdminTable>
      </section> : <FiscalHistoryPanel key={activeTab} kind={activeTab} />}

      {activeTab === "pending" && <VoucherEmailPanel />}

      {resolvingConflict && (
        <InvoiceConflictDialog
          orderId={resolvingConflict.id}
          orderLabel={formatPublicOrderId(resolvingConflict.id)}
          onClose={() => setResolvingConflict(null)}
          onResolved={(action) => {
            setResolvingConflict(null)
            setNotice({
              type: "ok",
              message: action === "adopt"
                ? `Se adoptó el CAE de ARCA para el pedido ${formatPublicOrderId(resolvingConflict.id)}.`
                : `Número liberado: el pedido ${formatPublicOrderId(resolvingConflict.id)} pedirá un número nuevo al emitir.`,
            })
            void loadOrders({ silent: true })
          }}
        />
      )}

      {editingReceiver && (
        <FiscalReceiverDialog
          orderLabel={formatPublicOrderId(editingReceiver.id)}
          orderId={editingReceiver.id}
          total={Number(editingReceiver.total ?? 0)}
          initial={editingReceiver.fiscal_receiver_doc_type != null ? {
            docType: editingReceiver.fiscal_receiver_doc_type,
            docNumber: editingReceiver.fiscal_receiver_doc_number ?? null,
            name: editingReceiver.fiscal_receiver_name ?? null,
            vatCondition: editingReceiver.fiscal_receiver_vat_condition ?? null,
          } : null}
          onClose={() => setEditingReceiver(null)}
          onSaved={() => {
            setEditingReceiver(null)
            setNotice({ type: "ok", message: `Datos fiscales guardados para el pedido ${formatPublicOrderId(editingReceiver.id)}.` })
            void loadOrders({ silent: true })
          }}
        />
      )}
    </section>
  )
}
