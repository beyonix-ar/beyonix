import "server-only"

import type { AdminApiAuth } from "@/lib/auth/admin-api"
import { generateInvoicePdf, invoicePdfFilename, type InvoicePdfOrder } from "@/lib/arca/invoice-pdf"
import {
  manualInvoiceCode,
  type ManualCreditNoteRow,
  type ManualInvoiceItemRow,
  type ManualInvoiceRow,
} from "@/lib/arca/manual-invoice"

export type ManualVoucherPdfResult =
  | { ok: true; pdf: Uint8Array; filename: string; voucher: { type: 11 | 13; point: number; number: number } }
  | { ok: false; status: number; error: string }

type AdminClient = AdminApiAuth["admin"]

/** Domicilio del receptor tal como se imprime (sólo si el Admin lo incluyó). */
export function manualInvoiceAddressLines(invoice: Pick<ManualInvoiceRow,
  "include_address" | "address_street" | "address_number" | "address_floor" | "address_apartment" |
  "address_locality" | "address_province" | "address_postal_code">) {
  if (!invoice.include_address || !invoice.address_street) return ["Domicilio:", "No informado"]
  return [
    "Domicilio:",
    `Dirección: ${[invoice.address_street, invoice.address_number].filter(Boolean).join(" ")}`,
    `Piso: ${invoice.address_floor || "-"}    Dpto: ${invoice.address_apartment || "-"}`,
    [invoice.address_locality, invoice.address_province].filter(Boolean).join(", "),
    `CP: ${invoice.address_postal_code || "-"}`,
  ]
}

/**
 * Factura manual en el formato EXACTO de la plantilla de la tienda
 * (lib/arca/invoice-pdf.ts). Sin pedido: la referencia es la factura manual y
 * el detalle sale de los ítems congelados; los descuentos se muestran como
 * "Descuento aplicado" (conciliación al total autorizado).
 */
export function manualInvoicePdfOrder(
  invoice: ManualInvoiceRow,
  items: ManualInvoiceItemRow[],
  options: { preview?: boolean; creditNote?: ManualCreditNoteRow | null } = {},
): InvoicePdfOrder {
  const note = options.creditNote ?? null
  const receiver = {
    docType: Number(note?.receiver_doc_type ?? invoice.receiver_doc_type),
    docNumber: Number(note?.receiver_doc_number ?? invoice.receiver_doc_number),
    name: note ? note.receiver_name : invoice.receiver_name,
    vatCondition: Number(note?.receiver_vat_condition ?? invoice.receiver_vat_condition),
  }
  const base = {
    id: 0,
    receiver,
    cliente_email: invoice.receiver_email,
    reference_text: `Venta externa: ${manualInvoiceCode(invoice.invoice_code)}`,
    address_lines: manualInvoiceAddressLines(invoice),
    shipping_cost_charged: null,
    shipping_type: null,
    shipping_provider: null,
    envio_proveedor: null,
    andreani_costo: null,
    free_shipping_applied: false,
    transfer_discount_amount: 0,
  }
  if (note) {
    return {
      ...base,
      total: Number(note.amount),
      invoice_number: Number(note.voucher_number),
      invoice_point: Number(note.voucher_point),
      invoice_cae: String(note.cae),
      invoice_cae_due: String(note.cae_due),
      invoice_created_at: String(note.authorized_at),
      arca_environment: note.arca_environment,
      voucher_type: 13,
      document_title: "NOTA DE CRÉDITO",
      detail_title: "DETALLE DE NOTA DE CRÉDITO",
      filename_prefix: "Nota-Credito",
      original_invoice_total: Number(invoice.total),
      original_invoice_created_at: invoice.authorized_at,
      original_invoice_cae: invoice.cae,
      credit_note_for_invoice: { point: Number(invoice.voucher_point), number: Number(invoice.voucher_number) },
      orden_items: [{
        cantidad: 1,
        precio: Number(note.amount),
        productos: { nombre: `Crédito: ${note.reason}` },
        producto_variantes: null,
      }],
    }
  }
  const preview = options.preview === true
  return {
    ...base,
    total: Number(invoice.total),
    invoice_number: preview ? 0 : Number(invoice.voucher_number),
    // Vista previa: el punto de venta configurado (el número se asigna al emitir).
    invoice_point: preview
      ? Number(invoice.requested_point ?? (Number(process.env.ARCA_PTO_VTA) || 0))
      : Number(invoice.voucher_point),
    invoice_cae: preview ? "" : String(invoice.cae),
    invoice_cae_due: preview ? "" : String(invoice.cae_due),
    invoice_created_at: preview ? new Date().toISOString() : String(invoice.authorized_at),
    arca_environment: preview ? null : invoice.arca_environment,
    preview,
    voucher_type: 11,
    document_title: "FACTURA",
    detail_title: "DETALLE DE FACTURA",
    filename_prefix: "Factura",
    orden_items: [...items].sort((a, b) => a.position - b.position).map((item) => ({
      cantidad: Number(item.quantity),
      precio: Number(item.unit_price),
      productos: { nombre: item.description },
      producto_variantes: item.variant_name ? { nombre: item.variant_name } : null,
    })),
  }
}

async function loadInvoice(admin: AdminClient, invoiceId: string) {
  const [invoiceResult, itemsResult] = await Promise.all([
    admin.from("manual_invoices").select("*").eq("id", invoiceId).maybeSingle(),
    admin.from("manual_invoice_items").select("*").eq("manual_invoice_id", invoiceId).order("position"),
  ])
  if (invoiceResult.error || itemsResult.error) throw new Error("MANUAL_INVOICE_LOAD_FAILED")
  return {
    invoice: invoiceResult.data as ManualInvoiceRow | null,
    items: (itemsResult.data ?? []) as ManualInvoiceItemRow[],
  }
}

/**
 * PDF de una factura manual autorizada, de una de sus NC autorizadas o la
 * vista previa sin validez fiscal de un borrador. Sólo LEE: nunca emite.
 */
export async function buildManualVoucherPdf(
  admin: AdminClient,
  invoiceId: string,
  kind: "invoice" | "credit_note" | "preview",
  creditNoteId: string | null = null,
): Promise<ManualVoucherPdfResult> {
  let loaded
  try {
    loaded = await loadInvoice(admin, invoiceId)
  } catch {
    return { ok: false, status: 500, error: "No se pudieron recuperar los datos de la factura." }
  }
  const { invoice, items } = loaded
  if (!invoice) return { ok: false, status: 404, error: "La factura no existe." }

  let order: InvoicePdfOrder
  if (kind === "preview") {
    if (invoice.status === "authorized" || invoice.status === "discarded") {
      return { ok: false, status: 409, error: "La vista previa sólo está disponible antes de emitir." }
    }
    order = manualInvoicePdfOrder(invoice, items, { preview: true })
  } else {
    if (invoice.status !== "authorized" || !invoice.cae || invoice.voucher_number == null || !invoice.authorized_at) {
      return { ok: false, status: 404, error: "La factura no está autorizada." }
    }
    let note: ManualCreditNoteRow | null = null
    if (kind === "credit_note") {
      if (!creditNoteId) return { ok: false, status: 400, error: "Falta la nota de crédito." }
      const { data, error } = await admin.from("manual_credit_notes").select("*")
        .eq("id", creditNoteId).eq("manual_invoice_id", invoiceId).maybeSingle()
      if (error) return { ok: false, status: 500, error: "No se pudo recuperar la nota de crédito." }
      note = data as ManualCreditNoteRow | null
      if (!note || note.status !== "authorized" || !note.cae || note.voucher_number == null || !note.authorized_at) {
        return { ok: false, status: 404, error: "La nota de crédito no está autorizada." }
      }
    }
    order = manualInvoicePdfOrder(invoice, items, { creditNote: note })
  }

  try {
    const pdf = await generateInvoicePdf(order)
    const filename = kind === "preview"
      ? `Vista-previa-${manualInvoiceCode(invoice.invoice_code)}.pdf`
      : invoicePdfFilename(order)
    return {
      ok: true,
      pdf,
      filename,
      voucher: { type: kind === "credit_note" ? 13 : 11, point: order.invoice_point, number: order.invoice_number },
    }
  } catch (error) {
    console.error("MANUAL_INVOICE_PDF_ERROR", { invoiceId, kind, message: error instanceof Error ? error.message : "UNKNOWN" })
    return { ok: false, status: 500, error: "No se pudo generar el PDF." }
  }
}
