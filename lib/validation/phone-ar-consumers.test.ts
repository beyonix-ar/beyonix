import assert from "node:assert/strict"
import test from "node:test"

import { normalizeBlockIdentifier } from "../clients/client-blocking.ts"
import { toCourierPhone } from "../shipping/local-delivery-outcome.ts"
import { validatePhone } from "./account-fields.ts"
import {
  isValidArgentineNationalPhone,
  normalizeArgentineNationalPhone,
} from "./phone-ar.ts"

// Consumidores del teléfono normalizado. Registro y PATCH de perfil validan
// con validatePhone (app/api/auth/profile/route.ts lo repite server-side) y
// guardan normalizeArgentineNationalPhone(...); checkout usa
// isValidArgentineNationalPhone(normalizeArgentineNationalPhone(...)) (ver
// phone-ar-integration-contract.test.ts). Datos ficticios.

const ACCEPTED: Array<[string, string]> = [
  ["0341 15 412 3456", "3414123456"],
  ["+54 9 341 4123456", "3414123456"],
  ["0054 9 341 4123456", "3414123456"],
  ["011 15 4123 4567", "1141234567"],
  ["02954 15 41 2345", "2954412345"],
  ["3411541234", "3411541234"],
  ["280 412-3456", "2804123456"],
]

const REJECTED = [
  "00 351 15 4123456",
  "+351 15 4123456",
  "001 305 555 1234",
  "+1 305 555 1234",
  "0035 1154 12",
  "0200 15 412 3456",
  "+54 9 999 412 3456",
  "+54",
  "0054",
  "000 341 4123456",
  "+54+54 341 1234567",
  "0341 15 412 345",
]

function checkoutAccepts(raw: string) {
  return isValidArgentineNationalPhone(normalizeArgentineNationalPhone(raw))
}

test("registro, perfil (cliente y servidor) y checkout coinciden: aceptan y guardan el mismo número nacional", () => {
  for (const [raw, canonical] of ACCEPTED) {
    assert.equal(validatePhone(raw), "", raw)
    assert.equal(validatePhone(normalizeArgentineNationalPhone(raw)), "", `valor del formulario: ${raw}`)
    assert.equal(checkoutAccepts(raw), true, raw)
    assert.equal(normalizeArgentineNationalPhone(raw), canonical, raw)
  }
})

test("registro, perfil y checkout rechazan los mismos teléfonos extranjeros, incompletos o ambiguos", () => {
  for (const raw of REJECTED) {
    assert.notEqual(validatePhone(raw), "", raw)
    assert.notEqual(validatePhone(normalizeArgentineNationalPhone(raw)), "", `valor del formulario: ${raw}`)
    assert.equal(checkoutAccepts(raw), false, raw)
  }
  // Antes un "00" extranjero corto pasaba el chequeo de 8 a 11 dígitos del checkout.
  assert.equal(normalizeArgentineNationalPhone("0035 1154 12"), "0035115412")
  assert.equal(checkoutAccepts("0035 1154 12"), false)
})

test("el canónico sigue siendo compatible con Andreani, bloqueo de clientes, enlaces tel: del cadete y la creación de pedidos", () => {
  for (const [raw, canonical] of ACCEPTED) {
    const value = normalizeArgentineNationalPhone(raw)
    // Andreani (normalizePhoneNumber) y checkout-order-creation: dígitos, 8 a 15.
    assert.match(value, /^\d{8,15}$/, raw)
    // Bloqueo de clientes: compara sólo dígitos.
    assert.equal(normalizeBlockIdentifier("phone", value), canonical)
    // Entregas locales: "Llamar" marca los dígitos nacionales tal cual.
    assert.deepEqual(toCourierPhone(value), { display: canonical, tel: canonical })
  }
})
