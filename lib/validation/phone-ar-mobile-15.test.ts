import assert from "node:assert/strict"
import test from "node:test"

import {
  isValidArgentineNationalPhone,
  normalizeArgentineNationalPhone,
  validateArgentinePhone,
} from "./phone-ar.ts"

// Plan Fundamental de Numeración Nacional (notificado a la UIT): el número
// nacional tiene siempre 10 dígitos (indicativo de 2 a 4 + abonado) y el
// celular se marca "0 + indicativo + 15 + abonado". Datos ficticios.

function expectNormalized(input: string, expected: string) {
  const normalized = normalizeArgentineNationalPhone(input)
  assert.equal(normalized, expected, input)
  assert.equal(validateArgentinePhone(input), "", input)
  assert.equal(isValidArgentineNationalPhone(normalized), true, input)
  assert.equal(normalizeArgentineNationalPhone(normalized), normalized, `idempotente: ${input}`)
}

test("los cuatro formatos que la auditoría encontró rechazados (0 + área + 15 + abonado)", () => {
  expectNormalized("0280 15 412 3456", "2804123456")
  expectNormalized("0341 15 412 3456", "3414123456")
  expectNormalized("011 15 4123 4567", "1141234567")
  expectNormalized("0351 15 412 3456", "3514123456")
})

test("formatos internacionales y nacionales equivalentes llegan al mismo número", () => {
  expectNormalized("+54 9 341 4123456", "3414123456")
  expectNormalized("+54 341 4123456", "3414123456")
  expectNormalized("341 4123456", "3414123456")
  expectNormalized("0341 4123456", "3414123456")
  expectNormalized("+54 9 341 15 412 3456", "3414123456")
  expectNormalized("00 54 9 11 4123 4567", "1141234567")
})

test("indicativos de 2, 3 y 4 dígitos, fijos y móviles, con separadores y pegado de agenda", () => {
  expectNormalized("(011) 15-4123-4567", "1141234567")
  expectNormalized("011 4123-4567", "1141234567")
  expectNormalized("(0223) 15 412-3456", "2234123456")
  expectNormalized("0223 412-3456", "2234123456")
  expectNormalized("02954 15 41-2345", "2954412345")
  expectNormalized("(02954) 41-2345", "2954412345")
  expectNormalized("03725 15 41 2345", "3725412345")
  // 3722 no figura en el catálogo oficial de ENACOM (Resistencia es 362): el
  // 15 no se quita y se pide revisar el indicativo.
  assert.equal(normalizeArgentineNationalPhone("03722 15 41 2345"), "372215412345")
  assert.match(validateArgentinePhone("03722 15 41 2345"), /Revisá el código de área/)
  expectNormalized("0362 15 412 3456", "3624123456")
  expectNormalized("+54 9 2954 41-2345", "2954412345")
  expectNormalized("Tel.: 0341-15-412-3456", "3414123456")
})

test("un 15 que forma parte del número se conserva", () => {
  // 10 dígitos: ya es un número nacional completo, nada que quitar.
  expectNormalized("341 1541234", "3411541234")
  expectNormalized("11 1515 4123", "1115154123")
  // El 15 de celular se quita una sola vez; el del abonado queda.
  expectNormalized("011 15 1541 2345", "1115412345")
  expectNormalized("0341 15 154 1234", "3411541234")
})

test("9 y 54 significativos dentro de un número nacional no se tocan", () => {
  expectNormalized("3794 123456", "3794123456")
  expectNormalized("0299 4123456", "2994123456")
  expectNormalized("2954 412345", "2954412345")
  // "54" o "9" al inicio sólo son prefijos cuando el total excede un número nacional.
  assert.equal(normalizeArgentineNationalPhone("5412345678"), "5412345678")
  assert.equal(normalizeArgentineNationalPhone("9412345678"), "9412345678")
})

test("sin truncamientos ni dígitos inventados: incompletos y largos se informan y se conservan", () => {
  assert.equal(normalizeArgentineNationalPhone("0341 412"), "341412")
  assert.match(validateArgentinePhone("0341 412"), /incompleto/)
  assert.equal(normalizeArgentineNationalPhone("0341 15 412 34567"), "3411541234567")
  assert.match(validateArgentinePhone("0341 15 412 34567"), /demasiados dígitos/)
  assert.equal(normalizeArgentineNationalPhone("1".repeat(20)), "1".repeat(20))
})

test("ambiguo: un celular con 15 al que le falta un dígito no se acepta como otro número", () => {
  assert.equal(normalizeArgentineNationalPhone("0341 15 412 345"), "34115412345")
  assert.match(validateArgentinePhone("0341 15 412 345"), /falta un dígito/)
  // 12 dígitos sin un 15 en posición de prefijo: no se adivina.
  assert.equal(normalizeArgentineNationalPhone("4123 4567 8901"), "412345678901")
  assert.match(validateArgentinePhone("4123 4567 8901"), /demasiados dígitos/)
})

test("números extranjeros con + no se toman como argentinos", () => {
  assert.equal(normalizeArgentineNationalPhone("+1 305 555 1234"), "+13055551234")
  assert.match(validateArgentinePhone("+1 305 555 1234"), /número de teléfono de Argentina/)
  assert.equal(isValidArgentineNationalPhone("+13055551234"), false)
  assert.equal(normalizeArgentineNationalPhone("+13055551234"), "+13055551234", "idempotente")
  assert.equal(normalizeArgentineNationalPhone("+34 612 345 678"), "+34612345678")
  // Mientras se escribe "+54", el "+5" todavía no se marca como extranjero,
  // pero conserva su "+": perderlo convertiría "+1 305…" tipeado de a una
  // tecla en un número nacional.
  assert.equal(normalizeArgentineNationalPhone("+5"), "+5")
  assert.match(validateArgentinePhone("+5"), /incompleto/)
})

test("caracteres inesperados: se ignoran los separadores, nunca se agregan dígitos", () => {
  expectNormalized("0341-15-412.3456", "3414123456")
  expectNormalized(" 0341 / 15 412 3456 ", "3414123456")
  assert.equal(normalizeArgentineNationalPhone("abc"), "")
  assert.match(validateArgentinePhone("abc"), /Ingresá tu número de teléfono/)
})

test("idempotencia sobre una muestra amplia", () => {
  for (const input of ["0280 15 412 3456", "+54 9 11 4123 4567", "341 1541234", "0341 15 412 345", "+1 305 555 1234", "4123 4567 8901", "0011 15 4123 4567", ""]) {
    const once = normalizeArgentineNationalPhone(input)
    assert.equal(normalizeArgentineNationalPhone(once), once, input)
  }
})
