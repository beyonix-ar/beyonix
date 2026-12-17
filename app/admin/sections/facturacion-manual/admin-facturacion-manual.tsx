"use client"

import { useCallback, useEffect, useState } from "react"
import { Plus, ReceiptText, RefreshCw } from "lucide-react"

import { formatReceiverDocument } from "@/lib/arca/fiscal-receiver"
import {
  MANUAL_INVOICE_CHANNEL_LABELS,
  MANUAL_INVOICE_STATUS_LABELS,
  manualInvoiceCode,
  type ManualInvoiceStatus,
} from "@/lib/arca/manual-invoice"
import {
  adminPageClassName,
  AdminBadge,
  AdminEmptyState,
  AdminInfoBlock,
  AdminPageHeader,
  AdminPagination,
  AdminPrimaryButton,
  AdminSearchInput,
  AdminSecondaryButton,
  AdminSection,
  AdminSelect,
  AdminSkeleton,
} from "../../components/admin-controls"
import { formatPrice } from "../productos/helpers"
import {
  adminJson,
  formatArgentinaDate,
  formatVoucherNumber,
  type ManualInvoiceDetail,
  type ManualInvoiceListItem,
} from "./manual-invoice-client"
import { ManualInvoiceDetailModal, manualInvoiceStatusTone } from "./manual-invoice-detail"
import { ManualInvoiceEditor } from "./manual-invoice-editor"

const STATUS_FILTERS: Array<{ value: "" | ManualInvoiceStatus; label: string }> = [
  { value: "", label: "Todos los estados" },
  { value: "authorized", label: "Autorizadas" },
  { value: "draft", label: "Borradores" },
  { value: "pending", label: "Confirmadas sin emitir" },
  { value: "error", label: "Con error" },
  { value: "discarded", label: "Descartadas" },
]

type Editor = { detail: ManualInvoiceDetail | null } | null

/**
 * Admin > Facturación manual: Factura C de ventas externas (presencial,
 * WhatsApp, Instagram, Mercado Libre u otro canal) sin cuenta de cliente ni
 * pedido. Comparte numeración, ARCA, PDF y correo con la facturación de
 * pedidos; los comprobantes aparecen también en Facturación > Historial.
 */
export function AdminFacturacionManual() {
  const [items, setItems] = useState<ManualInvoiceListItem[]>([])
  const [total, setTotal] = useState(0)
  const [pageSize, setPageSize] = useState(25)
  const [page, setPage] = useState(1)
  const [status, setStatus] = useState<"" | ManualInvoiceStatus>("")
  const [search, setSearch] = useState("")
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const [reload, setReload] = useState(0)
  const [editor, setEditor] = useState<Editor>(null)
  const [openId, setOpenId] = useState<string | null>(null)
  const [notice, setNotice] = useState<{ message: string; ok: boolean } | null>(null)

  useEffect(() => {
    // Enlace desde Facturación > Historial (?factura=<uuid>).
    const linked = new URLSearchParams(window.location.search).get("factura")
    if (linked && /^[0-9a-f-]{36}$/i.test(linked)) setOpenId(linked)
  }, [])

  useEffect(() => {
    let active = true
    const timer = window.setTimeout(() => {
      const params = new URLSearchParams({ page: String(page) })
      if (status) params.set("status", status)
      if (search.trim()) params.set("q", search.trim())
      setLoading(true)
      adminJson<{ invoices: ManualInvoiceListItem[]; total: number; pageSize: number }>(`/api/admin/manual-invoices?${params}`)
        .then((data) => {
          if (!active) return
          setItems(data.invoices)
          setTotal(data.total)
          setPageSize(data.pageSize)
          setError("")
        })
        .catch((cause: unknown) => { if (active) setError(cause instanceof Error ? cause.message : "No se pudieron cargar las facturas.") })
        .finally(() => { if (active) setLoading(false) })
    }, 250)
    return () => { active = false; window.clearTimeout(timer) }
  }, [page, reload, search, status])

  const refresh = useCallback(() => setReload((value) => value + 1), [])

  return (
    <div className={adminPageClassName}>
      <AdminPageHeader
        eyebrow="Facturación"
        title="Facturación manual"
        description="Factura C para ventas externas sin pedido ni cuenta de cliente. Usa la misma numeración, ARCA, PDF y correo que la facturación de pedidos."
        actions={
          <AdminPrimaryButton onClick={() => setEditor({ detail: null })}>
            <Plus className="size-4" />
            Nueva factura manual
          </AdminPrimaryButton>
        }
      />

      <AdminSection
        icon={<ReceiptText className="size-4" />}
        title="Facturas manuales"
        description="Borradores, emitidas y pendientes. Las autorizadas también figuran en Facturación > Historial como «Venta externa»."
        actions={<AdminSecondaryButton size="sm" onClick={refresh}><RefreshCw className="size-4" />Actualizar</AdminSecondaryButton>}
      >
        <div className="mb-4 grid gap-3 sm:grid-cols-[minmax(0,1fr)_240px]">
          <AdminSearchInput title="Buscar factura manual" placeholder="FM-…, número de factura, receptor o documento" value={search} onChange={(value) => { setSearch(value); setPage(1) }} />
          <AdminSelect title="Estado" value={status} onChange={(value) => { setStatus(value as "" | ManualInvoiceStatus); setPage(1) }}>
            {STATUS_FILTERS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </AdminSelect>
        </div>
        {error && <AdminInfoBlock tone="danger" role="alert">{error}</AdminInfoBlock>}
        {loading && !items.length ? <AdminSkeleton rows={4} /> : !items.length ? (
          <AdminEmptyState icon={<ReceiptText className="size-5" />} title="Todavía no hay facturas manuales con estos filtros." />
        ) : (
          <div className="divide-y divide-white/8">
            {items.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setOpenId(item.id)}
                className="grid w-full grid-cols-2 gap-x-3 gap-y-1 px-2 py-3 text-left text-xs text-white/75 transition hover:bg-white/4 md:grid-cols-[1fr_1.2fr_1.6fr_.9fr_.9fr_1fr] md:items-center"
              >
                <span><span className="block text-10px uppercase text-white/45">{manualInvoiceCode(item.invoice_code)}</span><strong className="text-white">{item.status === "authorized" ? `FC ${formatVoucherNumber(item.voucher_point, item.voucher_number)}` : "Sin número"}</strong>{item.arca_environment === "homologation" && <span className="ml-1 text-amber-200">· prueba</span>}</span>
                <span><AdminBadge tone={manualInvoiceStatusTone(item.status)}>{MANUAL_INVOICE_STATUS_LABELS[item.status]}</AdminBadge></span>
                <span className="min-w-0"><span className="block truncate font-semibold text-white">{item.receiver_name ?? "Consumidor final"}</span><span className="block truncate text-white/55">{formatReceiverDocument({ docType: Number(item.receiver_doc_type), docNumber: Number(item.receiver_doc_number), name: item.receiver_name, vatCondition: 5 })}</span></span>
                <span>{MANUAL_INVOICE_CHANNEL_LABELS[item.channel]}<span className="block text-white/55">{formatArgentinaDate(item.sale_date)}</span></span>
                <strong className="text-white">{formatPrice(Number(item.total))}</strong>
                <span className="truncate text-white/55" title={item.invoice_error ?? undefined}>{item.invoice_error ?? (item.sale_mode === "existing_sale" ? "Venta ya registrada" : item.stock_effect === "consume" ? "Descuenta stock" : "Sin stock")}</span>
              </button>
            ))}
          </div>
        )}
        {total > pageSize && <AdminPagination className="mt-4" page={page} pageCount={Math.ceil(total / pageSize)} onPageChange={setPage} />}
      </AdminSection>

      {editor && (
        <ManualInvoiceEditor
          initial={editor.detail}
          onClose={() => { setEditor(null); refresh() }}
          onIssued={(invoiceId, message, ok) => {
            setEditor(null)
            setNotice({ message, ok })
            setOpenId(invoiceId)
            refresh()
          }}
        />
      )}

      {openId && !editor && (
        <ManualInvoiceDetailModal
          key={openId}
          invoiceId={openId}
          notice={notice}
          onClose={() => { setOpenId(null); setNotice(null) }}
          onEditDraft={(detail) => { setOpenId(null); setNotice(null); setEditor({ detail }) }}
          onChanged={refresh}
        />
      )}
    </div>
  )
}
