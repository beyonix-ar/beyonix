import assert from "node:assert/strict"
import test from "node:test"

import { parseObservationFilters, parseObservationsCursor } from "./history.ts"
import { parseObservationRequest, parseQuoteRequest, parseUuid } from "./request.ts"
import { isCalendarDate, isIsoTimestamp, isUuid } from "./strict-values.ts"
import { parseDate, TariffValidationError } from "./validation.ts"

const ID = "6f9619ff-8b86-4d01-b42d-00cf4fc964ff"
const params = (entries: Record<string, string>) => new URLSearchParams(entries)

test("UUID estricto: rechaza guiones solos, truncados, sin guiones, llaves y versión/variante inválidas", () => {
  assert.ok(isUuid(ID))
  assert.ok(isUuid(ID.toUpperCase()))
  for (const value of ["------------------------------------", ID.slice(0, 35), ID.replace(/-/g, ""), `{${ID}}`, ` ${ID}`, "00000000-0000-0000-0000-000000000000",
    "6f9619ff-8b86-0d01-b42d-00cf4fc964ff", "6f9619ff-8b86-4d01-742d-00cf4fc964ff", "g f9619ff-8b86-4d01-b42d-00cf4fc964f", "", 123, null]) {
    assert.equal(isUuid(value), false, String(value))
  }
  assert.equal(parseUuid(ID.toUpperCase(), "id"), ID)
  assert.throws(() => parseUuid("------------------------------------", "id"), TariffValidationError)
})

test("fechas de calendario reales: meses y días inexistentes, bisiestos y formatos", () => {
  for (const value of ["2024-02-29", "2000-02-29", "2026-12-31", "2026-01-01", "0001-01-01"]) assert.ok(isCalendarDate(value), value)
  for (const value of ["2026-99-99", "2026-02-29", "1900-02-29", "2026-04-31", "2026-13-01", "2026-00-10", "2026-01-00", "0000-01-01", "2026-1-01", "2026-12-21T00:00:00Z", " 2026-12-21", ""]) {
    assert.equal(isCalendarDate(value), false, value)
  }
  assert.throws(() => parseDate("2026-02-30", "f"), TariffValidationError)
  assert.equal(parseDate("2024-02-29", "f"), "2024-02-29")
})

test("timestamps ISO con zona: como los devuelve PostgreSQL; sin zona o imposibles se rechazan", () => {
  for (const value of ["2026-12-21T12:34:56.123456+00:00", "2026-12-21T12:34:56Z", "2026-12-21 12:34:56-03", "2024-02-29T23:59:59.1+05:30"]) assert.ok(isIsoTimestamp(value), value)
  for (const value of ["2026-12-21T12:34:56", "2026-12-21T24:00:00Z", "2026-12-21T12:60:00Z", "2026-02-30T10:00:00Z", "2026-12-21T12:34:56+16:00", "2026-12-21T12:34:56.1234567Z", "ayer", ""]) {
    assert.equal(isIsoTimestamp(value), false, value)
  }
})

test("filtros del historial: inválidos → error de validación (400), ausentes o vacíos → sin filtro", () => {
  const empty = parseObservationFilters(params({ from: "", to: " ", tariffVersionId: "" }))
  assert.equal(empty.from, null)
  assert.equal(empty.tariffVersionId, null)
  const valid = parseObservationFilters(params({ from: "2024-02-29", to: "2026-12-21", tariffVersionId: ID.toUpperCase(), minWeightG: "0", maxWeightG: "5000", locality: "Ñuñoa", service: "paqar_expreso" }))
  assert.deepEqual([valid.from, valid.to, valid.tariffVersionId, valid.minWeightG, valid.maxWeightG, valid.locality, valid.service], ["2024-02-29", "2026-12-21", ID, 0, 5000, "Ñuñoa", "paqar_expreso"])
  // Rango abierto: válido.
  assert.equal(parseObservationFilters(params({ from: "2026-01-01" })).to, null)

  const invalid: Array<Record<string, string>> = [
    { from: "2026-99-99" }, { to: "2026-02-30" }, { from: "2026-12-21", to: "2026-12-01" },
    { tariffVersionId: "------------------------------------" }, { tariffVersionId: ID.slice(0, 30) },
    { minWeightG: "abc" }, { minWeightG: "-1" }, { minWeightG: "1.5" }, { minWeightG: "99999999999" }, { minWeightG: "10", maxWeightG: "5" },
    { minVolumeCm3: "9", maxVolumeCm3: "1" }, { postalCode: "12345" }, { provinceCode: "I" }, { service: "otro" }, { deliveryMode: "drone" },
    { zoneCode: "zona con espacios" }, { locality: "x".repeat(121) },
  ]
  for (const entry of invalid) assert.throws(() => parseObservationFilters(params(entry)), TariffValidationError, JSON.stringify(entry))
})

test("cursor: ausente = primera página; incompleto, inválido o con componentes incompatibles → error", () => {
  assert.equal(parseObservationsCursor(params({})), null)
  const valid = { cursorOn: "2026-12-20", cursorAt: "2026-12-21T12:34:56.123456+00:00", cursorId: ID.toUpperCase() }
  assert.deepEqual(parseObservationsCursor(params(valid)), { observedOn: "2026-12-20", createdAt: valid.cursorAt, id: ID })
  const invalid: Array<Record<string, string>> = [
    { cursorOn: "2026-12-20" },
    { cursorOn: "2026-12-20", cursorAt: valid.cursorAt },
    { ...valid, cursorOn: "2026-99-99" },
    { ...valid, cursorAt: "2026-13-01T00:00:00Z" },
    { ...valid, cursorAt: "2026-12-21T12:34:56" },
    { ...valid, cursorId: "------------------------------------" },
    { ...valid, cursorId: ID.slice(0, 35) },
    // Registrada dos días antes de la fecha observada: imposible.
    { ...valid, cursorOn: "2026-12-25", cursorAt: "2026-12-21T12:00:00Z" },
  ]
  for (const entry of invalid) assert.throws(() => parseObservationsCursor(params(entry)), TariffValidationError, JSON.stringify(entry))
})

const quote = (overrides: Record<string, unknown>) => ({
  tariffId: ID,
  destination: { provinceCode: "C", postalCode: "1193", locality: null },
  service: "paqar_clasico",
  deliveryMode: "home",
  simulationMode: "automatic",
  overrides: null,
  items: [{ productId: 1, variantId: null, quantity: 1, unitCostCents: null }],
  policy: null,
  ...overrides,
})
const measured = { lengthCm: 30, widthCm: 30, heightCm: 16, weightG: 1800, declaredValueCents: 5_900_000, parcels: 1 }

test("coherencia modalidad/datos validada en el servidor (H-01)", () => {
  assert.equal(parseQuoteRequest(quote({})).simulationMode, "automatic")
  // Automática con correcciones residuales del paquete medido: rechazada.
  assert.throws(() => parseQuoteRequest(quote({ overrides: measured })), /automática no admite correcciones/)
  assert.throws(() => parseQuoteRequest(quote({ overrides: {} })), /automática no admite correcciones/)
  // Automática sin productos: rechazada.
  assert.throws(() => parseQuoteRequest(quote({ items: [] })), /al menos un producto/)
  // Paquete físico medido: medidas y peso completos.
  assert.equal(parseQuoteRequest(quote({ simulationMode: "manual", items: [], overrides: measured })).overrides?.weightG, 1800)
  assert.throws(() => parseQuoteRequest(quote({ simulationMode: "manual", items: [], overrides: { ...measured, heightCm: null } })), /largo, ancho, alto y peso/)
  assert.throws(() => parseQuoteRequest(quote({ simulationMode: "manual", items: [], overrides: { ...measured, weightG: null } })), /largo, ancho, alto y peso/)
  // Manual con productos: correcciones opcionales.
  assert.equal(parseQuoteRequest(quote({ simulationMode: "manual", overrides: { lengthCm: null, widthCm: null, heightCm: null, weightG: null, declaredValueCents: null, parcels: 1 } })).simulationMode, "manual")
})

test("observación: confirmRepeat es booleano opcional", () => {
  const base = { observedAmountCents: 1_178_500, observedOn: "2026-12-21", source: "Cotizador MiCorreo" }
  assert.equal(parseObservationRequest(base, "2026-12-21").confirmRepeat, false)
  assert.equal(parseObservationRequest({ ...base, confirmRepeat: true }, "2026-12-21").confirmRepeat, true)
  assert.throws(() => parseObservationRequest({ ...base, confirmRepeat: "sí" }, "2026-12-21"), TariffValidationError)
  assert.throws(() => parseObservationRequest({ ...base, observedOn: "2026-02-30" }, "2026-12-21"), TariffValidationError)
})
