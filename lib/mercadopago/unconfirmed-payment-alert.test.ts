import assert from "node:assert/strict"
import test from "node:test"

import {
  alertApprovedPaymentPendingConfirmation,
  evaluateUnconfirmedApprovedPayment,
  getUnconfirmedPaymentIncidentKey,
  RECORD_UNCONFIRMED_PAYMENT_INCIDENT_RPC,
  type UnconfirmedPaymentAlertPayment,
  type UnconfirmedPaymentOrder,
} from "./unconfirmed-payment-alert.ts"
import {
  getOpenPaymentIncidents,
  MP_APPROVED_PAYMENT_UNCONFIRMED_ACTION,
  type PaymentIncidentAuditEvent,
} from "../orders/payment-incidents.ts"
import { getAdminPendingOrderActions } from "../orders/admin-pending-actions.ts"
import { buildOrderWorkNotifications } from "../admin/admin-notification-rules.ts"

const REFERENCE = "5bf4af92-a1c7-4a6f-a840-aaa27a4e66d6"

function order(overrides: Partial<UnconfirmedPaymentOrder> = {}): UnconfirmedPaymentOrder {
  return {
    id: 21,
    estado: "pendiente",
    financial_status: "pending_payment",
    total: 1500,
    external_amount_due: 1500,
    mercadopago_reference: REFERENCE,
    mercadopago_reference_assigned_at: null,
    mercadopago_checkout_fingerprint: null,
    ...overrides,
  }
}

function payment(overrides: Partial<UnconfirmedPaymentAlertPayment> = {}): UnconfirmedPaymentAlertPayment {
  return {
    id: 190000001234,
    status: "approved",
    external_reference: `order:${REFERENCE}`,
    metadata: null,
    transaction_amount: 1500,
    currency_id: "ARS",
    payment_type_id: "account_money",
    ...overrides,
  }
}

/**
 * Admin falso: sólo expone la RPC de la alerta. Cualquier otro acceso
 * (from(), otra RPC) falla el test -- la alerta no puede escribir pedidos,
 * pagos, stock, facturas, saldo, envíos ni reintegros.
 */
function fakeAdmin(options: { error?: { code: string; message: string }; throws?: boolean; orderPending?: () => boolean } = {}) {
  const incidents = new Map<string, Record<string, unknown>>()
  const calls: Array<{ name: string; args: Record<string, unknown> }> = []
  const admin = {
    from(table: string) {
      throw new Error(`acceso inesperado a la tabla ${table}`)
    },
    async rpc(name: string, args: Record<string, unknown>) {
      calls.push({ name, args })
      assert.equal(name, RECORD_UNCONFIRMED_PAYMENT_INCIDENT_RPC)
      if (options.throws) throw new TypeError("fetch failed")
      if (options.error) return { data: null, error: options.error }
      if (options.orderPending && !options.orderPending()) return { data: "already_confirmed", error: null }
      const key = String(args.p_incident_key)
      if (incidents.has(key)) return { data: "duplicate", error: null }
      incidents.set(key, args.p_metadata as Record<string, unknown>)
      return { data: "recorded", error: null }
    },
  }
  return { admin: admin as never, incidents, calls }
}

function silentLogger() {
  const lines: Array<{ level: string; event: string; data: Record<string, unknown> }> = []
  return {
    lines,
    logger: {
      error: (event: string, data: Record<string, unknown>) => { lines.push({ level: "error", event, data }) },
      warn: (event: string, data: Record<string, unknown>) => { lines.push({ level: "warn", event, data }) },
    },
  }
}

const NOW = new Date("2026-11-27T15:00:00.000Z")

test("pago aprobado con pedido pendiente: registra UNA alerta con los datos mínimos", async () => {
  const { admin, incidents, calls } = fakeAdmin()
  const { logger, lines } = silentLogger()
  const result = await alertApprovedPaymentPendingConfirmation(admin, order(), payment(), { now: NOW, logger })

  assert.equal(result, "recorded")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].args.p_order_id, 21)
  assert.equal(calls[0].args.p_incident_key, getUnconfirmedPaymentIncidentKey(21, "190000001234"))
  assert.deepEqual(incidents.get("mp_approved_unconfirmed:21:190000001234"), {
    paymentId: "190000001234",
    amount: 1500,
    currency: "ARS",
    expectedAmount: 1500,
    paymentMatch: "valid",
    paymentTypeId: "account_money",
    detectedAt: NOW.toISOString(),
    detectedBy: "mercadopago_expiration_cron",
    reason: "approved_payment_without_confirmation",
  })
  assert.deepEqual(lines, [{ level: "error", event: "MERCADOPAGO_APPROVED_PAYMENT_UNCONFIRMED", data: { at: NOW.toISOString(), orderId: 21, paymentIdTail: "1234", paymentMatch: "valid" } }])
})

test("pago pendiente, en proceso o rechazado: no hay alerta ni llamada a la base", async () => {
  for (const status of ["pending", "in_process", "rejected", "cancelled"]) {
    const { admin, calls } = fakeAdmin()
    assert.equal(await alertApprovedPaymentPendingConfirmation(admin, order(), payment({ status }), { logger: silentLogger().logger }), "skipped", status)
    assert.equal(calls.length, 0, status)
  }
})

test("pedido ya confirmado o cancelado: no hay alerta", async () => {
  for (const overrides of [
    { estado: "pagado", financial_status: "payment_confirmed" },
    { estado: "cancelado", financial_status: "cancelled" },
    { estado: "pendiente", financial_status: "cancellation_requested" },
  ]) {
    const { admin, calls } = fakeAdmin()
    assert.equal(await alertApprovedPaymentPendingConfirmation(admin, order(overrides), payment(), { logger: silentLogger().logger }), "skipped")
    assert.equal(calls.length, 0)
  }
})

test("importe o moneda incorrectos: se alerta, pero nunca como pago válido del pedido", async () => {
  const amount = await evaluateUnconfirmedApprovedPayment(order(), payment({ transaction_amount: 1499.99 }))
  assert.deepEqual(amount, { kind: "alert", paymentMatch: "amount_mismatch", expectedAmount: 1500 })
  const currency = await evaluateUnconfirmedApprovedPayment(order(), payment({ currency_id: "USD" }))
  assert.deepEqual(currency, { kind: "alert", paymentMatch: "currency_mismatch", expectedAmount: 1500 })

  const { admin, incidents } = fakeAdmin()
  await alertApprovedPaymentPendingConfirmation(admin, order(), payment({ transaction_amount: 10 }), { logger: silentLogger().logger })
  const metadata = [...incidents.values()][0]
  assert.equal(metadata.paymentMatch, "amount_mismatch")
  assert.equal(metadata.amount, 10)
  assert.equal(metadata.expectedAmount, 1500)
})

test("referencia incorrecta (pago de otro pedido): no hay alerta, sólo un aviso en el log", async () => {
  for (const external_reference of [`order:9595cf00-fa76-431c-bddb-650668c67f21`, "21", "credit-topup:abc", null]) {
    const { admin, calls } = fakeAdmin()
    const { logger, lines } = silentLogger()
    assert.equal(await alertApprovedPaymentPendingConfirmation(admin, order(), payment({ external_reference }), { logger }), "skipped")
    assert.equal(calls.length, 0)
    assert.equal(lines[0]?.event, "MERCADOPAGO_UNCONFIRMED_PAYMENT_NOT_FOR_ORDER")
  }
})

test("ejecuciones repetidas del cron: una sola alerta por pedido y pago", async () => {
  const { admin, incidents } = fakeAdmin()
  const { logger, lines } = silentLogger()
  const results = []
  for (let run = 0; run < 5; run += 1) results.push(await alertApprovedPaymentPendingConfirmation(admin, order(), payment(), { logger }))
  assert.deepEqual(results, ["recorded", "duplicate", "duplicate", "duplicate", "duplicate"])
  assert.equal(incidents.size, 1)
  assert.equal(lines.filter((line) => line.event === "MERCADOPAGO_APPROVED_PAYMENT_UNCONFIRMED").length, 1)
})

test("el webhook confirmó con ese mismo pago antes de que la base registre la alerta: no queda alerta obsoleta", async () => {
  let confirmed = false
  const { admin, incidents } = fakeAdmin({ orderPending: () => !confirmed })
  confirmed = true
  assert.equal(await alertApprovedPaymentPendingConfirmation(admin, order(), payment(), { logger: silentLogger().logger }), "already_confirmed")
  assert.equal(incidents.size, 0)
})

test("fallo de la base o de red: nunca lanza (el cron sigue) y no expone el error crudo", async () => {
  for (const options of [{ error: { code: "57014", message: "canceling statement due to timeout cliente@example.com" } }, { throws: true }]) {
    const { admin } = fakeAdmin(options)
    const { logger, lines } = silentLogger()
    assert.equal(await alertApprovedPaymentPendingConfirmation(admin, order(), payment(), { logger }), "failed")
    assert.equal(lines[0].event, "MERCADOPAGO_UNCONFIRMED_PAYMENT_ALERT_FAILED")
    assert.doesNotMatch(JSON.stringify(lines), /cliente@example\.com|canceling statement|fetch failed|190000001234/)
  }
})

// ── Admin: la alerta se ve, es accionable y se cierra sola al confirmarse ──

function alertEvent(overrides: Partial<PaymentIncidentAuditEvent> = {}): PaymentIncidentAuditEvent {
  return {
    id: 501,
    action: MP_APPROVED_PAYMENT_UNCONFIRMED_ACTION,
    created_at: "2026-11-27T15:00:00.000Z",
    metadata: { paymentId: "190000001234", amount: 1500, paymentMatch: "valid", incidentKey: "mp_approved_unconfirmed:21:190000001234" },
    audit_resolution: null,
    ...overrides,
  }
}

function adminOrder(overrides: Record<string, unknown> = {}) {
  return {
    id: 21,
    created_at: "2026-11-25T10:00:00.000Z",
    estado: "pendiente",
    financial_status: "pending_payment",
    payment_method_id: "mercadopago",
    payment_status: "pending",
    payment_id: null,
    payment_confirmed_at: null,
    total: 1500,
    order_audit_events: [alertEvent()],
    ...overrides,
  }
}

test("Admin: pedido pendiente con la alerta → tarea urgente con enlace al detalle (pestaña Pago)", () => {
  const actions = getAdminPendingOrderActions(adminOrder())
  const action = actions.find((item) => item.kind === "payment_unconfirmed")
  assert.ok(action)
  assert.equal(action.label, "Pago aprobado pendiente de confirmación")
  assert.equal(action.href, "/admin/pedidos/21?tab=pago")
  assert.equal(action.urgent, true)
  assert.ok(!actions.some((item) => item.kind === "payment_incident"), "no se duplica como incidente genérico")

  const notifications = buildOrderWorkNotifications(adminOrder() as never).filter((item) => item.type === "payment")
  assert.equal(notifications.length, 1)
  assert.equal(notifications[0].title, "Pago aprobado pendiente de confirmación")
  assert.equal(notifications[0].actionUrl, "/admin/pedidos/21?tab=pago")
  assert.equal(notifications[0].eventKey, "payment:payment_unconfirmed:21")
  assert.equal(notifications[0].eventAt, "2026-11-27T15:00:00.000Z")
})

test("Admin: confirmado por el webhook con ESE pago → la alerta deja de estar pendiente (queda en el historial)", () => {
  const confirmed = adminOrder({ estado: "pagado", financial_status: "payment_confirmed", payment_status: "approved", payment_id: "190000001234", payment_confirmed_at: "2026-11-27T16:00:00.000Z" })
  assert.equal(getOpenPaymentIncidents(confirmed.order_audit_events, confirmed).length, 0)
  assert.equal(confirmed.order_audit_events.length, 1, "el evento original sigue")
  assert.ok(!getAdminPendingOrderActions(confirmed).some((item) => item.kind === "payment_unconfirmed"))
  assert.equal(buildOrderWorkNotifications(confirmed as never).filter((item) => item.eventKey === "payment:payment_unconfirmed:21").length, 0)
})

test("Admin: confirmado con OTRO pago → la alerta sigue abierta (el pago alertado no está explicado)", () => {
  const other = adminOrder({ estado: "pagado", financial_status: "payment_confirmed", payment_id: "190000009999", payment_confirmed_at: "2026-11-27T16:00:00.000Z" })
  assert.equal(getOpenPaymentIncidents(other.order_audit_events, other).length, 1)
  assert.ok(getAdminPendingOrderActions(other).some((item) => item.kind === "payment_unconfirmed"))
})

test("Admin: marcada como resuelta o falso positivo → deja de ser tarea", () => {
  const resolved = adminOrder({ order_audit_events: [alertEvent({ audit_resolution: { resolution: "false_positive", note: "Pago de prueba propio" } })] })
  assert.equal(getOpenPaymentIncidents(resolved.order_audit_events, resolved).length, 0)
  assert.ok(!getAdminPendingOrderActions(resolved).some((item) => item.kind === "payment_unconfirmed"))
})

test("Admin: importe que no coincide → mensaje propio, nunca 'pago válido'", () => {
  const mismatch = adminOrder({ order_audit_events: [alertEvent({ metadata: { paymentId: "190000001234", amount: 10, expectedAmount: 1500, paymentMatch: "amount_mismatch" } })] })
  const notification = buildOrderWorkNotifications(mismatch as never).find((item) => item.eventKey === "payment:payment_unconfirmed:21")
  assert.ok(notification)
  assert.match(notification.body, /no coincide con el importe del pedido/)
})

test("los incidentes existentes (reintegro externo / contracargo) no cambian", () => {
  const chargeback = adminOrder({
    estado: "pagado", financial_status: "payment_confirmed", payment_id: "190000001234", payment_confirmed_at: "2026-11-27T16:00:00.000Z",
    order_audit_events: [{ id: 9, action: "mp_chargeback_detected", created_at: "2026-11-27T17:00:00.000Z", metadata: { paymentId: "190000001234" }, audit_resolution: null }],
  })
  assert.equal(getOpenPaymentIncidents(chargeback.order_audit_events, chargeback).length, 1, "un contracargo nunca se cierra solo")
  const actions = getAdminPendingOrderActions(chargeback)
  assert.ok(actions.some((item) => item.kind === "payment_incident"))
  assert.ok(!actions.some((item) => item.kind === "payment_unconfirmed"))
})
