/**
 * Facturación manual (ventas externas): tipos, etiquetas y cálculo de totales
 * compartidos por Admin y la API. La fuente de verdad de los importes es la
 * base (manual_invoice_prepare, migración 20261217120000): el cálculo de acá
 * sólo muestra al Admin lo que el servidor va a recalcular, y la confirmación
 * viaja con el total visto (p_expected_total) para detectar cualquier
 * diferencia.
 */

export const MANUAL_INVOICE_CHANNELS = ["in_person", "whatsapp", "instagram", "mercadolibre", "other"] as const
export type ManualInvoiceChannel = (typeof MANUAL_INVOICE_CHANNELS)[number]

export const MANUAL_INVOICE_CHANNEL_LABELS: Readonly<Record<ManualInvoiceChannel, string>> = {
  in_person: "Presencial",
  whatsapp: "WhatsApp",
  instagram: "Instagram",
  mercadolibre: "Mercado Libre",
  other: "Otro",
}

export const MANUAL_INVOICE_PAYMENT_METHODS = ["cash", "transfer", "debit_card", "credit_card", "other"] as const
export type ManualInvoicePaymentMethod = (typeof MANUAL_INVOICE_PAYMENT_METHODS)[number]

export const MANUAL_INVOICE_PAYMENT_LABELS: Readonly<Record<ManualInvoicePaymentMethod, string>> = {
  cash: "Efectivo",
  transfer: "Transferencia",
  debit_card: "Tarjeta de débito",
  credit_card: "Tarjeta de crédito",
  other: "Otro",
}

export type ManualInvoiceStatus = "draft" | "pending" | "processing" | "error" | "authorized" | "discarded"

export const MANUAL_INVOICE_STATUS_LABELS: Readonly<Record<ManualInvoiceStatus, string>> = {
  draft: "Borrador",
  pending: "Confirmada · sin emitir",
  processing: "Emitiendo",
  error: "Con error",
  authorized: "Autorizada",
  discarded: "Descartada",
}

export type ManualCreditNoteStatus = "pending" | "processing" | "error" | "authorized" | "cancelled"

export const MANUAL_CREDIT_NOTE_STATUS_LABELS: Readonly<Record<ManualCreditNoteStatus, string>> = {
  pending: "Pendiente",
  processing: "Emitiendo",
  error: "Con error",
  authorized: "Autorizada",
  cancelled: "Cancelada",
}

export type ManualInvoiceSaleMode = "new_sale" | "existing_sale"

export interface ManualInvoiceLineInput {
  kind: "catalog" | "custom"
  product_id?: number | null
  variant_id?: number | null
  description?: string | null
  quantity: number
  unit_price: number
  discount_amount?: number | null
}

export interface ManualInvoiceReceiverInput {
  doc_type: number
  doc_number: string | number
  name: string | null
  vat_condition: number
  email: string | null
}

export interface ManualInvoiceAddressInput {
  street: string
  number?: string | null
  floor?: string | null
  apartment?: string | null
  locality: string
  province: string
  postal_code?: string | null
}

/** Cuerpo que la API envía a save_manual_invoice_draft. */
export interface ManualInvoicePayload {
  sale_mode: ManualInvoiceSaleMode
  stock_effect: "consume" | "none"
  sale_date: string
  channel: ManualInvoiceChannel
  channel_label: string | null
  payment_method: ManualInvoicePaymentMethod
  payment_label: string | null
  notes: string | null
  receiver: ManualInvoiceReceiverInput
  include_address: boolean
  address: ManualInvoiceAddressInput | null
  items?: ManualInvoiceLineInput[]
  external_sale_ids?: string[]
}

export interface ManualInvoiceRow {
  id: string
  invoice_code: number
  status: ManualInvoiceStatus
  sale_mode: ManualInvoiceSaleMode
  stock_effect: "consume" | "none"
  sale_date: string
  channel: ManualInvoiceChannel
  channel_label: string | null
  payment_method: ManualInvoicePaymentMethod
  payment_label: string | null
  notes: string | null
  receiver_doc_type: number
  receiver_doc_number: number | string
  receiver_name: string | null
  receiver_vat_condition: number
  receiver_email: string | null
  include_address: boolean
  address_street: string | null
  address_number: string | null
  address_floor: string | null
  address_apartment: string | null
  address_locality: string | null
  address_province: string | null
  address_postal_code: string | null
  subtotal: number | string
  discount_total: number | string
  total: number | string
  version: number
  confirmed_at: string | null
  discarded_at: string | null
  discard_reason: string | null
  invoice_attempts: number
  invoice_error: string | null
  block_reason: string | null
  requested_point: number | null
  requested_number: number | string | null
  requested_date: string | null
  arca_environment: string | null
  voucher_point: number | null
  voucher_type: number | null
  voucher_number: number | string | null
  cae: string | null
  cae_due: string | null
  authorized_at: string | null
  created_at: string
  updated_at: string
}

export interface ManualInvoiceItemRow {
  id: number
  position: number
  kind: "catalog" | "custom" | "external_sale"
  product_id: number | null
  variant_id: number | null
  external_sale_id: string | null
  description: string
  variant_name: string | null
  sku: string | null
  quantity: number
  unit_price: number | string
  discount_amount: number | string
  line_total: number | string
}

export interface ManualCreditNoteRow {
  id: string
  credit_note_code: number
  manual_invoice_id: string
  status: ManualCreditNoteStatus
  amount: number | string
  reason: string
  receiver_doc_type: number
  receiver_doc_number: number | string
  receiver_name: string | null
  receiver_vat_condition: number
  error: string | null
  block_reason: string | null
  requested_point: number | null
  requested_number: number | string | null
  requested_date: string | null
  arca_environment: string | null
  voucher_point: number | null
  voucher_number: number | string | null
  cae: string | null
  cae_due: string | null
  authorized_at: string | null
  created_at: string
}

export function manualInvoiceCode(code: number | string) {
  return `FM-${String(code).padStart(6, "0")}`
}

export function toCents(value: unknown) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? Math.round(parsed * 100) : Number.NaN
}

export interface ManualInvoiceLineTotals {
  subtotalCents: number
  discountCents: number
  totalCents: number
}

/** Igual que la base: subtotal = cantidad × precio, total = subtotal − descuento. */
export function manualInvoiceLineTotals(line: Pick<ManualInvoiceLineInput, "quantity" | "unit_price" | "discount_amount">) {
  const quantity = Number(line.quantity)
  const unit = toCents(line.unit_price)
  const discount = toCents(line.discount_amount ?? 0)
  if (!Number.isInteger(quantity) || quantity < 1 || !Number.isFinite(unit) || unit < 0 || !Number.isFinite(discount) || discount < 0) {
    return null
  }
  const subtotalCents = quantity * unit
  if (discount > subtotalCents) return null
  return { subtotalCents, discountCents: discount, totalCents: subtotalCents - discount } satisfies ManualInvoiceLineTotals
}

export function manualInvoiceTotals(lines: Array<Pick<ManualInvoiceLineInput, "quantity" | "unit_price" | "discount_amount">>) {
  let subtotalCents = 0
  let discountCents = 0
  for (const line of lines) {
    const totals = manualInvoiceLineTotals(line)
    if (!totals) return null
    subtotalCents += totals.subtotalCents
    discountCents += totals.discountCents
  }
  return { subtotalCents, discountCents, totalCents: subtotalCents - discountCents }
}

/**
 * Una venta externa registrada como línea: precio unitario redondeado hacia
 * arriba al centavo y la diferencia como descuento (igual que la base), para
 * que el total facturado sea exactamente el precio final registrado.
 */
export function externalSaleLine(sale: { quantity: number; gross_amount: number | string }) {
  const quantity = Number(sale.quantity)
  const grossCents = toCents(sale.gross_amount)
  const unitCents = Math.ceil(grossCents / quantity)
  return { quantity, unitCents, discountCents: quantity * unitCents - grossCents, totalCents: grossCents }
}

/** Errores de las RPC de facturación manual traducidos para el Admin (sin SQL). */
const MANUAL_INVOICE_ERRORS: ReadonlyArray<[RegExp, number, string]> = [
  [/FORBIDDEN|42501/, 403, "No tenés permisos para facturar ventas externas."],
  [/IDEMPOTENCY_PAYLOAD_MISMATCH/, 409, "La operación cambió desde el primer intento. Revisá los datos y confirmá de nuevo."],
  [/IDEMPOTENCY_KEY_INVALID/, 400, "No se pudo identificar la operación de forma segura."],
  [/MANUAL_INVOICE_NOT_FOUND/, 404, "La factura ya no existe."],
  [/MANUAL_INVOICE_NOT_DRAFT/, 409, "La factura ya no es un borrador: recargá los datos."],
  [/MANUAL_INVOICE_VERSION_CONFLICT/, 409, "Otro administrador modificó el borrador. Recargá los datos antes de continuar."],
  [/MANUAL_INVOICE_TOTAL_MISMATCH/, 409, "El total cambió desde la vista previa. Revisá el detalle antes de emitir."],
  [/MANUAL_INVOICE_SALE_CHANGED/, 409, "Alguna venta registrada cambió desde el borrador. Revisá el detalle y guardá los cambios antes de emitir."],
  [/MANUAL_INVOICE_RECEIVER_LOCKED/, 409, "El receptor ya no se puede corregir: ARCA recibió un número para esta factura."],
  [/MANUAL_INVOICE_NOT_DISCARDABLE/, 409, "La factura ya llegó a ARCA y no se puede descartar."],
  [/MANUAL_INVOICE_REASON_REQUIRED/, 400, "Indicá el motivo (al menos 5 caracteres)."],
  [/MANUAL_INVOICE_NOT_AUTHORIZED/, 409, "La factura todavía no está autorizada por ARCA."],
  [/MANUAL_INVOICE_IMMUTABLE/, 409, "La factura ya no se puede modificar."],
  [/MANUAL_CREDIT_NOTE_EXCEEDS_INVOICE/, 409, "El importe supera lo que queda sin acreditar de la factura."],
  [/MANUAL_CREDIT_NOTE_AMOUNT_INVALID/, 400, "El importe de la nota de crédito debe ser mayor a cero."],
  [/MANUAL_CREDIT_NOTE_REASON_REQUIRED/, 400, "Indicá el motivo de la nota de crédito (al menos 5 caracteres)."],
  [/MANUAL_CREDIT_NOTE_NOT_FOUND/, 404, "La nota de crédito ya no existe."],
  [/MANUAL_CREDIT_NOTE_NOT_CANCELLABLE/, 409, "La nota de crédito ya llegó a ARCA y no se puede cancelar."],
  [/MANUAL_CREDIT_NOTE_NOT_AUTHORIZED/, 409, "La nota de crédito todavía no está autorizada."],
  [/EMAIL_RECIPIENT_INVALID/, 400, "El email indicado no es válido."],
  [/EMAIL_RECIPIENT_REQUIRED/, 400, "Indicá un email para enviar el comprobante."],
  [/EMAIL_DELIVERY_IN_PROGRESS/, 409, "El envío está en curso. Reintentá en unos minutos."],
  [/EMAIL_RETRY_REASON_REQUIRED/, 400, "Indicá el motivo: el correo anterior pudo haber llegado y el cliente podría recibirlo dos veces."],
  [/EXTERNAL_SALE_STOCK_UNAVAILABLE/, 409, ""],
  [/STOCK_INSUFICIENTE|INVENTORY_CORRUPTION_NEGATIVE_STOCK/, 409, "La venta supera el stock disponible del producto o de la variante."],
]

const RECEIVER_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  RECEIVER_DOC_TYPE_INVALID: "El tipo de documento del receptor no es válido para facturar.",
  RECEIVER_DOC_NUMBER_INVALID: "El número de documento del receptor no es válido (revisá el CUIT/CUIL o el DNI).",
  RECEIVER_NAME_REQUIRED: "Falta el nombre o la razón social del receptor.",
  RECEIVER_NAME_INVALID: "El nombre o la razón social del receptor es demasiado largo.",
  RECEIVER_VAT_CONDITION_INVALID: "La condición frente al IVA del receptor no es válida para una Factura C.",
  RECEIVER_CONDITION_REQUIRES_CUIT: "Esa condición frente al IVA requiere identificar al receptor con CUIT.",
  RECEIVER_IDENTIFICATION_REQUIRED:
    "El importe alcanza el tope de identificación del consumidor final: hace falta DNI, CUIL, CDI o CUIT del receptor.",
}

function detailAfter(text: string, prefix: string) {
  const rest = text.slice(text.indexOf(prefix) + prefix.length).replace(/^:\s*/, "").trim()
  return rest ? rest.charAt(0).toUpperCase() + rest.slice(1) : ""
}

export function manualInvoiceDatabaseError(message: string | null | undefined): { status: number; error: string } {
  const text = message ?? ""
  const receiver = text.match(/MANUAL_INVOICE_RECEIVER:\s*(RECEIVER_[A-Z_]+)/)
  if (receiver) return { status: 400, error: RECEIVER_ERROR_MESSAGES[receiver[1]] ?? "Los datos del receptor no son válidos." }
  if (text.includes("MANUAL_INVOICE_INVALID")) {
    return { status: 400, error: detailAfter(text, "MANUAL_INVOICE_INVALID") || "Los datos de la factura no son válidos." }
  }
  if (text.includes("EXTERNAL_SALE_INVALID")) {
    return { status: 400, error: detailAfter(text, "EXTERNAL_SALE_INVALID") || "Los datos de la venta no son válidos." }
  }
  if (text.includes("EXTERNAL_SALE_STOCK_UNAVAILABLE")) {
    return { status: 409, error: `Stock insuficiente: ${detailAfter(text, "EXTERNAL_SALE_STOCK_UNAVAILABLE")}` }
  }
  for (const [pattern, status, error] of MANUAL_INVOICE_ERRORS) {
    if (pattern.test(text) && error) return { status, error }
  }
  return { status: 500, error: "No se pudo completar la operación de facturación manual." }
}
