import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import {
  buildMercadoPagoWebhookLogEntry,
  classifyMercadoPagoWebhookError,
  getPaymentIdTail,
  logMercadoPagoWebhookError,
  logMercadoPagoWebhookRejection,
  MercadoPagoWebhookStageError,
  type MercadoPagoWebhookLogEntry,
} from "./webhook-log.ts"

// Registro estructurado del webhook de Mercado Pago. Antes, cualquier causa
// terminaba como `MERCADOPAGO_WEBHOOK_ERROR { name: 'Error' }`.

const webhook = readFileSync(
  new URL("../../app/api/mercadopago/webhook/route.ts", import.meta.url),
  "utf8",
).replace(/\r\n/g, "\n")

function capture() {
  const lines: Array<{ event: string; entry: MercadoPagoWebhookLogEntry }> = []
  return { lines, sink: (event: string, entry: MercadoPagoWebhookLogEntry) => { lines.push({ event, entry }) } }
}

const context = { correlationId: "corr-0001", httpStatus: 500, paymentId: "184957976477", referenceKind: "order" as const }

test("pedido inexistente: categoría propia, indeterminado, con etapa y últimos 4 dígitos", () => {
  const { lines, sink } = capture()
  const entry = logMercadoPagoWebhookError(
    new MercadoPagoWebhookStageError({ category: "order_not_found", recoverability: "indeterminate" }),
    { ...context, stage: "order_lookup" },
    sink,
  )
  assert.equal(lines[0].event, "MERCADOPAGO_WEBHOOK_ERROR")
  assert.ok(entry)
  assert.equal(entry.category, "order_not_found")
  assert.equal(entry.recoverability, "indeterminate")
  assert.equal(entry.stage, "order_lookup")
  assert.equal(entry.paymentIdTail, "6477")
  assert.equal(entry.referenceKind, "order")
  assert.equal(entry.httpStatus, 500)
  assert.equal(entry.correlationId, "corr-0001")
  assert.ok(!Number.isNaN(Date.parse(entry.at)) && entry.at.endsWith("Z"), "fecha y hora ISO desde la aplicación")
})

test("error HTTP de Mercado Pago: 5xx/429 recuperable, 404 definitivo, 401 indeterminado", () => {
  const http = (status: number) => classifyMercadoPagoWebhookError(new Error(`Mercado Pago respondió ${status}`), "fetch_payment")
  assert.deepEqual(http(502), { category: "provider_http", recoverability: "recoverable", providerStatus: 502 })
  assert.deepEqual(http(429), { category: "provider_http", recoverability: "recoverable", providerStatus: 429 })
  assert.deepEqual(http(404), { category: "provider_http", recoverability: "definitive", providerStatus: 404 })
  assert.deepEqual(http(401), { category: "provider_http", recoverability: "indeterminate", providerStatus: 401 })
})

test("timeout y caída de red de Mercado Pago", () => {
  const timeout = new DOMException("The operation was aborted due to timeout", "TimeoutError")
  assert.deepEqual(classifyMercadoPagoWebhookError(timeout, "fetch_payment"), { category: "provider_timeout", recoverability: "recoverable" })
  assert.deepEqual(classifyMercadoPagoWebhookError(new TypeError("fetch failed"), "fetch_payment"), { category: "provider_network", recoverability: "recoverable" })
  assert.deepEqual(
    classifyMercadoPagoWebhookError(new Error("El identificador del pago no es válido"), "fetch_payment"),
    { category: "invalid_payment_id", recoverability: "definitive" },
  )
})

test("error de Supabase: categoría database con código estricto y recuperabilidad por SQLSTATE", () => {
  const postgrest = (code: string) => Object.assign(new Error("duplicate key value violates unique constraint"), { code, details: "Key (email)=(cliente@example.com)" })
  assert.deepEqual(classifyMercadoPagoWebhookError(postgrest("08006"), "order_lookup"), { category: "database", recoverability: "recoverable", code: "08006" })
  assert.deepEqual(classifyMercadoPagoWebhookError(postgrest("23505"), "payment_update"), { category: "database", recoverability: "definitive", code: "23505" })
  assert.deepEqual(classifyMercadoPagoWebhookError(postgrest("PGRST301"), "order_lookup"), { category: "database", recoverability: "indeterminate", code: "PGRST301" })
  // Un objeto PostgREST que no es instancia de Error también conserva el código.
  assert.deepEqual(classifyMercadoPagoWebhookError({ code: "57014", message: "canceling statement" }, "order_lookup"), { category: "database", recoverability: "recoverable", code: "57014" })
})

test("errores por etapa: confirmación, auditoría, notificación, carga de saldo y reintegros", () => {
  assert.deepEqual(classifyMercadoPagoWebhookError({ code: "P0001", message: "x" }, "confirmation"), { category: "confirmation", recoverability: "indeterminate", code: "P0001" })
  assert.deepEqual(classifyMercadoPagoWebhookError(new Error("insert failed"), "audit"), { category: "audit", recoverability: "indeterminate" })
  assert.deepEqual(classifyMercadoPagoWebhookError(new Error("smtp down"), "notification"), { category: "notification", recoverability: "indeterminate" })
  assert.equal(classifyMercadoPagoWebhookError(new Error("x"), "credit_topup").category, "credit_topup")
  assert.equal(classifyMercadoPagoWebhookError(new Error("x"), "refund_audit").category, "refund_audit")
})

test("excepción inesperada: sin código ni etapa conocida", () => {
  assert.deepEqual(classifyMercadoPagoWebhookError(new TypeError("Cannot read properties of undefined"), "order_lookup"), { category: "unexpected", recoverability: "indeterminate" })
  assert.deepEqual(classifyMercadoPagoWebhookError("boom", "payment_update"), { category: "unexpected", recoverability: "indeterminate" })
  assert.deepEqual(classifyMercadoPagoWebhookError(new RangeError("x"), "fetch_payment"), { category: "unexpected", recoverability: "indeterminate" })
})

test("el registro nunca incluye secretos, datos personales, mensajes ni payloads", () => {
  const { lines, sink } = capture()
  const hostile = Object.assign(
    new Error("Bearer APP_USR-1234-secret token=eyJhbGciOi cliente@example.com DNI 30123456 x-signature=ts=1,v1=abcdef"),
    { code: "contains spaces cliente@example.com", details: "Key (email)=(cliente@example.com)", hint: "APP_USR-secret" },
  )
  logMercadoPagoWebhookError(hostile, { ...context, stage: "confirmation" }, sink)
  logMercadoPagoWebhookRejection({ category: "invalid_signature", recoverability: "indeterminate" }, { ...context, httpStatus: 401, stage: "signature" }, sink)
  const serialized = JSON.stringify(lines)
  assert.doesNotMatch(serialized, /APP_USR|eyJhbGciOi|cliente@example\.com|30123456|x-signature|v1=|Bearer|184957976477/)
  const allowed = new Set(["at", "correlationId", "stage", "category", "recoverability", "code", "providerStatus", "httpStatus", "paymentIdTail", "referenceKind"])
  for (const { entry } of lines) {
    for (const key of Object.keys(entry)) assert.ok(allowed.has(key), `campo no permitido: ${key}`)
  }
})

test("últimos 4 dígitos: nunca el id completo; ids cortos o ausentes quedan en null", () => {
  assert.equal(getPaymentIdTail("190138021303"), "1303")
  assert.equal(getPaymentIdTail("12"), null)
  assert.equal(getPaymentIdTail(null), null)
  const entry = buildMercadoPagoWebhookLogEntry({ category: "unexpected", recoverability: "indeterminate" }, { correlationId: "c", stage: "configuration", httpStatus: 503 }, new Date("2026-11-27T12:00:00Z"))
  assert.deepEqual(entry, { at: "2026-11-27T12:00:00.000Z", correlationId: "c", stage: "configuration", category: "unexpected", recoverability: "indeterminate", httpStatus: 503, paymentIdTail: null, referenceKind: "unknown" })
})

test("ruta: se conservan exactamente los códigos HTTP existentes", () => {
  const statuses = [...webhook.matchAll(/status: (\d{3})/g)].map((match) => Number(match[1])).sort()
  assert.deepEqual([...new Set(statuses)], [401, 405, 500, 503])
  assert.match(webhook, /return NextResponse\.json\(\{ error: "Webhook error" \}, \{ status: 500 \}\)/)
  assert.match(webhook, /\{ error: "Firma de webhook inválida\." \},\s*\{ status: 401 \}/)
})

test("ruta: pedido inexistente sigue respondiendo 500 (Mercado Pago reintenta); nunca un 200 silencioso", () => {
  const lookup = webhook.slice(webhook.indexOf('stage = "order_lookup"'), webhook.indexOf("const orderRow = order as OrderRow"))
  assert.match(lookup, /if \(orderError && orderError\.code !== "PGRST116"\) \{\s*throw orderError\s*\}/)
  assert.match(lookup, /if \(!order\) \{\s*throw new MercadoPagoWebhookStageError\(\{\s*category: "order_not_found",/)
  assert.doesNotMatch(lookup, /NextResponse\.json/)
})

test("ruta: el catch usa el registro estructurado, conserva el release del replay y no registra el error crudo", () => {
  const catchBlock = webhook.slice(webhook.lastIndexOf("} catch (error) {"))
  assert.match(catchBlock, /if \(replayClaim\) releaseMercadoPagoWebhookDelivery\(replayClaim\)/)
  assert.match(catchBlock, /logMercadoPagoWebhookError\(error, \{\s*correlationId,\s*stage,\s*httpStatus: 500,\s*paymentId: loggedPaymentId,\s*referenceKind,\s*\}\)/)
  assert.doesNotMatch(webhook, /console\.error\("MERCADOPAGO_WEBHOOK_ERROR"/)
  // Firma inválida y webhook sin configurar ahora quedan registrados.
  assert.match(webhook, /category: "invalid_signature"/)
  assert.match(webhook, /category: "webhook_not_configured"/)
})

test("ruta: la etapa avanza en el orden real del procesamiento", () => {
  // Camino de un pago aprobado nuevo (las ramas laterales también marcan
  // payment_update/audit, pero no cambian este orden).
  const order = ["signature", "fetch_payment", "order_lookup", "refund_audit", "confirmation", "notification"]
  const positions = order.map((stage) => webhook.indexOf(`stage = "${stage}"`))
  for (const [index, position] of positions.entries()) assert.ok(position > 0, `falta la etapa ${order[index]}`)
  assert.deepEqual([...positions].sort((a, b) => a - b), positions)
  const lastAudit = webhook.lastIndexOf('stage = "audit"')
  assert.ok(lastAudit > positions[4] && lastAudit < positions[5], "la auditoría del pago confirmado va entre la confirmación y el email")
})

test("sink que lanza: la excepción nunca se propaga y el aviso alternativo no lleva datos", () => {
  const originalError = console.error
  const fallback: unknown[][] = []
  console.error = (...args: unknown[]) => { fallback.push(args) }
  try {
    const failing = () => { throw new Error("sink failed APP_USR-secret 184957976477") }
    const entry = logMercadoPagoWebhookError(new Error("boom"), { ...context, stage: "order_lookup" }, failing)
    const rejection = logMercadoPagoWebhookRejection(
      { category: "invalid_signature", recoverability: "indeterminate" },
      { ...context, httpStatus: 401, stage: "signature" },
      failing,
    )
    assert.equal(entry?.category, "unexpected")
    assert.equal(rejection?.category, "invalid_signature")
    assert.equal(fallback.length, 2, "un aviso fijo por cada fallo, sin reintentos")
    assert.deepEqual(fallback[0], ["MERCADOPAGO_WEBHOOK_LOG_SINK_FAILED", { event: "MERCADOPAGO_WEBHOOK_ERROR", correlationId: "corr-0001" }])
    assert.doesNotMatch(JSON.stringify(fallback), /sink failed|APP_USR|184957976477|6477|boom/)
  } finally {
    console.error = originalError
  }
})

test("sink y aviso alternativo fallan: tampoco se propaga ni hay recursión", () => {
  const originalError = console.error
  let fallbackCalls = 0
  console.error = () => { fallbackCalls += 1; throw new Error("console down") }
  try {
    const failing = () => { throw new Error("sink failed") }
    assert.doesNotThrow(() => logMercadoPagoWebhookError(new Error("x"), { ...context, stage: "audit" }, failing))
    assert.doesNotThrow(() => logMercadoPagoWebhookRejection({ category: "webhook_not_configured", recoverability: "recoverable" }, { ...context, httpStatus: 503, stage: "configuration" }, failing))
    // Los sinks por defecto (console.error / console.warn) también pueden fallar.
    assert.doesNotThrow(() => logMercadoPagoWebhookError(new Error("x"), { ...context, stage: "audit" }))
    assert.equal(fallbackCalls, 4, "cada fallo intenta el aviso una sola vez")
  } finally {
    console.error = originalError
  }
})

test("armar la entrada falla (error hostil): no se propaga", () => {
  const originalError = console.error
  console.error = () => undefined
  try {
    const hostile = new Proxy({}, { get: () => { throw new Error("getter hostil") }, has: () => { throw new Error("has hostil") } })
    assert.doesNotThrow(() => logMercadoPagoWebhookError(hostile, { ...context, stage: "order_lookup" }, () => undefined))
  } finally {
    console.error = originalError
  }
})

test("ruta: los console.* antiguos sólo registran los últimos 4 dígitos del pago", () => {
  const consoleCalls = [...webhook.matchAll(/console\.(?:log|warn|error)\([\s\S]*?\n\s*\}\)|console\.(?:log|warn|error)\([^\n]*\)/g)].map((match) => match[0])
  assert.ok(consoleCalls.length >= 10)
  for (const call of consoleCalls) {
    assert.doesNotMatch(call, /paymentId: payment\.id|, payment\.id\)/, call)
  }
  assert.equal([...webhook.matchAll(/paymentIdTail: getPaymentIdTail\(String\(payment\.id\)\)/g)].length, 10)
})
