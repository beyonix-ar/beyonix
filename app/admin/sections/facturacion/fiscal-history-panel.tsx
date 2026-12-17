"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import { useRouter } from "next/navigation"
import { Download, ExternalLink, FileText, LoaderCircle } from "lucide-react"

import { supabase } from "@/lib/supabase/client"
import {
  argentinaToday,
  FISCAL_EXPORT_LIMIT,
  type FiscalDocument,
  type FiscalKind,
  type FiscalPeriod,
} from "@/lib/arca/fiscal-history"
import { formatPrice } from "../productos/helpers"
import { AdminDatePicker } from "../../components/admin-date-picker"
import {
  AdminBadge,
  AdminEmptyState,
  AdminPrimaryButton,
  AdminSearchInput,
  AdminSelect,
  AdminSecondaryButton,
  AdminSkeleton,
  AdminTextInput,
  adminSurfaceLevel,
} from "../../components/admin-controls"

const MONTHS = ["Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio", "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre"]

type Filters = {
  search: string
  number: string
  order: string
  client: string
  document: string
  from: string
  to: string
  cae: string
  amount: string
  status: string
  source: string
}

const EMPTY_FILTERS: Filters = { search: "", number: "", order: "", client: "", document: "", from: "", to: "", cae: "", amount: "", status: "", source: "" }

function documentDate(day: string) {
  return new Intl.DateTimeFormat("es-AR", { dateStyle: "long", timeZone: "UTC" }).format(new Date(`${day}T12:00:00Z`))
}

function number(point: number, voucher: number) {
  return `${String(point).padStart(4, "0")}-${String(voucher).padStart(8, "0")}`
}

function filenameFromResponse(response: Response, fallback: string) {
  return response.headers.get("content-disposition")?.match(/filename="([^"]+)"/)?.[1] ?? fallback
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement("a")
  link.href = url
  link.download = filename
  document.body.append(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
}

async function adminRequest(path: string, init: RequestInit = {}) {
  const { data: { session } } = await supabase.auth.getSession()
  if (!session?.access_token) throw new Error("La sesión administrativa venció.")
  const headers = new Headers(init.headers)
  headers.set("Authorization", `Bearer ${session.access_token}`)
  return fetch(path, { ...init, headers })
}

function groupedByDay(items: FiscalDocument[]) {
  const groups = new Map<string, FiscalDocument[]>()
  for (const item of items) groups.set(item.day, [...(groups.get(item.day) ?? []), item])
  return [...groups.entries()].sort(([a], [b]) => b.localeCompare(a))
}

export function FiscalHistoryPanel({ kind }: { kind: FiscalKind }) {
  const router = useRouter()
  const today = useMemo(() => argentinaToday(), [])
  const [period, setPeriod] = useState<FiscalPeriod>("today")
  const [year, setYear] = useState(Number(today.slice(0, 4)))
  const [month, setMonth] = useState(Number(today.slice(5, 7)))
  const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS)
  const [appliedFilters, setAppliedFilters] = useState<Filters>(EMPTY_FILTERS)
  const [page, setPage] = useState(1)
  const [items, setItems] = useState<FiscalDocument[]>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const [loadFailed, setLoadFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(() => new Set())

  const title = kind === "invoice" ? "Facturas C" : "Notas de Crédito C"
  const selectedLabel = kind === "invoice" ? "facturas" : "notas de crédito"
  const selectedCountLabel = kind === "invoice"
    ? selected.size === 1 ? "factura seleccionada" : "facturas seleccionadas"
    : selected.size === 1 ? "nota de crédito seleccionada" : "notas de crédito seleccionadas"

  // Un filtro con texto pasa a "todos los períodos" JUNTO con el filtro, en
  // el mismo render: una sola consulta por búsqueda (antes el período cambiaba
  // al tipear y disparaba una consulta sin filtro, y otra a los 300 ms).
  const widenPeriodOnApply = useRef(false)
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setAppliedFilters(filters)
      setPage(1)
      if (widenPeriodOnApply.current) setPeriod("all")
      widenPeriodOnApply.current = false
    }, 300)
    return () => window.clearTimeout(timer)
  }, [filters])

  useEffect(() => { setSelected(new Set()) }, [period, year, month, appliedFilters])

  const query = useMemo(() => {
    const params = new URLSearchParams({ kind, period, year: String(year), month: String(month), page: String(page) })
    for (const [key, value] of Object.entries(appliedFilters)) if (value.trim()) params.set(key, value.trim())
    return params
  }, [kind, period, year, month, page, appliedFilters])

  useEffect(() => {
    const controller = new AbortController()
    let current = true
    setLoading(true)
    setError("")
    setLoadFailed(false)
    const load = async () => {
      try {
        const response = await adminRequest(`/api/admin/facturacion/history?${query}`, { signal: controller.signal })
        const result = await response.json() as { items?: FiscalDocument[]; total?: number; error?: string }
        if (!response.ok || !result.items) throw new Error(result.error || "No se pudo cargar el historial fiscal.")
        if (!current) return
        setItems(result.items)
        setTotal(result.total ?? 0)
      } catch (cause) {
        if (!current) return
        setError(cause instanceof Error ? cause.message : "No se pudo cargar el historial fiscal.")
        setLoadFailed(true)
        setItems([])
        setTotal(0)
      } finally {
        if (current) setLoading(false)
      }
    }
    void load()
    return () => { current = false; controller.abort() }
  }, [query])

  const changeFilter = (name: keyof Filters, value: string) => {
    setFilters((current) => ({ ...current, [name]: value }))
    if (value.trim()) widenPeriodOnApply.current = true
  }
  // Elegir mes/año a mano manda sobre el "todos los períodos" pendiente de una búsqueda.
  const clearDateRange = () => {
    widenPeriodOnApply.current = false
    setFilters((current) => current.from || current.to ? { ...current, from: "", to: "" } : current)
  }
  const groups = groupedByDay(items)
  const visibleIds = items.map((item) => item.id)
  const allVisibleSelected = visibleIds.length > 0 && visibleIds.every((id) => selected.has(id))

  const toggleIds = (ids: string[]) => {
    setSelected((current) => {
      const next = new Set(current)
      if (ids.every((id) => next.has(id))) ids.forEach((id) => next.delete(id))
      else ids.forEach((id) => next.add(id))
      return next
    })
  }

  const selectDay = async (day: string) => {
    setBusy(true)
    setError("")
    try {
      const params = new URLSearchParams(query)
      params.set("ids", "1")
      params.set("day", day)
      const response = await adminRequest(`/api/admin/facturacion/history?${params}`)
      const result = await response.json() as { ids?: string[]; error?: string }
      if (!response.ok || !result.ids) throw new Error(result.error || "No se pudo seleccionar el día.")
      toggleIds(result.ids)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "No se pudo seleccionar el día.")
    } finally {
      setBusy(false)
    }
  }

  const exportDocuments = async (scope: "selected" | "month") => {
    if (scope === "selected" && !selected.size) return
    setBusy(true)
    setError("")
    try {
      const response = await adminRequest("/api/admin/facturacion/export", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(scope === "selected"
          ? { kind, scope, ids: [...selected] }
          : { kind, scope, year, month }),
      })
      if (!response.ok) {
        const result = await response.json() as { error?: string }
        throw new Error(result.error || "No se pudo preparar la descarga.")
      }
      const extension = response.headers.get("content-type")?.includes("application/pdf") ? "pdf" : "zip"
      downloadBlob(await response.blob(), filenameFromResponse(response, `${selectedLabel}.${extension}`))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "No se pudo descargar el comprobante.")
    } finally {
      setBusy(false)
    }
  }

  const singlePdf = async (item: FiscalDocument, preview: boolean) => {
    const tab = preview ? window.open("about:blank", "_blank") : null
    setBusy(true)
    setError("")
    try {
      const params = new URLSearchParams()
      let url: string
      if (item.source === "manual" && item.manual_invoice_id) {
        params.set("kind", kind)
        if (kind === "credit_note") params.set("note", item.id.slice(2))
        url = `/api/admin/manual-invoices/${item.manual_invoice_id}/pdf?${params}`
      } else {
        if (kind === "credit_note") { params.set("type", "credit_note"); params.set("note", item.id) }
        url = `/api/admin/orders/${item.order_id}/invoice/pdf?${params}`
      }
      const response = await adminRequest(url)
      if (!response.ok) throw new Error("No se pudo obtener el comprobante.")
      const blob = await response.blob()
      if (preview && tab) {
        const url = URL.createObjectURL(blob)
        tab.location.href = url
        window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
      } else {
        downloadBlob(blob, filenameFromResponse(response, `${selectedLabel}.pdf`))
      }
    } catch (cause) {
      tab?.close()
      setError(cause instanceof Error ? cause.message : "No se pudo obtener el comprobante.")
    } finally {
      setBusy(false)
    }
  }

  return (
    <section data-fiscal-history={kind} className={`${adminSurfaceLevel.section} min-w-0 rounded-2xl border border-white/10 bg-white/3 p-3 sm:p-5`}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div><h2 className="text-sm font-black text-white">{title}</h2><p className="mt-1 text-xs text-white/55">{loading ? "Cargando historial fiscal..." : loadFailed ? "No se pudo cargar el historial fiscal." : `Historial fiscal persistido · ${total} comprobantes en este resultado`}</p></div>
        <div className="flex flex-wrap gap-2" aria-label="Período fiscal">
          {(["today", "month", "all"] as const).map((value) => (
            <AdminSecondaryButton key={value} size="sm" aria-pressed={period === value} onClick={() => {
              if (value === "month") { const currentDay = argentinaToday(); setYear(Number(currentDay.slice(0, 4))); setMonth(Number(currentDay.slice(5, 7))) }
              if (value !== "all") clearDateRange()
              widenPeriodOnApply.current = false
              setPeriod(value); setPage(1)
            }}>{value === "today" ? "Hoy" : value === "month" ? "Este mes" : "Historial"}</AdminSecondaryButton>
          ))}
        </div>
      </div>

      <div className="mt-4 flex flex-wrap items-end gap-2 rounded-xl border border-white/10 bg-white/2 p-2.5">
        <div className="min-w-48 flex-1 sm:max-w-sm"><AdminSearchInput title="Búsqueda general" ariaLabel="Buscar comprobantes" name={`bx_fiscal_${kind}_search`} autoComplete="off" value={filters.search} placeholder="Número, pedido, cliente, CAE..." onChange={(value) => changeFilter("search", value)} /></div>
        <div className="w-36">
          <AdminSelect title="Mes" ariaLabel="Mes fiscal" value={String(month)} compact wrapperClassName="w-36" onChange={(value) => { clearDateRange(); setMonth(Number(value)); setPeriod("month"); setPage(1) }}>
            {MONTHS.map((name, index) => <option key={name} value={String(index + 1)}>{name}</option>)}
          </AdminSelect>
        </div>
        <div className="flex items-center gap-1 text-xs font-semibold text-white/70">
          <AdminSecondaryButton size="sm" aria-label="Año anterior" onClick={() => { clearDateRange(); setYear((value) => Math.max(2000, value - 1)); setPeriod("month"); setPage(1) }}>‹</AdminSecondaryButton>
          <span aria-label="Año fiscal" className="min-w-12 text-center">{year}</span>
          <AdminSecondaryButton size="sm" aria-label="Año siguiente" onClick={() => { clearDateRange(); setYear((value) => Math.min(2100, value + 1)); setPeriod("month"); setPage(1) }}>›</AdminSecondaryButton>
        </div>
        <AdminSecondaryButton size="sm" disabled={busy} onClick={() => void exportDocuments("month")}><Download className="size-4" />Descargar mes completo</AdminSecondaryButton>
      </div>

      <details className="mt-3 rounded-xl border border-white/10 bg-white/2 px-3 py-2 text-xs text-white/70">
        <summary className="cursor-pointer font-bold">Filtros</summary>
        <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
          <AdminTextInput title="Número de comprobante" ariaLabel="Número de comprobante" name={`bx_fiscal_${kind}_number`} autoComplete="off" value={filters.number} placeholder="Número" onChange={(value) => changeFilter("number", value)} />
          <AdminTextInput title="Pedido" ariaLabel="Pedido" name={`bx_fiscal_${kind}_order`} autoComplete="off" value={filters.order} placeholder="Pedido" onChange={(value) => changeFilter("order", value)} />
          <AdminTextInput title="Cliente" ariaLabel="Cliente" name={`bx_fiscal_${kind}_client`} autoComplete="off" value={filters.client} placeholder="Cliente" onChange={(value) => changeFilter("client", value)} />
          <AdminTextInput title="Documento" ariaLabel="Documento" name={`bx_fiscal_${kind}_document`} autoComplete="off" value={filters.document} placeholder="DNI o documento" onChange={(value) => changeFilter("document", value)} />
          <AdminDatePicker title="Fecha desde" ariaLabel="Fecha desde" name={`bx_fiscal_${kind}_from`} value={filters.from} placeholder="Desde" onChange={(value) => changeFilter("from", value)} />
          <AdminDatePicker title="Fecha hasta" ariaLabel="Fecha hasta" name={`bx_fiscal_${kind}_to`} value={filters.to} placeholder="Hasta" onChange={(value) => changeFilter("to", value)} />
          <AdminTextInput title="CAE" ariaLabel="CAE" name={`bx_fiscal_${kind}_cae`} autoComplete="off" value={filters.cae} placeholder="CAE" onChange={(value) => changeFilter("cae", value)} />
          <AdminTextInput title="Importe" ariaLabel="Importe" name={`bx_fiscal_${kind}_amount`} autoComplete="off" value={filters.amount} placeholder="Importe" type="number" min="0" step="0.01" onChange={(value) => changeFilter("amount", value)} />
          <AdminSelect title="Estado" ariaLabel="Estado" value={filters.status} compact onChange={(value) => changeFilter("status", value)}>
            <option value="">Todos</option>
            <option value="authorized">Autorizada</option>
          </AdminSelect>
          <AdminSelect title="Origen" ariaLabel="Origen del comprobante" value={filters.source} compact onChange={(value) => changeFilter("source", value)}>
            <option value="">Todos</option>
            <option value="order">Pedido web</option>
            <option value="manual">Venta externa</option>
          </AdminSelect>
        </div>
      </details>

      {error && <p role="alert" className="mt-3 text-sm text-red-200">{error}</p>}
      <div className="mt-4 flex flex-wrap items-center gap-2 border-b border-white/10 pb-3 text-xs text-white/70">
        <label className="flex cursor-pointer items-center gap-2"><input type="checkbox" aria-label="Seleccionar todas las visibles" checked={allVisibleSelected} onChange={() => toggleIds(visibleIds)} disabled={!visibleIds.length} />Seleccionar todas las visibles</label>
        {selected.size > 0 && <><span className="ml-auto font-bold">{selected.size} {selectedCountLabel}</span><AdminPrimaryButton size="sm" disabled={busy || selected.size > FISCAL_EXPORT_LIMIT} onClick={() => void exportDocuments("selected")}><Download className="size-4" />Descargar seleccionadas</AdminPrimaryButton><AdminSecondaryButton size="sm" onClick={() => setSelected(new Set())}>Limpiar selección</AdminSecondaryButton></>}
      </div>

      {loading ? <AdminSkeleton rows={5} className="p-3" /> : loadFailed ? null : items.length === 0 ? <AdminEmptyState icon={<FileText className="size-5" />} title="No hay comprobantes para este período y filtros." /> : groups.map(([day, rows]) => (
        <div key={day} data-fiscal-day={day} className="mt-4">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/15 px-1 pb-2">
            <h3 className="text-sm font-black capitalize text-white">{documentDate(day)}</h3>
            <AdminSecondaryButton size="sm" disabled={busy} onClick={() => void selectDay(day)}>Seleccionar todas las del día</AdminSecondaryButton>
          </div>
          <div className="divide-y divide-white/8">
            {rows.map((item) => <div key={item.id} data-fiscal-row={item.id} className="grid min-w-0 grid-cols-2 gap-x-3 gap-y-2 px-2 py-3 text-xs text-white/75 sm:grid-cols-[auto_repeat(3,minmax(0,1fr))] xl:grid-cols-[auto_1fr_1fr_1.3fr_.8fr_.8fr_1.2fr_1fr_1.8fr] xl:items-center">
              <input type="checkbox" aria-label={`Seleccionar ${kind === "invoice" ? "factura" : "nota"} ${item.display_number}`} checked={selected.has(item.id)} onChange={() => toggleIds([item.id])} className="col-span-2 mt-1 sm:col-span-1" />
              <div className="min-w-0"><span className="block text-10px uppercase text-white/45">{kind === "invoice" ? "Factura" : "Nota de crédito"}</span><strong className="text-white">{item.display_number}</strong>{item.environment === "homologation" && <span className="ml-1 text-amber-200">· prueba</span>}</div>
              <div><span className="block text-10px uppercase text-white/45">{item.source === "manual" ? "Venta externa" : "Pedido web"}</span>{item.source === "manual" ? item.reference : `BX-${1000 + Number(item.order_id)}`}{kind === "credit_note" && item.original_point && item.original_number && <span className="block text-white/55">Factura {number(item.original_point, item.original_number)}</span>}</div>
              <div className="min-w-0"><span className="block text-10px uppercase text-white/45">Cliente</span><span className="block truncate font-semibold text-white">{item.client || "Consumidor final"}</span><span className="block truncate text-white/55">{item.document || "Sin documento"}</span></div>
              <div><span className="block text-10px uppercase text-white/45">Fecha</span>{documentDate(item.day)}</div>
              <div><span className="block text-10px uppercase text-white/45">{kind === "invoice" ? "Total" : "Importe"}</span>{formatPrice(Number(item.amount))}</div>
              <div className="min-w-0"><span className="block text-10px uppercase text-white/45">CAE</span><span className="block truncate" title={item.cae}>{item.cae}</span>{kind === "credit_note" && item.reason && <span className="block truncate text-white/55" title={item.reason}>{item.reason}</span>}</div>
              <div><span className="block text-10px uppercase text-white/45">Estado</span><AdminBadge tone="success">Autorizada</AdminBadge></div>
              <div className="col-span-2 flex flex-wrap gap-1 sm:col-span-3 xl:col-span-1 xl:justify-end">
                {item.source === "manual"
                  ? <AdminSecondaryButton size="sm" onClick={() => router.push(`/admin/facturacion-manual?factura=${item.manual_invoice_id}`)}><ExternalLink className="size-3.5" />Ver venta</AdminSecondaryButton>
                  : <AdminSecondaryButton size="sm" onClick={() => router.push(`/admin/pedidos/${item.order_id}?tab=pago`)}><ExternalLink className="size-3.5" />Ver pedido</AdminSecondaryButton>}
                <AdminSecondaryButton size="sm" disabled={busy} onClick={() => void singlePdf(item, true)}>Ver comprobante</AdminSecondaryButton>
                <AdminSecondaryButton size="sm" disabled={busy} onClick={() => void singlePdf(item, false)}>Descargar PDF</AdminSecondaryButton>
              </div>
            </div>)}
          </div>
        </div>
      ))}

      {!loadFailed && <div className="mt-4 flex items-center justify-between border-t border-white/10 pt-3 text-xs text-white/60">
        <span>{loading ? <LoaderCircle className="size-4 animate-spin" /> : `${total} resultados · página ${page} de ${Math.max(1, Math.ceil(total / 30))}`}</span>
        <div className="flex gap-2"><AdminSecondaryButton size="sm" disabled={page <= 1 || loading} onClick={() => setPage((value) => value - 1)}>Anterior</AdminSecondaryButton><AdminSecondaryButton size="sm" disabled={page * 30 >= total || loading} onClick={() => setPage((value) => value + 1)}>Siguiente</AdminSecondaryButton></div>
      </div>}
      <p className="mt-2 text-11px text-white/45">Máximo {FISCAL_EXPORT_LIMIT} comprobantes por descarga.</p>
    </section>
  )
}
