import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import test, { mock } from "node:test"

// La ruta REAL del webhook con el registro estructurado roto a propósito:
// console.error y console.warn (los sinks por defecto) lanzan. Ninguna
// respuesta cambia: 503 sin configurar, 401 firma inválida, 500 errores de
// procesamiento y 200 en los caminos exitosos. Sin red real ni credenciales.

const SECRET = "test-webhook-secret"
const PAYMENT_ID = "184957976477"

function signedRequest(paymentId: string, options: { badSignature?: boolean; requestId?: string } = {}) {
  const requestId = options.requestId ?? `req-${Math.random().toString(36).slice(2)}`
  const ts = String(Date.now())
  const v1 = options.badSignature
    ? "0".repeat(64)
    : createHmac("sha256", SECRET).update(`id:${paymentId};request-id:${requestId};ts:${ts};`).digest("hex")
  return new Request(`http://localhost/api/mercadopago/webhook?type=payment&data.id=${paymentId}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-signature": `ts=${ts},v1=${v1}`, "x-request-id": requestId },
    body: JSON.stringify({ type: "payment", data: { id: paymentId } }),
  })
}

async function withBrokenLogger(run: (calls: string[]) => Promise<void>, providerPayment: () => Response) {
  const previousEnv = { ...process.env }
  process.env.MERCADOPAGO_WEBHOOK_SECRET = SECRET
  process.env.MERCADOPAGO_ACCESS_TOKEN = "TEST-secret-token-never-logged"
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://webhook-logger.invalid"
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "test-anon"
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service"
  const calls: string[] = []
  const thrown: string[] = []
  const fetchMock = mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = new URL(String(input instanceof Request ? input.url : input))
    calls.push(`${url.host}${url.pathname}`)
    if (url.host === "api.mercadopago.com") return providerPayment()
    if (url.pathname === "/rest/v1/ordenes") {
      return Response.json({ code: "PGRST116", message: "JSON object requested, multiple (or no) rows returned", details: "The result contains 0 rows" }, { status: 406 })
    }
    return Response.json([])
  })
  const failingSink = (name: string) => (...args: unknown[]) => {
    thrown.push(`${name}:${JSON.stringify(args)}`)
    throw new Error("sink failed")
  }
  const errorMock = mock.method(console, "error", failingSink("error"))
  const warnMock = mock.method(console, "warn", failingSink("warn"))
  try {
    await run(calls)
    assert.ok(thrown.length > 0, "el logger realmente falló")
    assert.doesNotMatch(thrown.join("\n"), /184957976477|TEST-secret-token|test-webhook-secret/, "sin datos sensibles en ningún intento")
  } finally {
    fetchMock.mock.restore(); errorMock.mock.restore(); warnMock.mock.restore()
    for (const key of ["MERCADOPAGO_WEBHOOK_SECRET", "MERCADOPAGO_ACCESS_TOKEN", "NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_ANON_KEY", "SUPABASE_SERVICE_ROLE_KEY"]) {
      if (previousEnv[key] === undefined) delete process.env[key]; else process.env[key] = previousEnv[key]
    }
  }
}

const providerDown = () => new Response("{}", { status: 502 })

test("webhook sin configurar: sigue respondiendo 503 aunque el logger lance", async () => {
  const route = await import("../../app/api/mercadopago/webhook/route")
  await withBrokenLogger(async (calls) => {
    delete process.env.MERCADOPAGO_WEBHOOK_SECRET
    const response = await route.POST(signedRequest(PAYMENT_ID))
    assert.equal(response.status, 503)
    assert.deepEqual(await response.json(), { error: "Webhook de Mercado Pago no configurado." })
    assert.deepEqual(calls, [])
  }, providerDown)
})

test("firma inválida: sigue respondiendo 401 aunque el logger lance, sin consultar a Mercado Pago", async () => {
  const route = await import("../../app/api/mercadopago/webhook/route")
  await withBrokenLogger(async (calls) => {
    const response = await route.POST(signedRequest(PAYMENT_ID, { badSignature: true }))
    assert.equal(response.status, 401)
    assert.deepEqual(await response.json(), { error: "Firma de webhook inválida." })
    assert.deepEqual(calls, [])
  }, providerDown)
})

test("error de Mercado Pago y pedido inexistente: siguen respondiendo 500 (Mercado Pago reintenta)", async () => {
  const route = await import("../../app/api/mercadopago/webhook/route")
  await withBrokenLogger(async () => {
    const response = await route.POST(signedRequest(PAYMENT_ID))
    assert.equal(response.status, 500)
    assert.deepEqual(await response.json(), { error: "Webhook error" })
  }, providerDown)
  await withBrokenLogger(async (calls) => {
    const response = await route.POST(signedRequest(PAYMENT_ID))
    assert.equal(response.status, 500, "nunca un 200 silencioso ante un pedido inexistente")
    assert.ok(calls.includes("webhook-logger.invalid/rest/v1/ordenes"))
  }, () => Response.json({ id: Number(PAYMENT_ID), status: "approved", external_reference: "order:e184e585-38cc-412c-8d36-55c8ebf3ebf6" }))
})

test("caminos exitosos sin cambios (200) y el replay se libera tras un error aunque el logger lance", async () => {
  const route = await import("../../app/api/mercadopago/webhook/route")
  await withBrokenLogger(async () => {
    const empty = await route.POST(new Request("http://localhost/api/mercadopago/webhook", { method: "POST", body: "{}" }))
    assert.equal(empty.status, 200)
    // Fuerza un fallo real del logger en la misma secuencia.
    assert.equal((await route.POST(signedRequest(PAYMENT_ID, { badSignature: true }))).status, 401)
    const requestId = "req-repeated-delivery"
    const first = await route.POST(signedRequest(PAYMENT_ID, { requestId }))
    assert.equal(first.status, 500, "el primer intento falla en Mercado Pago y libera el replay")
    const retry = await route.POST(signedRequest(PAYMENT_ID, { requestId }))
    assert.equal(retry.status, 500, "el reintento vuelve a procesarse (el logger roto no dejó el replay tomado)")
  }, providerDown)
  await withBrokenLogger(async () => {
    // Entrega firmada y válida de un pago sin referencia de BEYONIX: 200 como siempre.
    assert.equal((await route.POST(signedRequest(PAYMENT_ID, { badSignature: true }))).status, 401)
    const log = mock.method(console, "log", () => undefined)
    try {
      const ok = await route.POST(signedRequest(PAYMENT_ID))
      assert.equal(ok.status, 200)
      assert.deepEqual(await ok.json(), { ok: true })
    } finally {
      log.mock.restore()
    }
  }, () => Response.json({ id: Number(PAYMENT_ID), status: "approved", external_reference: "referencia-ajena" }))
})
