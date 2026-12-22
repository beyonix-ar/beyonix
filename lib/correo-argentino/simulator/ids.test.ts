import assert from "node:assert/strict"
import test from "node:test"

import { newIdempotencyKey, SecureRandomUnavailableError, secureRandomUuid, secureShortId } from "./ids.ts"
import { parseIdempotencyKey } from "./request.ts"
import { isUuid } from "./strict-values.ts"

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const CODE = /^[A-Za-z0-9_.-]{1,40}$/

/** Contexto HTTP no seguro: hay getRandomValues pero no randomUUID. */
const insecureContext = () => ({ getRandomValues: <T extends ArrayBufferView | null>(array: T) => globalThis.crypto.getRandomValues(array) })

test("con randomUUID (contexto seguro) se usa la API nativa", () => {
  let calls = 0
  const source = { randomUUID: () => { calls += 1; return "6F9619FF-8B86-4D01-B42D-00CF4FC964FF" as `${string}-${string}-${string}-${string}-${string}` } }
  assert.equal(secureRandomUuid(source), "6f9619ff-8b86-4d01-b42d-00cf4fc964ff")
  assert.equal(calls, 1)
  assert.match(secureRandomUuid(), UUID_V4)
})

test("sin randomUUID (HTTP local) se arma un UUID v4 estándar con getRandomValues", () => {
  const source = insecureContext()
  for (let index = 0; index < 200; index += 1) {
    const value = secureRandomUuid(source)
    assert.match(value, UUID_V4)
    assert.ok(isUuid(value), "lo acepta el validador estricto del servidor")
  }
  // Bits de versión y variante fijados aunque la fuente devuelva todo en 0xff o 0x00.
  assert.equal(secureRandomUuid({ getRandomValues: <T extends ArrayBufferView | null>(array: T) => { if (array instanceof Uint8Array) array.fill(0xff); return array } }), "ffffffff-ffff-4fff-bfff-ffffffffffff")
  assert.equal(secureRandomUuid({ getRandomValues: <T extends ArrayBufferView | null>(array: T) => { if (array instanceof Uint8Array) array.fill(0); return array } }), "00000000-0000-4000-8000-000000000000")
})

test("sin ninguna fuente criptográfica: error controlado, nunca Math.random ni la hora", () => {
  const random = Math.random
  const now = Date.now
  Math.random = () => { throw new Error("no se debe usar Math.random") }
  Date.now = () => { throw new Error("no se debe usar la hora") }
  try {
    assert.throws(() => secureRandomUuid({}), SecureRandomUnavailableError)
    assert.throws(() => secureShortId("g", new Set(), {}), SecureRandomUnavailableError)
    assert.throws(() => newIdempotencyKey("sim", {}), SecureRandomUnavailableError)
    assert.match(secureRandomUuid(insecureContext()), UUID_V4)
  } finally {
    Math.random = random
    Date.now = now
  }
})

test("creación repetida: formato válido y sin colisiones", () => {
  const source = insecureContext()
  const uuids = new Set<string>()
  const short = new Set<string>()
  for (let index = 0; index < 20_000; index += 1) {
    uuids.add(secureRandomUuid(source))
    short.add(secureShortId("r", short, source))
  }
  assert.equal(uuids.size, 20_000)
  assert.equal(short.size, 20_000)
  for (const id of [...short].slice(0, 500)) assert.match(id, /^r-[0-9a-f]{12}$/)
})

test("ids cortos: patrón de códigos del documento y nunca repiten uno existente", () => {
  for (const prefix of ["g", "r", "caja"]) assert.match(secureShortId(prefix), CODE)
  // Fuente que repite: el primer valor ya está tomado, se reintenta.
  const sequence = [0x11, 0x11, 0x22]
  let call = 0
  const repeating = { getRandomValues: <T extends ArrayBufferView | null>(array: T) => { if (array instanceof Uint8Array) array.fill(sequence[Math.min(call++, sequence.length - 1)]); return array } }
  const taken = new Set(["g-111111111111"])
  assert.equal(secureShortId("g", taken, repeating), "g-222222222222")
  // Fuente constante: no puede generar uno nuevo → error controlado en vez de duplicar.
  const constant = { getRandomValues: <T extends ArrayBufferView | null>(array: T) => { if (array instanceof Uint8Array) array.fill(0x33); return array } }
  assert.throws(() => secureShortId("g", new Set(["g-333333333333"]), constant), SecureRandomUnavailableError)
})

test("claves de idempotencia: aceptadas por el servidor con y sin randomUUID", () => {
  for (const source of [globalThis.crypto, insecureContext()]) {
    const value = newIdempotencyKey("sim", source)
    assert.equal(parseIdempotencyKey(value), value)
    assert.equal(parseIdempotencyKey(`${value}-r`), `${value}-r`, "la clave de repetición confirmada también es válida")
  }
})
