import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import test from "node:test"

import { ARGENTINE_AREA_CODES } from "./phone-ar-area-codes.ts"
import {
  isValidArgentineNationalPhone,
  normalizeArgentineNationalPhone,
  validateArgentinePhone,
} from "./phone-ar.ts"

const codes = [...ARGENTINE_AREA_CODES]

test("catálogo: transcripción íntegra de la planilla oficial de ENACOM (300 indicativos, huella fija)", () => {
  assert.equal(codes.length, 300)
  assert.equal(new Set(codes).size, 300)
  assert.deepEqual(
    [2, 3, 4].map((length) => codes.filter((code) => code.length === length).length),
    [1, 38, 261],
  )
  // Huella SHA-256 de los códigos ordenados y unidos por coma, calculada
  // desde la planilla oficial: detecta cualquier alta, baja o error de tipeo.
  const fingerprint = createHash("sha256").update([...codes].sort().join(",")).digest("hex")
  assert.equal(fingerprint, "62fd52bd22731d31f4f3cc1b545080582ddbbbbe5707c3afa490b7f9d339a4e6")
  for (const code of codes) assert.match(code, /^(11|[23]\d{2,3})$/, code)
})

test("catálogo: ningún par de indicativos admite dos lecturas del 15 sobre el mismo número", () => {
  for (const area of codes) {
    for (const other of codes) {
      if (area === other || !other.startsWith(area)) continue
      // "area" + "15" y "other" + "15" sólo podrían coincidir si other = area + "1"
      // y a la vez el dígito siguiente fuera 1 y 5: imposible.
      assert.notEqual(other, `${area}1`, `${area} / ${other}`)
    }
  }
})

test("los 300 indicativos oficiales, fijos y móviles, en todos los formatos argentinos legítimos", () => {
  for (const area of codes) {
    const subscriber = "4123456789".slice(0, 10 - area.length)
    const expected = area + subscriber
    const formats = [
      expected,
      `0${area} ${subscriber}`,
      `0${area} 15 ${subscriber}`,
      `(0${area}) 15-${subscriber}`,
      `+54 ${area} ${subscriber}`,
      `+54 9 ${area} ${subscriber}`,
      `+54 9 ${area} 15 ${subscriber}`,
      `0054 ${area} ${subscriber}`,
      `0054 9 ${area} ${subscriber}`,
      `549${expected}`,
    ]
    for (const input of formats) {
      const normalized = normalizeArgentineNationalPhone(input)
      assert.equal(normalized, expected, input)
      assert.equal(validateArgentinePhone(input), "", input)
      assert.equal(isValidArgentineNationalPhone(normalized), true, input)
      assert.equal(normalizeArgentineNationalPhone(normalized), normalized, input)
    }
    // El mismo número extranjero con código de país = indicativo argentino.
    for (const input of [`+${area} 15 ${subscriber}`, `00 ${area} 15 ${subscriber}`, `00${expected}`]) {
      assert.match(validateArgentinePhone(input), /teléfono de Argentina/, input)
      assert.equal(isValidArgentineNationalPhone(normalizeArgentineNationalPhone(input)), false, input)
    }
  }
})
