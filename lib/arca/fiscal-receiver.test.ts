import assert from "node:assert/strict"
import test from "node:test"

import {
  ANONYMOUS_CONSUMER_FINAL,
  CONSUMER_FINAL_IDENTIFICATION_THRESHOLD,
  formatReceiverDocument,
  invoiceReceiverFromSnapshot,
  isValidCuit,
  resolveInvoiceReceiver,
  validateFiscalReceiver,
} from "./fiscal-receiver.ts"
import { invoiceReconciliationMismatches } from "./invoice-automation.ts"
import { setupInvoicingDb } from "./fixtures/arca-invoicing-db.ts"
import type { AuthorizedVoucher } from "./wsfe.ts"

// Receptor fiscal de la Factura C: reglas de WSFEv1 / RG 5866/2026 y resolución
// comprador -> receptor. Las mismas reglas viven en la base: se comparan.

const CUIT = 20111111112
const BELOW = CONSUMER_FINAL_IDENTIFICATION_THRESHOLD - 1

test("CUIT/CUIL: dígito verificador módulo 11", () => {
  assert.equal(isValidCuit(CUIT), true)
  assert.equal(isValidCuit("20-11111111-2"), true)
  assert.equal(isValidCuit(20111111113), false)
  assert.equal(isValidCuit("2011111111"), false)
  assert.equal(isValidCuit(null), false)
})

test("RG 5866/2026: anónimo sólo por debajo del tope; desde el tope el DNI identifica (inferior, igual y superior)", () => {
  assert.deepEqual(resolveInvoiceReceiver(null, 1000), { ok: true, receiver: ANONYMOUS_CONSUMER_FINAL })
  assert.deepEqual(resolveInvoiceReceiver({ buyer_name: "", buyer_dni: "" }, BELOW), { ok: true, receiver: ANONYMOUS_CONSUMER_FINAL })
  for (const total of [BELOW, CONSUMER_FINAL_IDENTIFICATION_THRESHOLD, CONSUMER_FINAL_IDENTIFICATION_THRESHOLD + 0.01]) {
    const withDni = resolveInvoiceReceiver({ buyer_name: "Ana", buyer_dni: "30111222" }, total)
    assert.equal(withDni.ok && withDni.receiver.docType, 96, `DNI aceptado con total ${total}`)
  }
  for (const total of [CONSUMER_FINAL_IDENTIFICATION_THRESHOLD, CONSUMER_FINAL_IDENTIFICATION_THRESHOLD + 0.01]) {
    const blocked = resolveInvoiceReceiver({ buyer_name: "", buyer_dni: "" }, total)
    assert.equal(blocked.ok, false)
    assert.equal(!blocked.ok && blocked.reason, "fiscal_data_required")
    assert.equal(!blocked.ok && blocked.error, "RECEIVER_IDENTIFICATION_REQUIRED")
  }
})

test("consumidor final identificado: DNI y nombre del PERFIL del comprador (con tildes y ñ)", () => {
  const result = resolveInvoiceReceiver({ buyer_name: "  María Núñez  ", buyer_dni: "30.111.222" }, 5000)
  assert.deepEqual(result, {
    ok: true,
    receiver: { docType: 96, docNumber: 30111222, name: "María Núñez", vatCondition: 5, source: "buyer_profile" },
  })
  // DNI inválido o sin nombre: no se inventa un receptor, se factura anónimo.
  assert.deepEqual(resolveInvoiceReceiver({ buyer_name: "María", buyer_dni: "12" }, 5000), { ok: true, receiver: ANONYMOUS_CONSUMER_FINAL })
  assert.deepEqual(resolveInvoiceReceiver({ buyer_name: "", buyer_dni: "30111222" }, 5000), { ok: true, receiver: ANONYMOUS_CONSUMER_FINAL })
})

test("receptor informado por Admin (CUIT + condición IVA) tiene prioridad; inválido bloquea", () => {
  const explicit = resolveInvoiceReceiver({
    explicit_doc_type: 80,
    explicit_doc_number: String(CUIT),
    explicit_name: "Compañía Ñandú S.A.",
    explicit_vat_condition: 1,
    buyer_name: "Otra Persona",
    buyer_dni: "30111222",
  }, CONSUMER_FINAL_IDENTIFICATION_THRESHOLD * 2)
  assert.deepEqual(explicit, {
    ok: true,
    receiver: { docType: 80, docNumber: CUIT, name: "Compañía Ñandú S.A.", vatCondition: 1, source: "admin" },
  })
  const invalid = resolveInvoiceReceiver({ explicit_doc_type: 80, explicit_doc_number: 20111111113, explicit_name: "X SA", explicit_vat_condition: 1 }, 100)
  assert.equal(!invalid.ok && invalid.reason, "fiscal_data_invalid")
  assert.equal(!invalid.ok && invalid.error, "RECEIVER_DOC_NUMBER_INVALID")
})

test("validaciones: condición distinta de consumidor final exige CUIT; nombre obligatorio; tipos válidos", () => {
  assert.equal(validateFiscalReceiver({ docType: 96, docNumber: 30111222, name: "Ana", vatCondition: 6 }, 10), "RECEIVER_CONDITION_REQUIRES_CUIT")
  assert.equal(validateFiscalReceiver({ docType: 99, docNumber: 0, name: null, vatCondition: 1 }, 10), "RECEIVER_CONDITION_REQUIRES_CUIT")
  assert.equal(validateFiscalReceiver({ docType: 80, docNumber: CUIT, name: " ", vatCondition: 1 }, 10), "RECEIVER_NAME_REQUIRED")
  assert.equal(validateFiscalReceiver({ docType: 1, docNumber: 1, name: "Ana", vatCondition: 5 }, 10), "RECEIVER_DOC_TYPE_INVALID")
  assert.equal(validateFiscalReceiver({ docType: 80, docNumber: CUIT, name: "Ana", vatCondition: 2 }, 10), "RECEIVER_VAT_CONDITION_INVALID")
  assert.equal(validateFiscalReceiver({ docType: 96, docNumber: 30111222, name: "Ana", vatCondition: 5 }, CONSUMER_FINAL_IDENTIFICATION_THRESHOLD), null)
  assert.equal(validateFiscalReceiver({ docType: 99, docNumber: 0, name: null, vatCondition: 5 }, CONSUMER_FINAL_IDENTIFICATION_THRESHOLD), "RECEIVER_IDENTIFICATION_REQUIRED")
  assert.equal(validateFiscalReceiver({ docType: 99, docNumber: 0, name: null, vatCondition: 5 }, CONSUMER_FINAL_IDENTIFICATION_THRESHOLD - 0.01), null)
  assert.equal(validateFiscalReceiver({ docType: 86, docNumber: CUIT, name: "Ana", vatCondition: 5 }, CONSUMER_FINAL_IDENTIFICATION_THRESHOLD), null)
})

test("factura sin captura (anterior a la corrección) = lo que se envió: 99/0/Consumidor Final", () => {
  assert.deepEqual(invoiceReceiverFromSnapshot({}), { docType: 99, docNumber: 0, name: null, vatCondition: 5 })
  assert.equal(formatReceiverDocument({ docType: 80, docNumber: CUIT, name: "X", vatCondition: 1 }), "20-11111111-2")
})

test("paridad TS ↔ base: arca_fiscal_receiver_error devuelve lo mismo que validateFiscalReceiver", async () => {
  const db = await setupInvoicingDb()
  try {
    const cases = [
      [99, 0, null, 5, 1000],
      [99, 0, null, 5, CONSUMER_FINAL_IDENTIFICATION_THRESHOLD],
      [99, 0, null, 5, CONSUMER_FINAL_IDENTIFICATION_THRESHOLD - 0.01],
      [96, 30111222, "Ana", 5, CONSUMER_FINAL_IDENTIFICATION_THRESHOLD],
      [96, 30111222, "Ana", 5, CONSUMER_FINAL_IDENTIFICATION_THRESHOLD * 2],
      [99, 7, null, 5, 1000],
      [96, 30111222, "Ana", 5, 1000],
      [96, 30111222, "", 5, 1000],
      [96, 123, "Ana", 5, 1000],
      [96, 30111222, "Ana", 6, 1000],
      [80, CUIT, "Empresa", 1, CONSUMER_FINAL_IDENTIFICATION_THRESHOLD * 3],
      [80, 20111111113, "Empresa", 1, 1000],
      [86, CUIT, "Ana", 1, 1000],
      [87, CUIT, "Ana", 5, CONSUMER_FINAL_IDENTIFICATION_THRESHOLD],
      [80, CUIT, "Empresa", 3, 1000],
      [80, CUIT, "Empresa", 9, 1000],
      [80, CUIT, "Empresa", 8, 1000],
      [70, 1, "X", 5, 1000],
      [80, CUIT, "x".repeat(201), 1, 1000],
    ] as const
    for (const [docType, docNumber, name, vatCondition, total] of cases) {
      const { rows } = await db.query<{ error: string | null }>(
        "select public.arca_fiscal_receiver_error($1, $2, $3, $4, $5) as error",
        [docType, docNumber, name, vatCondition, total],
      )
      assert.equal(rows[0].error, validateFiscalReceiver({ docType, docNumber, name, vatCondition }, total),
        `${docType}/${docNumber}/${vatCondition}/${total}`)
    }
  } finally {
    await db.close()
  }
})

const authorized = (overrides: Partial<AuthorizedVoucher> = {}): AuthorizedVoucher => ({
  pointOfSale: 3,
  voucherType: 11,
  voucherNumber: 8,
  voucherDate: "20261205",
  total: 1500,
  cae: "75000000000008",
  caeDueDate: "20261215",
  result: "A",
  docType: 80,
  docNumber: CUIT,
  receiverVatCondition: 1,
  currency: "PES",
  currencyRate: 1,
  associatedVouchers: [],
  ...overrides,
})

const expected = {
  pointOfSale: 3,
  voucherType: 11,
  voucherNumber: 8,
  total: "1500.00",
  date: "20261205",
  receiver: { docType: 80, docNumber: CUIT, name: "Empresa", vatCondition: 1 },
}

test("conciliación: sólo coincide si TODO lo informado coincide; faltantes = evidencia insuficiente", () => {
  assert.deepEqual(invoiceReconciliationMismatches(authorized(), expected), [])
  // Versiones de FECompConsultar sin CondicionIVAReceptorId: no impide conciliar.
  assert.deepEqual(invoiceReconciliationMismatches(authorized({ receiverVatCondition: null }), expected), [])
  const cases: Array<[Partial<AuthorizedVoucher>, string]> = [
    [{ pointOfSale: 4 }, "punto de venta"],
    [{ voucherType: 13 }, "tipo de comprobante"],
    [{ voucherNumber: 9 }, "número"],
    [{ cae: null }, "CAE"],
    [{ voucherDate: "20261204" }, "fecha"],
    [{ currency: "DOL" }, "moneda"],
    [{ currency: null }, "moneda"],
    [{ currencyRate: 1200 }, "cotización"],
    [{ total: 1499.99 }, "importe"],
    [{ docType: 96, docNumber: 30111222 }, "documento del receptor"],
    [{ docNumber: 20222222226 }, "documento del receptor"],
    [{ docType: null }, "documento del receptor"],
    [{ receiverVatCondition: 5 }, "condición frente al IVA del receptor"],
    [{ result: "R" }, "resultado"],
  ]
  for (const [override, field] of cases) {
    assert.ok(invoiceReconciliationMismatches(authorized(override), expected).includes(field), field)
  }
  assert.deepEqual(invoiceReconciliationMismatches(null, expected), ["ARCA no devolvió el comprobante"])
  assert.ok(invoiceReconciliationMismatches(authorized(), { ...expected, date: null }).includes("fecha"))
})
