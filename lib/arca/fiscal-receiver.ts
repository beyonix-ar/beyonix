/**
 * Receptor fiscal de los comprobantes ARCA (Factura C y Nota de Crédito C).
 *
 * El emisor es monotributista: el receptor sólo IDENTIFICA al comprador y
 * nunca cambia el tipo de comprobante (siempre Factura C / NC C). Orden de
 * resolución para una factura:
 *   1. Corrección de Admin (order_fiscal_receivers), auditada y con motivo.
 *   2. Datos de facturación elegidos en el checkout (ordenes.billing_*),
 *      capturados e inmutables desde la creación del pedido, antes del pago:
 *      consumidor final con el nombre y DNI informados, o CUIT con razón social
 *      y condición frente al IVA. Si son inválidos, se bloquea: nunca se
 *      reemplazan por otro receptor.
 *   3. Sólo pedidos anteriores a la captura en checkout: DNI y nombre del
 *      perfil del comprador; si no, consumidor final sin identificar (99/0)
 *      mientras el importe sea menor al tope.
 *   4. Desde el tope sin identificación: bloqueado hasta que Admin informe los
 *      datos (obligación visible y recuperable).
 *
 * Tope e identificación: RG ARCA 5866/2026 (vigente desde el 01/07/2026), Anexo
 * II, A, II, d): desde $10.000.000 el consumidor final se identifica con DNI,
 * CUIL o CDI; con CUIT, sin considerar el importe, cuando lo requiere para la
 * deducción en el impuesto a las ganancias.
 *
 * Las mismas reglas se validan en la base (arca_fiscal_receiver_error y
 * record_arca_invoice_request, migración 20261205120000): la base rechaza un
 * receptor que no corresponda a la fuente declarada.
 */

/** Tipos de documento de WSFEv1 (FEParamGetTiposDoc) que usa BEYONIX. */
export const RECEIVER_DOC_TYPE = {
  cuit: 80,
  cuil: 86,
  cdi: 87,
  dni: 96,
  anonymous: 99,
} as const

export type ReceiverDocType = (typeof RECEIVER_DOC_TYPE)[keyof typeof RECEIVER_DOC_TYPE]

export const CONSUMIDOR_FINAL_VAT_CONDITION = 5

/**
 * Condiciones frente al IVA del receptor para comprobantes clase C de
 * operaciones nacionales (FEParamGetCondicionIvaReceptor, RG 5616/2024). Sólo
 * identifican al receptor: el comprobante es siempre Factura C / NC C (emisor
 * monotributista). Sin 8 "Proveedor del Exterior" ni 9 "Cliente del Exterior":
 * la tienda no factura operaciones con el exterior. Verificar contra el
 * catálogo vigente de ARCA antes de la activación (docs/arca/ACTIVACION-PRODUCCION.md).
 */
export const CLASS_C_RECEIVER_VAT_CONDITIONS: Readonly<Record<number, string>> = {
  1: "IVA Responsable Inscripto",
  4: "IVA Sujeto Exento",
  5: "Consumidor Final",
  6: "Responsable Monotributo",
  7: "Sujeto No Categorizado",
  10: "IVA Liberado – Ley N° 19.640",
  13: "Monotributista Social",
  15: "IVA No Alcanzado",
  16: "Monotributo Trabajador Independiente Promovido",
}

const DOC_TYPE_LABELS: Readonly<Record<number, string>> = {
  80: "CUIT",
  86: "CUIL",
  87: "CDI",
  96: "DNI",
  99: "Sin identificar",
}

/**
 * Importe desde el cual el consumidor final debe identificarse (DNI, CUIL o
 * CDI; también CUIT) — RG ARCA 5866/2026. Mismo valor que
 * public.arca_consumer_final_identification_threshold().
 */
export const CONSUMER_FINAL_IDENTIFICATION_THRESHOLD = 10_000_000

export type ReceiverSource = "admin" | "checkout" | "buyer_profile" | "anonymous"

export interface FiscalReceiver {
  docType: number
  docNumber: number
  /** Nombre o razón social; null sólo para el consumidor final sin identificar. */
  name: string | null
  vatCondition: number
  source: ReceiverSource
}

export type FiscalReceiverError =
  | "RECEIVER_DOC_TYPE_INVALID"
  | "RECEIVER_DOC_NUMBER_INVALID"
  | "RECEIVER_NAME_REQUIRED"
  | "RECEIVER_NAME_INVALID"
  | "RECEIVER_VAT_CONDITION_INVALID"
  | "RECEIVER_CONDITION_REQUIRES_CUIT"
  | "RECEIVER_IDENTIFICATION_REQUIRED"

export const FISCAL_RECEIVER_ERROR_MESSAGES: Readonly<Record<FiscalReceiverError, string>> = {
  RECEIVER_DOC_TYPE_INVALID: "El tipo de documento del receptor no es válido para facturar.",
  RECEIVER_DOC_NUMBER_INVALID: "El número de documento del receptor no es válido (revisá el CUIT/CUIL o el DNI).",
  RECEIVER_NAME_REQUIRED: "Falta el nombre o la razón social del receptor.",
  RECEIVER_NAME_INVALID: "El nombre o la razón social del receptor es demasiado largo.",
  RECEIVER_VAT_CONDITION_INVALID: "La condición frente al IVA del receptor no es válida para una Factura C.",
  RECEIVER_CONDITION_REQUIRES_CUIT: "Esa condición frente al IVA requiere identificar al receptor con CUIT.",
  RECEIVER_IDENTIFICATION_REQUIRED:
    "El importe alcanza el tope de identificación del consumidor final: hace falta DNI, CUIL, CDI o CUIT del receptor.",
}

const CUIT_WEIGHTS = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2]

/** Dígito verificador de CUIT/CUIL/CDI (módulo 11). */
export function isValidCuit(value: string | number | null | undefined) {
  const digits = String(value ?? "").replace(/\D/g, "")
  if (!/^\d{11}$/.test(digits)) return false
  const sum = CUIT_WEIGHTS.reduce((total, weight, index) => total + Number(digits[index]) * weight, 0)
  let check = 11 - (sum % 11)
  if (check === 11) check = 0
  if (check === 10) return false
  return check === Number(digits[10])
}

function isDniNumber(value: number) {
  return Number.isInteger(value) && value >= 1_000_000 && value <= 99_999_999
}

function cleanName(value: string | null | undefined) {
  const trimmed = String(value ?? "").replace(/\s+/g, " ").trim()
  return trimmed || null
}

/** null = válido. Mismas reglas que public.arca_fiscal_receiver_error. */
export function validateFiscalReceiver(
  receiver: Pick<FiscalReceiver, "docType" | "docNumber" | "name" | "vatCondition">,
  total: number,
): FiscalReceiverError | null {
  const { docType, docNumber, vatCondition } = receiver
  const name = cleanName(receiver.name)
  if (DOC_TYPE_LABELS[docType] === undefined) return "RECEIVER_DOC_TYPE_INVALID"
  if (CLASS_C_RECEIVER_VAT_CONDITIONS[vatCondition] === undefined) return "RECEIVER_VAT_CONDITION_INVALID"
  if (docType === RECEIVER_DOC_TYPE.anonymous) {
    if (docNumber !== 0) return "RECEIVER_DOC_NUMBER_INVALID"
    if (vatCondition !== CONSUMIDOR_FINAL_VAT_CONDITION) return "RECEIVER_CONDITION_REQUIRES_CUIT"
  } else if (docType === RECEIVER_DOC_TYPE.dni) {
    if (!isDniNumber(docNumber)) return "RECEIVER_DOC_NUMBER_INVALID"
  } else if (!isValidCuit(docNumber)) {
    return "RECEIVER_DOC_NUMBER_INVALID"
  }
  if (vatCondition !== CONSUMIDOR_FINAL_VAT_CONDITION && docType !== RECEIVER_DOC_TYPE.cuit) {
    return "RECEIVER_CONDITION_REQUIRES_CUIT"
  }
  if (docType !== RECEIVER_DOC_TYPE.anonymous) {
    if (!name || name.length < 2) return "RECEIVER_NAME_REQUIRED"
    if (name.length > 200) return "RECEIVER_NAME_INVALID"
  }
  // RG 5866/2026: desde el tope basta DNI, CUIL o CDI (o CUIT); sólo el
  // consumidor final sin identificar queda excluido.
  if (total >= CONSUMER_FINAL_IDENTIFICATION_THRESHOLD && docType === RECEIVER_DOC_TYPE.anonymous) {
    return "RECEIVER_IDENTIFICATION_REQUIRED"
  }
  return null
}

/** Intención fiscal elegida en el checkout. */
export type CheckoutBillingKind = "consumer_final" | "cuit"

export interface CheckoutBillingInput {
  kind?: string | null
  cuit?: string | number | null
  name?: string | null
  vatCondition?: string | number | null
}

/** Columnas ordenes.billing_* (capturadas al crear el pedido, inmutables). */
export interface CheckoutBillingColumns {
  billing_kind: CheckoutBillingKind
  billing_doc_type: number
  billing_doc_number: number
  billing_name: string
  billing_vat_condition: number
}

export type CheckoutBillingResult =
  | { ok: true; columns: CheckoutBillingColumns }
  | { ok: false; error: FiscalReceiverError | "BILLING_KIND_INVALID"; message: string }

export const CHECKOUT_BILLING_KIND_INVALID_MESSAGE = "Elegí cómo querés recibir la factura."

/**
 * Datos de facturación del checkout. Consumidor final (predeterminado, y
 * también si un cliente anterior no envía la sección): se factura con el nombre
 * y DNI de los datos personales ya validados. CUIT: razón social y condición
 * frente al IVA obligatorias. La validación no depende del importe: DNI y CUIT
 * cumplen el tope de identificación.
 */
export function normalizeCheckoutBilling(
  input: CheckoutBillingInput | null | undefined,
  buyer: { name: string | null; dni: string | null },
): CheckoutBillingResult {
  const kind = input?.kind ?? "consumer_final"
  let columns: CheckoutBillingColumns
  if (kind === "consumer_final") {
    columns = {
      billing_kind: "consumer_final",
      billing_doc_type: RECEIVER_DOC_TYPE.dni,
      billing_doc_number: toNumber(String(buyer.dni ?? "").replace(/\D/g, "")),
      billing_name: cleanName(buyer.name) ?? "",
      billing_vat_condition: CONSUMIDOR_FINAL_VAT_CONDITION,
    }
  } else if (kind === "cuit") {
    columns = {
      billing_kind: "cuit",
      billing_doc_type: RECEIVER_DOC_TYPE.cuit,
      billing_doc_number: toNumber(String(input?.cuit ?? "").replace(/\D/g, "")),
      billing_name: cleanName(input?.name) ?? "",
      billing_vat_condition: toNumber(input?.vatCondition),
    }
  } else {
    return { ok: false, error: "BILLING_KIND_INVALID", message: CHECKOUT_BILLING_KIND_INVALID_MESSAGE }
  }
  const error = validateFiscalReceiver({
    docType: columns.billing_doc_type,
    docNumber: columns.billing_doc_number,
    name: columns.billing_name,
    vatCondition: columns.billing_vat_condition,
  }, 0)
  if (error) return { ok: false, error, message: FISCAL_RECEIVER_ERROR_MESSAGES[error] }
  return { ok: true, columns }
}

export const ANONYMOUS_CONSUMER_FINAL: FiscalReceiver = Object.freeze({
  docType: RECEIVER_DOC_TYPE.anonymous,
  docNumber: 0,
  name: null,
  vatCondition: CONSUMIDOR_FINAL_VAT_CONDITION,
  source: "anonymous",
})

export interface ReceiverInputs {
  explicit_doc_type?: number | string | null
  explicit_doc_number?: number | string | null
  explicit_name?: string | null
  explicit_vat_condition?: number | string | null
  billing_kind?: string | null
  billing_doc_type?: number | string | null
  billing_doc_number?: number | string | null
  billing_name?: string | null
  billing_vat_condition?: number | string | null
  buyer_name?: string | null
  buyer_dni?: string | null
}

export type ReceiverResolution =
  | { ok: true; receiver: FiscalReceiver }
  | { ok: false; reason: "fiscal_data_required" | "fiscal_data_invalid"; error: FiscalReceiverError; message: string }

function toNumber(value: number | string | null | undefined) {
  if (value === null || value === undefined || value === "") return Number.NaN
  return Number(value)
}

export function resolveInvoiceReceiver(inputs: ReceiverInputs | null, total: number): ReceiverResolution {
  if (inputs && inputs.explicit_doc_type != null) {
    const receiver: FiscalReceiver = {
      docType: toNumber(inputs.explicit_doc_type),
      docNumber: toNumber(inputs.explicit_doc_number),
      // Igual que la base: guardado sin espacios en los extremos.
      name: String(inputs.explicit_name ?? "").trim() || null,
      vatCondition: toNumber(inputs.explicit_vat_condition),
      source: "admin",
    }
    const error = validateFiscalReceiver(receiver, total)
    if (error) {
      return { ok: false, reason: "fiscal_data_invalid", error, message: FISCAL_RECEIVER_ERROR_MESSAGES[error] }
    }
    return { ok: true, receiver }
  }

  // Lo que el cliente pidió en el checkout: nunca se sustituye por otro receptor.
  if (inputs && inputs.billing_kind != null) {
    const receiver: FiscalReceiver = {
      docType: toNumber(inputs.billing_doc_type),
      docNumber: toNumber(inputs.billing_doc_number),
      name: String(inputs.billing_name ?? "").trim() || null,
      vatCondition: toNumber(inputs.billing_vat_condition),
      source: "checkout",
    }
    const error = validateFiscalReceiver(receiver, total)
    if (error) {
      return { ok: false, reason: "fiscal_data_invalid", error, message: FISCAL_RECEIVER_ERROR_MESSAGES[error] }
    }
    return { ok: true, receiver }
  }

  // Pedidos anteriores a la captura en checkout.
  const buyerName = cleanName(inputs?.buyer_name)
  const buyerDni = String(inputs?.buyer_dni ?? "").replace(/\D/g, "")
  if (buyerName && /^\d{7,8}$/.test(buyerDni)) {
    const identified: FiscalReceiver = {
      docType: RECEIVER_DOC_TYPE.dni,
      docNumber: Number(buyerDni),
      // Igual que la base: el nombre del perfil sin espacios en los extremos.
      name: String(inputs?.buyer_name ?? "").trim(),
      vatCondition: CONSUMIDOR_FINAL_VAT_CONDITION,
      source: "buyer_profile",
    }
    if (!validateFiscalReceiver(identified, total)) return { ok: true, receiver: identified }
  }

  if (!validateFiscalReceiver(ANONYMOUS_CONSUMER_FINAL, total)) {
    return { ok: true, receiver: ANONYMOUS_CONSUMER_FINAL }
  }

  const error: FiscalReceiverError = "RECEIVER_IDENTIFICATION_REQUIRED"
  return { ok: false, reason: "fiscal_data_required", error, message: FISCAL_RECEIVER_ERROR_MESSAGES[error] }
}

export interface ReceiverSnapshotRow {
  invoice_receiver_doc_type?: number | string | null
  invoice_receiver_doc_number?: number | string | null
  invoice_receiver_name?: string | null
  invoice_receiver_vat_condition?: number | string | null
}

export interface AuthorizedReceiver {
  docType: number
  docNumber: number
  name: string | null
  vatCondition: number
}

/**
 * Receptor con el que ARCA autorizó (o se pidió) la factura. Sin captura
 * (facturas anteriores a 20261205120000): 99/0/Consumidor Final, que es lo
 * que se envió siempre hasta entonces.
 */
export function invoiceReceiverFromSnapshot(row: ReceiverSnapshotRow | null | undefined): AuthorizedReceiver {
  if (row?.invoice_receiver_doc_type == null) {
    return { docType: 99, docNumber: 0, name: null, vatCondition: CONSUMIDOR_FINAL_VAT_CONDITION }
  }
  return {
    docType: Number(row.invoice_receiver_doc_type),
    docNumber: Number(row.invoice_receiver_doc_number),
    name: cleanName(row.invoice_receiver_name),
    vatCondition: Number(row.invoice_receiver_vat_condition),
  }
}

export function creditNoteReceiverFromRow(row: {
  receiver_doc_type?: number | string | null
  receiver_doc_number?: number | string | null
  receiver_name?: string | null
  receiver_vat_condition?: number | string | null
} | null | undefined): AuthorizedReceiver | null {
  if (row?.receiver_doc_type == null) return null
  return {
    docType: Number(row.receiver_doc_type),
    docNumber: Number(row.receiver_doc_number),
    name: cleanName(row.receiver_name),
    vatCondition: Number(row.receiver_vat_condition),
  }
}

export function receiverDocTypeLabel(docType: number) {
  return DOC_TYPE_LABELS[docType] ?? `Tipo ${docType}`
}

export function receiverVatConditionLabel(vatCondition: number) {
  return CLASS_C_RECEIVER_VAT_CONDITIONS[vatCondition] ?? `Condición ${vatCondition}`
}

function formatCuit(digits: string) {
  return `${digits.slice(0, 2)}-${digits.slice(2, 10)}-${digits.slice(10)}`
}

/** Texto del documento tal como se imprime en el comprobante. */
export function formatReceiverDocument(receiver: AuthorizedReceiver) {
  if (receiver.docType === RECEIVER_DOC_TYPE.anonymous) return "Sin identificar"
  const digits = String(receiver.docNumber)
  if (receiver.docType === RECEIVER_DOC_TYPE.dni) return digits
  return digits.length === 11 ? formatCuit(digits) : digits
}

export function receiverDisplayName(receiver: AuthorizedReceiver) {
  if (receiver.docType === RECEIVER_DOC_TYPE.anonymous) return "Consumidor final"
  return receiver.name ?? "Sin nombre informado"
}

/** Mismo receptor (para conciliar contra lo que informa ARCA). */
export function sameReceiver(a: Pick<AuthorizedReceiver, "docType" | "docNumber">, b: Pick<AuthorizedReceiver, "docType" | "docNumber">) {
  return Number(a.docType) === Number(b.docType) && Number(a.docNumber) === Number(b.docNumber)
}
