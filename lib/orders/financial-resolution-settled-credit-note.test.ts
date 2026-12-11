import assert from "node:assert/strict"
import test from "node:test"

import { externalRefundCreditNoteSettled, type FinancialCreditNoteFacts } from "./financial-resolution.ts"

// Reintegro MP con respuesta perdida: Mercado Pago lo creó, la conciliación lo
// confirmó y aplicó la NC (settlement_status "completado"). El reintento de la
// resolución no debe pedir otra NC (antes quedaba en "Requiere acción" para
// siempre con "La actualización fiscal está pendiente").

const settled: FinancialCreditNoteFacts = {
  status: "authorized", destination: "external_refund", cae: "CAE-LAB", settlement_status: "completado",
  total_amount: 36900, external_amount: 36900,
}

test("NC externa emitida y aplicada por el importe -> nada fiscal pendiente", () => {
  assert.equal(externalRefundCreditNoteSettled([settled], 36900), true)
})

test("NC aplicada por menos que la resolución -> no alcanza", () => {
  assert.equal(externalRefundCreditNoteSettled([{ ...settled, external_amount: 30000 }], 36900), false)
})

test("NC autorizada pero todavía sin aplicar -> la finaliza el circuito normal, no este atajo", () => {
  assert.equal(externalRefundCreditNoteSettled([{ ...settled, settlement_status: "pendiente" }], 36900), false)
  assert.equal(externalRefundCreditNoteSettled([{ ...settled, settlement_status: null }], 36900), false)
})

test("sin CAE, NC de saldo BEYONIX o sin notas -> nunca se da por resuelta", () => {
  assert.equal(externalRefundCreditNoteSettled([{ ...settled, cae: null }], 36900), false)
  assert.equal(externalRefundCreditNoteSettled([{ ...settled, destination: "customer_balance" }], 36900), false)
  assert.equal(externalRefundCreditNoteSettled([], 36900), false)
})

test("otra NC externa en proceso o con error -> requiere el circuito fiscal normal", () => {
  assert.equal(externalRefundCreditNoteSettled([settled, { ...settled, status: "processing", cae: null, settlement_status: null }], 36900), false)
  assert.equal(externalRefundCreditNoteSettled([settled, { ...settled, status: "error", cae: null, settlement_status: null }], 36900), false)
})

test("importe del pago usa external_amount; sin él, total_amount", () => {
  assert.equal(externalRefundCreditNoteSettled([{ ...settled, external_amount: null }], 36900), true)
  assert.equal(externalRefundCreditNoteSettled([{ ...settled, external_amount: 10000, total_amount: 36900 }], 36900), false)
})
