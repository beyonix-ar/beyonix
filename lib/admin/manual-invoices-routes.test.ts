import assert from "node:assert/strict"
import test, { mock } from "node:test"
import { AuthClient } from "@supabase/supabase-js"

// Rutas de Admin > Facturación manual con Supabase simulado a nivel HTTP:
// roles, contrato de cada operación con las RPC y ninguna emisión accidental.
// No hay ARCA real: sin configuración ARCA la emisión se corta antes de tomar
// la factura.

const ADMIN = "10000000-0000-4000-8000-000000000001"
const INVOICE = "20000000-0000-4000-8000-000000000001"
const NOTE = "30000000-0000-4000-8000-000000000001"
const ENV_KEYS = [
  "NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_ANON_KEY", "SUPABASE_SERVICE_ROLE_KEY", "ARCA_VOUCHER_EMAIL_ENABLED",
  "ARCA_ENV", "ARCA_CUIT", "ARCA_PTO_VTA", "ARCA_CERT", "ARCA_KEY",
] as const

type RpcCall = { name: string; body: Record<string, unknown> }

async function withSupabase(
  options: { role: string; rpc?: (call: RpcCall) => Response; rest?: (url: URL) => Response | undefined; env?: Record<string, string> },
  run: (rpcCalls: RpcCall[], restCalls: URL[]) => Promise<void>,
) {
  const previous = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]))
  for (const key of ENV_KEYS) delete process.env[key]
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://manual-invoices.invalid"
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "test-anon"
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-role-key-with-enough-length"
  Object.assign(process.env, options.env ?? {})
  const rpcCalls: RpcCall[] = []
  const restCalls: URL[] = []
  const claims = mock.method(AuthClient.prototype, "getClaims", async () => ({ data: { claims: { sub: ADMIN } }, error: null }))
  const fetchMock = mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.pathname === "/rest/v1/profiles") return Response.json({ id: ADMIN, email: null, rol: options.role })
    const rpc = /^\/rest\/v1\/rpc\/(\w+)$/.exec(url.pathname)
    if (rpc) {
      const call = { name: rpc[1], body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> }
      rpcCalls.push(call)
      return options.rpc?.(call) ?? Response.json({ id: INVOICE, status: "draft", version: 1, total: 100 })
    }
    restCalls.push(url)
    return options.rest?.(url) ?? new Response("inesperado", { status: 599 })
  })
  try {
    await run(rpcCalls, restCalls)
  } finally {
    claims.mock.restore()
    fetchMock.mock.restore()
    for (const key of ENV_KEYS) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
  }
}

const request = (method: string, body?: unknown, headers: Record<string, string> = {}, path = "/api/admin/manual-invoices") =>
  new Request(`http://localhost${path}`, {
    method,
    headers: { Authorization: "Bearer test", "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
const params = <T extends Record<string, string>>(value: T) => ({ params: Promise.resolve(value) })

const draft = {
  sale_mode: "new_sale",
  stock_effect: "consume",
  sale_date: "2026-12-17",
  channel: "whatsapp",
  payment_method: "transfer",
  receiver: { doc_type: 96, doc_number: "30.111.222", name: "Lucía Ñandú", vat_condition: 5, email: "lucia@example.com" },
  include_address: false,
  items: [
    { kind: "catalog", product_id: 1, variant_id: 2, quantity: 2, unit_price: 15000, discount_amount: 1000 },
    { kind: "custom", description: "Instalación a domicilio", quantity: 1, unit_price: 1000 },
  ],
  // Campos que el servidor nunca debe tomar del navegador.
  total: 1,
  p_actor_id: "99999999-0000-4000-8000-000000000000",
  created_by: "99999999-0000-4000-8000-000000000000",
}

async function routes() {
  return {
    list: await import("../../app/api/admin/manual-invoices/route"),
    catalog: await import("../../app/api/admin/manual-invoices/catalog/route"),
    sales: await import("../../app/api/admin/manual-invoices/external-sales/route"),
    detail: await import("../../app/api/admin/manual-invoices/[id]/route"),
    confirm: await import("../../app/api/admin/manual-invoices/[id]/confirm/route"),
    emit: await import("../../app/api/admin/manual-invoices/[id]/emit/route"),
    receiver: await import("../../app/api/admin/manual-invoices/[id]/receiver/route"),
    discard: await import("../../app/api/admin/manual-invoices/[id]/discard/route"),
    pdf: await import("../../app/api/admin/manual-invoices/[id]/pdf/route"),
    email: await import("../../app/api/admin/manual-invoices/[id]/email/route"),
    notes: await import("../../app/api/admin/manual-invoices/[id]/credit-notes/route"),
    noteEmit: await import("../../app/api/admin/manual-invoices/[id]/credit-notes/[noteId]/emit/route"),
    noteCancel: await import("../../app/api/admin/manual-invoices/[id]/credit-notes/[noteId]/cancel/route"),
  }
}

for (const role of ["operador", "cliente"]) {
  test(`${role}: 403 en todas las operaciones y ninguna RPC ni lectura`, async () => {
    const r = await routes()
    await withSupabase({ role, env: { ARCA_VOUCHER_EMAIL_ENABLED: "true" } }, async (rpcCalls, restCalls) => {
      const id = params({ id: INVOICE })
      const note = params({ id: INVOICE, noteId: NOTE })
      for (const response of [
        await r.list.GET(request("GET")),
        await r.list.POST(request("POST", draft, { "Idempotency-Key": "key-12345678" })),
        await r.catalog.GET(request("GET")),
        await r.sales.GET(request("GET")),
        await r.detail.GET(request("GET"), id),
        await r.detail.PATCH(request("PATCH", { ...draft, expected_version: 1 }), id),
        await r.confirm.POST(request("POST", { expected_version: 1, expected_total: 100 }), id),
        await r.emit.POST(request("POST", {}), id),
        await r.receiver.POST(request("POST", { reason: "Motivo suficiente", receiver: draft.receiver }), id),
        await r.discard.POST(request("POST", { reason: "Motivo suficiente" }), id),
        await r.pdf.GET(request("GET", undefined, {}, `/api/admin/manual-invoices/${INVOICE}/pdf?kind=invoice`), id),
        await r.email.POST(request("POST", {}), id),
        await r.notes.POST(request("POST", { amount: 10, reason: "Motivo suficiente" }, { "Idempotency-Key": "key-12345678" }), id),
        await r.noteEmit.POST(request("POST", {}), note),
        await r.noteCancel.POST(request("POST", { reason: "Motivo suficiente" }), note),
      ]) {
        assert.equal(response.status, 403)
      }
      assert.deepEqual(rpcCalls, [])
      assert.deepEqual(restCalls, [])
    })
  })
}

test("admin: crear borrador exige Idempotency-Key y el actor sale de la sesión, nunca del cuerpo", async () => {
  const r = await routes()
  await withSupabase({ role: "admin" }, async (rpcCalls) => {
    assert.equal((await r.list.POST(request("POST", draft))).status, 400)
    assert.equal(rpcCalls.length, 0)

    const response = await r.list.POST(request("POST", draft, { "Idempotency-Key": "manual-invoice-draft-1" }))
    assert.equal(response.status, 201)
    assert.equal(rpcCalls.length, 1)
    const [call] = rpcCalls
    assert.equal(call.name, "save_manual_invoice_draft")
    assert.equal(call.body.p_actor_id, ADMIN)
    assert.equal(call.body.p_idempotency_key, "manual-invoice-draft-1")
    assert.equal(call.body.p_id, null)
    const payload = call.body.p_payload as Record<string, unknown>
    assert.equal(payload.total, undefined, "el total lo calcula la base")
    assert.equal(payload.p_actor_id, undefined)
    assert.equal(payload.created_by, undefined)
    assert.deepEqual(payload.receiver, { doc_type: 96, doc_number: "30111222", name: "Lucía Ñandú", vat_condition: 5, email: "lucia@example.com" })
    assert.equal(payload.stock_effect, "consume")
  })
})

test("admin: una venta registrada nunca descuenta stock aunque el cuerpo lo pida", async () => {
  const r = await routes()
  await withSupabase({ role: "admin" }, async (rpcCalls) => {
    const response = await r.list.POST(request("POST", {
      ...draft, sale_mode: "existing_sale", items: undefined, external_sale_ids: [NOTE],
    }, { "Idempotency-Key": "manual-invoice-draft-2" }))
    assert.equal(response.status, 201)
    const payload = rpcCalls[0].body.p_payload as Record<string, unknown>
    assert.equal(payload.stock_effect, "none")
    assert.deepEqual(payload.external_sale_ids, [NOTE])
    assert.equal(payload.items, undefined)
  })
})

test("admin: validación de forma rechaza sin llamar a la base", async () => {
  const r = await routes()
  await withSupabase({ role: "admin" }, async (rpcCalls) => {
    for (const body of [
      { ...draft, channel: "tiktok" },
      { ...draft, payment_method: "bitcoin" },
      { ...draft, items: [] },
      { ...draft, items: [{ kind: "custom", description: "", quantity: 1, unit_price: 10 }] },
      { ...draft, items: [{ kind: "catalog", quantity: 1, unit_price: 10 }] },
      { ...draft, items: [{ kind: "custom", description: "x", quantity: -1, unit_price: 10 }] },
      { ...draft, include_address: true, address: { street: "Calle" } },
      { ...draft, sale_mode: "existing_sale", items: undefined, external_sale_ids: ["no-uuid"] },
    ]) {
      assert.equal((await r.list.POST(request("POST", body, { "Idempotency-Key": "manual-invoice-draft-3" }))).status, 400)
    }
    assert.equal(rpcCalls.length, 0)
    assert.equal((await r.detail.GET(request("GET"), params({ id: "1" }))).status, 400)
  })
})

test("admin: confirmar exige versión y total vistos; un total distinto no llega a ARCA", async () => {
  const r = await routes()
  await withSupabase({
    role: "admin",
    rpc: (call) => call.name === "confirm_manual_invoice"
      ? Response.json({ message: "MANUAL_INVOICE_TOTAL_MISMATCH" }, { status: 400 })
      : Response.json({}),
  }, async (rpcCalls) => {
    assert.equal((await r.confirm.POST(request("POST", { expected_version: 1 }), params({ id: INVOICE }))).status, 400)
    assert.equal(rpcCalls.length, 0)
    const response = await r.confirm.POST(request("POST", { expected_version: 1, expected_total: 99 }), params({ id: INVOICE }))
    assert.equal(response.status, 409)
    assert.match(((await response.json()) as { error: string }).error, /total cambió/)
    assert.deepEqual(rpcCalls.map((call) => call.name), ["confirm_manual_invoice"])
    assert.equal(rpcCalls[0].body.p_actor_id, ADMIN)
  })
})

test("admin: sin configuración ARCA la emisión no toma la factura ni la NC", async () => {
  const r = await routes()
  await withSupabase({
    role: "admin",
    rest: (url) => url.pathname === "/rest/v1/manual_credit_notes"
      ? Response.json({ id: NOTE, manual_invoice_id: INVOICE, status: "pending", amount: 10 })
      : url.pathname === "/rest/v1/manual_invoices"
        ? Response.json({ id: INVOICE, status: "authorized", voucher_point: 3, voucher_number: 8, arca_environment: "homologation", requested_date: "20261217" })
        : undefined,
  }, async (rpcCalls) => {
    const emit = await r.emit.POST(request("POST", {}), params({ id: INVOICE }))
    assert.ok(emit.status >= 400)
    const noteEmit = await r.noteEmit.POST(request("POST", {}), params({ id: INVOICE, noteId: NOTE }))
    assert.ok(noteEmit.status >= 400)
    assert.ok(!rpcCalls.some((call) => /^claim_/.test(call.name)), "nunca se reclama sin ARCA configurado")
  })
})

test("admin: correo desactivado responde 503 sin encolar; PDF con tipo inválido 400", async () => {
  const r = await routes()
  await withSupabase({ role: "admin" }, async (rpcCalls) => {
    const email = await r.email.POST(request("POST", { recipient: "a@b.co" }), params({ id: INVOICE }))
    assert.equal(email.status, 503)
    const pdf = await r.pdf.GET(request("GET", undefined, {}, `/api/admin/manual-invoices/${INVOICE}/pdf?kind=otro`), params({ id: INVOICE }))
    assert.equal(pdf.status, 400)
    const notePdf = await r.pdf.GET(request("GET", undefined, {}, `/api/admin/manual-invoices/${INVOICE}/pdf?kind=credit_note`), params({ id: INVOICE }))
    assert.equal(notePdf.status, 400)
    assert.equal(rpcCalls.length, 0)
  })
})

test("admin: nota de crédito exige Idempotency-Key, importe y motivo", async () => {
  const r = await routes()
  await withSupabase({ role: "admin" }, async (rpcCalls) => {
    const id = params({ id: INVOICE })
    assert.equal((await r.notes.POST(request("POST", { amount: 10, reason: "Motivo suficiente" }), id)).status, 400)
    assert.equal((await r.notes.POST(request("POST", { amount: 0, reason: "Motivo suficiente" }, { "Idempotency-Key": "key-12345678" }), id)).status, 400)
    assert.equal((await r.notes.POST(request("POST", { amount: 10, reason: "x" }, { "Idempotency-Key": "key-12345678" }), id)).status, 400)
    assert.equal(rpcCalls.length, 0)
  })
})
