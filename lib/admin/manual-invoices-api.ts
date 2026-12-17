import "server-only"

import { authorizeExternalSales } from "@/lib/admin/external-sales-api"
import type { AdminApiAuth } from "@/lib/auth/admin-api"
import { arcaConfigurationErrorResponse, requireArcaConfiguration, type ArcaConfiguration } from "@/lib/arca/configuration"
import { ArcaConfigurationError } from "@/lib/arca/environment"
import {
  MANUAL_INVOICE_CHANNELS,
  MANUAL_INVOICE_PAYMENT_METHODS,
  manualInvoiceDatabaseError,
  type ManualCreditNoteRow,
  type ManualInvoiceLineInput,
  type ManualInvoicePayload,
  type ManualInvoiceRow,
} from "@/lib/arca/manual-invoice"
import { emitManualCreditNote, emitManualInvoice, type ManualEmissionResult } from "@/lib/arca/manual-invoice-emission"
import { buildManualVoucherPdf } from "@/lib/arca/manual-invoice-pdf"
import { buildFiscalVoucherPdf } from "@/lib/arca/admin-invoice-pdf"
import { processVoucherEmailQueue } from "@/lib/arca/voucher-email-delivery"
import { createWsfeInvoiceGateway } from "@/lib/arca/wsfe-invoice-gateway"
import { sendEmailWithAttachment } from "@/lib/email/send-email-with-attachment"
import { resolveConfiguredSiteUrl } from "@/lib/site-url"

/**
 * Helpers server-side de Admin > Facturación manual. Toda escritura pasa por
 * las RPC de 20261217120000_manual_invoicing.sql, que vuelven a validar rol,
 * receptor, importes, stock y estado dentro de la transacción: lo que valida
 * esta capa es sólo la forma del pedido.
 */

type AdminClient = AdminApiAuth["admin"]

export const NO_STORE = { "Cache-Control": "private, no-store" } as const
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Admin y Super Admin (igual que Ventas externas y que las RPC). */
export function authorizeManualInvoicing(request: Request) {
  return authorizeExternalSales(request)
}

export function jsonError(error: string, status = 400) {
  return Response.json({ error }, { status, headers: NO_STORE })
}

export function manualInvoiceErrorResponse(message: string | null | undefined, context: string) {
  const mapped = manualInvoiceDatabaseError(message)
  if (mapped.status >= 500) console.error("ADMIN_MANUAL_INVOICE_ERROR", { context })
  if (/schema cache|Could not find the function|manual_invoices.*does not exist/i.test(message ?? "")) {
    return jsonError("Falta aplicar la migración 20261217120000_manual_invoicing.sql en Supabase.", 503)
  }
  return jsonError(mapped.error, mapped.status)
}

export async function readJsonObject(request: Request) {
  const body = (await request.json().catch(() => null)) as unknown
  return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null
}

export function idempotencyKeyFrom(request: Request) {
  const key = request.headers.get("Idempotency-Key")?.trim()
  return key && key.length >= 8 && key.length <= 240 ? key : null
}

function optionalText(value: unknown, max: number): string | null | undefined {
  if (value == null || value === "") return null
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length > max ? undefined : trimmed || null
}

function finiteNumber(value: unknown) {
  const parsed = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : Number.NaN
  return Number.isFinite(parsed) ? parsed : null
}

function positiveId(value: unknown) {
  const parsed = finiteNumber(value)
  return parsed != null && Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
}

function oneOf<T extends string>(values: readonly T[], value: unknown): T | null {
  return typeof value === "string" && (values as readonly string[]).includes(value) ? (value as T) : null
}

export type ParsedPayload = { ok: true; payload: ManualInvoicePayload } | { ok: false; error: string }

/** Forma del borrador. Los importes y el receptor los recalcula y valida la base. */
export function parseManualInvoicePayload(body: Record<string, unknown> | null): ParsedPayload {
  if (!body) return { ok: false, error: "Los datos de la factura no son válidos." }
  const saleMode = oneOf(["new_sale", "existing_sale"] as const, body.sale_mode)
  const channel = oneOf(MANUAL_INVOICE_CHANNELS, body.channel)
  const paymentMethod = oneOf(MANUAL_INVOICE_PAYMENT_METHODS, body.payment_method)
  if (!saleMode) return { ok: false, error: "Elegí si registrás una venta nueva o facturás una registrada." }
  if (!channel) return { ok: false, error: "Elegí el canal de venta." }
  if (!paymentMethod) return { ok: false, error: "Elegí el medio de pago." }
  const saleDate = typeof body.sale_date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.sale_date) ? body.sale_date : null
  if (!saleDate) return { ok: false, error: "La fecha de la venta no es válida." }

  const channelLabel = optionalText(body.channel_label, 80)
  const paymentLabel = optionalText(body.payment_label, 80)
  const notes = optionalText(body.notes, 1000)
  if (channelLabel === undefined || paymentLabel === undefined || notes === undefined) {
    return { ok: false, error: "Revisá el canal, el medio de pago y las notas (texto demasiado largo)." }
  }

  const receiver = body.receiver && typeof body.receiver === "object" && !Array.isArray(body.receiver)
    ? (body.receiver as Record<string, unknown>) : null
  const docType = receiver ? positiveId(receiver.doc_type) : null
  const vatCondition = receiver ? positiveId(receiver.vat_condition) : null
  const docNumber = receiver && (typeof receiver.doc_number === "string" || typeof receiver.doc_number === "number")
    ? String(receiver.doc_number).replace(/\D/g, "") : ""
  const name = receiver ? optionalText(receiver.name, 200) : null
  const email = receiver ? optionalText(receiver.email, 254) : null
  if (!receiver || !docType || !vatCondition || name === undefined || email === undefined || docNumber.length > 11) {
    return { ok: false, error: "Revisá los datos del receptor." }
  }

  const includeAddress = body.include_address === true
  let address: ManualInvoicePayload["address"] = null
  if (includeAddress) {
    const raw = body.address && typeof body.address === "object" && !Array.isArray(body.address)
      ? (body.address as Record<string, unknown>) : null
    const street = raw ? optionalText(raw.street, 160) : null
    const locality = raw ? optionalText(raw.locality, 120) : null
    const province = raw ? optionalText(raw.province, 80) : null
    const fields = raw ? [raw.number, raw.floor, raw.apartment].map((value) => optionalText(value, 20)) : []
    const postalCode = raw ? optionalText(raw.postal_code, 12) : null
    if (!street || !locality || !province || fields.some((value) => value === undefined) || postalCode === undefined) {
      return { ok: false, error: "Para incluir el domicilio completá calle, localidad y provincia." }
    }
    address = {
      street, locality, province, postal_code: postalCode ?? null,
      number: fields[0] ?? null, floor: fields[1] ?? null, apartment: fields[2] ?? null,
    }
  }

  const payload: ManualInvoicePayload = {
    sale_mode: saleMode,
    stock_effect: saleMode === "new_sale" && body.stock_effect === "consume" ? "consume" : "none",
    sale_date: saleDate,
    channel,
    channel_label: channelLabel,
    payment_method: paymentMethod,
    payment_label: paymentLabel,
    notes,
    receiver: { doc_type: docType, doc_number: docNumber || "0", name, vat_condition: vatCondition, email },
    include_address: includeAddress,
    address,
  }

  if (saleMode === "existing_sale") {
    const ids = Array.isArray(body.external_sale_ids) ? body.external_sale_ids : []
    if (!ids.length || ids.length > 200 || !ids.every((id) => typeof id === "string" && UUID_PATTERN.test(id))) {
      return { ok: false, error: "Elegí entre 1 y 200 ventas registradas." }
    }
    payload.external_sale_ids = ids as string[]
    return { ok: true, payload }
  }

  const rawItems = Array.isArray(body.items) ? body.items : []
  if (!rawItems.length || rawItems.length > 200) return { ok: false, error: "Agregá entre 1 y 200 líneas." }
  const items: ManualInvoiceLineInput[] = []
  for (const [index, raw] of rawItems.entries()) {
    const item = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null
    const kind = item ? oneOf(["catalog", "custom"] as const, item.kind) : null
    const quantity = item ? positiveId(item.quantity) : null
    const unitPrice = item ? finiteNumber(item.unit_price) : null
    const discount = item ? finiteNumber(item.discount_amount ?? 0) : null
    if (!item || !kind || !quantity || unitPrice == null || unitPrice < 0 || discount == null || discount < 0) {
      return { ok: false, error: `Línea ${index + 1}: revisá cantidad, precio y descuento.` }
    }
    if (kind === "catalog") {
      const productId = positiveId(item.product_id)
      const variantId = item.variant_id == null || item.variant_id === "" ? null : positiveId(item.variant_id)
      if (!productId || (item.variant_id != null && item.variant_id !== "" && !variantId)) {
        return { ok: false, error: `Línea ${index + 1}: elegí el producto.` }
      }
      items.push({ kind, product_id: productId, variant_id: variantId, quantity, unit_price: unitPrice, discount_amount: discount })
    } else {
      const description = optionalText(item.description, 240)
      if (!description) return { ok: false, error: `Línea ${index + 1}: describí el concepto.` }
      items.push({ kind, description, quantity, unit_price: unitPrice, discount_amount: discount })
    }
  }
  payload.items = items
  return { ok: true, payload }
}

export async function loadManualInvoice(admin: AdminClient, id: string) {
  const { data, error } = await admin.from("manual_invoices").select("*").eq("id", id).maybeSingle()
  if (error) throw new Error("MANUAL_INVOICE_LOAD_FAILED")
  return data as ManualInvoiceRow | null
}

function arcaConfiguration(): { ok: true; configuration: ArcaConfiguration } | { ok: false; response: Response } {
  try {
    return { ok: true, configuration: requireArcaConfiguration() }
  } catch (error) {
    if (error instanceof ArcaConfigurationError) return { ok: false, response: arcaConfigurationErrorResponse(error) }
    throw error
  }
}

function emissionResponse(result: ManualEmissionResult, subject: "factura" | "nota de crédito") {
  switch (result.status) {
    case "authorized":
      return Response.json({ status: "authorized", authorization: result.authorization }, { headers: NO_STORE })
    case "already_authorized":
      return Response.json({ status: "already_authorized" }, { headers: NO_STORE })
    case "busy":
      return Response.json({ status: "busy", error: result.error }, { status: 409, headers: NO_STORE })
    case "not_ready":
      return Response.json({ status: "not_ready", error: result.error }, { status: 409, headers: NO_STORE })
    case "failed":
      return Response.json({
        status: "failed",
        error: result.error,
        pendingReconciliation: result.pendingReconciliation,
        blockReason: result.blockReason ?? null,
        subject,
      }, { status: result.blockReason ? 409 : 502, headers: NO_STORE })
  }
}

/** Pide (o concilia) la Factura C de una factura manual confirmada. */
export async function emitManualInvoiceResponse(admin: AdminClient, invoiceId: string) {
  const config = arcaConfiguration()
  if (!config.ok) return config.response
  const result = await emitManualInvoice(admin, {
    invoiceId,
    gateway: createWsfeInvoiceGateway(config.configuration),
    pointOfSale: config.configuration.pointOfSale,
  })
  return emissionResponse(result, "factura")
}

export async function emitManualCreditNoteResponse(admin: AdminClient, invoice: ManualInvoiceRow, note: ManualCreditNoteRow) {
  const config = arcaConfiguration()
  if (!config.ok) return config.response
  if (invoice.status !== "authorized" || invoice.voucher_point == null || invoice.voucher_number == null) {
    return jsonError("La factura asociada no está autorizada.", 409)
  }
  const result = await emitManualCreditNote(admin, {
    noteId: note.id,
    gateway: createWsfeInvoiceGateway(config.configuration),
    pointOfSale: config.configuration.pointOfSale,
    associatedInvoice: {
      environment: invoice.arca_environment,
      pointOfSale: Number(invoice.voucher_point),
      voucherNumber: Number(invoice.voucher_number),
      voucherDate: invoice.requested_date,
    },
  })
  return emissionResponse(result, "nota de crédito")
}

export function voucherEmailEnabled() {
  return process.env.ARCA_VOUCHER_EMAIL_ENABLED?.trim().toLowerCase() === "true"
}

/**
 * Corrida corta de la cola de correos tras un pedido de Admin (la misma que
 * usa el cron, con leases e idempotencia). Un error de correo nunca toca el
 * comprobante ni dispara otra emisión.
 */
export async function runVoucherEmailQueueOnce(admin: AdminClient) {
  try {
    return await processVoucherEmailQueue({
      rpc: async (fn, args) => {
        const { data, error } = await admin.rpc(fn, args)
        return { data, error }
      },
      buildPdf: (orderId, kind, creditNoteId) => buildFiscalVoucherPdf(admin, orderId, kind, creditNoteId),
      buildManualPdf: (invoiceId, creditNoteId) =>
        buildManualVoucherPdf(admin, invoiceId, creditNoteId ? "credit_note" : "invoice", creditNoteId),
      send: (payload) => sendEmailWithAttachment(payload),
      siteUrl: resolveConfiguredSiteUrl(),
    }, { limit: 3, deadlineMs: 20_000 })
  } catch (error) {
    console.error("ADMIN_MANUAL_VOUCHER_EMAIL_RUN_ERROR", { message: error instanceof Error ? error.message : "UNEXPECTED" })
    return null
  }
}
