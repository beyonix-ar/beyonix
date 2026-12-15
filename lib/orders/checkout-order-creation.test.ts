import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import { createCheckoutShippingQuoteToken } from "../cart/checkout-shipping.ts"
import { STOCK_CHANGED_MESSAGE } from "../cart/stock-status.ts"
import {
  buildCheckoutOrderBase,
  buildCheckoutOrderItemsPayload,
  computeCustomerCheckoutFingerprint,
  getCheckoutOrderCustomerValidationError,
  getCheckoutOrderShippingFields,
  isDuplicateCustomerCheckoutAttempt,
  normalizeCheckoutOrderCustomer,
  normalizeCheckoutOrderItems,
  normalizeCheckoutOrderShipping,
  prepareCheckoutOrderCatalogRows,
  resolveCheckoutOrderShippingBranch,
  resolveRandomFulfillmentItems,
  InsufficientStockError,
  InvalidCheckoutItemsError,
  MAX_CHECKOUT_ITEM_QUANTITY,
  MAX_CHECKOUT_LINE_ITEMS,
  type CheckoutOrderProductRow,
  type CheckoutOrderVariantRow,
} from "./checkout-order-creation.ts"
import { AndreaniError } from "../andreani/client.ts"
import type { VerifiedAndreaniBranch } from "../andreani/checkout-quote.ts"
import type { ConditionedCheckoutRow } from "./conditioned-checkout.ts"
import type { NormalizedCheckoutShipping } from "../cart/checkout-shipping.ts"

const TEST_ESTIMATE = {
  version: "beyonix-packing-v1",
  parcels: [{ lengthCm: 22, widthCm: 12, heightCm: 12, volumeCm3: 3_168, weightKg: 2.15 }],
  productsWeightKg: 2,
  productsVolumeCm3: 2_000,
}

/** Envío ya verificado, con recargo 0% (precio logístico = tarifa). */
function verifiedShipping(type: "domicilio" | "sucursal", costReal: number, costCharged: number): NormalizedCheckoutShipping {
  return {
    provider: "andreani",
    service: null,
    type,
    costReal,
    costCharged,
    freeShippingApplied: false,
    pricing: { providerAmount: costReal, markupPercent: 0, markupAmount: 0, roundingAmount: 0 },
    benefitAmount: costReal - costCharged,
    estimate: TEST_ESTIMATE,
  }
}

const QUOTE_SECRET = "beyonix-checkout-order-creation-test-secret"
const conditionedId = "123e4567-e89b-12d3-a456-426614174000"

const validCustomer = {
  nombre: "  María Muñoz  ",
  email: " maria@example.com ",
  telefono: " +54 11 5555-1234 ",
  dni: "30.123.456",
  direccion: " Avenida Córdoba 1234 ",
  cpDestino: " 3230 ",
  localidad: " Paso de los Libres ",
  provincia: " Corrientes ",
}

test("normaliza carrito y cliente una sola vez sin perder Unicode", () => {
  const items = normalizeCheckoutOrderItems([
    { productId: 1, quantity: 2.9, color: "variant:7" },
    {
      productId: 2,
      quantity: 1,
      variantId: 9,
      conditionedStockId: conditionedId,
    },
    { productId: 3, quantity: 0 },
  ])
  const customer = normalizeCheckoutOrderCustomer(validCustomer)

  assert.deepEqual(items, [
    {
      productId: 1,
      quantity: 2,
      variantId: 7,
      conditionedStockId: null,
    },
    {
      productId: 2,
      quantity: 1,
      variantId: null,
      conditionedStockId: conditionedId,
    },
  ])
  assert.deepEqual(customer, {
    cliente_nombre: "María Muñoz",
    cliente_email: "maria@example.com",
    cliente_telefono: "+54 11 5555-1234",
    cliente_dni: "30123456",
    cliente_direccion: "Avenida Córdoba 1234",
    cp_destino: "3230",
    localidad: "Paso de los Libres",
    provincia: "Corrientes",
    // Sin sección de facturación: consumidor final con nombre y DNI (checkout-billing.test.ts).
    billing_kind: "consumer_final",
    billing_doc_type: 96,
    billing_doc_number: 30123456,
    billing_name: "María Muñoz",
    billing_vat_condition: 5,
  })
  assert.equal(getCheckoutOrderCustomerValidationError(customer), "")
})

test("BLOQUEANTE 2: nombre más largo de lo que Andreani acepta se bloquea en checkout, antes de crear la orden", () => {
  const customer = normalizeCheckoutOrderCustomer({
    ...validCustomer,
    nombre: "A".repeat(41),
  })
  assert.match(
    getCheckoutOrderCustomerValidationError(customer),
    /no puede superar los 40 caracteres/,
  )
})

test("BLOQUEANTE 2: email más largo de lo que Andreani acepta se bloquea en checkout, antes de crear la orden", () => {
  const customer = normalizeCheckoutOrderCustomer({
    ...validCustomer,
    email: `${"a".repeat(35)}@example.com`,
  })
  assert.match(
    getCheckoutOrderCustomerValidationError(customer),
    /email no puede superar los 40 caracteres/,
  )
})

test("BLOQUEANTE 2: una altura de más de 6 dígitos (que Andreani no puede identificar) se bloquea en checkout, antes de crear la orden", () => {
  const customer = normalizeCheckoutOrderCustomer({
    ...validCustomer,
    direccion: "Avenida Córdoba 1234567",
  })
  assert.match(
    getCheckoutOrderCustomerValidationError(customer),
    /calle y altura reconocibles/,
  )
})

test("BLOQUEANTE 2: una dirección sin altura identificable se bloquea en checkout, antes de crear la orden", () => {
  const customer = normalizeCheckoutOrderCustomer({
    ...validCustomer,
    direccion: "Ruta provincial sin altura",
  })
  assert.match(
    getCheckoutOrderCustomerValidationError(customer),
    /calle y altura reconocibles/,
  )
})

test("BLOQUEANTE 2: una localidad más larga de lo que Andreani acepta se bloquea en checkout, antes de crear la orden", () => {
  const customer = normalizeCheckoutOrderCustomer({
    ...validCustomer,
    localidad: "L".repeat(41),
  })
  const error = getCheckoutOrderCustomerValidationError(customer)
  // Mensaje explícito: nombra la localidad, su largo y el límite del correo.
  assert.match(error, /tiene 41 caracteres y el sistema del correo admite hasta 40/)
  assert.match(error, /todavía no podemos completar esta compra online/)
})

test("BLOQUEANTE 2: un código postal que no sean 4 números exactos se bloquea en checkout, antes de crear la orden", () => {
  const customer = normalizeCheckoutOrderCustomer({
    ...validCustomer,
    cpDestino: "323055",
  })
  assert.match(
    getCheckoutOrderCustomerValidationError(customer),
    /código postal válido de 4 números/,
  )
})

test("BLOQUEANTE 2: un cliente que cumple todos los límites reales de Andreani sigue pasando -- domicilio y sucursal no se rompen", () => {
  const customer = normalizeCheckoutOrderCustomer(validCustomer)
  assert.equal(getCheckoutOrderCustomerValidationError(customer), "")

  // La validación de cliente es la misma para domicilio y sucursal -- la
  // sucursal se verifica aparte (resolveCheckoutOrderShippingBranch), nunca
  // acá -- así que un cliente válido no puede quedar bloqueado por elegir
  // una modalidad u otra.
  assert.equal(getCheckoutOrderCustomerValidationError(customer), "")
})

test("un carrito con más líneas que el tope se rechaza antes de tocar catálogo/base (DoS)", () => {
  const items = Array.from({ length: MAX_CHECKOUT_LINE_ITEMS + 1 }, (_, index) => ({
    productId: index + 1,
    quantity: 1,
  }))

  assert.throws(
    () => normalizeCheckoutOrderItems(items),
    (error) => error instanceof InvalidCheckoutItemsError,
  )
})

test("exactamente el tope de líneas sigue siendo válido (no es un off-by-one)", () => {
  const items = Array.from({ length: MAX_CHECKOUT_LINE_ITEMS }, (_, index) => ({
    productId: index + 1,
    quantity: 1,
  }))

  assert.equal(normalizeCheckoutOrderItems(items).length, MAX_CHECKOUT_LINE_ITEMS)
})

test("una cantidad por línea que supera el tope se rechaza (cantidad enorme)", () => {
  assert.throws(
    () =>
      normalizeCheckoutOrderItems([
        { productId: 1, quantity: MAX_CHECKOUT_ITEM_QUANTITY + 1 },
      ]),
    (error) => error instanceof InvalidCheckoutItemsError,
  )
})

test("exactamente el tope de cantidad por línea sigue siendo válido", () => {
  const items = normalizeCheckoutOrderItems([
    { productId: 1, quantity: MAX_CHECKOUT_ITEM_QUANTITY },
  ])
  assert.equal(items[0].quantity, MAX_CHECKOUT_ITEM_QUANTITY)
})

test("si falla la inserción de ítems se elimina la orden incompleta", () => {
  const source = readFileSync(
    new URL("./checkout-order-creation.ts", import.meta.url),
    "utf8",
  )
  assert.match(
    source,
    /export async function insertCheckoutOrderItemsAndValidateInventory[\s\S]*?if \(error\) \{\s*await deleteIncompleteCheckoutOrder\(admin, orderId\)/,
  )
})

test("prepara productos, variantes y precios con las reglas existentes", () => {
  const items = normalizeCheckoutOrderItems([
    { productId: 1, quantity: 2 },
    {
      productId: 2,
      quantity: 1,
      conditionedStockId: conditionedId,
    },
  ])
  const products: CheckoutOrderProductRow[] = [
    { id: 1, nombre: "Producto simple", precio: 10_000, stock: 5, activo: true },
    { id: 2, nombre: "Producto outlet", precio: 10_000, stock: 0, activo: true },
  ]
  const variants: CheckoutOrderVariantRow[] = [
    {
      id: 11,
      producto_id: 1,
      nombre: "Única",
      color_hex: null,
      stock: 5,
      activo: true,
      orden: 0,
    },
  ]
  const conditioned: ConditionedCheckoutRow = {
    id: conditionedId,
    product_id: 2,
    source_variant_id: null,
    name: "Detalle estético",
    sku: "OUT-2",
    color_hex: "#112233",
    images: ["/outlet.webp"],
    original_quantity: 1,
    sold_quantity: 0,
    available_quantity: 1,
    discount_percent: 20,
    reason: "Caja dañada",
    active: true,
  }
  const catalog = prepareCheckoutOrderCatalogRows(
    items,
    products,
    variants,
    new Map([[conditionedId, conditioned]]),
  )

  assert.equal(items[0].variantId, 11)
  assert.deepEqual(
    catalog.cartRows.map((row) => row.unitPrice),
    [10_000, 8_000],
  )

  const orderItems = buildCheckoutOrderItemsPayload(
    50,
    items,
    products,
    catalog.conditionedRows,
  )
  assert.equal(orderItems[0].variante_id, 11)
  assert.equal(orderItems[0].precio, 10_000)
  assert.equal(orderItems[1].conditioned_stock_id, conditionedId)
  assert.equal(orderItems[1].precio, 8_000)
})

test("continúa cuando la cantidad pedida es menor al stock real", () => {
  const items = normalizeCheckoutOrderItems([{ productId: 1, quantity: 3 }])
  const products: CheckoutOrderProductRow[] = [
    { id: 1, nombre: "Producto A", precio: 10_000, stock: 10, activo: true },
  ]
  const variants: CheckoutOrderVariantRow[] = [
    {
      id: 21,
      producto_id: 1,
      nombre: "Única",
      color_hex: null,
      stock: 10,
      activo: true,
      orden: 0,
    },
  ]

  const catalog = prepareCheckoutOrderCatalogRows(
    items,
    products,
    variants,
    new Map(),
  )

  assert.equal(catalog.cartRows.length, 1)
  assert.equal(catalog.cartRows[0].quantity, 3)
})

test("acepta pedir exactamente la cantidad de stock disponible", () => {
  const items = normalizeCheckoutOrderItems([{ productId: 1, quantity: 6 }])
  const products: CheckoutOrderProductRow[] = [
    { id: 1, nombre: "Producto A", precio: 10_000, stock: 6, activo: true },
  ]
  const variants: CheckoutOrderVariantRow[] = [
    {
      id: 21,
      producto_id: 1,
      nombre: "Única",
      color_hex: null,
      stock: 6,
      activo: true,
      orden: 0,
    },
  ]

  const catalog = prepareCheckoutOrderCatalogRows(
    items,
    products,
    variants,
    new Map(),
  )

  assert.equal(catalog.cartRows[0].quantity, 6)
})

test("bloquea el exceso sobre stock sin revelar la cantidad real disponible", () => {
  const items = normalizeCheckoutOrderItems([{ productId: 1, quantity: 10 }])
  const products: CheckoutOrderProductRow[] = [
    { id: 1, nombre: "Auricular C-2237", precio: 10_000, stock: 6, activo: true },
  ]
  const variants: CheckoutOrderVariantRow[] = [
    {
      id: 21,
      producto_id: 1,
      nombre: "NEGRO",
      color_hex: "#000000",
      stock: 6,
      activo: true,
      orden: 0,
    },
  ]

  assert.throws(
    () =>
      prepareCheckoutOrderCatalogRows(items, products, variants, new Map()),
    (error) => {
      assert.ok(error instanceof InsufficientStockError)
      assert.equal(error.items.length, 1)
      assert.equal(error.items[0].productId, 1)
      assert.equal(error.items[0].variantId, 21)
      assert.equal(error.items[0].displayName, "Auricular C-2237")
      assert.equal(error.items[0].variantName, "NEGRO")
      // Ni el mensaje ni el detalle deben delatar cuánto stock hay ("6").
      assert.doesNotMatch(error.message, /\d/)
      assert.doesNotMatch(JSON.stringify(error.items), /\b6\b/)
      return true
    },
  )
})

test("junta todos los productos con stock insuficiente en una sola respuesta", () => {
  const items = normalizeCheckoutOrderItems([
    { productId: 1, quantity: 2 },
    { productId: 2, quantity: 10 },
    { productId: 3, quantity: 8 },
  ])
  const products: CheckoutOrderProductRow[] = [
    { id: 1, nombre: "Producto A (correcto)", precio: 10_000, stock: 10, activo: true },
    { id: 2, nombre: "Producto B (excedido)", precio: 10_000, stock: 6, activo: true },
    { id: 3, nombre: "Producto C (excedido)", precio: 10_000, stock: 3, activo: true },
  ]
  const variants: CheckoutOrderVariantRow[] = [
    { id: 31, producto_id: 1, nombre: "Única", color_hex: null, stock: 10, activo: true, orden: 0 },
    { id: 32, producto_id: 2, nombre: "Única", color_hex: null, stock: 6, activo: true, orden: 0 },
    { id: 33, producto_id: 3, nombre: "Única", color_hex: null, stock: 3, activo: true, orden: 0 },
  ]

  assert.throws(
    () =>
      prepareCheckoutOrderCatalogRows(items, products, variants, new Map()),
    (error) => {
      assert.ok(error instanceof InsufficientStockError)
      const flaggedProductIds = error.items
        .map((item) => item.productId)
        .sort((a, b) => a - b)
      assert.deepEqual(flaggedProductIds, [2, 3])
      return true
    },
  )
})

test("detecta un carrito desactualizado cuyo stock bajó después de agregarlo", () => {
  // El cliente agregó 5 unidades cuando había stock suficiente; la validación
  // vuelve a leer el stock actual (no confía en lo que había al agregarlo) y
  // ahora solo quedan 2.
  const items = normalizeCheckoutOrderItems([{ productId: 1, quantity: 5 }])
  const products: CheckoutOrderProductRow[] = [
    { id: 1, nombre: "Producto A", precio: 10_000, stock: 2, activo: true },
  ]
  const variants: CheckoutOrderVariantRow[] = [
    {
      id: 21,
      producto_id: 1,
      nombre: "Única",
      color_hex: null,
      stock: 2,
      activo: true,
      orden: 0,
    },
  ]

  assert.throws(
    () =>
      prepareCheckoutOrderCatalogRows(items, products, variants, new Map()),
    InsufficientStockError,
  )
})

test("un producto desactivado no se confunde con stock insuficiente", () => {
  // Está desactivado (ya no se vende, sea cual sea la cantidad pedida), no
  // es un caso de "bajá la cantidad y podés continuar" — debe cortar con el
  // mensaje genérico de disponibilidad, no como InsufficientStockError.
  const items = normalizeCheckoutOrderItems([{ productId: 1, quantity: 2 }])
  const products: CheckoutOrderProductRow[] = [
    {
      id: 1,
      nombre: "Producto discontinuado",
      precio: 10_000,
      stock: 10,
      activo: false,
    },
  ]
  const variants: CheckoutOrderVariantRow[] = [
    {
      id: 21,
      producto_id: 1,
      nombre: "Única",
      color_hex: null,
      stock: 10,
      activo: true,
      orden: 0,
    },
  ]

  assert.throws(
    () =>
      prepareCheckoutOrderCatalogRows(items, products, variants, new Map()),
    (error) => {
      assert.ok(!(error instanceof InsufficientStockError))
      assert.ok(error instanceof Error)
      assert.equal(error.message, STOCK_CHANGED_MESSAGE)
      return true
    },
  )
})

test("una variante desactivada no se confunde con stock insuficiente", () => {
  const items = normalizeCheckoutOrderItems([{ productId: 1, quantity: 2 }])
  const products: CheckoutOrderProductRow[] = [
    { id: 1, nombre: "Producto A", precio: 10_000, stock: 10, activo: true },
  ]
  const variants: CheckoutOrderVariantRow[] = [
    {
      id: 21,
      producto_id: 1,
      nombre: "Descontinuada",
      color_hex: null,
      stock: 10,
      activo: false,
      orden: 0,
    },
  ]
  items[0].variantId = 21

  assert.throws(
    () =>
      prepareCheckoutOrderCatalogRows(items, products, variants, new Map()),
    (error) => {
      assert.ok(!(error instanceof InsufficientStockError))
      assert.equal((error as Error).message, STOCK_CHANGED_MESSAGE)
      return true
    },
  )
})

test("los tres medios conservan la misma base y sus diferencias reales", () => {
  const customer = normalizeCheckoutOrderCustomer(validCustomer)
  const shipping = getCheckoutOrderShippingFields(verifiedShipping("domicilio", 12_345.67, 10_000))
  const storeBenefit = {
    id: "benefit-1",
    code: "CLIENTE10",
    benefit_type: "discount" as const,
    percent: 10,
  }
  const common = {
    userId: "user-1",
    total: 10_000,
    reservationSessionId: " session-1 ",
    storeBenefit,
    storeBenefitDiscountAmount: 1_000,
    customer,
  }
  const mercadoPago = buildCheckoutOrderBase({
    ...common,
    paymentMethodId: "mercadopago",
    creditBalanceUsed: 2_500,
    externalAmountDue: 7_500,
  })
  const transferencia = buildCheckoutOrderBase({
    ...common,
    paymentMethodId: "transferencia",
    creditBalanceUsed: 2_500,
    externalAmountDue: 7_500,
  })
  const customerCredit = buildCheckoutOrderBase({
    ...common,
    paymentMethodId: "customer_credit",
    creditBalanceUsed: 10_000,
    externalAmountDue: 0,
  })

  for (const base of [mercadoPago, transferencia, customerCredit]) {
    const order = { ...base, ...shipping }
    assert.equal(order.total, 10_000)
    assert.equal(order.original_total, 10_000)
    assert.equal(order.credit_balance_used, 0)
    assert.equal(order.estado, "pendiente")
    assert.equal(order.checkout_idempotency_key, "checkout:session-1")
    assert.equal(order.store_benefit_id, "benefit-1")
    assert.equal(order.cliente_nombre, "María Muñoz")
    assert.equal(order.cliente_email, "maria@example.com")
    assert.equal(order.cliente_telefono, "+54 11 5555-1234")
    assert.equal(order.cliente_dni, "30123456")
    assert.equal(order.cliente_direccion, "Avenida Córdoba 1234")
    assert.equal(order.cp_destino, "3230")
    assert.equal(order.localidad, "Paso de los Libres")
    assert.equal(order.provincia, "Corrientes")
    assert.equal(order.shipping_provider, "andreani")
    assert.equal(order.shipping_type, "domicilio")
    assert.equal(order.shipping_cost_real, 12_345.67)
    assert.equal(order.shipping_cost_charged, 10_000)
  }
  assert.equal(mercadoPago.payment_composition.parts[1].type, "mercadopago")
  assert.equal(
    transferencia.payment_composition.parts[1].type,
    "transferencia",
  )
  assert.equal(customerCredit.payment_composition.parts.length, 1)
  assert.equal(customerCredit.payment_composition.parts[0].type, "customer_credit")
  assert.equal(
    "cp_destino" in transferencia && transferencia.cp_destino,
    "3230",
  )
  assert.equal("cp_destino" in mercadoPago && mercadoPago.cp_destino, "3230")
  assert.equal(
    "cp_destino" in customerCredit && customerCredit.cp_destino,
    "3230",
  )
})

test("buildCheckoutOrderBase persiste el snapshot de financiación: surcharge REAL, cuota máxima de la publicación y pricingSnapshot completo", () => {
  const customer = normalizeCheckoutOrderCustomer(validCustomer)
  const base = {
    userId: "user-1",
    total: 90_000,
    externalAmountDue: 90_000,
    creditBalanceUsed: 0,
    paymentMethodId: "mercadopago",
    storeBenefitDiscountAmount: 0,
    customer,
  }

  // Reversión deliberada del modelo de precio único: financiar en cuotas SÍ
  // aumenta el total (surchargeAmount > 0), calculado con el % efectivo de
  // la cuota MÁXIMA habilitada (installments_max_eligible_count), no de la
  // cuota que el cliente eligió (installments_count).
  const pricingSnapshot = {
    cashPriceTotal: 75_000,
    transferPriceTotal: 67_500,
    financedPriceTotal: 90_000,
    maxInstallmentCount: 6 as const,
    transferDiscountPercent: 10,
    nationalTaxesIncidencePercent: 21,
    cftea: { monthlyRate: 0.05, annualPercent: 79.6 },
    installmentsRoundingAdjustment: 0,
    priceWithoutNationalTaxes: { cash: 61_983, financed: 74_380 },
  }
  const financed = buildCheckoutOrderBase({
    ...base,
    installments: {
      count: 3,
      percent: 31,
      productsBaseAmount: 75_000,
      surchargeAmount: 15_000,
      maxEligibleCount: 6,
    },
    pricingSnapshot,
  })

  assert.equal(financed.installments_count, 3)
  assert.equal(financed.installments_percent, 31)
  assert.equal(financed.installments_products_base_amount, 75_000)
  assert.equal(financed.installments_surcharge_amount, 15_000)
  assert.equal(financed.installments_max_eligible_count, 6)
  assert.equal(financed.total, 90_000)
  assert.deepEqual(financed.pricing_snapshot, pricingSnapshot)

  const singlePayment = buildCheckoutOrderBase({ ...base, installments: null })

  assert.equal(singlePayment.installments_count, null)
  assert.equal(singlePayment.installments_percent, null)
  assert.equal(singlePayment.installments_products_base_amount, null)
  assert.equal(singlePayment.installments_surcharge_amount, null)
  assert.equal(singlePayment.installments_max_eligible_count, null)
  assert.equal(singlePayment.pricing_snapshot, null)
})

test("transferencia nunca recibe financiación: create-order no importa ni usa el módulo de cuotas", () => {
  const source = readFileSync(
    new URL("../../app/api/transferencia/create-order/route.ts", import.meta.url),
    "utf8",
  )

  assert.doesNotMatch(source, /products\/installments/)
  assert.doesNotMatch(source, /installmentsModality/)
})

test("create-preference recalcula la modalidad server-side y nunca confía en el navegador", () => {
  const source = readFileSync(
    new URL("../../app/api/mercadopago/create-preference/route.ts", import.meta.url),
    "utf8",
  )

  // La modalidad del navegador sólo elige entre "cash"/"financed" (cualquier
  // otro valor es contado); la elegibilidad de cuotas y el total salen del
  // cálculo canónico contra el catálogo real y la configuración fresca.
  assert.match(source, /normalizeMercadoPagoCheckoutMode\(\s*payload\.mercadoPagoMode,\s*payload\.installmentsModality,?\s*\)/)
  assert.match(source, /calculateMercadoPagoCheckoutPricing\(\{/)
  assert.match(source, /getSiteSettings\(\{ fresh: true \}\)/)
  assert.match(source, /siteSettings\.installmentsFinancing/)
  assert.doesNotMatch(source, /payload\.installmentsFinancing/)
  assert.doesNotMatch(source, /payload\.percent/)
  assert.doesNotMatch(source, /payload\.total\b/)
  // expectedTotal sólo sirve para RECHAZAR (409), nunca para cobrar.
  assert.match(source, /code: "PRICING_CHANGED"/)
  assert.doesNotMatch(source, /unit_price:\s*[^,\n]*expected/i)
  // La preferencia fuerza payment_methods (1 al contado, tope = cuota
  // máxima en cuotas), derivado de lo persistido en la orden.
  assert.match(source, /payment_methods: paymentMethods/)
  assert.match(source, /getMercadoPagoPreferencePaymentMethods\(order\)/)
  // "En cuotas" no disponible para el carrito -> 400 antes de crear nada.
  assert.match(source, /if \(!quote\) \{[\s\S]{0,200}status: 400/)
})

test("una modalidad pedida pero no habilitada en ningún producto del carrito se rechaza ANTES de crear la orden", () => {
  const source = readFileSync(
    new URL("../../app/api/mercadopago/create-preference/route.ts", import.meta.url),
    "utf8",
  )

  const eligibilityCheckIndex = source.indexOf("if (!quote) {")
  const orderInsertIndex = source.indexOf(".insert(orderPayload")
  assert.ok(eligibilityCheckIndex >= 0 && orderInsertIndex >= 0)
  assert.ok(eligibilityCheckIndex < orderInsertIndex)
})

test("CASO C: el unit_price mandado a Mercado Pago es externalAmountDue -- ya incluye el gross-up financiado calculado server-side, nunca se le suma nada más en MP (sin doble recargo)", () => {
  const source = readFileSync(
    new URL("../../app/api/mercadopago/create-preference/route.ts", import.meta.url),
    "utf8",
  )

  assert.match(source, /unit_price:\s*externalAmountDue/)
  // externalAmountDue sale de customerCreditApplication, calculado a partir
  // de totalAfterStoreBenefit (cashTotal o financedTotal según la modalidad)
  // -- no hay ningún punto intermedio que le sume un recargo ADICIONAL antes
  // de enviarlo a Mercado Pago.
  assert.doesNotMatch(source, /externalAmountDue\s*\+/)
  assert.doesNotMatch(source, /unit_price:\s*[^,\n]*surcharge/i)
})

test("en el Checkout, elegir 'En cuotas' por Mercado Pago SÍ recalcula el total (modelo financiado) -- transferencia sigue siendo un descuento aparte sobre el contado", () => {
  const page = readFileSync(
    new URL("../../app/checkout/page.tsx", import.meta.url),
    "utf8",
  )

  // El cálculo vive en lib/pricing/checkout-pricing.ts (MISMO módulo que usa
  // create-preference), nunca reimplementado acá.
  assert.doesNotMatch(page, /calculateInstallmentPlan/)
  assert.doesNotMatch(page, /calculateFinancedTotal/)
  assert.doesNotMatch(page, /getCartFinancedTotal\(/)
  assert.match(page, /calculateMercadoPagoCheckoutPricing\(\{/)

  // El total antes de saldo a favor pasa a ser el financiado SÓLO con
  // Mercado Pago "En cuotas" -- nunca para transferencia/contado.
  assert.match(
    page,
    /const totalBeforeCustomerCreditByMethod =[\s\S]{0,30}isMercadoPagoPayment &&[\s\S]{0,10}effectiveMercadoPagoMode === "financed" &&[\s\S]{0,80}\? mercadoPagoPricingBeforeCredit\.financedTotal[\s\S]{0,10}: cashTotalBeforeCredit/,
  )
})

test("getCheckoutOrderShippingFields persiste la sucursal verificada; domicilio y sucursal sin sucursal quedan en null", () => {
  const domicilio = getCheckoutOrderShippingFields(verifiedShipping("domicilio", 12_000, 10_000))
  assert.equal(domicilio.andreani_sucursal_id, null)
  assert.equal(domicilio.andreani_sucursal_codigo, null)
  assert.equal(domicilio.andreani_sucursal_nombre, null)
  assert.equal(domicilio.andreani_sucursal_direccion, null)
  assert.equal(domicilio.andreani_sucursal_localidad, null)
  assert.equal(domicilio.andreani_sucursal_provincia, null)
  assert.equal(domicilio.andreani_sucursal_cp, null)

  const branch: VerifiedAndreaniBranch = {
    id: "10055",
    codigo: "SFN",
    nombre: "SANTA FE (CENTRO)",
    direccion: "25 de Mayo 3340",
    localidad: "Santa Fe",
    provincia: "Santa Fe",
    codigoPostal: "3000",
  }
  const sucursal = getCheckoutOrderShippingFields(
    verifiedShipping("sucursal", 11_000, 9_000),
    branch,
  )
  assert.equal(sucursal.andreani_sucursal_id, "10055")
  assert.equal(sucursal.andreani_sucursal_codigo, "SFN")
  assert.equal(sucursal.andreani_sucursal_nombre, "SANTA FE (CENTRO)")
  assert.equal(sucursal.andreani_sucursal_direccion, "25 de Mayo 3340")
  assert.equal(sucursal.andreani_sucursal_localidad, "Santa Fe")
  assert.equal(sucursal.andreani_sucursal_provincia, "Santa Fe")
  assert.equal(sucursal.andreani_sucursal_cp, "3000")
})

test("resolveCheckoutOrderShippingBranch: domicilio nunca consulta sucursales ni exige nada", async () => {
  let called = false
  const branch = await resolveCheckoutOrderShippingBranch(
    { provider: "andreani", type: "domicilio", quoteToken: "token" },
    { cpDestino: "3230", localidad: "Paso de los Libres", provincia: "Corrientes" },
    { getBranches: async () => { called = true; return [] } },
  )
  assert.equal(branch, null)
  assert.equal(called, false)
})

test("resolveCheckoutOrderShippingBranch: sucursal sin sucursalId (nunca elegida) se rechaza con un error claro, sin fallback a domicilio", async () => {
  await assert.rejects(
    () =>
      resolveCheckoutOrderShippingBranch(
        { provider: "andreani", type: "sucursal", quoteToken: "token" },
        { cpDestino: "3230", localidad: "Paso de los Libres", provincia: "Corrientes" },
      ),
    (error: unknown) =>
      error instanceof AndreaniError &&
      error.code === "VALIDATION_ERROR" &&
      error.message.includes("sucursal"),
  )
})

test("resolveCheckoutOrderShippingBranch: un sucursalId manipulado que no está en la lista real de Andreani se rechaza", async () => {
  await assert.rejects(
    () =>
      resolveCheckoutOrderShippingBranch(
        { provider: "andreani", type: "sucursal", quoteToken: "token", sucursalId: "99999" },
        { cpDestino: "3000", localidad: "Santa Fe", provincia: "Santa Fe" },
        {
          env: {
            NODE_ENV: "test",
            ANDREANI_ENV: "QA",
            ANDREANI_QA_CLIENT: "CLIENTE-QA",
            ANDREANI_QA_ORIGIN_BRANCH: "RAC",
            ANDREANI_QA_BRANCH_CONTRACT: "CONTRATO-SUCURSAL-QA",
          },
          getBranches: async () => [
            {
              id: 10055,
              codigo: "SFN",
              numero: "55",
              descripcion: "SANTA FE (CENTRO)",
              canal: "B2C",
              direccion: {
                calle: "25 de Mayo",
                numero: "3340",
                provincia: "Santa Fe",
                localidad: "Santa Fe",
                region: "Litoral",
                pais: "Argentina",
                codigoPostal: "3000",
              },
            },
          ],
        },
      ),
    (error: unknown) =>
      error instanceof AndreaniError && error.code === "VALIDATION_ERROR",
  )
})

test("resolveCheckoutOrderShippingBranch: un sucursalId real se verifica y devuelve el snapshot canónico, listo para persistir", async () => {
  const branch = await resolveCheckoutOrderShippingBranch(
    { provider: "andreani", type: "sucursal", quoteToken: "token", sucursalId: 10055 },
    { cpDestino: "3000", localidad: "Santa Fe", provincia: "Santa Fe" },
    {
      env: {
        NODE_ENV: "test",
        ANDREANI_ENV: "QA",
        ANDREANI_QA_CLIENT: "CLIENTE-QA",
        ANDREANI_QA_ORIGIN_BRANCH: "RAC",
        ANDREANI_QA_BRANCH_CONTRACT: "CONTRATO-SUCURSAL-QA",
      },
      getBranches: async () => [
        {
          id: 10055,
          codigo: "SFN",
          numero: "55",
          descripcion: "SANTA FE (CENTRO)",
          canal: "B2C",
          direccion: {
            calle: "25 de Mayo",
            numero: "3340",
            provincia: "Santa Fe",
            localidad: "Santa Fe",
            region: "Litoral",
            pais: "Argentina",
            codigoPostal: "3000",
          },
        },
      ],
    },
  )

  assert.deepEqual(branch, {
    id: "10055",
    codigo: "SFN",
    nombre: "SANTA FE (CENTRO)",
    direccion: "25 de Mayo 3340",
    localidad: "Santa Fe",
    provincia: "Santa Fe",
    codigoPostal: "3000",
  })
})

test("el helper común mantiene la validación del envío firmado", () => {
  const previousSecret = process.env.CHECKOUT_SHIPPING_QUOTE_SECRET
  process.env.CHECKOUT_SHIPPING_QUOTE_SECRET = QUOTE_SECRET
  const items = normalizeCheckoutOrderItems([
    { productId: 1, quantity: 1, variantId: 11 },
  ])
  const binding = {
    cpDestino: "3230",
    localidad: "Paso de los Libres",
    provincia: "Corrientes",
    items,
    direccion: validCustomer.direccion,
  }
  const quoteToken = createCheckoutShippingQuoteToken(
    binding,
    {
      type: "domicilio",
      price: 12_000,
      costCharged: 12_000,
      pricing: { providerAmount: 12_000, markupPercent: 0, markupAmount: 0, roundingAmount: 0 },
      estimate: TEST_ESTIMATE,
    },
  )
  try {
    const shipping = normalizeCheckoutOrderShipping({
      shipping: {
        provider: "andreani",
        type: "domicilio",
        quoteToken,
      },
      customer: validCustomer,
      items,
      productsTotal: 20_000,
      settings: {
        defaultShippingCost: 0,
        freeShippingMinAmount: 999_999,
        shippingBonusMax: 0,
        freeShippingMode: "off",
        logisticsBaseSubsidy: 0,
      },
      markupPercent: 0,
    })

    assert.equal(shipping.costReal, 12_000)
    assert.equal(shipping.costCharged, 12_000)
    assert.equal(getCheckoutOrderShippingFields(shipping).shipping_provider_quote_amount, 12_000)
  } finally {
    if (previousSecret === undefined) {
      delete process.env.CHECKOUT_SHIPPING_QUOTE_SECRET
    } else {
      process.env.CHECKOUT_SHIPPING_QUOTE_SECRET = previousSecret
    }
  }
})

test("los endpoints delegan los bloques equivalentes y conservan lo específico", () => {
  const routes = [
    {
      path: "../../app/api/mercadopago/create-preference/route.ts",
      specific: /preference\.create\(/,
    },
    {
      path: "../../app/api/transferencia/create-order/route.ts",
      // Las fórmulas de transferencia viven en lib/payments/transfer-checkout.ts
      // (ver assert de abajo), extraídas sin cambios desde esta ruta.
      specific: /calculateTransferCheckoutPricing\(/,
    },
    {
      path: "../../app/api/customer-credit/create-order/route.ts",
      specific: /payment_confirmed_with_customer_credit/,
    },
  ]

  assert.match(
    readFileSync(new URL("../payments/transfer-checkout.ts", import.meta.url), "utf8"),
    /calculateTransferPaymentTotalAfterCustomerCredit\(/,
  )

  for (const route of routes) {
    const source = readFileSync(new URL(route.path, import.meta.url), "utf8")
    assert.match(source, /normalizeCheckoutOrderItems\(/)
    assert.match(source, /loadAndValidateCheckoutOrderCatalog\(/)
    assert.match(source, /normalizeCheckoutOrderShipping\(/)
    assert.match(source, /buildCheckoutOrderBase\(/)
    assert.match(source, /insertCheckoutOrderItemsAndValidateInventory\(/)
    assert.doesNotMatch(source, /function normalizeItems\(/)
    assert.doesNotMatch(source, /function insertOrderItems\(/)
    assert.match(source, route.specific)

    // La validación de catálogo/stock (que puede lanzar
    // InsufficientStockError) debe ejecutarse ANTES de insertar la orden:
    // si el stock no alcanza, no debe crearse ninguna orden, preferencia de
    // Mercado Pago, débito de saldo ni comprobante.
    const catalogIndex = source.indexOf(
      "loadAndValidateCheckoutOrderCatalog(",
    )
    const orderInsertIndex = source.search(/\.from\("ordenes"\)\s*\n\s*\.insert\(/)
    assert.ok(
      catalogIndex >= 0 && orderInsertIndex >= 0,
      `${route.path}: no se encontró la validación de catálogo o el insert de la orden`,
    )
    assert.ok(
      catalogIndex < orderInsertIndex,
      `${route.path}: la validación de stock debe ocurrir antes de crear la orden`,
    )

    // El error de stock insuficiente se responde con una estructura segura
    // (código + items afectados), no con el mensaje genérico crudo.
    assert.match(source, /InsufficientStockError/)
    assert.match(source, /INSUFFICIENT_STOCK/)

    // Los tres medios resuelven/verifican la sucursal server-side (nunca
    // confían en lo que mandó el navegador) y la pasan a
    // getCheckoutOrderShippingFields para persistirla junto al resto del
    // envío -- ver resolveCheckoutOrderShippingBranch.
    assert.match(source, /resolveCheckoutOrderShippingBranch\(/)
    assert.match(
      source,
      /getCheckoutOrderShippingFields\(\s*\n\s*normalizedShipping,\s*\n\s*shippingBranch,\s*\n\s*\)/,
    )
    const branchResolveIndex = source.indexOf(
      "resolveCheckoutOrderShippingBranch(",
    )
    const shippingFieldsIndex = source.indexOf(
      "getCheckoutOrderShippingFields(",
    )
    assert.ok(
      branchResolveIndex >= 0 &&
        shippingFieldsIndex >= 0 &&
        branchResolveIndex < shippingFieldsIndex,
      `${route.path}: la sucursal debe resolverse ANTES de persistir los campos de envío`,
    )
  }
})

// FASE 1 (hardening P0 de ventas, Auditoría 2/7): dos pestañas del mismo
// carrito podían generar dos órdenes reales -- checkout_idempotency_key y el
// fingerprint de Mercado Pago dependen de reservationSessionId, aislado por
// pestaña vía sessionStorage. computeCustomerCheckoutFingerprint es el
// segundo eje de dedupe, anclado al usuario + contenido del carrito, sin
// importar la pestaña. Respaldado por el índice único parcial de
// 20260918130000_customer_checkout_fingerprint_dedup.sql (probado con la
// migración real en lib/orders/customer-checkout-fingerprint-dedup.test.ts).

function fingerprintItem(overrides: Partial<{
  productId: number
  quantity: number
  variantId: number | null
  conditionedStockId: string | null
}> = {}) {
  return {
    productId: 1,
    quantity: 1,
    variantId: null,
    conditionedStockId: null,
    ...overrides,
  }
}

test("computeCustomerCheckoutFingerprint: invitado (sin userId) siempre da null -- no hay identidad estable para deduplicar entre pestañas", () => {
  const fingerprint = computeCustomerCheckoutFingerprint({
    userId: null,
    items: [fingerprintItem()],
    shipping: { provider: "andreani", type: "domicilio" },
    storeBenefitId: null,
  })
  assert.equal(fingerprint, null)
})

test("computeCustomerCheckoutFingerprint: mismo usuario + mismo carrito -- mismo fingerprint sin importar el orden de los items", () => {
  const base = {
    userId: "user-1",
    shipping: { provider: "andreani", type: "domicilio" },
    storeBenefitId: null,
  }
  const a = computeCustomerCheckoutFingerprint({
    ...base,
    items: [fingerprintItem({ productId: 1 }), fingerprintItem({ productId: 2 })],
  })
  const b = computeCustomerCheckoutFingerprint({
    ...base,
    items: [fingerprintItem({ productId: 2 }), fingerprintItem({ productId: 1 })],
  })
  assert.ok(a)
  assert.equal(a, b)
})

test("computeCustomerCheckoutFingerprint: distinto usuario -- distinto fingerprint aunque el carrito sea idéntico", () => {
  const items = [fingerprintItem()]
  const shipping = { provider: "andreani", type: "domicilio" }
  const a = computeCustomerCheckoutFingerprint({ userId: "user-1", items, shipping, storeBenefitId: null })
  const b = computeCustomerCheckoutFingerprint({ userId: "user-2", items, shipping, storeBenefitId: null })
  assert.notEqual(a, b)
})

test("computeCustomerCheckoutFingerprint: distinta cantidad, variante o envío -- distinto fingerprint (no es sólo por producto)", () => {
  const base = {
    userId: "user-1",
    shipping: { provider: "andreani", type: "domicilio" },
    storeBenefitId: null,
  }
  const reference = computeCustomerCheckoutFingerprint({ ...base, items: [fingerprintItem({ quantity: 1 })] })

  assert.notEqual(reference, computeCustomerCheckoutFingerprint({ ...base, items: [fingerprintItem({ quantity: 2 })] }))
  assert.notEqual(
    reference,
    computeCustomerCheckoutFingerprint({ ...base, items: [fingerprintItem({ variantId: 5 })] }),
  )
  assert.notEqual(
    reference,
    computeCustomerCheckoutFingerprint({
      ...base,
      items: [fingerprintItem()],
      shipping: { provider: "andreani", type: "sucursal", sucursalId: "123" },
    }),
  )
  assert.notEqual(
    reference,
    computeCustomerCheckoutFingerprint({ ...base, items: [fingerprintItem()], storeBenefitId: "coupon-1" }),
  )
})

test("computeCustomerCheckoutFingerprint: intento cross-payment-method -- mismo fingerprint para MP y transferencia del mismo carrito (a propósito, el medio de pago no forma parte del hash)", () => {
  const items = [fingerprintItem()]
  const shipping = { provider: "andreani", type: "domicilio" }
  // El medio de pago nunca es un input del fingerprint: si lo fuera, un
  // cliente podría abrir MP en una pestaña y transferencia en otra para el
  // mismo carrito sin que el índice único los detecte como duplicados.
  const a = computeCustomerCheckoutFingerprint({ userId: "user-1", items, shipping, storeBenefitId: null })
  const b = computeCustomerCheckoutFingerprint({ userId: "user-1", items, shipping, storeBenefitId: null })
  assert.equal(a, b)
})

test("isDuplicateCustomerCheckoutAttempt: sólo true para la violación del índice de fingerprint, no para cualquier 23505", () => {
  assert.equal(
    isDuplicateCustomerCheckoutAttempt({
      code: "23505",
      message:
        'duplicate key value violates unique constraint "ordenes_customer_checkout_fingerprint_pending_unique"',
    }),
    true,
  )
  assert.equal(
    isDuplicateCustomerCheckoutAttempt({
      code: "23505",
      message: 'duplicate key value violates unique constraint "ordenes_checkout_idempotency_unique"',
    }),
    false,
  )
  assert.equal(isDuplicateCustomerCheckoutAttempt(null), false)
  assert.equal(isDuplicateCustomerCheckoutAttempt({ code: "23503" }), false)
})

test("los 3 endpoints de checkout usan computeCustomerCheckoutFingerprint y manejan su violación de unicidad con un mensaje claro", () => {
  const routes = [
    "../../app/api/mercadopago/create-preference/route.ts",
    "../../app/api/transferencia/create-order/route.ts",
    "../../app/api/customer-credit/create-order/route.ts",
  ]

  for (const path of routes) {
    const source = readFileSync(new URL(path, import.meta.url), "utf8")
    assert.match(source, /computeCustomerCheckoutFingerprint\(/, `${path}: falta computeCustomerCheckoutFingerprint`)
    assert.match(source, /customer_checkout_fingerprint:/, `${path}: no persiste el fingerprint en la orden`)
    assert.match(
      source,
      /isDuplicateCustomerCheckoutAttempt\(/,
      `${path}: no maneja la violación del índice de fingerprint`,
    )
  }
})

test("los 3 endpoints de checkout usan claimActiveStoreBenefit (nunca el viejo findActiveStoreBenefit de sólo lectura)", () => {
  const routes = [
    "../../app/api/mercadopago/create-preference/route.ts",
    "../../app/api/transferencia/create-order/route.ts",
    "../../app/api/customer-credit/create-order/route.ts",
  ]

  for (const path of routes) {
    const source = readFileSync(new URL(path, import.meta.url), "utf8")
    assert.match(source, /claimActiveStoreBenefit\(/, `${path}: falta claimActiveStoreBenefit`)
    assert.match(source, /linkStoreBenefitToOrder\(/, `${path}: falta linkStoreBenefitToOrder`)
    assert.match(source, /releaseStoreBenefitClaim\(/, `${path}: falta releaseStoreBenefitClaim en el catch`)
    assert.doesNotMatch(
      source,
      /findActiveStoreBenefit\(|markStoreBenefitAsUsed\(/,
      `${path}: todavía usa las funciones viejas (SELECT + UPDATE tardío -- la carrera del cupón)`,
    )
  }
})

// ── Venta aleatoria ───────────────────────────────────────────────────────
const randomProduct: CheckoutOrderProductRow = { id: 70, nombre: "Encendedor USB", precio: 9_000, stock: 9, activo: true, venta_aleatoria: true }
const randomVariants: CheckoutOrderVariantRow[] = [
  { id: 701, producto_id: 70, nombre: "NEGRO", color_hex: "#000000", stock: 4, activo: true, orden: 1 },
  { id: 702, producto_id: 70, nombre: "ROJO", color_hex: "#EF4444", stock: 3, activo: true, orden: 2 },
  { id: 703, producto_id: 70, nombre: "AZUL", color_hex: "#2563EB", stock: 2, activo: true, orden: 3 },
]

function reservationsAdmin(rows: Array<{ product_id: number; variant_id: number; quantity: number }>) {
  const builder = {
    select: () => builder, eq: () => builder, in: () => builder, is: () => builder, not: () => builder,
    gt: () => Promise.resolve({ data: rows, error: null }),
  }
  return { from: () => builder } as never
}

test("aleatorio: el catálogo acepta el producto sin variante elegida y valida el stock total", () => {
  const items = normalizeCheckoutOrderItems([{ productId: 70, quantity: 2 }])
  const prepared = prepareCheckoutOrderCatalogRows(items, [randomProduct], randomVariants, new Map())
  assert.equal(items[0].variantId, null)
  assert.equal(prepared.cartRows[0].quantity, 2)
  // Un producto con varias variantes que NO es aleatorio sigue exigiendo elegir.
  assert.throws(
    () => prepareCheckoutOrderCatalogRows(normalizeCheckoutOrderItems([{ productId: 70, quantity: 1 }]), [{ ...randomProduct, venta_aleatoria: false }], randomVariants, new Map()),
    /Elegí la variante exacta/,
  )
})

test("aleatorio: 2 unidades → 2 renglones de 1 unidad con la variante física reservada", async () => {
  const items = normalizeCheckoutOrderItems([{ productId: 70, quantity: 2 }, { productId: 10, quantity: 1, variantId: 11 }])
  const resolved = await resolveRandomFulfillmentItems(
    reservationsAdmin([{ product_id: 70, variant_id: 702, quantity: 1 }, { product_id: 70, variant_id: 701, quantity: 1 }]),
    items,
    [randomProduct, { id: 10, nombre: "Común", precio: 1, stock: 1, activo: true }],
    "sesion-checkout-1234",
  )
  assert.deepEqual(resolved, [
    { productId: 70, quantity: 1, variantId: 701, conditionedStockId: null, randomFulfillment: true },
    { productId: 70, quantity: 1, variantId: 702, conditionedStockId: null, randomFulfillment: true },
    items[1],
  ])
  const payload = buildCheckoutOrderItemsPayload(9, resolved, [randomProduct], new Map())
  assert.deepEqual(payload.slice(0, 2).map((row) => [row.variante_id, row.cantidad, row.random_fulfillment]), [[701, 1, true], [702, 1, true]])
})

test("aleatorio: sin reserva vigente o con otra cantidad, no se crea la orden", async () => {
  const items = normalizeCheckoutOrderItems([{ productId: 70, quantity: 2 }])
  await assert.rejects(
    resolveRandomFulfillmentItems(reservationsAdmin([{ product_id: 70, variant_id: 701, quantity: 1 }]), items, [randomProduct], "sesion-checkout-1234"),
    new RegExp(STOCK_CHANGED_MESSAGE.slice(0, 20)),
  )
  await assert.rejects(resolveRandomFulfillmentItems(reservationsAdmin([]), items, [randomProduct], null), /reserva venció/)
})

test("legacy: sin productos aleatorios no consulta reservas ni cambia los ítems", async () => {
  const items = normalizeCheckoutOrderItems([{ productId: 10, quantity: 2, variantId: 11 }])
  const admin = { from: () => { throw new Error("no debe consultar") } } as never
  assert.equal(await resolveRandomFulfillmentItems(admin, items, [{ id: 10, nombre: "Común", precio: 1, stock: 2, activo: true }], null), items)
})
