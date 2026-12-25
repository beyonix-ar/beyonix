import "server-only"

import { createHash } from "node:crypto"

import type { createAdminClient } from "../supabase/admin.ts"
import type { StoreBenefitRow } from "../customer-store-benefits.ts"
import {
  getConditionedStockIdFromValue,
  getVariantIdFromValue,
} from "../products/product-variants.ts"
import {
  assertConditionedCheckoutStock,
  getCheckoutOrderItemUnitPrice,
  getConditionedOrderItemFields,
  getConditionedUnitPrice,
  loadConditionedCheckoutRows,
  normalizeConditionedStockId,
  type ConditionedCheckoutRow,
} from "./conditioned-checkout.ts"
import {
  CheckoutShippingQuoteError,
  normalizeCheckoutShipping,
  normalizeLocalDeliveryShipping,
  type NormalizedCheckoutShipping,
} from "../cart/checkout-shipping.ts"
import {
  assertCorreoArgentinoEnabled,
  resolveVerifiedCorreoArgentinoBranch,
} from "../correo-argentino/checkout-quote.ts"
import {
  isLocalDeliveryProvider,
  type LocalDeliverySettings,
} from "../shipping/local-delivery.ts"
import { getLocalDeliverySettings } from "../shipping/local-delivery-settings.ts"
import { applyLocalSuspension, assertCheckoutModalityEnabled, assertLocalDestinationInCatalog } from "../shipping/multicarrier/storefront.ts"
import { parseArgentineStreetAddress } from "../andreani/address-parsing.ts"
import {
  ANDREANI_EMAIL_MAX_LENGTH,
  ANDREANI_LOCALITY_MAX_LENGTH,
  getAndreaniLocalityTooLongMessage,
  ANDREANI_POSTAL_CODE_PATTERN,
  ANDREANI_RECIPIENT_NAME_MAX_LENGTH,
  ANDREANI_STREET_MAX_LENGTH,
} from "../andreani/shipment-limits.ts"
import {
  resolveVerifiedAndreaniBranch,
  type VerifiedAndreaniBranch,
} from "../andreani/checkout-quote.ts"
import { AndreaniError } from "../andreani/client.ts"
import { assertCatalogStock, STOCK_CHANGED_MESSAGE } from "../cart/stock-status.ts"
import { getColorName } from "../products/variant-color.ts"
import type {
  InstallmentCount,
  InstallmentsFinancingConfig,
} from "../products/installments.ts"
import type { MercadoPagoPaymentModality } from "../pricing/checkout-pricing.ts"
import { getPaymentComposition } from "../customer-credit.ts"
import {
  normalizeCheckoutBilling,
  type CheckoutBillingColumns,
  type CheckoutBillingInput,
} from "../arca/fiscal-receiver.ts"
import type { ShippingBonusSettings } from "../store-config.ts"
import {
  CheckoutReservationExpiredError,
  commitCheckoutStepReservation,
  deleteIncompleteCheckoutOrder,
  normalizeReservationSessionId,
  type CheckoutReservationCommitment,
} from "./checkout-inventory.ts"

export interface InsufficientStockConflictItem {
  productId: number
  variantId: number | null
  conditionedStockId: string | null
  displayName: string
  variantName: string | null
}

/**
 * Se lanza cuando uno o más ítems del carrito piden más cantidad de la que
 * hay realmente disponible para vender. A propósito NO lleva el stock real
 * en ninguna parte (ni en el mensaje ni en `items`): el cliente nunca debe
 * poder inferir cuánto inventario queda a partir de un error de checkout.
 * Reúne TODOS los conflictos del carrito en una sola instancia para que el
 * cliente los vea de una vez, en lugar de ir descubriéndolos uno por uno en
 * sucesivos intentos de pago.
 */
export class InsufficientStockError extends Error {
  readonly items: InsufficientStockConflictItem[]

  constructor(items: InsufficientStockConflictItem[]) {
    super(STOCK_CHANGED_MESSAGE)
    this.name = "InsufficientStockError"
    this.items = items
  }
}

/**
 * Topes defensivos independientes de la base: hoy el RPC remoto (mientras la
 * migración 20260903150000 no esté aplicada) no limita ni cantidad de líneas
 * ni cantidad por línea, así que un payload con miles de ítems o una cantidad
 * absurda igual llegaría a disparar catálogo + inserts + N advisory locks por
 * producto. Nunca decide sobreventa (eso lo sigue haciendo el stock real) --
 * sólo evita procesar un carrito imposible antes de tocar la base.
 */
export const MAX_CHECKOUT_LINE_ITEMS = 50
export const MAX_CHECKOUT_ITEM_QUANTITY = 999

export class InvalidCheckoutItemsError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "InvalidCheckoutItemsError"
  }
}

export interface CheckoutOrderItemInput {
  productId?: number
  quantity?: number
  variantId?: number | null
  conditionedStockId?: string | null
  color?: string | null
}

export interface CheckoutOrderCustomerInput {
  nombre?: string
  email?: string
  telefono?: string
  dni?: string
  direccion?: string
  cpDestino?: string
  localidad?: string
  provincia?: string
  /**
   * Datos de facturación (Factura C). Sin la sección (clientes anteriores):
   * consumidor final con el nombre y DNI de arriba.
   */
  billing?: CheckoutBillingInput | null
}

export interface CheckoutOrderShippingInput {
  provider?: string
  type?: "sucursal" | "domicilio"
  /** Servicio elegido (Correo Argentino: clasico o expreso); debe coincidir con el firmado. */
  service?: string | null
  quoteToken?: string
  /** Envío BEYONIX: importe que vio el cliente (sólo para detectar cambios, ver normalizeLocalDeliveryShipping). */
  expectedCostCharged?: number | null
  /** Sucursal elegida (idgla Andreani o código Correo Argentino). Sólo relevante cuando type === "sucursal"; se reverifica server-side, nunca se persiste tal cual. */
  sucursalId?: string | number
}

/** Sucursal Correo Argentino reverificada en MiCorreo al crear la orden. */
export interface VerifiedCorreoArgentinoBranch {
  carrier: "correo_argentino"
  /** Mismo valor que `code`: identifica la sucursal en las huellas de compra. */
  id: string
  code: string
  name: string
  address: string
  locality: string | null
  postalCode: string | null
}

export type VerifiedCheckoutShippingBranch = VerifiedAndreaniBranch | VerifiedCorreoArgentinoBranch

function isCorreoArgentinoBranch(branch: VerifiedCheckoutShippingBranch | null): branch is VerifiedCorreoArgentinoBranch {
  return branch !== null && "carrier" in branch && branch.carrier === "correo_argentino"
}

export interface CheckoutOrderRequestPayload {
  items?: CheckoutOrderItemInput[]
  reservationSessionId?: string | null
  storeBenefitId?: string | null
  customerCreditAmount?: number | string | null
  customer?: CheckoutOrderCustomerInput
  shipping?: CheckoutOrderShippingInput
  /** Legado (clientes previos al modelo contado/cuotas): una cuota 2/3/6 equivale a `mercadoPagoMode: "financed"`. */
  installmentsModality?: number | string | null
  /** Modalidad de Mercado Pago elegida: "cash" (1 pago, precio contado) o "financed" (cuotas sin interés). Se revalida server-side. */
  mercadoPagoMode?: string | null
  /** Cuota elegida en BEYONIX (2/3/6) con "financed": tiene que estar confirmada sin interés por Mercado Pago. */
  mercadoPagoInstallments?: number | null
  /**
   * Total que el cliente vio en pantalla. NUNCA se usa para cobrar: sólo
   * para rechazar el pago (409 PRICING_CHANGED) si el total recalculado en
   * el servidor es distinto, así Mercado Pago nunca recibe un monto que el
   * cliente no vio.
   */
  expectedTotal?: number | null
  /**
   * Cuota máxima sin interés que el cliente vio (1 = crédito en 1 pago). Igual
   * que `expectedTotal`: nunca decide nada, sólo rechaza (409) si Mercado Pago
   * ya no confirma lo que se le mostró.
   */
  expectedMaxInstallments?: number | null
  /** Política de financiación que vio el cliente; sólo se usa para detectar un cambio y devolver 409. */
  expectedFinancedPricePolicy?: "cover_costs" | "same_as_cash" | null
  /** Aceptación explícita de términos y condiciones (checkbox obligatorio del checkout). */
  termsAccepted?: boolean | null
  /**
   * Sesión de Analítica del navegador (no la de reserva de stock). Sólo se
   * usa para atribuir la compra en Analítica; inválida o ausente, se ignora.
   */
  analyticsSessionId?: string | null
}

export const CHECKOUT_TERMS_NOT_ACCEPTED_MESSAGE =
  "Para continuar tenés que aceptar los términos y condiciones."

/**
 * Los tres flujos de compra (transferencia, Mercado Pago y saldo a favor)
 * exigen la aceptación explícita: sólo `true` literal cuenta.
 */
export function hasAcceptedCheckoutTerms(payload: Pick<CheckoutOrderRequestPayload, "termsAccepted">) {
  return payload.termsAccepted === true
}

export interface NormalizedCheckoutOrderItem {
  productId: number
  quantity: number
  variantId: number | null
  conditionedStockId: string | null
  /** Unidad de un producto con venta aleatoria (variante física asignada). */
  randomFulfillment?: boolean
}

export interface NormalizedCheckoutOrderCustomer {
  cliente_nombre: string | null
  cliente_email: string | null
  cliente_telefono: string | null
  cliente_dni: string | null
  cliente_direccion: string | null
  cp_destino: string | null
  localidad: string | null
  provincia: string | null
  billing_kind: CheckoutBillingColumns["billing_kind"] | null
  billing_doc_type: number | null
  billing_doc_number: number | null
  billing_name: string | null
  billing_vat_condition: number | null
}

const NO_BILLING = {
  billing_kind: null,
  billing_doc_type: null,
  billing_doc_number: null,
  billing_name: null,
  billing_vat_condition: null,
} as const

/** Error de los datos de facturación, fuera del objeto que se inserta en ordenes. */
const billingErrors = new WeakMap<NormalizedCheckoutOrderCustomer, string>()

export interface CheckoutOrderProductRow {
  id: number
  nombre: string
  precio: number
  stock: number
  activo: boolean
  /** El cliente no elige variante: BEYONIX asigna una física con stock. */
  venta_aleatoria?: boolean | null
}

export interface CheckoutOrderVariantRow {
  id: number
  producto_id: number
  nombre: string
  color_hex: string | null
  stock: number | null
  activo: boolean
  orden: number | null
}

export interface CheckoutOrderCartRow {
  product: CheckoutOrderProductRow
  quantity: number
  unitPrice: number
}

export interface PreparedCheckoutOrderCatalog {
  products: CheckoutOrderProductRow[]
  conditionedRows: Map<string, ConditionedCheckoutRow>
  cartRows: CheckoutOrderCartRow[]
}

interface CheckoutCatalogValidationMessages {
  unavailableProducts?: string
  invalidVariant?: (productName: string) => string
}

interface CheckoutOrderShippingParams {
  shipping: CheckoutOrderShippingInput | null | undefined
  customer: CheckoutOrderCustomerInput | null | undefined
  items: NormalizedCheckoutOrderItem[]
  productsTotal: number
  customerCreditApplied?: boolean
  settings: ShippingBonusSettings
  /** Recargo logístico vigente (Admin → Logística → Transportistas → Precios y promociones). */
  markupPercent: number
  /** Envío BEYONIX leído fresco; obligatorio cuando el cliente eligió esa modalidad. */
  localDelivery?: LocalDeliverySettings | null
}

export interface CheckoutOrderPricingSnapshot {
  cashPriceTotal: number
  transferPriceTotal: number | null
  financedPriceTotal: number | null
  maxInstallmentCount: InstallmentCount | null
  transferDiscountPercent: number
  nationalTaxesIncidencePercent: number
  cftea: { monthlyRate: number; annualPercent: number } | null
  /**
   * Ajuste de redondeo final de cuotas (`roundUpCheckoutTotalForInstallments`)
   * ya incluido en `ordenes.total`/`external_amount_due`; 0 sin cuotas.
   * Permite reconstruir el total histórico sin tocar el envío persistido.
   */
  installmentsRoundingAdjustment: number
  priceWithoutNationalTaxes: { cash: number; financed: number | null }
  /**
   * Campos aditivos de órdenes Mercado Pago creadas con el modelo
   * contado/cuotas (ver `buildMercadoPagoPricingSnapshot` en
   * lib/pricing/checkout-pricing.ts). Opcionales: los pedidos previos no los
   * tienen y no se reescriben.
   */
  mercadoPagoModality?: MercadoPagoPaymentModality
  finalTotal?: number
  externalAmountDue?: number
  customerCreditApplied?: number
  preferenceMaxInstallments?: number
  cfteaByCount?: Partial<Record<InstallmentCount, number>> | null
  installmentsFinancing?: InstallmentsFinancingConfig
  /**
   * LEGACY (sólo pedidos anteriores a la financiación centralizada): regla
   * de precio en cuotas por producto (sin recargo). Ya no se escribe.
   */
  installmentsPricingRule?: "surcharge" | "without_surcharge" | "mixed"
  installmentsWithoutSurchargeProductIds?: number[]
  economicFingerprint?: string
}

interface CheckoutOrderInstallmentsParams {
  /** Cuota elegida; `null` cuando el cliente la elige dentro de Checkout Pro (modalidad "en cuotas"). */
  count: InstallmentCount | null
  percent: number
  productsBaseAmount: number
  surchargeAmount: number
  maxEligibleCount: InstallmentCount | null
}

interface CheckoutOrderBaseParams {
  userId: string | null
  total: number
  externalAmountDue: number
  creditBalanceUsed: number
  paymentMethodId: string
  reservationSessionId?: string | null
  storeBenefit?: Pick<
    StoreBenefitRow,
    "id" | "code" | "benefit_type" | "percent"
  > | null
  storeBenefitDiscountAmount: number
  customer: NormalizedCheckoutOrderCustomer
  installments?: CheckoutOrderInstallmentsParams | null
  pricingSnapshot?: CheckoutOrderPricingSnapshot | null
}

interface PersistCheckoutOrderItemsParams {
  orderClient: CheckoutOrderDatabaseClient
  admin: CheckoutOrderDatabaseClient
  orderId: number
  items: NormalizedCheckoutOrderItem[]
  products: CheckoutOrderProductRow[]
  conditionedRows: Map<string, ConditionedCheckoutRow>
  reservationSessionId?: string | null
  reservationCommitment: CheckoutReservationCommitment
  insertErrorMessage?: string
}

type CheckoutOrderDatabaseClient = ReturnType<typeof createAdminClient>

const PRODUCT_SELECT = "id, nombre, precio, stock, activo, venta_aleatoria"
const VARIANT_SELECT = "id, producto_id, nombre, color_hex, stock, activo, orden"

export function normalizeCheckoutOrderItems(
  items: CheckoutOrderItemInput[] | null | undefined,
) {
  if (!Array.isArray(items)) return []

  if (items.length > MAX_CHECKOUT_LINE_ITEMS) {
    throw new InvalidCheckoutItemsError(
      "El carrito tiene demasiadas líneas de productos distintas.",
    )
  }

  const normalized = items
    .map((item): NormalizedCheckoutOrderItem => {
      const conditionedStockId =
        normalizeConditionedStockId(item.conditionedStockId) ||
        getConditionedStockIdFromValue(item.color)

      return {
        productId: Number(item.productId),
        quantity: Math.trunc(Number(item.quantity)),
        variantId: conditionedStockId
          ? null
          : Number(item.variantId) ||
            getVariantIdFromValue(item.color) ||
            null,
        conditionedStockId,
      }
    })
    .filter(
      (item) =>
        Number.isFinite(item.productId) &&
        Number.isFinite(item.quantity) &&
        item.quantity > 0,
    )

  if (normalized.some((item) => item.quantity > MAX_CHECKOUT_ITEM_QUANTITY)) {
    throw new InvalidCheckoutItemsError(
      "Alguna cantidad del carrito supera el máximo permitido por producto.",
    )
  }

  return normalized
}

export function normalizeCheckoutOrderCustomer(
  customer: CheckoutOrderCustomerInput | null | undefined,
): NormalizedCheckoutOrderCustomer {
  const normalized = {
    cliente_nombre: customer?.nombre?.trim() || null,
    cliente_email: customer?.email?.trim() || null,
    cliente_telefono: customer?.telefono?.trim() || null,
    cliente_dni: customer?.dni?.replace(/\D/g, "").trim() || null,
    cliente_direccion: customer?.direccion?.trim() || null,
    cp_destino: customer?.cpDestino?.trim() || null,
    localidad: customer?.localidad?.trim() || null,
    provincia: customer?.provincia?.trim() || null,
  }
  // Intención fiscal capturada con el pedido, antes de cualquier pago: el
  // cron factura con esto y nunca lo sustituye (lib/arca/fiscal-receiver.ts).
  const billing = normalizeCheckoutBilling(customer?.billing, {
    name: normalized.cliente_nombre,
    dni: normalized.cliente_dni,
  })
  const result: NormalizedCheckoutOrderCustomer = {
    ...normalized,
    ...(billing.ok ? billing.columns : NO_BILLING),
  }
  if (!billing.ok) billingErrors.set(result, billing.message)
  return result
}

/**
 * BLOQUEANTE 2 (auditoría Andreani Parte 2/4): además de "¿está completo?",
 * valida acá mismo -- ANTES de crear la orden -- que el dato sea compatible
 * con lo que exige la creación real del envío Andreani (mismos límites de
 * lib/andreani/shipment-limits.ts que ya usa order-shipment.ts). Antes, un
 * checkout con nombre/email largos o una altura de 7+ dígitos se completaba
 * igual y recién fallaba al clickear "Generar envío" en Admin.
 */
export function getCheckoutOrderCustomerValidationError(
  customer: NormalizedCheckoutOrderCustomer,
) {
  if (!customer.cliente_nombre || customer.cliente_nombre.length < 3) {
    return "Ingresá el nombre de quien recibe."
  }

  if (customer.cliente_nombre.length > ANDREANI_RECIPIENT_NAME_MAX_LENGTH) {
    return `El nombre de quien recibe no puede superar los ${ANDREANI_RECIPIENT_NAME_MAX_LENGTH} caracteres.`
  }

  if (
    !customer.cliente_email ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customer.cliente_email)
  ) {
    return "Ingresá un email válido."
  }

  if (customer.cliente_email.length > ANDREANI_EMAIL_MAX_LENGTH) {
    return `El email no puede superar los ${ANDREANI_EMAIL_MAX_LENGTH} caracteres.`
  }

  const phone = customer.cliente_telefono?.replace(/\D/g, "") ?? ""
  if (phone.length < 8 || phone.length > 15) {
    return "Ingresá un teléfono válido."
  }

  if (!/^\d{7,8}$/.test(customer.cliente_dni ?? "")) {
    return "Ingresá un DNI válido."
  }

  if (!customer.cliente_direccion || customer.cliente_direccion.length < 5) {
    return "Ingresá una dirección válida."
  }

  if (!customer.localidad || customer.localidad.length > ANDREANI_LOCALITY_MAX_LENGTH) {
    return customer.localidad
      ? getAndreaniLocalityTooLongMessage(customer.localidad)
      : "Ingresá la localidad de entrega."
  }

  if (!customer.cp_destino || !ANDREANI_POSTAL_CODE_PATTERN.test(customer.cp_destino.trim())) {
    return "Ingresá un código postal válido de 4 números."
  }

  // La altura (numero) sólo se puede identificar con hasta 6 dígitos -- ver
  // ANDREANI_STREET_NUMBER_MAX_DIGITS en address-parsing.ts. Una dirección
  // sin altura reconocible, o con calle/altura más larga que el límite real,
  // se bloquea acá en vez de recién en "Generar envío".
  const address = parseArgentineStreetAddress(customer.cliente_direccion)
  if (
    !address.calle ||
    !address.numero ||
    address.calle.length > ANDREANI_STREET_MAX_LENGTH ||
    address.numero.length > ANDREANI_STREET_MAX_LENGTH
  ) {
    return "Ingresá una dirección con calle y altura reconocibles (ej. \"Av. Siempre Viva 742\")."
  }

  const billingError = billingErrors.get(customer)
  if (billingError || !customer.billing_kind) {
    return billingError || "Revisá los datos de facturación."
  }

  return ""
}

export async function loadAndValidateCheckoutOrderCatalog(
  catalogClient: CheckoutOrderDatabaseClient,
  admin: CheckoutOrderDatabaseClient,
  items: NormalizedCheckoutOrderItem[],
  messages: CheckoutCatalogValidationMessages = {},
): Promise<PreparedCheckoutOrderCatalog> {
  const productIds = [...new Set(items.map((item) => item.productId))]
  const { data: products, error: productsError } = await catalogClient
    .from("productos")
    .select(PRODUCT_SELECT)
    .in("id", productIds)

  if (productsError) {
    throw new Error("No se pudieron validar los productos.")
  }

  const productRows = (products ?? []) as CheckoutOrderProductRow[]
  if (productRows.length !== productIds.length) {
    throw new Error(
      messages.unavailableProducts ??
        "Hay productos que ya no están disponibles.",
    )
  }

  const { data: variants, error: variantsError } = await catalogClient
    .from("producto_variantes")
    .select(VARIANT_SELECT)
    .in("producto_id", productIds)

  if (variantsError) {
    throw new Error("No se pudieron validar las variantes.")
  }

  const variantRows = (variants ?? []) as CheckoutOrderVariantRow[]
  const conditionedRows = await loadConditionedCheckoutRows(admin, items)

  return prepareCheckoutOrderCatalogRows(
    items,
    productRows,
    variantRows,
    conditionedRows,
    messages,
  )
}

export function prepareCheckoutOrderCatalogRows(
  items: NormalizedCheckoutOrderItem[],
  productRows: CheckoutOrderProductRow[],
  variantRows: CheckoutOrderVariantRow[],
  conditionedRows: Map<string, ConditionedCheckoutRow>,
  messages: CheckoutCatalogValidationMessages = {},
): PreparedCheckoutOrderCatalog {
  const variantsById = new Map(
    variantRows.map((variant) => [variant.id, variant]),
  )
  const variantsByProductId = new Map<number, CheckoutOrderVariantRow[]>()

  for (const variant of variantRows) {
    const productVariants = variantsByProductId.get(variant.producto_id) ?? []
    productVariants.push(variant)
    productVariants.sort(
      (left, right) =>
        (left.orden ?? 0) - (right.orden ?? 0) || left.id - right.id,
    )
    variantsByProductId.set(variant.producto_id, productVariants)
  }

  // Se juntan TODOS los conflictos de stock del carrito antes de fallar, en
  // vez de cortar en el primer ítem: el cliente tiene que ver de una sola
  // vez todo lo que tiene que ajustar, no ir descubriéndolo pedido a pedido.
  const stockConflicts: InsufficientStockConflictItem[] = []

  for (const item of items) {
    if (!item.variantId && !item.conditionedStockId) {
      const activeVariants =
        variantsByProductId
          .get(item.productId)
          ?.filter((variant) => variant.activo) ?? []
      const randomProduct = productRows.find((row) => row.id === item.productId)?.venta_aleatoria === true
      if (activeVariants.length === 1) {
        item.variantId = activeVariants[0].id
      } else if (activeVariants.length > 1 && !randomProduct) {
        throw new Error(
          "Elegí la variante exacta antes de confirmar la compra.",
        )
      }
      // Venta aleatoria: sin variante elegida. El stock que se valida es el
      // del producto (suma de sus variantes físicas) y la variante concreta
      // sale de la reserva del Paso 3 (ver resolveRandomFulfillmentItems).
    }

    const product = productRows.find((row) => row.id === item.productId)
    if (!product) throw new Error("Producto inexistente.")

    const variant = item.variantId
      ? variantsById.get(item.variantId)
      : undefined

    if (item.variantId && (!variant || variant.producto_id !== product.id)) {
      throw new Error(
        messages.invalidVariant?.(product.nombre) ??
          `Variante inválida para ${product.nombre}.`,
      )
    }

    // Un producto/variante desactivado no es un problema de "cantidad": ni
    // reduciéndola el cliente puede continuar. Se corta de inmediato con el
    // mensaje genérico de disponibilidad, en vez de sumarlo a la lista de
    // conflictos de stock insuficiente (que sí se resuelven bajando la
    // cantidad pedida).
    if (
      !item.conditionedStockId &&
      (product.activo === false ||
        (variant ? variant.activo === false : false))
    ) {
      throw new Error(STOCK_CHANGED_MESSAGE)
    }

    let hasStock = true
    let conditioned: ConditionedCheckoutRow | null = null

    try {
      conditioned = assertConditionedCheckoutStock(item, conditionedRows)
    } catch {
      hasStock = false
    }

    if (hasStock && !conditioned) {
      try {
        assertCatalogStock(item.quantity, product, variant)
      } catch {
        hasStock = false
      }
    }

    if (!hasStock) {
      stockConflicts.push({
        productId: item.productId,
        variantId: item.variantId,
        conditionedStockId: item.conditionedStockId,
        displayName: product.nombre,
        variantName: variant
          ? getColorName(variant.color_hex, variant.nombre)
          : null,
      })
    }
  }

  if (stockConflicts.length > 0) {
    throw new InsufficientStockError(stockConflicts)
  }

  const cartRows = items.map((item) => {
    const product = productRows.find((row) => row.id === item.productId)!

    return {
      product,
      quantity: item.quantity,
      unitPrice: getConditionedUnitPrice(
        product.precio,
        item.conditionedStockId
          ? conditionedRows.get(item.conditionedStockId)
          : null,
      ),
    }
  })

  return { products: productRows, conditionedRows, cartRows }
}

export function normalizeCheckoutOrderShipping({
  shipping,
  customer,
  items,
  productsTotal,
  customerCreditApplied = false,
  settings,
  markupPercent,
  localDelivery,
}: CheckoutOrderShippingParams): NormalizedCheckoutShipping {
  // Envío BEYONIX: reglas propias e independientes de la bonificación de
  // Andreani; el saldo a favor nunca lo vuelve gratis.
  if (isLocalDeliveryProvider(shipping?.provider)) {
    return normalizeLocalDeliveryShipping(
      shipping,
      { provincia: customer?.provincia, localidad: customer?.localidad, cpDestino: customer?.cpDestino },
      productsTotal,
      localDelivery,
    )
  }
  return normalizeCheckoutShipping(
    shipping,
    {
      cpDestino: customer?.cpDestino,
      localidad: customer?.localidad,
      provincia: customer?.provincia,
      direccion: customer?.direccion,
      sucursalId: shipping?.type === "sucursal" ? shipping.sucursalId : null,
      items,
    },
    productsTotal,
    { customerCreditApplied, settings, markupPercent },
  )
}

/**
 * Configuración fresca de Envío BEYONIX, sólo si el cliente eligió esa
 * modalidad (Andreani no paga esta lectura). Estricta: una falla de lectura
 * corta la compra en vez de validar el envío con valores supuestos.
 */
export function loadCheckoutLocalDeliverySettings(
  shipping: CheckoutOrderShippingInput | null | undefined,
): Promise<LocalDeliverySettings | null> {
  return isLocalDeliveryProvider(shipping?.provider)
    ? getLocalDeliverySettings().then((settings) => applyLocalSuspension(settings))
    : Promise.resolve(null)
}

/**
 * Verificación server-side de la sucursal Andreani elegida por el cliente
 * (nunca se persiste lo que mandó el navegador tal cual). Domicilio no
 * requiere nada acá y devuelve null. Sucursal exige un id -- sin fallback
 * silencioso a domicilio ni destino inventado.
 */
export async function resolveCheckoutOrderShippingBranch(
  shipping: CheckoutOrderShippingInput | undefined,
  customer: CheckoutOrderCustomerInput | undefined,
  dependencies?: Parameters<typeof resolveVerifiedAndreaniBranch>[2],
  correoDependencies?: Parameters<typeof resolveVerifiedCorreoArgentinoBranch>[2] & Parameters<typeof assertCorreoArgentinoEnabled>[0],
): Promise<VerifiedCheckoutShippingBranch | null> {
  await assertCheckoutModalityEnabled(shipping)
  await assertLocalDestinationInCatalog(shipping, { provincia: customer?.provincia, localidad: customer?.localidad, cpDestino: customer?.cpDestino })
  if (shipping?.provider === "correo_argentino") {
    return resolveCorreoArgentinoOrderBranch(shipping, customer, correoDependencies)
  }
  if (shipping?.type !== "sucursal") return null

  const sucursalId = shipping.sucursalId
  if (
    sucursalId === undefined ||
    sucursalId === null ||
    String(sucursalId).trim() === ""
  ) {
    throw new AndreaniError(
      "VALIDATION_ERROR",
      "Elegí una sucursal para continuar con el retiro en sucursal.",
    )
  }

  return resolveVerifiedAndreaniBranch(
    {
      localidad: customer?.localidad ?? "",
      provincia: customer?.provincia ?? "",
      cpDestino: customer?.cpDestino ?? "",
    },
    sucursalId,
    dependencies,
  )
}

/**
 * Correo Argentino al crear la orden: el transportista tiene que seguir
 * habilitado en el servidor y, en sucursal, la sucursal tiene que existir en
 * MiCorreo con entrega al cliente para el destino. Cualquier cambio exige
 * volver a cotizar (409), nunca se persiste el dato del navegador.
 */
async function resolveCorreoArgentinoOrderBranch(
  shipping: CheckoutOrderShippingInput,
  customer: CheckoutOrderCustomerInput | undefined,
  dependencies: Parameters<typeof resolveVerifiedCorreoArgentinoBranch>[2] & Parameters<typeof assertCorreoArgentinoEnabled>[0] = {},
): Promise<VerifiedCorreoArgentinoBranch | null> {
  try {
    await assertCorreoArgentinoEnabled(dependencies, dependencies.env ?? process.env)
    if (shipping.type !== "sucursal") return null
    const code = shipping.sucursalId == null ? "" : String(shipping.sucursalId)
    const branch = await resolveVerifiedCorreoArgentinoBranch(
      { cpDestino: customer?.cpDestino ?? "", localidad: customer?.localidad ?? "", provincia: customer?.provincia ?? "" },
      code,
      dependencies,
    )
    return { carrier: "correo_argentino", id: branch.code, ...branch }
  } catch {
    throw new CheckoutShippingQuoteError("El envío elegido ya no está disponible. Volvé a cotizar antes de continuar.")
  }
}

export function getCheckoutOrderShippingFields(
  shipping: NormalizedCheckoutShipping,
  branch: VerifiedCheckoutShippingBranch | null = null,
) {
  const correoBranch = isCorreoArgentinoBranch(branch) ? branch : null
  const andreaniBranch = isCorreoArgentinoBranch(branch) ? null : branch
  if (shipping.provider === "correo_argentino" && (shipping.type === "sucursal") !== (correoBranch !== null)) {
    throw new CheckoutShippingQuoteError("El envío elegido ya no está disponible. Volvé a cotizar antes de continuar.")
  }
  return {
    // Sólo Correo Argentino escribe servicio y sucursal propia: las órdenes de
    // Andreani y Envío BEYONIX no cambian su forma (ordenes_shipping_carrier_service_check).
    ...(shipping.provider === "correo_argentino"
      ? {
          shipping_service: shipping.service,
          shipping_branch: correoBranch
            ? { code: correoBranch.code, name: correoBranch.name, address: correoBranch.address, locality: correoBranch.locality, postalCode: correoBranch.postalCode }
            : null,
        }
      : {}),
    shipping_provider: shipping.provider,
    shipping_type: shipping.type,
    shipping_cost_real: shipping.costReal,
    shipping_cost_charged: shipping.costCharged,
    free_shipping_applied: shipping.freeShippingApplied,
    // Snapshot permanente: un cambio posterior del recargo en Admin nunca
    // recalcula estas órdenes. Envío BEYONIX no tiene tarifa de proveedor:
    // el snapshot queda completo en NULL (ordenes_shipping_snapshot_complete_check)
    // y su historia vive en shipping_cost_real/shipping_cost_charged.
    shipping_provider_quote_amount: shipping.pricing?.providerAmount ?? null,
    shipping_markup_percent: shipping.pricing?.markupPercent ?? null,
    shipping_markup_amount: shipping.pricing?.markupAmount ?? null,
    shipping_rounding_amount: shipping.pricing?.roundingAmount ?? null,
    shipping_benefit_amount: shipping.pricing ? shipping.benefitAmount : null,
    shipping_estimate: shipping.estimate,
    andreani_sucursal_id: andreaniBranch?.id ?? null,
    andreani_sucursal_codigo: andreaniBranch?.codigo ?? null,
    andreani_sucursal_nombre: andreaniBranch?.nombre ?? null,
    andreani_sucursal_direccion: andreaniBranch?.direccion ?? null,
    andreani_sucursal_localidad: andreaniBranch?.localidad ?? null,
    andreani_sucursal_provincia: andreaniBranch?.provincia ?? null,
    andreani_sucursal_cp: andreaniBranch?.codigoPostal ?? null,
  }
}

/**
 * Envío de la huella anti-duplicados. Andreani y Envío BEYONIX conservan
 * exactamente su forma anterior (las órdenes pendientes siguen coincidiendo);
 * Correo Argentino suma servicio y código de sucursal.
 */
export function getCheckoutFingerprintShipping(shipping: ReturnType<typeof getCheckoutOrderShippingFields>): CustomerCheckoutFingerprintShipping {
  if (shipping.shipping_provider === "correo_argentino") {
    return {
      provider: shipping.shipping_provider,
      type: shipping.shipping_type,
      sucursalId: shipping.shipping_branch?.code ?? null,
      service: shipping.shipping_service ?? null,
    }
  }
  return { provider: shipping.shipping_provider, type: shipping.shipping_type, sucursalId: shipping.andreani_sucursal_id }
}

export interface CustomerCheckoutFingerprintShipping {
  provider: string
  type: string
  sucursalId?: string | number | null
  /** Sólo Correo Argentino (Clásico/Expreso). */
  service?: string | null
}

export interface CustomerCheckoutFingerprintInput {
  userId: string | null
  items: NormalizedCheckoutOrderItem[]
  shipping: CustomerCheckoutFingerprintShipping
  storeBenefitId?: string | null
}

function normalizeFingerprintItems(items: NormalizedCheckoutOrderItem[]) {
  return [...items]
    .map((item) => ({
      productId: item.productId,
      quantity: item.quantity,
      variantId: item.variantId,
      conditionedStockId: item.conditionedStockId,
    }))
    .sort(
      (left, right) =>
        left.productId - right.productId ||
        (left.variantId ?? 0) - (right.variantId ?? 0) ||
        (left.conditionedStockId ?? "").localeCompare(
          right.conditionedStockId ?? "",
        ),
    )
}

/**
 * Segundo eje de deduplicación de checkout, independiente del
 * `checkout_idempotency_key` (que depende de `reservationSessionId`,
 * aislado por pestaña vía sessionStorage -- ver auditoría de ventas).
 * Ancla la identidad de "esta compra" al CLIENTE (usuario_id) y al
 * contenido exacto del carrito, sin importar en qué pestaña ni con qué
 * medio de pago se intente. `null` para invitados: sin usuario_id no hay
 * ninguna señal estable para detectar "misma persona, dos pestañas".
 *
 * Respaldado por el índice único parcial
 * `ordenes_customer_checkout_fingerprint_pending_unique` (sólo mientras
 * `estado='pendiente'` -- ver
 * 20260918130000_customer_checkout_fingerprint_dedup.sql), así que la
 * ventana de deduplicación es el propio ciclo de vida de la orden, no un
 * plazo arbitrario.
 */
export function computeCustomerCheckoutFingerprint({
  userId,
  items,
  shipping,
  storeBenefitId,
}: CustomerCheckoutFingerprintInput): string | null {
  if (!userId) return null

  return `customer-checkout:v1:${createHash("sha256")
    .update(
      JSON.stringify({
        userId,
        items: normalizeFingerprintItems(items),
        shipping: {
          provider: shipping.provider,
          type: shipping.type,
          sucursalId: shipping.sucursalId ? String(shipping.sucursalId) : null,
          ...(shipping.service ? { service: shipping.service } : {}),
        },
        storeBenefitId: storeBenefitId || null,
      }),
    )
    .digest("hex")}`
}

/**
 * `error.message` de Postgres para una violación de índice único incluye el
 * nombre del constraint (`duplicate key value violates unique constraint
 * "..."`) -- se usa para distinguir esta colisión (misma persona, mismo
 * carrito, otra pestaña) de la de `checkout_idempotency_key` (mismo
 * reintento en la MISMA pestaña/sesión), que cada ruta ya maneja con un
 * mensaje distinto.
 */
export function isDuplicateCustomerCheckoutAttempt(
  error: { code?: string; message?: string } | null,
) {
  return (
    error?.code === "23505" &&
    Boolean(error.message?.includes("customer_checkout_fingerprint"))
  )
}

export function buildCheckoutOrderBase({
  userId,
  total,
  externalAmountDue,
  creditBalanceUsed,
  paymentMethodId,
  reservationSessionId,
  storeBenefit,
  storeBenefitDiscountAmount,
  customer,
  installments,
  pricingSnapshot,
}: CheckoutOrderBaseParams) {
  return {
    usuario_id: userId,
    total,
    original_total: total,
    credit_balance_used: 0,
    external_amount_due: externalAmountDue,
    payment_composition: getPaymentComposition({
      paymentMethodId,
      creditBalanceUsed,
      externalAmountDue,
    }),
    estado: "pendiente",
    checkout_idempotency_key: reservationSessionId?.trim()
      ? `checkout:${reservationSessionId.trim()}`
      : null,
    store_benefit_id: storeBenefit?.id ?? null,
    store_benefit_code: storeBenefit?.code ?? null,
    store_benefit_type: storeBenefit?.benefit_type ?? null,
    store_benefit_percent: storeBenefit?.percent ?? null,
    store_benefit_discount_amount: storeBenefitDiscountAmount || null,
    installments_count: installments?.count ?? null,
    installments_percent: installments?.percent ?? null,
    installments_products_base_amount: installments?.productsBaseAmount ?? null,
    installments_surcharge_amount: installments?.surchargeAmount ?? null,
    installments_max_eligible_count: installments?.maxEligibleCount ?? null,
    pricing_snapshot: pricingSnapshot ?? null,
    ...customer,
  }
}

export function buildCheckoutOrderItemsPayload(
  orderId: number,
  items: NormalizedCheckoutOrderItem[],
  products: CheckoutOrderProductRow[],
  conditionedRows: Map<string, ConditionedCheckoutRow>,
) {
  return items.map((item) => {
    const product = products.find((row) => row.id === item.productId)
    const conditioned = item.conditionedStockId
      ? conditionedRows.get(item.conditionedStockId)
      : null

    return {
      orden_id: orderId,
      producto_id: item.productId,
      ...(!conditioned ? { variante_id: item.variantId } : {}),
      ...getConditionedOrderItemFields(conditioned),
      ...(item.randomFulfillment ? { random_fulfillment: true } : {}),
      cantidad: item.quantity,
      precio: product
        ? getCheckoutOrderItemUnitPrice(product.id, product.precio, conditioned)
        : 0,
    }
  })
}

/**
 * Venta aleatoria: cada unidad pedida sin variante se convierte en un renglón
 * de 1 unidad con la variante física que el Paso 3 reservó para esta sesión
 * (reserve_cart_stock, bajo lock por producto). Un renglón por unidad permite
 * que el armado cambie la variante de una unidad sin dividir renglones ya
 * facturados, y que una devolución vuelva a la variante física correcta.
 */
export async function resolveRandomFulfillmentItems(
  admin: CheckoutOrderDatabaseClient,
  items: NormalizedCheckoutOrderItem[],
  products: CheckoutOrderProductRow[],
  reservationSessionId: string | null | undefined,
): Promise<NormalizedCheckoutOrderItem[]> {
  const randomProductIds = new Set(
    items
      .filter((item) => !item.variantId && !item.conditionedStockId &&
        products.find((product) => product.id === item.productId)?.venta_aleatoria === true)
      .map((item) => item.productId),
  )
  if (!randomProductIds.size) return items
  const sessionId = normalizeReservationSessionId(reservationSessionId)
  if (!sessionId) throw new CheckoutReservationExpiredError()

  const { data, error } = await admin
    .from("stock_reservations")
    .select("product_id, variant_id, quantity")
    .eq("session_id", sessionId)
    .in("product_id", [...randomProductIds])
    .is("order_id", null)
    .is("conditioned_stock_id", null)
    .not("variant_id", "is", null)
    .gt("expires_at", new Date().toISOString())
  if (error) throw new Error("No se pudo validar la reserva de stock.")

  const allocations = new Map<number, Array<{ variantId: number; quantity: number }>>()
  for (const row of (data ?? []) as Array<{ product_id: number; variant_id: number; quantity: number }>) {
    const list = allocations.get(Number(row.product_id)) ?? []
    list.push({ variantId: Number(row.variant_id), quantity: Number(row.quantity) })
    allocations.set(Number(row.product_id), list)
  }

  return items.flatMap((item) => {
    if (!randomProductIds.has(item.productId) || item.variantId || item.conditionedStockId) return [item]
    const allocated = (allocations.get(item.productId) ?? []).sort((left, right) => left.variantId - right.variantId)
    if (allocated.reduce((sum, allocation) => sum + allocation.quantity, 0) !== item.quantity) {
      throw new Error(STOCK_CHANGED_MESSAGE)
    }
    return allocated.flatMap((allocation) =>
      Array.from({ length: allocation.quantity }, (): NormalizedCheckoutOrderItem => ({
        productId: item.productId,
        quantity: 1,
        variantId: allocation.variantId,
        conditionedStockId: null,
        randomFulfillment: true,
      })))
  })
}

export async function insertCheckoutOrderItemsAndValidateInventory({
  orderClient,
  admin,
  orderId,
  items,
  products,
  conditionedRows,
  reservationSessionId,
  reservationCommitment,
  insertErrorMessage = "No se pudieron crear los ítems de la orden.",
}: PersistCheckoutOrderItemsParams) {
  let resolvedItems: NormalizedCheckoutOrderItem[]
  try {
    resolvedItems = await resolveRandomFulfillmentItems(admin, items, products, reservationSessionId)
  } catch (resolutionError) {
    await deleteIncompleteCheckoutOrder(admin, orderId)
    throw resolutionError
  }
  const orderItemsPayload = buildCheckoutOrderItemsPayload(
    orderId,
    resolvedItems,
    products,
    conditionedRows,
  )
  const { error } = await orderClient
    .from("orden_items")
    .insert(orderItemsPayload as never)

  if (error) {
    await deleteIncompleteCheckoutOrder(admin, orderId)
    throw new Error(error.message || insertErrorMessage)
  }

  try {
    // Todo medio de pago compromete la reserva vigente del Paso 3 sin
    // renovarla (20 minutos desde que se reservó el stock).
    return await commitCheckoutStepReservation(
      admin, resolvedItems, reservationSessionId, orderId, reservationCommitment,
    )
  } catch (inventoryError) {
    await deleteIncompleteCheckoutOrder(admin, orderId)
    throw inventoryError
  }
}
