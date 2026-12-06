import assert from "node:assert/strict"
import test from "node:test"

import {
  buildCheckoutOrderBase,
  getCheckoutOrderCustomerValidationError,
  normalizeCheckoutOrderCustomer,
} from "./checkout-order-creation.ts"
import { normalizeCheckoutBilling } from "../arca/fiscal-receiver.ts"

// Datos de facturación del checkout (hallazgo P1 de la auditoría ARCA): se
// validan y viajan con el pedido desde su creación, antes de cualquier pago.

const CUIT = "20-11111111-2"
const customer = {
  nombre: "María Núñez",
  email: "maria@example.com",
  telefono: "3814123456",
  dni: "30.111.222",
  direccion: "Av. Gales 123",
  cpDestino: "4000",
  localidad: "San Miguel de Tucumán",
  provincia: "TUCUMÁN",
}

test("consumidor final predeterminado (también sin la sección): nombre y DNI de los datos personales", () => {
  for (const billing of [undefined, null, { kind: "consumer_final" }]) {
    const normalized = normalizeCheckoutOrderCustomer({ ...customer, billing })
    assert.equal(getCheckoutOrderCustomerValidationError(normalized), "")
    assert.deepEqual(
      [normalized.billing_kind, normalized.billing_doc_type, normalized.billing_doc_number, normalized.billing_name, normalized.billing_vat_condition],
      ["consumer_final", 96, 30111222, "María Núñez", 5],
    )
  }
})

test("factura con CUIT: CUIT, razón social y condición frente al IVA; inválidos se rechazan antes de crear el pedido", () => {
  const ok = normalizeCheckoutOrderCustomer({
    ...customer,
    billing: { kind: "cuit", cuit: CUIT, name: "  Compañía Ñandú S.A. ", vatCondition: "1" },
  })
  assert.equal(getCheckoutOrderCustomerValidationError(ok), "")
  assert.deepEqual(
    [ok.billing_kind, ok.billing_doc_type, ok.billing_doc_number, ok.billing_name, ok.billing_vat_condition],
    ["cuit", 80, 20111111112, "Compañía Ñandú S.A.", 1],
  )

  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ kind: "cuit", cuit: "20-11111111-3", name: "X SA", vatCondition: 1 }, /CUIT\/CUIL/],
    [{ kind: "cuit", cuit: CUIT, name: "", vatCondition: 1 }, /razón social/],
    [{ kind: "cuit", cuit: CUIT, name: "X SA", vatCondition: null }, /condición frente al IVA/],
    [{ kind: "cuit", cuit: CUIT, name: "X SA", vatCondition: 9 }, /condición frente al IVA/],
    [{ kind: "factura_a" }, /Elegí cómo/],
  ]
  for (const [billing, message] of cases) {
    const normalized = normalizeCheckoutOrderCustomer({ ...customer, billing })
    assert.match(getCheckoutOrderCustomerValidationError(normalized), message, JSON.stringify(billing))
    assert.equal(normalized.billing_kind, null, "nada inválido llega al insert")
  }
})

test("la sección no cambia importes y las columnas fiscales viajan en el insert del pedido", () => {
  const withCuit = normalizeCheckoutOrderCustomer({
    ...customer,
    billing: { kind: "cuit", cuit: CUIT, name: "X SA", vatCondition: 6 },
  })
  const base = (normalized: typeof withCuit) => buildCheckoutOrderBase({
    userId: null,
    total: 15000,
    externalAmountDue: 15000,
    creditBalanceUsed: 0,
    paymentMethodId: "transferencia",
    storeBenefitDiscountAmount: 0,
    customer: normalized,
  })
  const cuitOrder = base(withCuit)
  const consumerOrder = base(normalizeCheckoutOrderCustomer(customer))
  assert.equal(cuitOrder.total, consumerOrder.total)
  assert.equal(cuitOrder.external_amount_due, consumerOrder.external_amount_due)
  assert.equal(cuitOrder.billing_kind, "cuit")
  assert.equal(cuitOrder.billing_doc_number, 20111111112)
  assert.equal(consumerOrder.billing_kind, "consumer_final")
})

test("normalizeCheckoutBilling no depende del importe: DNI y CUIT cumplen el tope de identificación", () => {
  assert.equal(normalizeCheckoutBilling(null, { name: "Ana", dni: "30111222" }).ok, true)
  assert.equal(normalizeCheckoutBilling(null, { name: "Ana", dni: null }).ok, false)
})
