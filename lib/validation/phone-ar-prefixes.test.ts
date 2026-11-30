import assert from "node:assert/strict"
import test from "node:test"

import {
  isValidArgentineNationalPhone,
  normalizeArgentineNationalPhone,
  validateArgentinePhone,
} from "./phone-ar.ts"

// Interpretación de prefijos (Res. SC 46/97, Plan Fundamental de Numeración
// Nacional, tabla 4.2): "0" larga distancia nacional, "00" acceso
// internacional, "15" abonado llamante paga. Número nacional = 10 dígitos.
// Todos los números son ficticios: sólo se prueba la estructura.

const normalize = normalizeArgentineNationalPhone
const digitsOf = (value: string) => value.replace(/\D/g, "")

function expectAccepted(input: string, expected: string) {
  const normalized = normalize(input)
  assert.equal(normalized, expected, `normalización de "${input}"`)
  assert.equal(validateArgentinePhone(input), "", `validación de "${input}"`)
  assert.equal(isValidArgentineNationalPhone(normalized), true, `válido: "${input}"`)
  assert.equal(normalize(normalized), normalized, `idempotente: "${input}"`)
  assert.equal(validateArgentinePhone(normalized), "", `revalidación de "${input}"`)
}

function expectRejected(input: string, preserved: string, message: RegExp) {
  const normalized = normalize(input)
  assert.equal(normalized, preserved, `se conserva el dato de "${input}"`)
  assert.match(validateArgentinePhone(input), message, `mensaje de "${input}"`)
  assert.equal(isValidArgentineNationalPhone(normalized), false, `inválido: "${input}"`)
  assert.equal(normalize(normalized), normalized, `idempotente: "${input}"`)
  assert.match(validateArgentinePhone(normalized), message, `el valor conservado sigue rechazado: "${input}"`)
}

const FOREIGN = /teléfono de Argentina/
const INCOMPLETE = /incompleto/
const AREA = /Revisá el código de área/
const UNRECOGNIZED = /No pudimos interpretar el formato del teléfono/
const TOO_LONG = /demasiados dígitos/

test("casos válidos obligatorios: los doce formatos llegan al número nacional esperado", () => {
  const cases: Array<[string, string]> = [
    ["0280 15 412 3456", "2804123456"],
    ["0341 15 412 3456", "3414123456"],
    ["011 15 4123 4567", "1141234567"],
    ["0351 15 412 3456", "3514123456"],
    ["+54 9 341 4123456", "3414123456"],
    ["+54 341 4123456", "3414123456"],
    ["0054 9 341 4123456", "3414123456"],
    ["0054 341 4123456", "3414123456"],
    ["341 4123456", "3414123456"],
    ["0341 4123456", "3414123456"],
    ["3411541234", "3411541234"],
    ["011 15 1541 2345", "1115412345"],
  ]
  for (const [input, expected] of cases) expectAccepted(input, expected)
})

test("reproducción exacta de la auditoría: 00 351 15 4123456 es un número de Portugal, nunca el 351 de Córdoba", () => {
  expectRejected("00 351 15 4123456", "00351154123456", FOREIGN)
  assert.notEqual(normalize("00 351 15 4123456"), "3514123456")
  // Mismos dígitos con separadores distintos: misma interpretación.
  expectRejected("0035115 4123456", "00351154123456", FOREIGN)
  expectRejected("(00) 351-15-412-3456", "00351154123456", FOREIGN)
  expectRejected("0 0 351 15 4123456", "00351154123456", FOREIGN)
})

test("prefijos internacionales extranjeros con + y con 00 nunca producen un teléfono argentino", () => {
  expectRejected("+1 305 555 1234", "+13055551234", FOREIGN)
  expectRejected("001 305 555 1234", "0013055551234", FOREIGN)
  expectRejected("+34 612 345 678", "+34612345678", FOREIGN)
  expectRejected("0034 612 345 678", "0034612345678", FOREIGN)
  // Códigos de país que coinciden con indicativos argentinos (Portugal 351,
  // Gambia 220, Senegal 221, Malí 223, Aruba 297, Groenlandia 299) o con el
  // 11 de AMBA: siguen siendo extranjeros.
  expectRejected("+351 15 4123456", "+351154123456", FOREIGN)
  expectRejected("+220 15 412 3456", "+220154123456", FOREIGN)
  expectRejected("00 221 4123456", "002214123456", FOREIGN)
  expectRejected("+223 4123456", "+2234123456", FOREIGN)
  expectRejected("00 297 15 4123456", "00297154123456", FOREIGN)
  expectRejected("+299 4123456", "+2994123456", FOREIGN)
  expectRejected("00 11 15 4123 4567", "0011154123 4567".replace(/\s/g, ""), FOREIGN)
  // Brasil (55), Chile (56), Uruguay (598): vecinos con 5 inicial.
  expectRejected("+55 11 91234 5678", "+5511912345678", FOREIGN)
  expectRejected("0056 9 1234 5678", "0056912345678", FOREIGN)
  expectRejected("+598 94 123 456", "+59894123456", FOREIGN)
})

test("recorrido combinatorio acotado: ningún código de país extranjero (1-999) con + o 00 se convierte en argentino", () => {
  const subscribers = ["15 4123456", "4123456", "9 341 4123456", "341 15 412 3456", "11 4123 4567", "15 15 412 345"]
  const prefixes: Array<[string, string]> = [["+", "+"], ["+ ", "+"], ["00", "00"], ["00 ", "00"], ["(00) ", "00"]]
  let checked = 0
  for (let code = 1; code <= 999; code += 1) {
    const country = String(code)
    if (country === "5" || country.startsWith("54")) continue
    for (const subscriber of subscribers) {
      for (const [prefix, kept] of prefixes) {
        const input = `${prefix}${country} ${subscriber}`
        const normalized = normalize(input)
        assert.equal(isValidArgentineNationalPhone(normalized), false, input)
        assert.notEqual(validateArgentinePhone(input), "", input)
        assert.ok(normalized.startsWith(kept + country), `conserva el prefijo internacional: "${input}" -> "${normalized}"`)
        assert.equal(normalized, kept + digitsOf(`${country}${subscriber}`), `no se quitan dígitos: "${input}"`)
        assert.equal(normalize(normalized), normalized, `idempotente: "${input}"`)
        checked += 1
      }
    }
  }
  assert.ok(checked > 29_000)
})

test("entradas que comienzan con 000 o con un código de país imposible no se reinterpretan", () => {
  expectRejected("000 341 4123456", "0003414123456", UNRECOGNIZED)
  expectRejected("0000 54 341 4123456", "0000543414123456", UNRECOGNIZED)
  expectRejected("+0 341 4123456", "+03414123456", UNRECOGNIZED)
  expectRejected("+00 54 341 4123456", "+00543414123456", UNRECOGNIZED)
})

test("prefijos internacionales incompletos y +54 / 0054 sin número: incompleto, nunca un número aceptado", () => {
  expectRejected("+", "+", INCOMPLETE)
  expectRejected("00", "00", INCOMPLETE)
  expectRejected("+5", "+5", INCOMPLETE)
  expectRejected("005", "005", INCOMPLETE)
  expectRejected("+54", "+54", INCOMPLETE)
  expectRejected("0054", "0054", INCOMPLETE)
  expectRejected("+54 9", "+549", INCOMPLETE)
  expectRejected("0054 9", "00549", INCOMPLETE)
  expectRejected("+54 9 341", "+549341", INCOMPLETE)
  expectRejected("+54 341 412 345", "+54341412345", INCOMPLETE)
  expectRejected("0054 9 341 412 345", "00549341412345", INCOMPLETE)
  expectRejected("0", "0", INCOMPLETE)
})

test("indicativos inexistentes con supuesto 15: no se quita el 15 ni se acepta el número", () => {
  // 200, 399, 2233 y 999 no están asignados (estructura posible, pero no
  // existen en el catálogo de ENACOM): antes se quitaba el 15 igual.
  expectRejected("0200 15 412 3456", "200154123456", AREA)
  expectRejected("0399 15 412 3456", "399154123456", AREA)
  expectRejected("02233 15 41 2345", "223315412345", AREA)
  // Ningún indicativo empieza con 9 (rango en reserva): se conserva el 0.
  expectRejected("0999 15 412 3456", "0999154123456", AREA)
  expectRejected("+54 9 200 15 412 3456", "+549200154123456", AREA)
  // Internacional argentino con 10 dígitos pero sin un indicativo asignado.
  expectRejected("+54 9 999 412 3456", "+5499994123456", AREA)
  expectRejected("+54 200 412 3456", "+542004123456", AREA)
})

test("múltiples 15: se quita sólo el 15 de celular (una vez, en su posición), nunca el del abonado", () => {
  expectAccepted("0341 15 154 1234", "3411541234")
  expectAccepted("011 15 1515 4123", "1115154123")
  expectAccepted("+54 9 11 15 1541 2345", "1115412345")
  // Con un dígito de más no hay lectura inequívoca: se conserva y se informa.
  expectRejected("0341 15 15 15 1234", "3411515151234", TOO_LONG)
  expectRejected("011 15 15 1541 2345", "11151515412345", TOO_LONG)
})

test("15, 9 y 54 significativos dentro del número nacional se conservan", () => {
  expectAccepted("341 1541234", "3411541234")
  expectAccepted("11 1515 4123", "1115154123")
  expectAccepted("3794 123456", "3794123456")
  expectAccepted("0299 4123456", "2994123456")
  expectAccepted("2954 412345", "2954412345")
  expectAccepted("93411234", "93411234")
  expectAccepted("5412345678", "5412345678")
  // El 9 de celular internacional se quita una sola vez: un segundo 9 es parte
  // de lo escrito y deja el número inválido.
  expectRejected("+54 9 9 341 4123456", "+54993414123456", TOO_LONG)
  // Un segundo 54 tampoco se elimina de forma repetitiva.
  expectRejected("+54 54 341 412 3456", "+54543414123456", TOO_LONG)
  expectRejected("+54+54 341 1234567", "+54+543411234567", UNRECOGNIZED)
  expectRejected("5454 3411234567", "54543411234567", TOO_LONG)
})

test("combinaciones contradictorias de prefijos nacionales e internacionales se rechazan conservando el dato", () => {
  expectRejected("0 +54 341 4123456", "0+543414123456", UNRECOGNIZED)
  expectRejected("341 +54 4123456", "341+544123456", UNRECOGNIZED)
  expectRejected("++54 341 4123456", "++543414123456", UNRECOGNIZED)
  expectRejected("054 9 341 4123456", "05493414123456", UNRECOGNIZED)
  expectRejected("0 54 341 412 3456", "0543414123456", UNRECOGNIZED)
  // "00" + "34..." es España, no un 0 nacional duplicado.
  expectRejected("003411234567", "003411234567", FOREIGN)
  expectRejected("00 0341 4123456", "0003414123456", UNRECOGNIZED)
})

test("reproducción exacta de la auditoría: 0 nacional seguido de 54 se rechaza aunque el resto sea corto", () => {
  expectRejected("0543414123", "0543414123", UNRECOGNIZED)
  expectRejected("05412345678", "05412345678", UNRECOGNIZED)
  expectRejected("0 54 34141234", "05434141234", UNRECOGNIZED)
})

// Tras el "0" de larga distancia nacional sigue un número nacional, cuyo primer
// dígito nunca es 4, 5, 7 ni 9 (Res. SC 46/97, tabla 5.2: rangos en reserva).
// "0" + "54" mezcla el prefijo nacional con el código de país; ninguna
// longitud vuelve aceptable esa combinación ni la de otro rango reservado.
test("0 nacional + 54 o un primer dígito reservado: rechazado y conservado para todas las longitudes", () => {
  const heads: Array<[string, RegExp]> = [
    ["54", UNRECOGNIZED],
    ["549", UNRECOGNIZED],
    ["5490", UNRECOGNIZED],
    ["540", UNRECOGNIZED],
    ["9", AREA],
    ["93", AREA],
    ["4", AREA],
    ["5", AREA],
    ["55", AREA],
    ["7", AREA],
  ]
  const fill = "3414123456789012"
  const separators = ["", " ", "-", " ("]
  let checked = 0
  for (const [head, message] of heads) {
    for (let length = 0; length <= fill.length; length += 1) {
      const tail = fill.slice(0, length)
      for (const sep of separators) {
        const input = `0${sep}${head}${sep}${tail}`
        const preserved = `0${head}${tail}`
        expectRejected(input, preserved, message)
        // Normalizaciones sucesivas (cada tecla del campo) nunca lo vuelven válido.
        let value = input
        for (let pass = 0; pass < 3; pass += 1) value = normalize(value)
        assert.equal(value, preserved, input)
        assert.equal(isValidArgentineNationalPhone(value), false, input)
        checked += 1
      }
    }
  }
  assert.equal(checked, heads.length * (fill.length + 1) * separators.length)
})

test("los mismos números con prefijos coherentes siguen aceptándose (0054, +54, 54 pegado, 0 + indicativo)", () => {
  expectAccepted("0054 341 4123456", "3414123456")
  expectAccepted("+54 341 4123456", "3414123456")
  expectAccepted("+54 9 341 4123456", "3414123456")
  expectAccepted("54 9 341 4123456", "3414123456")
  expectAccepted("+54 9 0341 15 4123456", "3414123456")
  expectAccepted("0341 4123456", "3414123456")
  expectAccepted("0280 15 412 3456", "2804123456")
  expectAccepted("0341 15 412 3456", "3414123456")
  expectAccepted("011 15 4123 4567", "1141234567")
  expectAccepted("0351 15 412 3456", "3514123456")
  expectAccepted("0800 412 3456", "8004123456")
  expectAccepted("0610 412 3456", "6104123456")
  // Política histórica sin prefijo (teléfonos ya guardados): sin cambios.
  expectAccepted("5412345678", "5412345678")
  expectAccepted("93411234", "93411234")
})

test("incompletos y excesivamente largos: sin truncar ni inventar dígitos", () => {
  expectRejected("0341 412", "341412", INCOMPLETE)
  expectRejected("341 412", "341412", INCOMPLETE)
  expectRejected("0341 15 412 34567", "3411541234567", TOO_LONG)
  expectRejected("4123 4567 8901", "412345678901", TOO_LONG)
  expectRejected("1".repeat(25), "1".repeat(25), TOO_LONG)
  expectRejected("+54 9 341 412 34567", "+549341412345 67".replace(/\s/g, ""), TOO_LONG)
})

test("letras y símbolos no admitidos: nunca agregan dígitos ni cambian la interpretación del prefijo", () => {
  expectAccepted("Tel.: 0341-15-412-3456", "3414123456")
  expectAccepted("341-abc-4123456", "3414123456")
  expectAccepted("[0341] 15_412_3456", "3414123456")
  expectRejected("Portugal: 00 351 15 4123456", "00351154123456", FOREIGN)
  expectRejected("tel +1 (305) 555-1234", "+13055551234", FOREIGN)
  expectRejected("abc", "", /Ingresá tu número de teléfono/)
  expectRejected("#*", "", /Ingresá tu número de teléfono/)
})

test("separadores y formatos copiados desde contactos: fijos y móviles con indicativos de 2, 3 y 4 dígitos", () => {
  const numbers: Array<{ area: string; subscriber: string }> = [
    { area: "11", subscriber: "41234567" },
    { area: "341", subscriber: "4123456" },
    { area: "280", subscriber: "4123456" },
    { area: "220", subscriber: "4123456" },
    { area: "2202", subscriber: "412345" },
    { area: "2954", subscriber: "412345" },
    { area: "3878", subscriber: "412345" },
  ]
  const separators = ["", " ", "-", ".", " - "]
  for (const { area, subscriber } of numbers) {
    const expected = area + subscriber
    const head = subscriber.slice(0, subscriber.length - 4)
    const tail = subscriber.slice(-4)
    for (const sep of separators) {
      const local = `${head}${sep}${tail}`
      expectAccepted(`${area}${sep}${local}`, expected)
      expectAccepted(`0${area}${sep}${local}`, expected)
      expectAccepted(`(0${area})${sep}15${sep}${local}`, expected)
      expectAccepted(`0${area}${sep}15${sep}${local}`, expected)
      expectAccepted(`+54${sep}9${sep}${area}${sep}${local}`, expected)
      expectAccepted(`+54${sep}${area}${sep}${local}`, expected)
      expectAccepted(`0054${sep}9${sep}${area}${sep}${local}`, expected)
      expectAccepted(`+54 (${area}) ${local}`, expected)
      expectAccepted(`+54 9 ${area} 15 ${local}`, expected)
    }
    // Enlaces de mensajería y agenda sin "+": código de país + 9 + número completo.
    expectAccepted(`549${expected}`, expected)
    expectAccepted(`54${expected}`, expected)
  }
})

// Generador congruencial determinista (sin dependencias): misma semilla, mismos casos.
function createRandom(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x1_0000_0000
  }
}

function pick<T>(random: () => number, items: readonly T[]): T {
  return items[Math.floor(random() * items.length)]
}

function isSubsequence(needle: string, haystack: string) {
  let index = 0
  for (const char of haystack) if (char === needle[index]) index += 1
  return index === needle.length
}

function assertInvariants(input: string) {
  const normalized = normalize(input)
  const message = validateArgentinePhone(input)
  const inputDigits = digitsOf(input)
  const compact = input.replace(/[^\d+]/g, "")

  assert.equal(normalize(normalized), normalized, `idempotente: ${JSON.stringify(input)}`)
  assert.equal(validateArgentinePhone(normalized), message, `misma validación sobre el valor conservado: ${JSON.stringify(input)}`)
  assert.ok(isSubsequence(digitsOf(normalized), inputDigits), `no inventa dígitos: ${JSON.stringify(input)} -> ${normalized}`)
  assert.equal(isValidArgentineNationalPhone(normalized), message === "", `isValid coherente con el mensaje: ${JSON.stringify(input)}`)

  const explicitForeign =
    (/^\+\d/.test(compact) && !compact.startsWith("+54") && compact !== "+5") ||
    (/^00[1-9]/.test(compact) && !compact.startsWith("0054") && compact !== "005")
  if (explicitForeign) {
    assert.notEqual(message, "", `extranjero rechazado: ${JSON.stringify(input)}`)
    assert.equal(normalized, compact, `extranjero conservado tal cual: ${JSON.stringify(input)}`)
  }

  if (/^0[4579]/.test(compact)) {
    assert.notEqual(message, "", `0 nacional + dígito reservado rechazado: ${JSON.stringify(input)}`)
    assert.equal(normalized, compact, `0 nacional + dígito reservado conservado: ${JSON.stringify(input)}`)
  }

  if (message === "") {
    assert.match(normalized, /^[1-9]\d{7,10}$/)
    // Ningún prefijo quitado deja un número nacional con primer dígito
    // reservado: eso sólo se acepta si ya estaba escrito así, sin prefijo.
    if (/^[4579]/.test(normalized)) {
      assert.equal(inputDigits, normalized, `prefijo quitado hacia un rango reservado: ${JSON.stringify(input)}`)
    }
    // Sólo se quitan prefijos: los últimos 6 dígitos (abonado) nunca cambian.
    assert.equal(normalized.slice(-6), inputDigits.slice(-6), `abonado intacto: ${JSON.stringify(input)}`)
    assert.ok(inputDigits.length - normalized.length <= 8, `sólo prefijos: ${JSON.stringify(input)}`)
  } else if (normalized !== "") {
    // Rechazado: se conservan todos los dígitos (a lo sumo el 0 nacional).
    const kept = digitsOf(normalized)
    assert.ok(kept === inputDigits || `0${kept}` === inputDigits, `dato conservado: ${JSON.stringify(input)} -> ${normalized}`)
  }
}

test("invariantes generativas deterministas: idempotencia, sin dígitos inventados, extranjeros rechazados, abonado intacto", () => {
  const random = createRandom(20261129)
  const alphabet = "0123456789012345 +-().".split("")
  for (let index = 0; index < 20_000; index += 1) {
    const length = Math.floor(random() * 22)
    let input = ""
    for (let char = 0; char < length; char += 1) input += pick(random, alphabet)
    assertInvariants(input)
  }

  const prefixes = ["", "0", "00", "+", "+54", "+549", "0054", "00549", "54", "549", "+54 0", "000", "+1", "00351", "0 54", "+54+54", "0549", "09", "04", "07", "05"]
  const areas = ["11", "220", "2202", "341", "351", "2954", "3878", "200", "399", "999", "5", "9"]
  const mobile = ["", "15", "15 15", "1"]
  const subscribers = ["4123456", "412345", "41234567", "1541234", "412", "4123456789", "9123456", "5412345"]
  const separators = ["", " ", "-", "(", ")"]
  for (let index = 0; index < 20_000; index += 1) {
    const sep = () => pick(random, separators)
    const input = [pick(random, prefixes), pick(random, areas), pick(random, mobile), pick(random, subscribers)].join(sep())
    assertInvariants(input)
  }
})
