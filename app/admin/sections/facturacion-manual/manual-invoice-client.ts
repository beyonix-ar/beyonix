import { supabase } from "@/lib/supabase/client"
import type {
  ManualCreditNoteRow,
  ManualInvoiceChannel,
  ManualInvoiceItemRow,
  ManualInvoicePaymentMethod,
  ManualInvoiceRow,
  ManualInvoiceStatus,
} from "@/lib/arca/manual-invoice"

export async function adminRequest(path: string, init: RequestInit = {}) {
  const { data: { session } } = await supabase.auth.getSession()
  if (!session?.access_token) throw new Error("La sesión administrativa venció. Volvé a iniciar sesión.")
  const headers = new Headers(init.headers)
  headers.set("Authorization", `Bearer ${session.access_token}`)
  if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json")
  return fetch(path, { ...init, headers, signal: init.signal ?? AbortSignal.timeout(90_000) })
}

export async function adminJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await adminRequest(path, init)
  const data = (await response.json().catch(() => ({}))) as T & { error?: string }
  if (!response.ok) throw new RequestError(data.error || "No se pudo completar la operación.", response.status, data)
  return data
}

export class RequestError extends Error {
  constructor(message: string, readonly status: number, readonly body: unknown) {
    super(message)
  }
}

export async function openPdf(path: string, mode: "view" | "download" | "print") {
  const tab = mode === "view" ? window.open("about:blank", "_blank") : null
  try {
    const response = await adminRequest(path + (mode === "download" ? "&download=1" : ""))
    if (!response.ok) {
      const data = (await response.json().catch(() => ({}))) as { error?: string }
      throw new Error(data.error || "No se pudo generar el PDF.")
    }
    const blob = await response.blob()
    const url = URL.createObjectURL(blob)
    if (mode === "view" && tab) {
      tab.location.href = url
    } else if (mode === "download") {
      const disposition = response.headers.get("content-disposition") ?? ""
      const filename = disposition.match(/filename="([^"]+)"/)?.[1] ?? "comprobante.pdf"
      const link = document.createElement("a")
      link.href = url
      link.download = filename
      link.click()
    } else {
      const frame = document.createElement("iframe")
      frame.style.position = "fixed"
      frame.style.width = "0"
      frame.style.height = "0"
      frame.style.border = "0"
      frame.src = url
      frame.onload = () => frame.contentWindow?.print()
      document.body.appendChild(frame)
      window.setTimeout(() => frame.remove(), 120_000)
    }
    window.setTimeout(() => URL.revokeObjectURL(url), 120_000)
  } catch (error) {
    tab?.close()
    throw error
  }
}

export interface CatalogVariant {
  id: number
  nombre: string
  sku: string | null
  activo: boolean | null
  stock: number | null
}

export interface CatalogProduct {
  id: number
  nombre: string
  sku: string | null
  precio: number | string | null
  activo: boolean | null
  stock: number | null
  producto_variantes: CatalogVariant[] | null
}

export interface RegisteredExternalSale {
  id: string
  sale_number: number
  sale_date: string
  product_name: string
  sku: string | null
  quantity: number
  gross_amount: number | string
  customer_name: string | null
  channel: string
  channel_label: string | null
  payment_method: string | null
  stock_effect: string
  status: string
}

export interface ManualInvoiceListItem {
  id: string
  invoice_code: number
  status: ManualInvoiceStatus
  sale_mode: "new_sale" | "existing_sale"
  stock_effect: "consume" | "none"
  sale_date: string
  channel: ManualInvoiceChannel
  payment_method: ManualInvoicePaymentMethod
  receiver_doc_type: number
  receiver_doc_number: number | string
  receiver_name: string | null
  total: number | string
  voucher_point: number | null
  voucher_number: number | string | null
  cae: string | null
  arca_environment: string | null
  invoice_error: string | null
  block_reason: string | null
  requested_number: number | string | null
  authorized_at: string | null
  created_at: string
}

export interface ManualInvoiceEvent {
  id: number
  manual_credit_note_id: string | null
  actor_type: "admin" | "system"
  action: string
  metadata: Record<string, unknown>
  created_at: string
}

export interface ManualVoucherEmail {
  id: string
  voucher_kind: string
  manual_credit_note_id: string | null
  recipient: string | null
  status: string
  attempts: number
  last_error: string | null
  review_reason: string | null
  sent_at: string | null
  updated_at: string
}

export interface ManualInvoiceDetail {
  invoice: ManualInvoiceRow
  items: ManualInvoiceItemRow[]
  creditNotes: ManualCreditNoteRow[]
  events: ManualInvoiceEvent[]
  emails: ManualVoucherEmail[]
  externalSales: Array<{ id: string; sale_number: number; status: string; stock_effect: string; reversal_kind: string | null }>
}

export interface EmissionResponse {
  status: "authorized" | "already_authorized" | "busy" | "not_ready" | "failed"
  error?: string
  pendingReconciliation?: boolean
  blockReason?: string | null
}

export function newIdempotencyKey(prefix: string) {
  return `${prefix}-${crypto.randomUUID()}`
}

export function formatVoucherNumber(point: number | null | undefined, number: number | string | null | undefined) {
  if (point == null || number == null) return "-"
  return `${String(point).padStart(4, "0")}-${String(number).padStart(8, "0")}`
}

export function formatArgentinaDate(value: string | null | undefined) {
  if (!value) return "-"
  const date = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T12:00:00-03:00`) : new Date(value)
  if (Number.isNaN(date.getTime())) return "-"
  return new Intl.DateTimeFormat("es-AR", { timeZone: "America/Argentina/Buenos_Aires", day: "2-digit", month: "2-digit", year: "numeric" }).format(date)
}

export function formatArgentinaDateTime(value: string | null | undefined) {
  if (!value) return "-"
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return "-"
  return new Intl.DateTimeFormat("es-AR", {
    timeZone: "America/Argentina/Buenos_Aires", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit",
  }).format(date)
}

export function argentinaTodayIso() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Argentina/Buenos_Aires", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date())
  return parts
}
