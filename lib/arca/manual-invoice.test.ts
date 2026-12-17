import assert from "node:assert/strict"
import test from "node:test"

import {
  externalSaleLine,
  manualInvoiceCode,
  manualInvoiceDatabaseError,
  manualInvoiceLineTotals,
  manualInvoiceTotals,
} from "./manual-invoice.ts"

// Cálculo de importes de facturación manual: el mismo que hace la base
// (manual_invoice_prepare). Centavos enteros: sin errores de coma flotante.

test("línea: subtotal, descuento y total en centavos", () => {
  assert.deepEqual(manualInvoiceLineTotals({ quantity: 3, unit_price: 0.1, discount_amount: 0.05 }), { subtotalCents: 30, discountCents: 5, totalCents: 25 })
  assert.deepEqual(manualInvoiceLineTotals({ quantity: 2, unit_price: 15999.99 }), { subtotalCents: 3199998, discountCents: 0, totalCents: 3199998 })
  assert.equal(manualInvoiceLineTotals({ quantity: 1, unit_price: 100, discount_amount: 100.01 }), null, "el descuento no supera el subtotal")
  assert.equal(manualInvoiceLineTotals({ quantity: 0, unit_price: 100 }), null)
  assert.equal(manualInvoiceLineTotals({ quantity: 1.5, unit_price: 100 }), null)
  assert.equal(manualInvoiceLineTotals({ quantity: 1, unit_price: -1 }), null)
  assert.equal(manualInvoiceLineTotals({ quantity: 1, unit_price: Number.NaN }), null)
})

test("factura: suma de líneas y rechazo de cualquier línea inválida", () => {
  assert.deepEqual(manualInvoiceTotals([
    { quantity: 2, unit_price: 15000, discount_amount: 1000 },
    { quantity: 1, unit_price: 1000 },
  ]), { subtotalCents: 3100000, discountCents: 100000, totalCents: 3000000 })
  assert.equal(manualInvoiceTotals([{ quantity: 1, unit_price: 10 }, { quantity: 1, unit_price: 10, discount_amount: 20 }]), null)
})

test("venta registrada: el total facturado es exactamente el precio final", () => {
  assert.deepEqual(externalSaleLine({ quantity: 3, gross_amount: 100 }), { quantity: 3, unitCents: 3334, discountCents: 2, totalCents: 10000 })
  assert.deepEqual(externalSaleLine({ quantity: 1, gross_amount: "15000.50" }), { quantity: 1, unitCents: 1500050, discountCents: 0, totalCents: 1500050 })
})

test("código visible de la factura manual", () => {
  assert.equal(manualInvoiceCode(12), "FM-000012")
})

test("errores de la base: mensajes para Admin sin SQL", () => {
  assert.deepEqual(manualInvoiceDatabaseError("MANUAL_INVOICE_RECEIVER: RECEIVER_IDENTIFICATION_REQUIRED"), {
    status: 400,
    error: "El importe alcanza el tope de identificación del consumidor final: hace falta DNI, CUIL, CDI o CUIT del receptor.",
  })
  assert.deepEqual(manualInvoiceDatabaseError("MANUAL_INVOICE_INVALID: línea 2: el descuento no puede superar el subtotal."), {
    status: 400, error: "Línea 2: el descuento no puede superar el subtotal.",
  })
  assert.equal(manualInvoiceDatabaseError("EXTERNAL_SALE_STOCK_UNAVAILABLE: Cámara tiene 1 unidades").status, 409)
  assert.equal(manualInvoiceDatabaseError("MANUAL_INVOICE_TOTAL_MISMATCH").status, 409)
  assert.equal(manualInvoiceDatabaseError("FORBIDDEN").status, 403)
  assert.equal(manualInvoiceDatabaseError("MANUAL_CREDIT_NOTE_EXCEEDS_INVOICE").status, 409)
  const unknown = manualInvoiceDatabaseError('relation "x" does not exist at character 12')
  assert.equal(unknown.status, 500)
  assert.ok(!/relation|character/.test(unknown.error))
})
