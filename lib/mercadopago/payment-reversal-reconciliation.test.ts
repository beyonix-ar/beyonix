import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import {
  getNextPaymentReversalCheckSeconds,
  isMercadoPagoPaymentNotQueryable,
  PAYMENT_REVERSAL_REFUND_WINDOW_DAYS,
  runMercadoPagoPaymentReversalReconciliation,
} from "./payment-reversal-reconciliation.ts"
import { classifyMercadoPagoReversal, getReversalEvidenceProblem } from "./post-confirmation-reversal.ts"

// Política de la conciliación de reversiones (las garantías financieras se
// prueban en PostgreSQL real: payment-reversal-reconciliation-db.test.mjs).

const DAY = 24 * 60 * 60 * 1000
const REF = "00000000-0000-4000-8000-000000000001"
const order = {
  id: 1, created_at: "2026-11-01T10:00:00Z", payment_id: "1001", payment_status: "approved",
  payment_confirmed_amount: 1000, total: 1000, external_amount_due: 1000,
  mercadopago_reference: REF, mercadopago_checkout_fingerprint: "fp",
}
const payment = {
  id: 1001, status: "approved", external_reference: `order:${REF}`, metadata: { checkout_fingerprint: "fp" },
  date_created: "2026-11-01T10:05:00Z", transaction_amount: 1000, currency_id: "ARS",
  refunds: [] as Array<{ id?: number; amount?: number }>, transaction_amount_refunded: 0,
}

test("reintegro total, parcial y contracargo se distinguen", () => {
  assert.equal(classifyMercadoPagoReversal({ ...payment, status: "charged_back" }), "chargeback")
  assert.equal(classifyMercadoPagoReversal({ ...payment, status: "refunded" }), "total_refund")
  assert.equal(classifyMercadoPagoReversal({ ...payment, refunds: [{ id: 1, amount: 300 }], transaction_amount_refunded: 300 }), "partial_refund")
  assert.equal(classifyMercadoPagoReversal(payment), null)
})

test("evidencia: identidad/referencia, moneda, importe confirmado y reintegrado acotado", () => {
  assert.equal(getReversalEvidenceProblem(order, payment), null)
  assert.equal(getReversalEvidenceProblem(order, { ...payment, external_reference: "order:00000000-0000-4000-8000-000000000002" }), "payment_not_for_order")
  assert.equal(getReversalEvidenceProblem(order, { ...payment, metadata: { checkout_fingerprint: "otra" } }), "payment_not_for_order")
  assert.equal(getReversalEvidenceProblem(order, { ...payment, currency_id: "USD" }), "currency_mismatch")
  assert.equal(getReversalEvidenceProblem(order, { ...payment, transaction_amount: 999.99 }), "amount_mismatch")
  assert.equal(getReversalEvidenceProblem({ ...order, payment_confirmed_amount: null, external_amount_due: 800 }, { ...payment, transaction_amount: 800 }), null,
    "sin importe confirmado guardado se usa el mismo criterio que la confirmación")
  assert.equal(getReversalEvidenceProblem(order, { ...payment, transaction_amount_refunded: 1000.01 }), "refunded_amount_exceeds_payment")
})

test("política temporal: diario el primer mes, semanal en la ventana de reintegros, residual cada 30 días sin fin", () => {
  assert.equal(PAYMENT_REVERSAL_REFUND_WINDOW_DAYS, 195)
  const confirmed = Date.parse("2026-01-01T00:00:00Z")
  assert.equal(getNextPaymentReversalCheckSeconds(confirmed, confirmed + 2 * DAY), 24 * 60 * 60)
  assert.equal(getNextPaymentReversalCheckSeconds(confirmed, confirmed + 31 * DAY), 7 * 24 * 60 * 60)
  assert.equal(getNextPaymentReversalCheckSeconds(confirmed, confirmed + 194 * DAY), 7 * 24 * 60 * 60)
  // Contracargos: sin plazo máximo verificable => nunca se cierra por antigüedad.
  for (const days of [195, 200, 400, 550, 2000]) {
    assert.equal(getNextPaymentReversalCheckSeconds(confirmed, confirmed + days * DAY), 30 * 24 * 60 * 60, `${days} días`)
  }
})

test("sólo un 404 de la consulta del pago es 'no consultable'; el resto es transitorio", () => {
  assert.equal(isMercadoPagoPaymentNotQueryable(new Error("Mercado Pago respondió 404")), true)
  for (const message of ["Mercado Pago respondió 503", "Mercado Pago respondió 401", "fetch failed", "The operation was aborted due to timeout"]) {
    assert.equal(isMercadoPagoPaymentNotQueryable(new Error(message)), false, message)
  }
  assert.equal(isMercadoPagoPaymentNotQueryable("Mercado Pago respondió 404"), false)
})

test("pago no consultable: revisión pendiente (not_queryable), corrida degradada, no cuenta como error transitorio", async () => {
  const finishes: Array<Record<string, unknown>> = []
  let claimed = false
  const admin = {
    rpc: async (name: string, args: Record<string, unknown>) => {
      if (name === "claim_mercadopago_payment_reversal_reconciliation") {
        assert.deepEqual(Object.keys(args).sort(), ["p_lease_seconds", "p_limit"], "sin horizonte de exclusión")
        if (claimed) return { data: [], error: null }
        claimed = true
        return {
          data: [{
            order_row: { ...order, payment_confirmed_at: "2025-01-01T00:00:00Z" },
            attempts: 1, queued_at: "2026-11-01T00:00:00Z", last_verified_at: null,
          }],
          error: null,
        }
      }
      if (name === "finish_mercadopago_payment_reversal_reconciliation") {
        finishes.push(args)
        return { data: true, error: null }
      }
      throw new Error(`rpc inesperada: ${name}`)
    },
  }
  const report = await runMercadoPagoPaymentReversalReconciliation(admin as never, {
    getPayment: async () => { throw new Error("Mercado Pago respondió 404") },
  })
  assert.deepEqual([report.status, report.examined, report.notQueryable, report.errors, report.unverifiable], ["degraded", 1, 1, 0, 0])
  assert.equal(finishes.length, 1)
  assert.deepEqual([finishes[0].p_outcome, finishes[0].p_verified, finishes[0].p_retry_seconds, finishes[0].p_result],
    ["not_queryable", false, 7 * 24 * 60 * 60, "not_queryable"])
})

test("corrida acotada: tope por corrida y por tiempo; un reclamo fallido es 'failed'", async () => {
  const claims: number[] = []
  const admin = {
    rpc: async (name: string, args: Record<string, unknown>) => {
      if (name === "claim_mercadopago_payment_reversal_reconciliation") {
        claims.push(Number(args.p_limit))
        assert.equal("p_horizon_days" in args, false)
        return { data: [], error: null }
      }
      throw new Error(`rpc inesperada: ${name}`)
    },
  }
  const empty = await runMercadoPagoPaymentReversalReconciliation(admin as never, { getPayment: async () => { throw new Error("no") } })
  assert.deepEqual([empty.status, empty.examined, claims], ["complete", 0, [20]])
  const failed = await runMercadoPagoPaymentReversalReconciliation({ rpc: async () => ({ data: null, error: { code: "P0001" } }) } as never)
  assert.equal(failed.status, "failed")
})

test("cron existente (cada 5 minutos) corre la conciliación de reversiones y nunca oculta un fallo", () => {
  const route = readFileSync(new URL("../../app/api/cron/reconcile-mercadopago-refunds/route.ts", import.meta.url), "utf8")
  assert.match(route, /await runMercadoPagoPaymentReversalReconciliation\(admin\)/)
  assert.match(route, /reversals\.status === "failed"[\s\S]*?status: 500/)
  assert.match(route, /reversals\.status === "degraded"[\s\S]*?status: 503/)
  assert.match(route, /isCronRequestAuthorized/)
  const source = readFileSync(new URL("./payment-reversal-reconciliation.ts", import.meta.url), "utf8")
  assert.doesNotMatch(source, /createMercadoPagoRefund|refundMercadoPagoOrderPayment|method: "POST"/, "nunca genera reintegros")
})
