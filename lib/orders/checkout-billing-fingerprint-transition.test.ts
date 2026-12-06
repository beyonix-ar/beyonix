import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import {
  createMercadoPagoCheckoutFingerprint,
  getMercadoPagoCheckoutIdempotencyKey,
  getPendingCustomerCheckoutOrderAction,
} from "../mercadopago/checkout-attempt.ts"
import {
  buildTransferEconomicState,
  calculateTransferCheckoutPricing,
} from "../payments/transfer-checkout.ts"
import {
  computeCustomerCheckoutFingerprint,
  normalizeCheckoutOrderCustomer,
  type NormalizedCheckoutOrderCustomer,
} from "./checkout-order-creation.ts"
import {
  createTransferEconomicFingerprint,
  getPendingTransferCheckoutAction,
  getTransferCheckoutIdempotencyKey,
  supersedeStaleTransferOrder,
  type PendingCheckoutOrderRow,
} from "./transfer-checkout-attempt.ts"

// Transición del despliegue de ARCA: `normalizeCheckoutOrderCustomer` suma
// billing_* al cliente normalizado, que forma parte de la huella de reintento
// de Mercado Pago y de la huella económica de transferencia. Un intento creado
// ANTES del despliegue y reintentado DESPUÉS (misma pestaña, mismos datos) no
// coincide por huella; estas pruebas fijan qué capa impide duplicar pedido,
// cobro o reserva en cada ruta. El caso invitado de Mercado Pago (sin índice
// por cliente) se verifica en PostgreSQL real en
// checkout-billing-fingerprint-transition-db.test.mjs.

const read = (path: string) =>
  readFileSync(new URL(path, import.meta.url), "utf8").replace(/\r\n/g, "\n")

const input = {
  nombre: "María José Núñez",
  email: "maria@example.com",
  telefono: "3814123456",
  dni: "30.111.222",
  direccion: "Avenida Córdoba 1234",
  cpDestino: "4000",
  localidad: "San Miguel de Tucumán",
  provincia: "Tucumán",
}

const SESSION = "checkout-session-transicion-01"
const items = [{ productId: 101, variantId: 7, conditionedStockId: null, quantity: 1 }]
const shippingIdentity = { provider: "andreani", type: "domicilio", sucursalId: null }

/** Cliente normalizado tal como lo producía el código desplegado (sin billing_*). */
function preDeployCustomer(): Record<string, string | null> {
  return Object.fromEntries(
    Object.entries(normalizeCheckoutOrderCustomer(input)).filter(([key]) => !key.startsWith("billing_")),
  ) as Record<string, string | null>
}

/** El navegador con el bundle viejo no envía `billing`: el servidor nuevo completa el default. */
function postDeployCustomer(): NormalizedCheckoutOrderCustomer {
  return normalizeCheckoutOrderCustomer(input)
}

function transferFingerprint(customer: Record<string, string | number | null>) {
  const pricing = calculateTransferCheckoutPricing({
    productsTotal: 46_000,
    shippingCharged: 8_000,
    storeBenefitPercent: null,
    requestedCustomerCredit: 0,
    transferDiscountPercent: 10,
    nationalTaxesIncidencePercent: 21,
  })
  return {
    pricing,
    fingerprint: createTransferEconomicFingerprint(
      buildTransferEconomicState({
        lines: [{ ...items[0], unitPrice: 46_000 }],
        shipping: { ...shippingIdentity, costReal: 8_000, costCharged: 8_000, freeShippingApplied: false },
        customer,
        storeBenefit: null,
        requestedCustomerCredit: 0,
        pricing,
        nationalTaxesIncidencePercent: 21,
      }),
    ),
  }
}

test("el bundle previo al despliegue sigue siendo aceptado: consumidor final con nombre y DNI", () => {
  const customer = postDeployCustomer()
  assert.deepEqual(
    [customer.billing_kind, customer.billing_doc_type, customer.billing_doc_number, customer.billing_name],
    ["consumer_final", 96, 30111222, "María José Núñez"],
  )
})

test("Mercado Pago: la huella de reintento y su clave de idempotencia cambian con el despliegue", () => {
  const economicFingerprint = "checkout-economics:v2:igual"
  const before = createMercadoPagoCheckoutFingerprint({
    sessionId: SESSION, userId: "user-1", customer: { ...preDeployCustomer() }, economicFingerprint,
  })
  const after = createMercadoPagoCheckoutFingerprint({
    sessionId: SESSION, userId: "user-1", customer: { ...postDeployCustomer() }, economicFingerprint,
  })
  assert.notEqual(before, after)
  assert.notEqual(getMercadoPagoCheckoutIdempotencyKey(before), getMercadoPagoCheckoutIdempotencyKey(after))
})

test("Mercado Pago con usuario: el pedido previo se retoma (misma compra, misma economía, misma reserva)", () => {
  // La identidad de compra no incluye al cliente: la misma antes y después.
  const identity = { userId: "user-1", items, shipping: shippingIdentity, storeBenefitId: null }
  assert.equal(computeCustomerCheckoutFingerprint(identity), computeCustomerCheckoutFingerprint(identity))

  const route = read("../../app/api/mercadopago/create-preference/route.ts")
  const identityBlock = route.match(/const customerFingerprintFor = [\s\S]*?\n {6}\}\)\n/)?.[0]
  const economicBlock = route.match(/const economicFingerprint = createCheckoutEconomicFingerprint\([\s\S]*?\n {4}\)\n/)?.[0]
  assert.ok(identityBlock && economicBlock)
  assert.doesNotMatch(identityBlock, /customer\b/)
  assert.doesNotMatch(economicBlock, /customer\b/, "la huella económica de MP no depende del cliente")
  // El pedido pendiente se busca por esa identidad ANTES de crear uno nuevo y
  // el índice único parcial vuelve a frenar una carrera en el INSERT.
  assert.ok(route.indexOf("findPendingCustomerCheckoutOrder(admin, customerCheckoutFingerprint)") <
    route.indexOf('.from("ordenes")\n      .insert(orderPayload'))
  assert.match(route, /isDuplicateCustomerCheckoutAttempt\(orderError\)/)

  const preDeployOrder = {
    payment_method_id: "mercadopago",
    mercadopago_reservation_session_id: SESSION,
    pricing_snapshot: { economicFingerprint: "checkout-economics:v2:igual" },
  }
  assert.equal(
    getPendingCustomerCheckoutOrderAction(preDeployOrder, "checkout-economics:v2:igual", SESSION),
    "resume_equivalent",
  )
  // Renovar la preferencia usa la huella PERSISTIDA en el pedido, no la recalculada.
  assert.match(route, /const orderFingerprint = order\.mercadopago_checkout_fingerprint/)
  assert.match(route, /p_checkout_fingerprint: orderFingerprint/)
})

test("transferencia: la huella económica cambia; sin rastro de pago el pedido viejo se da de baja, con pago informado nunca", async () => {
  const before = transferFingerprint({ ...preDeployCustomer() })
  const after = transferFingerprint({ ...postDeployCustomer() })
  assert.notEqual(before.fingerprint, after.fingerprint)

  const oldOrder: PendingCheckoutOrderRow = {
    id: 700,
    estado: "pendiente",
    usuario_id: "user-1",
    payment_method_id: "transferencia",
    payment_status: "pendiente_comprobante",
    financial_status: "pending_payment",
    payment_proof_url: null,
    payment_proof_uploaded_at: null,
    transfer_verification_status: null,
    transfer_verification_attempts: 0,
    total: before.pricing.transferTotal,
    external_amount_due: before.pricing.externalAmountDue,
    credit_balance_used: 0,
    store_benefit_id: null,
    checkout_idempotency_key: `checkout:${SESSION}`,
    pricing_snapshot: { economicFingerprint: before.fingerprint },
  }
  assert.equal(getPendingTransferCheckoutAction(oldOrder, after.fingerprint), "supersede_stale")

  // Con comprobante, conciliación iniciada o pago vinculado: se responde 409
  // sin tocar la base (nunca se cancela ni se crea un segundo pedido).
  const untouchable = {
    from() {
      throw new Error("no debe escribir")
    },
    rpc() {
      throw new Error("no debe escribir")
    },
  } as never
  for (const evidence of [
    { payment_proof_url: "proofs/700.pdf" },
    { transfer_matched_payment_id: "mp-1" },
    { transfer_verification_attempts: 1 },
    { transfer_verification_status: "processing" },
  ] satisfies Array<Partial<PendingCheckoutOrderRow>>) {
    assert.equal(
      await supersedeStaleTransferOrder(untouchable, { ...oldOrder, ...evidence }, { currentEconomicFingerprint: after.fingerprint }),
      "payment_in_review",
      JSON.stringify(evidence),
    )
  }

  // Sin rastro de pago se da de baja con clave derivada: un único pedido activo.
  assert.equal(getTransferCheckoutIdempotencyKey(SESSION, oldOrder), `checkout:${SESSION}:after:700`)
})

test("transferencia de invitado: la clave de idempotencia es de la sesión y no cambia con el despliegue", () => {
  assert.equal(getTransferCheckoutIdempotencyKey(SESSION, null), getTransferCheckoutIdempotencyKey(SESSION, null))
  const route = read("../../app/api/transferencia/create-order/route.ts")
  assert.match(route, /checkout_idempotency_key: getTransferCheckoutIdempotencyKey\(\s*checkoutSessionId,\s*supersededOrder,\s*\)/)
  assert.match(route, /if \(orderError\?\.code === "23505"\) \{\s*return NextResponse\.json\(\s*\{ error: ORDER_BEING_CREATED_MESSAGE \}/)
})

test("saldo a favor: ni la identidad de compra ni el pedido dependen de la huella del cliente", () => {
  const route = read("../../app/api/customer-credit/create-order/route.ts")
  assert.doesNotMatch(route, /createMercadoPagoCheckoutFingerprint|createTransferEconomicFingerprint/)
  const identityBlock = route.match(/customer_checkout_fingerprint: computeCustomerCheckoutFingerprint\(\{[\s\S]*?\}\),/)?.[0]
  assert.ok(identityBlock)
  assert.doesNotMatch(identityBlock, /customer\b/)
})

test("Mercado Pago invitado: la segunda orden falla al comprometer la reserva y se elimina antes de crear preferencia", () => {
  const route = read("../../app/api/mercadopago/create-preference/route.ts")
  // Orden nueva -> commit de reserva -> preferencia; ante cualquier error, la orden incompleta se borra.
  const commit = route.indexOf("const reservationExpiresAt = await insertCheckoutOrderItemsAndValidateInventory")
  assert.ok(route.indexOf("createdOrderId = order.id") < commit)
  assert.ok(commit < route.indexOf("preferenceResult = await createAndPersistMercadoPagoPreference"))
  assert.match(route, /if \(createdOrderId\) \{\s*await deleteIncompleteCheckoutOrder\(createAdminClient\(\), createdOrderId\)/)
  const inventory = read("./checkout-inventory.ts")
  assert.match(inventory, /RESERVATION_LOCKED_TO_ORDER\/i\.test\(error\.message\)\) \{\s*throw new CheckoutReservationLockedError\(\)/)
})
