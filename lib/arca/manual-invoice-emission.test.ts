import assert from "node:assert/strict"
import test from "node:test"

import { FakeArca } from "./fixtures/arca-invoicing-db.ts"
import { emitManualCreditNote, emitManualInvoice, manualCreditNoteMatches } from "./manual-invoice-emission.ts"

// Emisión de facturación manual contra un ARCA simulado (numeración real por
// punto de venta) y una base en memoria que reproduce la máquina de estados de
// las RPC de 20261217120000 (claim con lease, número persistido antes del CAE,
// liberación sólo ante rechazo confirmado, bloqueo que conserva el número).
// Las reglas SQL reales se prueban aparte contra el esquema real.

const POINT = 3
const now = () => new Date("2026-12-17T15:00:00-03:00")
const RECEIVER = { receiver_doc_type: 96, receiver_doc_number: 30111222, receiver_name: "Lucía Ñandú", receiver_vat_condition: 5 }

interface Row {
  id: string
  status: string
  total: number
  amount?: number
  invoice_attempts: number
  attempts?: number
  receiver_doc_type: number
  receiver_doc_number: number
  receiver_name: string | null
  receiver_vat_condition: number
  requested_point: number | null
  requested_type: number | null
  requested_number: number | null
  requested_total: number | null
  requested_date: string | null
  arca_environment: string | null
  cae: string | null
  voucher_number: number | null
  block_reason: string | null
  error: string | null
  reconciled: boolean | null
}

function row(id: string, total: number, status = "pending"): Row {
  return {
    id, status, total, amount: total, invoice_attempts: 0, attempts: 0, ...RECEIVER,
    requested_point: null, requested_type: null, requested_number: null, requested_total: null, requested_date: null,
    arca_environment: null, cae: null, voucher_number: null, block_reason: null, error: null, reconciled: null,
  }
}

/** Base simulada: mismas transiciones que las RPC manuales. */
function fakeDb(rows: Row[], options: { otherProcessing?: boolean } = {}) {
  const byId = new Map(rows.map((entry) => [entry.id, entry]))
  const calls: string[] = []
  const ok = (data: unknown) => ({ data, error: null })
  const fail = (message: string) => ({ data: null, error: { message } })
  const rpc = async (name: string, args: Record<string, unknown>) => {
    calls.push(name)
    const target = byId.get(String(args.p_id))
    if (!target) return fail("NOT_FOUND")
    switch (name) {
      case "claim_manual_invoice":
      case "claim_manual_credit_note": {
        const isNote = name === "claim_manual_credit_note"
        if (target.status === "authorized") return fail(isNote ? "MANUAL_CREDIT_NOTE_ALREADY_AUTHORIZED" : "MANUAL_INVOICE_ALREADY_AUTHORIZED")
        if (target.status === "processing") return fail(isNote ? "MANUAL_CREDIT_NOTE_ALREADY_PROCESSING" : "MANUAL_INVOICE_ALREADY_PROCESSING")
        if (options.otherProcessing) return fail(isNote ? "CREDIT_NOTE_PROCESSING_IN_PROGRESS" : "INVOICE_PROCESSING_IN_PROGRESS")
        target.status = "processing"
        target.invoice_attempts += 1
        return ok({ ...target })
      }
      case "record_manual_invoice_request":
      case "record_manual_credit_note_request": {
        if (target.status !== "processing") return fail("INVOICE_NOT_PROCESSING")
        if (target.requested_number != null) {
          return target.requested_number === args.p_number ? ok({ ...target }) : fail("INVOICE_REQUEST_PENDING_RECONCILIATION")
        }
        // Facturas (i-…) y notas (n-…) numeran por separado, como en ARCA.
        const taken = rows.some((other) => other !== target && other.id[0] === target.id[0] &&
          other.requested_number === args.p_number && other.arca_environment === args.p_environment)
        if (taken) return fail("INVOICE_NUMBER_ALREADY_REQUESTED")
        Object.assign(target, {
          requested_point: args.p_point, requested_type: args.p_type ?? 13, requested_number: args.p_number,
          requested_total: args.p_total, requested_date: args.p_date, arca_environment: args.p_environment,
        })
        return ok({ ...target })
      }
      case "complete_manual_invoice":
      case "complete_manual_credit_note": {
        if (target.status === "authorized") {
          return target.cae === args.p_cae ? ok({ ...target }) : fail("ALREADY_AUTHORIZED_WITH_OTHER_VOUCHER")
        }
        if (target.requested_number !== args.p_number || target.arca_environment !== args.p_environment) {
          return fail("AUTHORIZATION_DOES_NOT_MATCH_REQUEST")
        }
        Object.assign(target, { status: "authorized", cae: args.p_cae, voucher_number: args.p_number, reconciled: args.p_reconciled, error: null })
        return ok({ ...target })
      }
      case "fail_manual_invoice_attempt":
      case "fail_manual_credit_note_attempt": {
        if (target.status !== "processing") return ok({ ...target })
        const release = name === "fail_manual_invoice_attempt" ? args.p_release_request === true : args.p_outcome === "rejected"
        target.status = "error"
        target.error = String(args.p_error)
        if (args.p_outcome === "manual_review") target.block_reason = "reconciliation_conflict"
        if (release) Object.assign(target, { requested_point: null, requested_type: null, requested_number: null, requested_total: null, requested_date: null, arca_environment: null })
        return ok({ ...target })
      }
      case "block_manual_invoice_attempt": {
        if (target.status !== "processing") return ok({ ...target })
        Object.assign(target, { status: "error", block_reason: args.p_reason, error: args.p_error })
        return ok({ ...target })
      }
      default:
        return fail(`RPC inesperada ${name}`)
    }
  }
  return { admin: { rpc }, calls }
}

test("emite la Factura C: número persistido antes de pedir el CAE y autorización registrada", async () => {
  const arca = new FakeArca(POINT)
  arca.vouchers.set(7, { total: 10, cae: "70000000000007", caeDue: "20261201", date: "20261210" })
  const invoice = row("i-1", 45000.5)
  const { admin, calls } = fakeDb([invoice])
  const result = await emitManualInvoice(admin, { invoiceId: "i-1", gateway: arca, pointOfSale: POINT, now })
  assert.equal(result.status, "authorized")
  assert.deepEqual(calls, ["claim_manual_invoice", "record_manual_invoice_request", "complete_manual_invoice"])
  assert.equal(invoice.voucher_number, 8)
  assert.equal(invoice.reconciled, false)
  assert.equal(arca.requested[0].total, 45000.5)
  assert.deepEqual(arca.requested[0].receiver, { docType: 96, docNumber: 30111222, vatCondition: 5 })
  assert.equal(arca.requested[0].voucherType, 11)
})

test("rechazo definitivo de ARCA: libera el número y no queda autorizada", async () => {
  const arca = new FakeArca(POINT)
  arca.next.push("reject")
  const invoice = row("i-2", 1000)
  const { admin } = fakeDb([invoice])
  const result = await emitManualInvoice(admin, { invoiceId: "i-2", gateway: arca, pointOfSale: POINT, now })
  assert.equal(result.status, "failed")
  assert.equal(result.status === "failed" && result.pendingReconciliation, false)
  assert.equal(invoice.status, "error")
  assert.equal(invoice.requested_number, null)
  assert.equal(arca.vouchers.size, 0)
})

test("respuesta perdida tras autorizar: se adopta el comprobante en el mismo intento, sin pedir otro", async () => {
  const arca = new FakeArca(POINT)
  arca.next.push("lost_after_authorize")
  const invoice = row("i-3", 2500)
  const { admin } = fakeDb([invoice])
  const result = await emitManualInvoice(admin, { invoiceId: "i-3", gateway: arca, pointOfSale: POINT, now })
  assert.equal(result.status, "authorized")
  assert.equal(invoice.status, "authorized")
  assert.equal(invoice.reconciled, true)
  assert.equal(arca.vouchers.size, 1, "un solo comprobante en ARCA")
})

test("timeout sin autorización: conserva el número, el reintento concilia, libera y emite una sola vez", async () => {
  const arca = new FakeArca(POINT)
  arca.next.push("down")
  const invoice = row("i-4", 3000)
  const { admin } = fakeDb([invoice])
  const first = await emitManualInvoice(admin, { invoiceId: "i-4", gateway: arca, pointOfSale: POINT, now })
  assert.equal(first.status, "failed")
  assert.equal(first.status === "failed" && first.pendingReconciliation, true)
  // Mensaje visible en Admin: el error de ARCA termina en punto y no debe quedar "HTTP 503..".
  assert.equal(first.status === "failed" && first.error.includes(".."), false)
  assert.match(first.status === "failed" ? first.error : "", /HTTP 503\. Reintentá/)
  assert.equal(invoice.requested_number, 1, "el número pedido queda reservado para conciliar")

  const second = await emitManualInvoice(admin, { invoiceId: "i-4", gateway: arca, pointOfSale: POINT, now })
  assert.equal(second.status, "authorized")
  assert.equal(invoice.voucher_number, 1)
  assert.equal(arca.vouchers.size, 1)
})

test("timeout pero ARCA sí lo autorizó (consulta posterior caída): el reintento adopta, nunca duplica", async () => {
  const arca = new FakeArca(POINT)
  const invoice = row("i-5", 1200)
  const { admin } = fakeDb([invoice])
  arca.next.push("lost_after_authorize")
  // La consulta inline falla: el intento queda pendiente de conciliación.
  const originalLast = arca.lastAuthorized.bind(arca)
  let failConsult = true
  arca.lastAuthorized = async (...args: Parameters<FakeArca["lastAuthorized"]>) => {
    if (failConsult && arca.vouchers.size > 0) throw new Error("timeout de red")
    return originalLast(...args)
  }
  const first = await emitManualInvoice(admin, { invoiceId: "i-5", gateway: arca, pointOfSale: POINT, now })
  assert.equal(first.status, "failed")
  assert.equal(invoice.requested_number, 1)
  failConsult = false
  const second = await emitManualInvoice(admin, { invoiceId: "i-5", gateway: arca, pointOfSale: POINT, now })
  assert.equal(second.status, "authorized")
  assert.equal(invoice.reconciled, true)
  assert.equal(arca.requests, 1, "FECAESolicitar se llamó una sola vez")
})

test("ARCA tiene ese número con otros datos: bloquea para revisión y conserva el número", async () => {
  const arca = new FakeArca(POINT)
  const invoice = row("i-6", 999)
  Object.assign(invoice, { requested_point: POINT, requested_type: 11, requested_number: 1, requested_total: 999, requested_date: "20261217", arca_environment: "homologation", status: "error" })
  arca.vouchers.set(1, { total: 5, cae: "70000000000001", caeDue: "20261230", date: "20261217", docType: 96, docNumber: 30111222, vatCondition: 5 })
  const { admin } = fakeDb([invoice])
  const result = await emitManualInvoice(admin, { invoiceId: "i-6", gateway: arca, pointOfSale: POINT, now })
  assert.equal(result.status, "failed")
  assert.equal(result.status === "failed" && result.blockReason, "reconciliation_conflict")
  assert.equal(invoice.requested_number, 1)
  assert.equal(invoice.cae, null)
  assert.equal(arca.requests, 0)
})

test("número pedido en otro ambiente: nunca se concilia entre homologación y producción", async () => {
  const arca = new FakeArca(POINT, "production")
  const invoice = row("i-7", 100)
  Object.assign(invoice, { requested_point: POINT, requested_type: 11, requested_number: 4, requested_total: 100, requested_date: "20261217", arca_environment: "homologation" })
  const { admin } = fakeDb([invoice])
  const result = await emitManualInvoice(admin, { invoiceId: "i-7", gateway: arca, pointOfSale: POINT, now })
  assert.equal(result.status === "failed" && result.blockReason, "reconciliation_conflict")
  assert.equal(arca.requests, 0)
})

test("otra Factura C en curso (pedido o manual): no toca ARCA", async () => {
  const arca = new FakeArca(POINT)
  const { admin, calls } = fakeDb([row("i-8", 100)], { otherProcessing: true })
  const result = await emitManualInvoice(admin, { invoiceId: "i-8", gateway: arca, pointOfSale: POINT, now })
  assert.equal(result.status, "busy")
  assert.deepEqual(calls, ["claim_manual_invoice"])
  assert.equal(arca.requests, 0)
})

test("factura ya autorizada: no se vuelve a emitir", async () => {
  const arca = new FakeArca(POINT)
  const { admin } = fakeDb([{ ...row("i-9", 100), status: "authorized", cae: "7", voucher_number: 1 }])
  assert.equal((await emitManualInvoice(admin, { invoiceId: "i-9", gateway: arca, pointOfSale: POINT, now })).status, "already_authorized")
  assert.equal(arca.requests, 0)
})

test("receptor inválido: bloquea sin pedir número", async () => {
  const arca = new FakeArca(POINT)
  const invoice = { ...row("i-10", 100), receiver_doc_number: 123 }
  const { admin, calls } = fakeDb([invoice])
  const result = await emitManualInvoice(admin, { invoiceId: "i-10", gateway: arca, pointOfSale: POINT, now })
  assert.equal(result.status === "failed" && result.blockReason, "fiscal_data_invalid")
  assert.ok(!calls.includes("record_manual_invoice_request"))
  assert.equal(arca.requests, 0)
})

const ASSOCIATED = { environment: "homologation", pointOfSale: POINT, voucherNumber: 8, voucherDate: "20261217" }

test("NC C: asocia la Factura C, importe parcial y adopción tras respuesta perdida", async () => {
  const arca = new FakeArca(POINT)
  arca.next.push("lost_after_authorize")
  const note = row("n-1", 400)
  const { admin } = fakeDb([note])
  const result = await emitManualCreditNote(admin, { noteId: "n-1", gateway: arca, pointOfSale: POINT, associatedInvoice: ASSOCIATED, now })
  assert.equal(result.status, "authorized")
  assert.equal(note.reconciled, true)
  assert.equal(arca.requested[0].voucherType, 13)
  assert.deepEqual(arca.requested[0].associatedVoucher, { voucherType: 11, pointOfSale: POINT, voucherNumber: 8, voucherDate: "20261217" })
  assert.equal(arca.requested[0].total, 400)
})

test("NC C: factura asociada de otro ambiente se rechaza sin tocar ARCA", async () => {
  const arca = new FakeArca(POINT, "production")
  const note = row("n-2", 400)
  const { admin } = fakeDb([note])
  const result = await emitManualCreditNote(admin, { noteId: "n-2", gateway: arca, pointOfSale: POINT, associatedInvoice: ASSOCIATED, now })
  assert.equal(result.status, "failed")
  assert.equal(arca.requests, 0)
  assert.equal(note.requested_number, null)
})

test("NC C: timeout sin autorización conserva el número (unknown) y el reintento emite una sola vez", async () => {
  const arca = new FakeArca(POINT)
  arca.next.push("down")
  const note = row("n-3", 150)
  const { admin } = fakeDb([note])
  const first = await emitManualCreditNote(admin, { noteId: "n-3", gateway: arca, pointOfSale: POINT, associatedInvoice: ASSOCIATED, now })
  assert.equal(first.status === "failed" && first.pendingReconciliation, true)
  assert.equal(note.requested_number, 1)
  const second = await emitManualCreditNote(admin, { noteId: "n-3", gateway: arca, pointOfSale: POINT, associatedInvoice: ASSOCIATED, now })
  assert.equal(second.status, "authorized")
  assert.equal(arca.vouchers.size, 1)
})

test("conciliación de NC: exige el comprobante asociado exacto, receptor, importe y fecha", () => {
  const note = { amount: 150, requested_date: "20261217", ...RECEIVER }
  const voucher = {
    pointOfSale: POINT, voucherType: 13, voucherNumber: 1, voucherDate: "20261217", total: 150, cae: "7", caeDueDate: "20261230",
    result: "A", docType: 96, docNumber: 30111222, receiverVatCondition: 5, currency: "PES", currencyRate: 1,
    associatedVouchers: [{ voucherType: 11, pointOfSale: POINT, voucherNumber: 8 }],
  }
  assert.equal(manualCreditNoteMatches(voucher, note, ASSOCIATED), true)
  assert.equal(manualCreditNoteMatches({ ...voucher, total: 151 }, note, ASSOCIATED), false)
  assert.equal(manualCreditNoteMatches({ ...voucher, associatedVouchers: [] }, note, ASSOCIATED), false)
  assert.equal(manualCreditNoteMatches({ ...voucher, associatedVouchers: [{ voucherType: 11, pointOfSale: POINT, voucherNumber: 9 }] }, note, ASSOCIATED), false)
  assert.equal(manualCreditNoteMatches({ ...voucher, docNumber: 1 }, note, ASSOCIATED), false)
  assert.equal(manualCreditNoteMatches({ ...voucher, voucherDate: "20261216" }, note, ASSOCIATED), false)
})
