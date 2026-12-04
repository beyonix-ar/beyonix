import assert from "node:assert/strict"
import test from "node:test"

import {
  approvedPayment,
  createBarrier,
  installRaceHarness,
  isCancelRpc,
  isConfirmPatch,
  pendingOrder,
  signedWebhookRequest,
  type HarnessState,
  type Row,
} from "./fixtures/webhook-race-harness.ts"

// P1 (Codex): carrera entre consulta, cancelación y webhook. El webhook leía
// el pedido pendiente, otro proceso lo cancelaba, la confirmación condicional
// afectaba cero filas y se respondía 200 "duplicated": el pago aprobado
// quedaba sin confirmación ni seguimiento. Ruta REAL del webhook, cron y
// reemplazo de checkout REALES, PostgREST/Mercado Pago simulados y
// compartidos, e intercalaciones forzadas con barreras (sin demoras).

// Toda espera tiene tope: una intercalación que ya no ocurre falla (barreras a
// BARRIER_TIMEOUT_MS) en lugar de bloquear la suite.
const RACE_TEST_TIMEOUT_MS = 30_000
const NOW = new Date("2026-12-01T15:00:00.000Z")
const PAYMENT_ID = 185_123_456_001
const OTHER_PAYMENT_ID = 185_123_456_002

const webhook = () => import("../../app/api/mercadopago/webhook/route")

function order(state: HarnessState): Row {
  const row = state.orders.get(31)
  assert.ok(row)
  return row
}

const auditActions = (state: HarnessState) => state.audits.map((event) => event.action)
const incidentsFor = (state: HarnessState, paymentId: number) =>
  [...state.incidents.values()].filter((event) => (event.metadata as Row).paymentId === String(paymentId))

/** El webhook se frena justo antes de su UPDATE de confirmación hasta que `barrier.open()`. */
function holdConfirmation(state: HarnessState) {
  const barrier = createBarrier()
  let held = false
  state.hooks.beforePatch = async (context) => {
    if (!held && isConfirmPatch(context)) {
      held = true
      await barrier.wait()
    }
  }
  return barrier
}

test("webhook vs cron (reproducción de Codex): la cancelación gana y el aprobado queda registrado, nunca 'duplicated'", { timeout: RACE_TEST_TIMEOUT_MS }, async () => {
  const harness = installRaceHarness([pendingOrder()])
  try {
    const { state } = harness
    state.payments.set(String(PAYMENT_ID), approvedPayment(PAYMENT_ID))
    // El cron consulta Mercado Pago ANTES de la aprobación: no ve pagos.
    state.searchResults = []
    const barrier = holdConfirmation(state)
    const route = await webhook()
    const { runMercadoPagoExpirationScan, createMercadoPagoExpirationCursorMemory } = await import("../orders/mercadopago-expiration.ts")
    const { createAdminClient } = await import("../supabase/admin.ts")

    const delivery = route.POST(signedWebhookRequest(PAYMENT_ID))
    await barrier.reached // el webhook ya leyó el pedido pendiente
    const scan = await runMercadoPagoExpirationScan(createAdminClient(), NOW, { cursorMemory: createMercadoPagoExpirationCursorMemory() })
    assert.equal(scan.expired, 1, "el cron canceló el pedido")
    barrier.open()
    const response = await delivery

    assert.equal(response.status, 200)
    const body = await response.json()
    assert.notEqual(body.duplicated, true, "una actualización de cero filas no es un duplicado")
    assert.deepEqual(body, { ok: true, paymentConfirmed: false, reason: "order_already_cancelled" })
    assert.equal(order(state).estado, "cancelado", "un pedido cancelado no se reactiva solo")
    assert.equal(order(state).payment_status, "approved_after_cancellation")
    assert.equal(order(state).payment_id, String(PAYMENT_ID))
    assert.ok(auditActions(state).includes("payment_approved_after_cancellation"))
    assert.equal(incidentsFor(state, PAYMENT_ID).length, 1, "incidencia durable, idempotente y visible")
    assert.ok(!auditActions(state).includes("payment_confirmed"))
  } finally {
    harness.restore()
  }
})

test("webhook vs reemplazo de checkout: mismo resultado (cancelado + aprobado registrado)", { timeout: RACE_TEST_TIMEOUT_MS }, async () => {
  const harness = installRaceHarness([pendingOrder()])
  try {
    const { state } = harness
    state.payments.set(String(PAYMENT_ID), approvedPayment(PAYMENT_ID))
    const barrier = holdConfirmation(state)
    const route = await webhook()
    const { supersedeStaleMercadoPagoOrder, createMercadoPagoSupersedeDependencies } = await import("./checkout-supersede.ts")
    const { createAdminClient } = await import("../supabase/admin.ts")

    const delivery = route.POST(signedWebhookRequest(PAYMENT_ID))
    await barrier.reached
    const superseded = await supersedeStaleMercadoPagoOrder(createAdminClient(), order(state) as never, {
      dependencies: { ...createMercadoPagoSupersedeDependencies(), expirePreference: async () => {} },
      currentEconomicFingerprint: "checkout-economics:v2:new",
      now: new Date("2026-11-30T12:40:00.000Z"),
    })
    assert.equal(superseded, "superseded")
    barrier.open()
    const response = await delivery

    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { ok: true, paymentConfirmed: false, reason: "order_already_cancelled" })
    assert.equal(order(state).payment_status, "approved_after_cancellation")
    assert.equal(incidentsFor(state, PAYMENT_ID).length, 1)
  } finally {
    harness.restore()
  }
})

test("dos webhooks simultáneos del mismo pago: uno confirma, el otro es un duplicado REAL (verificado)", { timeout: RACE_TEST_TIMEOUT_MS }, async () => {
  const harness = installRaceHarness([pendingOrder()])
  try {
    const { state } = harness
    state.payments.set(String(PAYMENT_ID), approvedPayment(PAYMENT_ID))
    const barrier = holdConfirmation(state)
    const route = await webhook()

    const first = route.POST(signedWebhookRequest(PAYMENT_ID))
    await barrier.reached
    const second = await route.POST(signedWebhookRequest(PAYMENT_ID)) // confirma mientras el primero espera
    assert.deepEqual(await second.json(), { ok: true })
    barrier.open()
    const response = await first

    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { ok: true, duplicated: true })
    assert.equal(order(state).estado, "pagado")
    assert.equal(order(state).payment_id, String(PAYMENT_ID))
    assert.equal(auditActions(state).filter((action) => action === "payment_confirmed").length, 1, "una sola confirmación")
    assert.equal(state.incidents.size, 0)
  } finally {
    harness.restore()
  }
})

test("dos pagos aprobados distintos en carrera: el segundo queda como incidencia (posible doble cobro), nunca 'duplicated'", { timeout: RACE_TEST_TIMEOUT_MS }, async () => {
  const harness = installRaceHarness([pendingOrder()])
  try {
    const { state } = harness
    state.payments.set(String(PAYMENT_ID), approvedPayment(PAYMENT_ID))
    state.payments.set(String(OTHER_PAYMENT_ID), approvedPayment(OTHER_PAYMENT_ID, { date_created: "2026-11-30T12:12:00.000Z" }))
    const barrier = holdConfirmation(state)
    const route = await webhook()

    const slow = route.POST(signedWebhookRequest(OTHER_PAYMENT_ID))
    await barrier.reached
    assert.equal((await route.POST(signedWebhookRequest(PAYMENT_ID))).status, 200)
    barrier.open()
    const response = await slow

    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { ok: true, paymentConfirmed: false, reason: "order_confirmed_with_other_payment" })
    assert.equal(order(state).payment_id, String(PAYMENT_ID), "la confirmación existente no se pisa")
    const incidents = incidentsFor(state, OTHER_PAYMENT_ID)
    assert.equal(incidents.length, 1)
    assert.equal((incidents[0].metadata as Row).reason, "order_confirmed_with_other_payment")
    assert.equal((incidents[0].metadata as Row).detectedBy, "mercadopago_webhook")

    // Reentrega del mismo segundo pago: idempotente.
    assert.equal((await route.POST(signedWebhookRequest(OTHER_PAYMENT_ID))).status, 200)
    assert.equal(incidentsFor(state, OTHER_PAYMENT_ID).length, 1)
  } finally {
    harness.restore()
  }
})

test("pedido ya pagado con otro pago (sin carrera): el aprobado adicional conserva trazabilidad", { timeout: RACE_TEST_TIMEOUT_MS }, async () => {
  const harness = installRaceHarness([
    pendingOrder({ estado: "pagado", financial_status: "payment_confirmed", payment_id: String(PAYMENT_ID), payment_status: "approved", payment_confirmed_at: "2026-11-30T12:11:00.000Z" }),
  ])
  try {
    const { state } = harness
    state.payments.set(String(PAYMENT_ID), approvedPayment(PAYMENT_ID))
    state.payments.set(String(OTHER_PAYMENT_ID), approvedPayment(OTHER_PAYMENT_ID))
    const route = await webhook()

    const same = await route.POST(signedWebhookRequest(PAYMENT_ID))
    assert.deepEqual(await same.json(), { ok: true, duplicated: true }, "el mismo pago sigue siendo duplicado")
    assert.equal(state.incidents.size, 0)

    const other = await route.POST(signedWebhookRequest(OTHER_PAYMENT_ID))
    assert.equal(other.status, 200)
    assert.deepEqual(await other.json(), { ok: true, paymentConfirmed: false, reason: "order_confirmed_with_other_payment" })
    assert.equal(incidentsFor(state, OTHER_PAYMENT_ID).length, 1)
    assert.equal(order(state).payment_id, String(PAYMENT_ID))
  } finally {
    harness.restore()
  }
})

test("aprobado recibido después de una cancelación, y un segundo aprobado sobre el mismo pedido cancelado", { timeout: RACE_TEST_TIMEOUT_MS }, async () => {
  const harness = installRaceHarness([
    pendingOrder({ estado: "cancelado", financial_status: "cancelled", payment_status: "checkout_expired" }),
  ])
  try {
    const { state } = harness
    state.payments.set(String(PAYMENT_ID), approvedPayment(PAYMENT_ID))
    state.payments.set(String(OTHER_PAYMENT_ID), approvedPayment(OTHER_PAYMENT_ID))
    const route = await webhook()

    const first = await route.POST(signedWebhookRequest(PAYMENT_ID))
    assert.deepEqual(await first.json(), { ok: true, paymentConfirmed: false, reason: "order_already_cancelled" })
    assert.equal(order(state).payment_status, "approved_after_cancellation")
    assert.equal(order(state).financial_status, "cancelled", "sin efectos financieros automáticos")
    assert.equal(incidentsFor(state, PAYMENT_ID).length, 1)

    const second = await route.POST(signedWebhookRequest(OTHER_PAYMENT_ID))
    assert.equal(second.status, 200)
    assert.equal(order(state).payment_id, String(PAYMENT_ID), "el primer aprobado sigue registrado en el pedido")
    assert.equal(incidentsFor(state, OTHER_PAYMENT_ID).length, 1, "el segundo aprobado no se pierde")

    // Reentregas: sin duplicar auditoría ni incidencias.
    await route.POST(signedWebhookRequest(PAYMENT_ID))
    await route.POST(signedWebhookRequest(OTHER_PAYMENT_ID))
    assert.equal(state.incidents.size, 2)
    assert.equal(auditActions(state).filter((action) => action === "payment_approved_after_cancellation").length, 1)
  } finally {
    harness.restore()
  }
})

test("fallo al registrar la incidencia: 500 (Mercado Pago reintenta) y el reintento la registra una vez", { timeout: RACE_TEST_TIMEOUT_MS }, async () => {
  const harness = installRaceHarness([pendingOrder({ estado: "cancelado", financial_status: "cancelled", payment_status: "checkout_expired" })])
  try {
    const { state } = harness
    state.payments.set(String(PAYMENT_ID), approvedPayment(PAYMENT_ID))
    let rpcDown = true
    state.hooks.onIncidentRpc = () => (rpcDown ? Response.json({ code: "PGRST202", message: "function not found" }, { status: 404 }) : undefined)
    const route = await webhook()

    const failed = await route.POST(signedWebhookRequest(PAYMENT_ID, "delivery-1"))
    assert.equal(failed.status, 500, "nunca un 200 silencioso si la incidencia no quedó registrada")
    assert.equal(order(state).payment_status, "approved_after_cancellation", "la marca en el pedido sí quedó")

    rpcDown = false
    const retried = await route.POST(signedWebhookRequest(PAYMENT_ID, "delivery-1"))
    assert.equal(retried.status, 200, "el replay se liberó tras el fallo")
    assert.equal(incidentsFor(state, PAYMENT_ID).length, 1)
  } finally {
    harness.restore()
  }
})

test("cero filas y relectura fallida o pedido inexistente: 500, nunca 'duplicated'", { timeout: RACE_TEST_TIMEOUT_MS }, async () => {
  for (const scenario of ["read_error", "missing"] as const) {
    const harness = installRaceHarness([pendingOrder()])
    try {
      const { state } = harness
      state.payments.set(String(PAYMENT_ID), approvedPayment(PAYMENT_ID))
      state.hooks.beforePatch = (context) => {
        if (!isConfirmPatch(context)) return
        if (scenario === "missing") state.orders.delete(31)
        else Object.assign(order(state), { estado: "cancelado", financial_status: "cancelled" })
      }
      state.hooks.onOrdersGet = (_url, call) =>
        scenario === "read_error" && call > 1 ? Response.json({ code: "57P01", message: "terminating connection" }, { status: 503 }) : undefined
      const route = await webhook()
      const response = await route.POST(signedWebhookRequest(PAYMENT_ID))
      assert.equal(response.status, 500, scenario)
      assert.deepEqual(await response.json(), { error: "Webhook error" })
    } finally {
      harness.restore()
    }
  }
})

test("estado que cambia en cada intento: incidencia durable y 500 para reintentar (sin bucles)", { timeout: RACE_TEST_TIMEOUT_MS }, async () => {
  const harness = installRaceHarness([pendingOrder()])
  try {
    const { state } = harness
    state.payments.set(String(PAYMENT_ID), approvedPayment(PAYMENT_ID))
    let patches = 0
    state.hooks.beforePatch = (context) => {
      if (!isConfirmPatch(context)) return
      patches += 1
      // Otro proceso deja el pedido en un estado intermedio distinto cada vez.
      Object.assign(order(state), { financial_status: patches % 2 ? "pending_review" : "pending_payment", estado: patches % 2 ? "pendiente" : "en_revision" })
    }
    const route = await webhook()
    const response = await route.POST(signedWebhookRequest(PAYMENT_ID))
    assert.equal(response.status, 500)
    assert.ok(patches <= 3, `intentos acotados: ${patches}`)
    const incidents = incidentsFor(state, PAYMENT_ID)
    assert.equal(incidents.length, 1)
    assert.equal((incidents[0].metadata as Row).reason, "concurrent_state_change")
  } finally {
    harness.restore()
  }
})

test("respuesta perdida después de persistir la confirmación: el reintento la reconoce como duplicado real", { timeout: RACE_TEST_TIMEOUT_MS }, async () => {
  const harness = installRaceHarness([pendingOrder()])
  try {
    const { state } = harness
    state.payments.set(String(PAYMENT_ID), approvedPayment(PAYMENT_ID))
    let lose = true
    state.hooks.loseResponseAfterPatch = (context) => {
      if (lose && isConfirmPatch(context)) {
        lose = false
        return true
      }
      return false
    }
    const route = await webhook()
    const lost = await route.POST(signedWebhookRequest(PAYMENT_ID, "delivery-lost"))
    assert.equal(lost.status, 500)
    assert.equal(order(state).estado, "pagado", "la confirmación sí se persistió")

    const retried = await route.POST(signedWebhookRequest(PAYMENT_ID, "delivery-lost"))
    assert.equal(retried.status, 200)
    assert.deepEqual(await retried.json(), { ok: true, duplicated: true })
    assert.equal(state.incidents.size, 0)
  } finally {
    harness.restore()
  }
})

test("discrepancia de importe y cancelación concurrente: el aprobado queda como cancelado + incidencia", { timeout: RACE_TEST_TIMEOUT_MS }, async () => {
  const harness = installRaceHarness([pendingOrder()])
  try {
    const { state } = harness
    state.payments.set(String(PAYMENT_ID), approvedPayment(PAYMENT_ID, { transaction_amount: 24_999.99 }))
    let raced = false
    state.hooks.beforePatch = (context) => {
      if (!raced && context.body.payment_status === "approved_amount_mismatch") {
        raced = true
        Object.assign(order(state), { estado: "cancelado", financial_status: "cancelled", payment_status: "checkout_expired" })
      }
    }
    const route = await webhook()
    const response = await route.POST(signedWebhookRequest(PAYMENT_ID))
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { ok: true, paymentConfirmed: false, reason: "order_already_cancelled" })
    assert.equal(order(state).payment_status, "approved_after_cancellation")
    const incidents = incidentsFor(state, PAYMENT_ID)
    assert.equal(incidents.length, 1)
    assert.equal((incidents[0].metadata as Row).paymentMatch, "amount_mismatch")
  } finally {
    harness.restore()
  }
})

test("dos crons simultáneos y cron vs reemplazo: una sola cancelación y un solo reintegro de saldo", { timeout: RACE_TEST_TIMEOUT_MS }, async () => {
  for (const rival of ["cron", "supersede"] as const) {
    const harness = installRaceHarness([pendingOrder({ usuario_id: "20000000-0000-4000-8000-000000000001", original_total: 25_000, external_amount_due: 20_000, credit_balance_used: 5_000 })])
    try {
      const { state } = harness
      const { runMercadoPagoExpirationScan, createMercadoPagoExpirationCursorMemory } = await import("../orders/mercadopago-expiration.ts")
      const { supersedeStaleMercadoPagoOrder, createMercadoPagoSupersedeDependencies } = await import("./checkout-supersede.ts")
      const { createAdminClient } = await import("../supabase/admin.ts")
      // El primero queda frenado con su baja transaccional en vuelo (antes de
      // tomar el lock del pedido); el rival la ejecuta completa mientras tanto.
      const barrier = createBarrier()
      let held = false
      state.hooks.beforeRpc = async (name) => {
        if (!held && isCancelRpc(name)) {
          held = true
          await barrier.wait()
        }
      }
      const first = runMercadoPagoExpirationScan(createAdminClient(), NOW, { cursorMemory: createMercadoPagoExpirationCursorMemory() })
      await barrier.reached
      const second = rival === "cron"
        ? (await runMercadoPagoExpirationScan(createAdminClient(), NOW, { cursorMemory: createMercadoPagoExpirationCursorMemory() })).expired
        : await supersedeStaleMercadoPagoOrder(createAdminClient(), order(state) as never, {
            dependencies: { ...createMercadoPagoSupersedeDependencies(), expirePreference: async () => {} },
            currentEconomicFingerprint: "checkout-economics:v2:new",
            now: new Date("2026-11-30T12:40:00.000Z"),
          })
      barrier.open()
      const firstReport = await first
      assert.equal(rival === "cron" ? second : second === "superseded" ? 1 : 0, 1, `${rival}: el rival canceló`)
      assert.equal(firstReport.expired, 0, "el primero perdió el compare-and-set y no asumió nada")
      assert.equal(firstReport.status, "complete")
      assert.equal(state.rpcCalls.filter((call) => isCancelRpc(call.name)).length, 2, "ambos intentaron la baja transaccional")
      assert.equal(state.creditMovements.length, 1, "un solo reintegro")
      assert.deepEqual(state.creditMovements.map((movement) => [movement.orderId, movement.amount]), [[31, 5_000]])
      assert.equal(order(state).credit_balance_used, 0, "el saldo dejó de estar aplicado al pedido")
      assert.equal(order(state).external_amount_due, 25_000, "el pendiente vuelve al total")
      assert.equal(order(state).estado, "cancelado")
      assert.equal(auditActions(state).filter((action) => action === "mercadopago_checkout_auto_expired" || action === "mercadopago_checkout_superseded").length, 1)
    } finally {
      harness.restore()
    }
  }
})
