import assert from "node:assert/strict"
import test, { mock } from "node:test"
import { AuthClient } from "@supabase/supabase-js"

import { buildMercadoPagoResolutionEvidence, getCreditTopupIncidentStatus, getFinancialIncidentError, isCreditTopupIncidentOpenAlert } from "./financial-incidents"

// Rutas REALES de gestión de incidencias financieras con autenticación simulada
// (getClaims + rol releído de profiles) y PostgREST simulado: permisos y
// validaciones del servidor antes de llegar a la base. Las garantías de la base
// (evidencia, concurrencia, historial) se prueban en financial-incident-resolution-db.test.mjs.

type Call = { path: string; body: unknown }
const NOTE = "Revisé el pago en Mercado Pago y coincide."

async function withRoute(role: string | null, run: (calls: Call[]) => Promise<void>) {
  const previousEnv = { ...process.env }
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://financial-incidents.invalid"
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "test-anon"
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service"
  const calls: Call[] = []
  const claims = mock.method(AuthClient.prototype, "getClaims", async () => (
    role === null ? { data: null, error: new Error("invalid") } : { data: { claims: { sub: "actor-id" } }, error: null }))
  const fetchMock = mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input))
    calls.push({ path: url.pathname, body: typeof init?.body === "string" ? JSON.parse(init.body) as unknown : null })
    if (url.pathname === "/rest/v1/profiles") return Response.json({ id: "actor-id", email: null, rol: role })
    if (url.pathname.startsWith("/rest/v1/rpc/")) return Response.json({ ok: true })
    return Response.json([])
  })
  const errors = mock.method(console, "error", () => {})
  try {
    await run(calls)
  } finally {
    claims.mock.restore(); fetchMock.mock.restore(); errors.mock.restore()
    for (const key of ["NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_ANON_KEY", "SUPABASE_SERVICE_ROLE_KEY"]) {
      if (previousEnv[key] === undefined) delete process.env[key]; else process.env[key] = previousEnv[key]
    }
  }
}

const post = (path: string, body: unknown, token: string | null = "user-token") => new Request(`http://localhost${path}`, {
  method: "POST",
  headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  body: JSON.stringify(body),
})
const get = (path: string, token: string | null = "user-token") => new Request(`http://localhost${path}`, {
  headers: token ? { Authorization: `Bearer ${token}` } : {},
})
const params = <T extends Record<string, string>>(value: T) => ({ params: Promise.resolve(value) })
const dataCalls = (calls: Call[]) => calls.filter((call) => call.path !== "/rest/v1/profiles")

test("sin autenticación 401; operador y cliente 403: nunca se lee ni se escribe nada financiero", async () => {
  const list = await import("../../app/api/admin/financial-incidents/credit-topups/route")
  const incident = await import("../../app/api/admin/financial-incidents/credit-topups/[incidentId]/route")
  const order = await import("../../app/api/admin/orders/[id]/mercadopago-reconciliation/route")
  const attempts = (token: string | null) => [
    () => list.GET(get("/api/admin/financial-incidents/credit-topups", token)),
    () => incident.POST(post("/api/admin/financial-incidents/credit-topups/5", { action: "review", note: NOTE }, token), params({ incidentId: "5" })),
    () => incident.POST(post("/api/admin/financial-incidents/credit-topups/5", { action: "resolve", note: NOTE, method: "refunded_in_mercadopago" }, token), params({ incidentId: "5" })),
    () => order.GET(get("/api/admin/orders/9/mercadopago-reconciliation", token), params({ id: "9" })),
    () => order.POST(post("/api/admin/orders/9/mercadopago-reconciliation", { note: NOTE }, token), params({ id: "9" })),
  ]
  await withRoute(null, async (calls) => {
    for (const attempt of attempts(null)) assert.equal((await attempt()).status, 401)
    assert.equal(dataCalls(calls).length, 0)
  })
  for (const role of ["operador", "cliente"]) {
    await withRoute(role, async (calls) => {
      for (const attempt of attempts("user-token")) assert.equal((await attempt()).status, 403, role)
      assert.equal(dataCalls(calls).length, 0, role)
    })
  }
})

test("validaciones del servidor: motivo, acción, método, movimiento e identificadores antes de llamar a la base", async () => {
  const incident = await import("../../app/api/admin/financial-incidents/credit-topups/[incidentId]/route")
  const order = await import("../../app/api/admin/orders/[id]/mercadopago-reconciliation/route")
  await withRoute("admin", async (calls) => {
    const cases: Array<[string, unknown, string]> = [
      ["5", { action: "review" }, "motivo ausente"],
      ["5", { action: "review", note: "   corto   " }, "motivo corto"],
      ["5", { action: "review", note: "x".repeat(1001) }, "motivo largo"],
      ["5", { action: "close", note: NOTE }, "acción inválida"],
      ["5", { action: "resolve", note: NOTE }, "sin método"],
      ["5", { action: "resolve", note: NOTE, method: "resolved" }, "cierre administrativo simple"],
      ["5", { action: "resolve", note: NOTE, method: "credited_manually" }, "sin movimiento"],
      ["5", { action: "resolve", note: NOTE, method: "credited_manually", movementId: "  " }, "movimiento vacío"],
      ["abc", { action: "review", note: NOTE }, "id inválido"],
      ["-1", { action: "review", note: NOTE }, "id negativo"],
    ]
    for (const [id, body, label] of cases) {
      const response = await incident.POST(post(`/api/admin/financial-incidents/credit-topups/${id}`, body), params({ incidentId: id }))
      assert.equal(response.status, 400, label)
      assert.doesNotMatch(await response.text(), /FINANCIAL_|rpc|postgres/i, label)
    }
    assert.equal((await order.POST(post("/api/admin/orders/9/mercadopago-reconciliation", { note: "corto" }), params({ id: "9" }))).status, 400)
    assert.equal((await order.POST(post("/api/admin/orders/x/mercadopago-reconciliation", { note: NOTE }), params({ id: "x" }))).status, 400)
    assert.equal(dataCalls(calls).length, 0)
  })
})

test("Admin y Super Admin: la revisión llega a la RPC con el actor autenticado y el motivo normalizado", async () => {
  const incident = await import("../../app/api/admin/financial-incidents/credit-topups/[incidentId]/route")
  for (const role of ["admin", "super_admin"]) {
    await withRoute(role, async (calls) => {
      const response = await incident.POST(post("/api/admin/financial-incidents/credit-topups/5",
        { action: "review", note: `  ${NOTE}  `, actorId: "otro-admin" }), params({ incidentId: "5" }))
      assert.equal(response.status, 200, role)
      const rpc = calls.filter((call) => call.path === "/rest/v1/rpc/review_customer_credit_topup_incident")
      assert.deepEqual(rpc.map((call) => call.body), [{ p_incident_id: 5, p_actor: "actor-id", p_note: NOTE }], "el actor sale de la sesión, nunca del cuerpo")
    })
  }
})

test("errores de la base: mensaje claro y estado correcto, nunca el detalle técnico", () => {
  assert.deepEqual(getFinancialIncidentError("FINANCIAL_INCIDENT_ALREADY_RESOLVED").status, 409)
  assert.deepEqual(getFinancialIncidentError("FINANCIAL_INCIDENT_FORBIDDEN").status, 403)
  assert.deepEqual(getFinancialIncidentError("FINANCIAL_EVIDENCE_REQUIRED").status, 400)
  assert.equal(getFinancialIncidentError('duplicate key value violates unique constraint "customer_credit_topup_payment_incidents_evidence_movement_key"').status, 409)
  const unknown = getFinancialIncidentError("relation does not exist")
  assert.equal(unknown.status, 500)
  assert.doesNotMatch(unknown.message, /relation/)
})

test("estado: revisar no equivale a resolver; una obligación revisada sigue abierta", () => {
  const obligation = { reason: "additional_approved_payment" as const }
  assert.equal(getCreditTopupIncidentStatus(obligation), "pending")
  assert.equal(getCreditTopupIncidentStatus({ ...obligation, reviewed_at: "2026-12-03T10:00:00Z" }), "reviewed_obligation_open")
  assert.equal(isCreditTopupIncidentOpenAlert({ ...obligation, reviewed_at: "2026-12-03T10:00:00Z" }), true)
  assert.equal(getCreditTopupIncidentStatus({ ...obligation, resolved_at: "x", resolution: "refunded_in_mercadopago" }), "resolved_with_evidence")
  assert.equal(getCreditTopupIncidentStatus({ ...obligation, resolved_at: "x", resolution: "resolved" }), "closed_legacy")
  const verification = { reason: "verification_pending" as const, reviewed_at: "2026-12-03T10:00:00Z" }
  assert.equal(getCreditTopupIncidentStatus(verification), "reviewed")
  assert.equal(isCreditTopupIncidentOpenAlert(verification), false)
})

test("evidencia de Mercado Pago: pago y carga correctos, reintegro total o pago no real", () => {
  const incident = { payment_id: "6002", topup_id: "t-1" }
  const base = { id: 6002, status: "refunded", external_reference: "credit-topup:t-1", transaction_amount: 10500, transaction_amount_refunded: 10500, live_mode: true }
  const now = new Date("2026-12-03T12:00:00.000Z")
  const ok = buildMercadoPagoResolutionEvidence(base, incident, "refunded_in_mercadopago", now)
  assert.ok(ok.ok)
  assert.equal(ok.evidence.verifiedAt, now.toISOString())
  assert.equal(buildMercadoPagoResolutionEvidence({ ...base, id: 7 }, incident, "refunded_in_mercadopago").ok, false)
  assert.equal(buildMercadoPagoResolutionEvidence({ ...base, external_reference: "credit-topup:t-2" }, incident, "refunded_in_mercadopago").ok, false)
  assert.equal(buildMercadoPagoResolutionEvidence({ ...base, status: "approved", transaction_amount_refunded: 500 }, incident, "refunded_in_mercadopago").ok, false)
  assert.equal(buildMercadoPagoResolutionEvidence({ ...base, status: "approved", transaction_amount_refunded: 10500 }, incident, "refunded_in_mercadopago").ok, true)
  assert.equal(buildMercadoPagoResolutionEvidence({ ...base, status: "approved" }, incident, "test_payment_no_funds").ok, false)
  assert.equal(buildMercadoPagoResolutionEvidence({ ...base, status: "approved", live_mode: false }, incident, "test_payment_no_funds").ok, true)
  assert.equal(buildMercadoPagoResolutionEvidence(base, { ...incident, payment_id: null }, "refunded_in_mercadopago").ok, false)
})
