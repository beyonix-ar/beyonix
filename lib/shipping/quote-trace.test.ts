import assert from "node:assert/strict"
import test from "node:test"

import { AndreaniError } from "../andreani/client.ts"
import { quoteAllCarriers } from "./multicarrier/central-quote.ts"
import { startQuoteTrace, type QuoteTraceRecord } from "./quote-trace.ts"

const FIELDS = ["cancelled", "carrier", "classification", "correlationId", "durationMs", "httpStatus", "stage", "stagesMs", "timedOut"]

test("registra el primer paso que falló, el código HTTP y la clasificación, una sola vez", async () => {
  const records: QuoteTraceRecord[] = []
  const trace = startQuoteTrace("andreani", "id-1", (record) => { records.push(record) })
  const failure = new AndreaniError("SERVICE_UNAVAILABLE", "Ana Núñez, Córdoba 1500: token abc", { status: 503 })
  const tariff = Promise.reject(failure)
  trace.observe("settings", Promise.resolve())
  trace.observe("tariff", tariff)
  await assert.rejects(tariff, failure)
  trace.finish("unavailable", failure)
  trace.finish("quoted")
  assert.equal(records.length, 1)
  const [record] = records
  assert.deepEqual([record.correlationId, record.stage, record.httpStatus, record.classification, record.timedOut, record.cancelled], ["id-1", "tariff", 503, "unavailable", false, false])
  assert.deepEqual(Object.keys(record).sort(), FIELDS)
  assert.doesNotMatch(JSON.stringify(record), /Ana|Córdoba|token/)
})

test("cotización central: un registro por operador con el mismo identificador y sin datos del pedido", async (t) => {
  const logged: Array<[string, QuoteTraceRecord]> = []
  t.mock.method(console, "info", (label: string, record: QuoteTraceRecord) => { logged.push([label, record]) })
  t.mock.method(console, "warn", () => {})
  const payload = { cpDestino: "2000", localidad: "Rosario", provincia: "Santa Fe", calle: "Pellegrini", items: [] } as never
  await quoteAllCarriers(payload, {
    correlationId: "id-2", timeoutMs: 20, correoEnabled: async () => true,
    andreani: () => new Promise(() => {}),
    correo: async () => { throw new AndreaniError("SERVICE_UNAVAILABLE", "caído", { status: 502 }) },
    local: async () => null,
  })
  const records = logged.filter(([label]) => label === "SHIPPING_QUOTE_TRACE").map(([, record]) => record)
  assert.deepEqual(records.map((record) => record.correlationId), ["id-2", "id-2", "id-2"])
  const by = (carrier: string) => records.find((record) => record.carrier === carrier)!
  assert.deepEqual([by("andreani").classification, by("andreani").timedOut], ["timeout", true])
  assert.equal(by("correo_argentino").httpStatus, 502)
  assert.equal(by("beyonix").classification, "no_coverage")
  for (const record of records) assert.deepEqual(Object.keys(record).sort(), FIELDS)
  assert.doesNotMatch(JSON.stringify(logged), /Pellegrini|Rosario|2000/)
})

test("cotización central: si el comprador cambió el destino queda registrada como cancelada", async (t) => {
  const records: QuoteTraceRecord[] = []
  t.mock.method(console, "info", (_: string, record: QuoteTraceRecord) => { records.push(record) })
  const buyer = new AbortController()
  const pending = quoteAllCarriers({} as never, { andreani: () => new Promise(() => {}) }, ["andreani"], buyer.signal)
  buyer.abort()
  await assert.rejects(pending)
  assert.deepEqual(records.map((record) => [record.cancelled, record.timedOut, record.classification]), [[true, false, "cancelled"]])
})
