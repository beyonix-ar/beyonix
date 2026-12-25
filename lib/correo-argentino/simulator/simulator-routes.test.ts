import assert from "node:assert/strict"
import { readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import test, { mock } from "node:test"
import { AuthClient } from "@supabase/supabase-js"

import { testDocument } from "./fixtures.test-support.ts"

// Rutas Admin del simulador Correo Argentino con Supabase simulado a nivel HTTP:
// roles, modos bloqueados, actor tomado de la sesión, cálculo server-side y
// ausencia de llamadas a hosts que no sean Supabase (ningún transportista real).

const ADMIN = "10000000-0000-4000-8000-000000000001"
const TARIFF = "20000000-0000-4000-8000-000000000001"
const SIMULATION = "30000000-0000-4000-8000-000000000001"
const SUPABASE_HOST = "correo-simulator.invalid"
const ENV_KEYS = ["NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_ANON_KEY", "SUPABASE_SERVICE_ROLE_KEY"] as const

type RpcCall = { name: string; body: Record<string, unknown> }
interface Options { role: string; mode?: "disabled" | "simulation"; rpc?: (call: RpcCall) => Response; tariff?: Record<string, unknown>; simulation?: Record<string, unknown> }

const tariffRow = {
  id: TARIFF, family_id: TARIFF, version_number: 1, name: "Tarifa ficticia de prueba", status: "published",
  valid_from: "2026-01-01", valid_until: null, source: null, verified_on: null, notes: null, document: testDocument(),
  based_on_version_id: null, restored_from_version_id: null, row_version: 2,
  created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-01T00:00:00Z", published_at: "2026-12-01T00:00:00Z",
}

async function withSupabase(options: Options, run: (rpcCalls: RpcCall[], restCalls: URL[]) => Promise<void>) {
  const previous = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]))
  process.env.NEXT_PUBLIC_SUPABASE_URL = `https://${SUPABASE_HOST}`
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "test-anon"
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-role-key-with-enough-length"
  const rpcCalls: RpcCall[] = []
  const restCalls: URL[] = []
  const claims = mock.method(AuthClient.prototype, "getClaims", async () => ({ data: { claims: { sub: ADMIN } }, error: null }))
  const fetchMock = mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    assert.equal(url.hostname, SUPABASE_HOST, `llamada externa inesperada a ${url.hostname}`)
    if (url.pathname === "/rest/v1/profiles") return Response.json({ id: ADMIN, email: null, rol: options.role })
    const rpc = /^\/rest\/v1\/rpc\/(\w+)$/.exec(url.pathname)
    if (rpc) {
      const call = { name: rpc[1], body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> }
      rpcCalls.push(call)
      return options.rpc?.(call) ?? Response.json({ error: "sin respuesta configurada" }, { status: 500 })
    }
    restCalls.push(url)
    const accept = new Headers(init?.headers).get("accept") ?? ""
    const single = accept.includes("vnd.pgrst.object")
    if (url.pathname === "/rest/v1/correo_sim_settings") {
      const row = { mode: options.mode ?? "disabled", active_tariff_version_id: null, row_version: 1, updated_at: "2026-12-01T00:00:00Z" }
      return Response.json(single ? row : [row])
    }
    if (url.pathname === "/rest/v1/correo_sim_tariff_versions") {
      const row = options.tariff ?? tariffRow
      return Response.json(single ? row : [row])
    }
    if (url.pathname === "/rest/v1/correo_sim_simulations" && options.simulation) return Response.json(single ? options.simulation : [options.simulation])
    return new Response("inesperado", { status: 599 })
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

const BASE = "/api/admin/logistics/correo-argentino-simulator"
const request = (method: string, body?: unknown, { auth = true, url = BASE }: { auth?: boolean; url?: string } = {}) =>
  new Request(`http://localhost${url}`, {
    method,
    headers: { ...(auth ? { Authorization: "Bearer test" } : {}), "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
const params = (id: string) => ({ params: Promise.resolve({ id }) })

const manualQuote = {
  tariffId: TARIFF,
  destination: { provinceCode: "C", postalCode: "1193", locality: null },
  service: "paqar_clasico",
  deliveryMode: "home",
  simulationMode: "manual",
  overrides: { lengthCm: 30, widthCm: 30, heightCm: 16, weightG: 1800, declaredValueCents: 5_900_000, parcels: 1 },
  items: [],
  policy: null,
  // Campos que el servidor nunca debe tomar del navegador.
  carrierCostCents: 1,
  customerAmountCents: 0,
  p_actor_id: "99999999-0000-4000-8000-000000000000",
}

async function routes() {
  return {
    overview: await import("../../../app/api/admin/logistics/correo-argentino-simulator/route.ts"),
    settings: await import("../../../app/api/admin/logistics/correo-argentino-simulator/settings/route.ts"),
    tariffs: await import("../../../app/api/admin/logistics/correo-argentino-simulator/tariffs/route.ts"),
    tariff: await import("../../../app/api/admin/logistics/correo-argentino-simulator/tariffs/[id]/route.ts"),
    status: await import("../../../app/api/admin/logistics/correo-argentino-simulator/tariffs/[id]/status/route.ts"),
    quote: await import("../../../app/api/admin/logistics/correo-argentino-simulator/quote/route.ts"),
    simulations: await import("../../../app/api/admin/logistics/correo-argentino-simulator/simulations/route.ts"),
    reproduce: await import("../../../app/api/admin/logistics/correo-argentino-simulator/simulations/[id]/reproduce/route.ts"),
    compare: await import("../../../app/api/admin/logistics/correo-argentino-simulator/simulations/[id]/compare/route.ts"),
    observations: await import("../../../app/api/admin/logistics/correo-argentino-simulator/observations/route.ts"),
    catalog: await import("../../../app/api/admin/logistics/correo-argentino-simulator/catalog/route.ts"),
  }
}

async function everyRoute(r: Awaited<ReturnType<typeof routes>>, auth: boolean) {
  const opts = { auth }
  return [
    await r.overview.GET(request("GET", undefined, opts)),
    await r.settings.PUT(request("PUT", { mode: "simulation", expectedRowVersion: 1 }, opts)),
    await r.tariffs.POST(request("POST", { kind: "new", metadata: { name: "x", validFrom: "2026-12-21" }, idempotencyKey: "key-12345678" }, opts)),
    await r.tariff.GET(request("GET", undefined, opts), params(TARIFF)),
    await r.tariff.PATCH(request("PATCH", {}, opts), params(TARIFF)),
    await r.status.POST(request("POST", { status: "archived", expectedRowVersion: 1 }, opts), params(TARIFF)),
    await r.quote.POST(request("POST", manualQuote, opts)),
    await r.simulations.GET(request("GET", undefined, opts)),
    await r.simulations.POST(request("POST", { quote: manualQuote, idempotencyKey: "key-12345678" }, opts)),
    await r.reproduce.POST(request("POST", {}, opts), params(SIMULATION)),
    await r.compare.POST(request("POST", { tariffId: TARIFF, save: false }, opts), params(SIMULATION)),
    await r.observations.GET(request("GET", undefined, opts)),
    await r.observations.POST(request("POST", {}, opts)),
    await r.catalog.GET(request("GET", undefined, { ...opts, url: `${BASE}/catalog?q=a` })),
  ]
}

test("anónimo: 401 en todas las rutas, sin RPC ni lecturas", async () => {
  const r = await routes()
  await withSupabase({ role: "admin" }, async (rpcCalls, restCalls) => {
    for (const response of await everyRoute(r, false)) assert.equal(response.status, 401)
    assert.deepEqual(rpcCalls, [])
    assert.deepEqual(restCalls, [])
  })
})

for (const role of ["operador", "cliente"]) {
  test(`${role}: 403 en todas las rutas, sin RPC ni lecturas`, async () => {
    const r = await routes()
    await withSupabase({ role, mode: "simulation" }, async (rpcCalls, restCalls) => {
      for (const response of await everyRoute(r, true)) assert.equal(response.status, 403)
      assert.deepEqual(rpcCalls, [])
      assert.deepEqual(restCalls, [])
    })
  })
}

test("admin: los modos Manual y API se rechazan con 403 antes de llegar a la base", async () => {
  const r = await routes()
  await withSupabase({ role: "admin" }, async (rpcCalls) => {
    for (const mode of ["manual", "api"]) {
      const response = await r.settings.PUT(request("PUT", { mode, expectedRowVersion: 1 }))
      assert.equal(response.status, 403)
    }
    assert.equal((await r.settings.PUT(request("PUT", { mode: "checkout", expectedRowVersion: 1 }))).status, 400)
    assert.deepEqual(rpcCalls, [])
  })
})

test("admin: el actor de la configuración sale de la sesión, nunca del cuerpo", async () => {
  const r = await routes()
  await withSupabase({
    role: "super_admin",
    rpc: () => Response.json({ mode: "simulation", active_tariff_version_id: null, row_version: 2, updated_at: "2026-12-21T12:00:00Z" }),
  }, async (rpcCalls) => {
    const response = await r.settings.PUT(request("PUT", { mode: "simulation", expectedRowVersion: 1, p_actor_id: "99999999-0000-4000-8000-000000000000" }))
    assert.equal(response.status, 200)
    assert.equal(rpcCalls.length, 1)
    assert.equal(rpcCalls[0].name, "correo_sim_update_settings")
    assert.equal(rpcCalls[0].body.p_actor_id, ADMIN)
    assert.equal(rpcCalls[0].body.p_mode, "simulation")
  })
})

test("admin: conflicto de versión de la RPC se informa como 409", async () => {
  const r = await routes()
  await withSupabase({
    role: "admin",
    rpc: () => Response.json({ code: "P0001", message: "CORREO_SIM_VERSION_CONFLICT", details: null, hint: null }, { status: 400 }),
  }, async () => {
    const response = await r.settings.PUT(request("PUT", { mode: "simulation", expectedRowVersion: 1 }))
    assert.equal(response.status, 409)
  })
})

test("admin: con el simulador desactivado no se cotiza", async () => {
  const r = await routes()
  await withSupabase({ role: "admin", mode: "disabled" }, async (rpcCalls) => {
    const response = await r.quote.POST(request("POST", manualQuote))
    assert.equal(response.status, 409)
    assert.deepEqual(rpcCalls, [])
  })
})

test("admin: la cotización se calcula en el servidor e ignora importes enviados por el navegador", async () => {
  const r = await routes()
  await withSupabase({ role: "admin", mode: "simulation" }, async (rpcCalls) => {
    const response = await r.quote.POST(request("POST", manualQuote))
    assert.equal(response.status, 200)
    assert.equal(response.headers.get("cache-control")?.includes("no-store"), true)
    const body = await response.json() as { result: { status: string; zone: { code: string }; parcel: { billableWeightG: number }; price: { carrierCostCents: number; customerAmountCents: number } } }
    assert.equal(body.result.status, "quoted")
    assert.equal(body.result.zone.code, "Z2")
    // 30 × 30 × 16 cm con divisor ficticio 5000 → 2880 g volumétricos > 1800 g reales.
    assert.equal(body.result.parcel.billableWeightG, 2880)
    assert.equal(body.result.price.carrierCostCents, 1_000_000)
    assert.equal(body.result.price.customerAmountCents, 1_000_000)
    assert.deepEqual(rpcCalls, [])
  })
})

test("admin: solicitudes manipuladas se rechazan con 400", async () => {
  const r = await routes()
  await withSupabase({ role: "admin", mode: "simulation" }, async () => {
    const cases = [
      { ...manualQuote, service: "andreani" },
      { ...manualQuote, tariffId: "no-es-uuid" },
      { ...manualQuote, items: [{ productId: 1, quantity: 0 }] },
      { ...manualQuote, items: [{ productId: 1, quantity: 1 }, { productId: 1, quantity: 2 }] },
      { ...manualQuote, overrides: { ...manualQuote.overrides, weightG: -5 } },
    ]
    for (const body of cases) assert.equal((await r.quote.POST(request("POST", body))).status, 400)
  })
})

test("aislamiento: ningún código público, de checkout o de envíos importa el simulador", () => {
  const root = process.cwd()
  const offenders: string[] = []
  const allowed = [
    path.join("app", "admin", "sections", "logistica", "correo-argentino"),
    path.join("app", "admin", "logistica", "correo-argentino"),
    path.join("app", "api", "admin", "logistics", "correo-argentino-simulator"),
    path.join("lib", "correo-argentino", "simulator"),
    // Transportistas: panel y vista previa administrativa (sin efectos).
    path.join("app", "admin", "sections", "logistica", "transportistas"),
    path.join("app", "api", "admin", "logistics", "carriers"),
    path.join("lib", "shipping", "multicarrier", "preview-server.ts"),
    path.join("lib", "shipping", "multicarrier", "config-db.test.ts"),
    path.join("lib", "shipping", "multicarrier", "admin-carriers.browser.test.tsx"),
  ]
  const previewUsers: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      if (entry === "node_modules" || entry.startsWith(".")) continue
      const full = path.join(dir, entry)
      const relative = path.relative(root, full)
      if (statSync(full).isDirectory()) { walk(full); continue }
      if (/\.tsx?$/.test(entry) && /multicarrier\/preview-server|\.\/preview-server/.test(readFileSync(full, "utf8")) && !entry.includes(".test.")) previewUsers.push(relative)
      if (!/\.(ts|tsx|mjs|js)$/.test(entry) || allowed.some((prefix) => relative.startsWith(prefix))) continue
      if (/correo-argentino\/simulator|correo-argentino-simulator|correo_sim_/.test(readFileSync(full, "utf8"))) offenders.push(relative)
    }
  }
  for (const dir of ["app", "lib", "components", "hooks"]) {
    try { walk(path.join(root, dir)) } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error }
  }
  // El único punto de entrada permitido fuera del módulo es el enlace del panel Admin de Logística.
  assert.deepEqual(offenders.filter((file) => file !== path.join("app", "admin", "sections", "logistica", "admin-logistica.tsx")), [])
  // La vista previa es la única puerta al simulador desde envíos: sólo la abre su ruta de Admin.
  assert.deepEqual(previewUsers, [path.join("app", "api", "admin", "logistics", "carriers", "preview", "route.ts")])
})

// ---------------------------------------------------------------------------
// CA-02: reproducción histórica y comparación
// ---------------------------------------------------------------------------

const expiredTariffRow = { ...tariffRow, valid_from: "2026-01-01", valid_until: "2026-06-30" }

async function storedSimulation() {
  const { quoteCorreoSimulation } = await import("./engine.ts")
  const { simulationSnapshot } = await import("./history.ts")
  const { item } = await import("./fixtures.test-support.ts")
  const { EMPTY_POLICY } = await import("./engine.ts")
  const tariff = { id: TARIFF, name: "Tarifa ficticia de prueba", versionNumber: 1, status: "published" as const, validFrom: "2026-01-01", validUntil: "2026-06-30", document: testDocument() }
  const input = {
    originCode: "ros-17", destination: { provinceCode: "C", postalCode: "1193", locality: null }, service: "paqar_clasico" as const,
    deliveryMode: "home" as const, items: [item({ unitPriceCents: 2_500_000 })], simulationMode: "automatic" as const, overrides: null,
    policy: { ...EMPTY_POLICY }, quoteDate: "2026-03-10",
  }
  const result = quoteCorreoSimulation(tariff, input)
  assert.equal(result.status, "quoted")
  const snapshot = simulationSnapshot(input, result)
  const { input: storedInput, comparison: _comparison, ...storedResult } = snapshot
  assert.equal(_comparison, null)
  return { id: SIMULATION, tariff_version_id: TARIFF, input: storedInput, result: storedResult, created_at: "2026-03-10T15:00:00Z" }
}

test("admin: reproducir usa la fecha original y reproduce exacto aunque la tarifa hoy esté vencida; no escribe nada", async () => {
  const r = await routes()
  const simulation = await storedSimulation()
  await withSupabase({ role: "admin", mode: "simulation", tariff: expiredTariffRow, simulation }, async (rpcCalls, restCalls) => {
    const response = await r.reproduce.POST(request("POST", {}), params(SIMULATION))
    assert.equal(response.status, 200)
    const body = await response.json() as { reproduction: { exact: boolean; completeness: string; quoteDate: string; originCode: string; gaps: unknown[] }; result: { status: string } }
    assert.equal(body.reproduction.quoteDate, "2026-03-10")
    assert.equal(body.reproduction.originCode, "ros-17")
    assert.equal(body.reproduction.completeness, "complete")
    assert.equal(body.reproduction.exact, true)
    assert.equal(body.result.status, "quoted")
    assert.deepEqual(rpcCalls, [])
    // Usa el snapshot: el catálogo actual (precios, medidas, productos eliminados) no se consulta.
    assert.ok(!restCalls.some((url) => url.pathname.includes("productos")))
  })
})

test("admin: comparar hoy con la misma tarifa vencida no cotiza (no habilita tarifas vencidas)", async () => {
  const r = await routes()
  const simulation = await storedSimulation()
  await withSupabase({ role: "admin", mode: "simulation", tariff: expiredTariffRow, simulation }, async (rpcCalls) => {
    const response = await r.compare.POST(request("POST", { tariffId: TARIFF, save: false }), params(SIMULATION))
    assert.equal(response.status, 200)
    const body = await response.json() as { result: { status: string; errors: Array<{ code: string }> }; comparison: { dateChanged: boolean; differenceCents: number | null } }
    assert.equal(body.result.status, "insufficient_configuration")
    assert.equal(body.result.errors[0].code, "TARIFF_NOT_IN_FORCE")
    assert.equal(body.comparison.dateChanged, true)
    assert.equal(body.comparison.differenceCents, null)
    assert.deepEqual(rpcCalls, [])
  })
})

test("admin: comparar con fecha futura u origen manipulado se rechaza con 400", async () => {
  const r = await routes()
  const simulation = await storedSimulation()
  await withSupabase({ role: "admin", mode: "simulation", simulation }, async (rpcCalls) => {
    assert.equal((await r.compare.POST(request("POST", { tariffId: TARIFF, comparisonDate: "2999-01-01" }), params(SIMULATION))).status, 400)
    assert.equal((await r.compare.POST(request("POST", { tariffId: TARIFF, originCode: "'; drop table x" }), params(SIMULATION))).status, 400)
    assert.equal((await r.compare.POST(request("POST", { tariffId: TARIFF, save: true }), params(SIMULATION))).status, 400)
    assert.deepEqual(rpcCalls, [])
  })
})

test("admin: guardar una comparación envía el vínculo y el detalle; la original no se reescribe", async () => {
  const r = await routes()
  const simulation = await storedSimulation()
  const savedRow = {
    id: "40000000-0000-4000-8000-000000000001", tariff_version_id: TARIFF, rerun_of_simulation_id: SIMULATION, simulation_mode: "automatic",
    service: "paqar_clasico", delivery_mode: "home", destination_province: "C", destination_postal_code: "1193", destination_locality: null,
    zone_code: "Z2", real_weight_g: 500, volumetric_weight_g: 600, billable_weight_g: 600, volume_cm3: 3000, declared_value_cents: 2_500_000,
    carrier_cost_cents: 800_000, logistic_cost_cents: 800_000, bonus_cents: 0, customer_amount_cents: 800_000, created_at: "2026-12-21T12:00:00Z",
  }
  await withSupabase({
    role: "admin", mode: "simulation", simulation,
    rpc: () => Response.json({ simulation: savedRow, observation: null, replayed: false }),
  }, async (rpcCalls) => {
    const response = await r.compare.POST(request("POST", { tariffId: TARIFF, comparisonDate: "2026-03-10", save: true, idempotencyKey: "compare-12345678" }), params(SIMULATION))
    assert.equal(response.status, 201)
    assert.equal(rpcCalls.length, 1)
    const call = rpcCalls[0]
    assert.equal(call.name, "correo_sim_record_simulation")
    assert.equal(call.body.p_rerun_of, SIMULATION)
    const payload = call.body.p_simulation as { comparison: { originalSimulationId: string; comparisonDate: string; differenceCents: number }; input: { quoteDate: string; engineVersion: number } }
    assert.equal(payload.comparison.originalSimulationId, SIMULATION)
    assert.equal(payload.comparison.comparisonDate, "2026-03-10")
    assert.equal(payload.comparison.differenceCents, 0)
    assert.equal(payload.input.quoteDate, "2026-03-10")
    assert.equal(payload.input.engineVersion, 3)
    assert.ok(!rpcCalls.some((item) => /update|delete/i.test(item.name)))
  })
})

// ---------------------------------------------------------------------------
// CA-04: el historial delega filtros, métricas y paginación a la base
// ---------------------------------------------------------------------------

test("admin: historial envía todos los filtros y el cursor a la RPC y devuelve métricas del conjunto completo", async () => {
  const r = await routes()
  const metrics = { count: 2001, meanAbsoluteErrorCents: 10, meanAbsolutePercentErrorBp: 5, maxAbsoluteDifferenceCents: 20, meanDeviationBp: -3, underestimates: 1000, overestimates: 1001, exact: 0 }
  await withSupabase({
    role: "admin",
    rpc: () => Response.json({ total: 2001, metrics, repetitions: { total: 2001, originals: 2000, confirmedRepeats: 1, possibleDuplicates: 0, scenarios: 40 }, weighted: { scenarioCount: 40, meanAbsoluteErrorCents: 12, meanAbsolutePercentErrorBp: 6, meanDeviationBp: -2 }, groups: [{ zoneCode: "Z2", service: "paqar_clasico", deliveryMode: "home", count: 5, overCount: 5, underCount: 0, meanDeviationBp: 450 }], rows: [], nextCursor: null }),
  }, async (rpcCalls) => {
    const query = "from=2026-01-01&to=2026-12-21&provinceCode=B&locality=Ñuñoa%20Viejá&postalCode=1900&zoneCode=Z2&service=paqar_clasico&deliveryMode=home&minWeightG=1&maxWeightG=5000&minVolumeCm3=0&maxVolumeCm3=90000&tariffVersionId=" + TARIFF +
      "&cursorOn=2026-12-01&cursorAt=2026-12-01T10:00:00.123456%2B00:00&cursorId=" + SIMULATION
    const response = await r.observations.GET(request("GET", undefined, { url: `${BASE}/observations?${query}` }))
    assert.equal(response.status, 200)
    assert.equal(rpcCalls.length, 1)
    assert.equal(rpcCalls[0].name, "correo_sim_query_observations")
    assert.deepEqual(rpcCalls[0].body.p_filters, {
      from: "2026-01-01", to: "2026-12-21", postalCode: "1900", provinceCode: "B", locality: "Ñuñoa Viejá", zoneCode: "Z2", service: "paqar_clasico",
      deliveryMode: "home", minWeightG: 1, maxWeightG: 5000, minVolumeCm3: 0, maxVolumeCm3: 90000, tariffVersionId: TARIFF,
    })
    assert.deepEqual(rpcCalls[0].body.p_cursor, { observedOn: "2026-12-01", createdAt: "2026-12-01T10:00:00.123456+00:00", id: SIMULATION })
    const body = await response.json() as { total: number; metrics: typeof metrics; suggestions: unknown[]; repetitions: { confirmedRepeats: number }; weighted: { scenarioCount: number } }
    assert.equal(body.total, 2001)
    assert.deepEqual(body.metrics, metrics)
    assert.equal(body.repetitions.confirmedRepeats, 1)
    assert.equal(body.weighted.scenarioCount, 40)
    assert.equal(body.suggestions.length, 1)
  })
})

// ---------------------------------------------------------------------------
// H-03: entradas inválidas del historial nunca llegan a PostgreSQL
// ---------------------------------------------------------------------------

test("admin: historial con fechas, UUID, números, rangos o cursores inválidos → 400 sin llamar a la RPC", async () => {
  const r = await routes()
  const empty = { total: 0, metrics: { count: 0 }, repetitions: { total: 0, originals: 0, confirmedRepeats: 0, possibleDuplicates: 0, scenarios: 0 }, weighted: { scenarioCount: 0, meanAbsoluteErrorCents: null, meanAbsolutePercentErrorBp: null, meanDeviationBp: null }, groups: [], rows: [], nextCursor: null }
  await withSupabase({ role: "admin", rpc: () => Response.json(empty) }, async (rpcCalls) => {
    const invalid = [
      "tariffVersionId=------------------------------------",
      "tariffVersionId=" + TARIFF.slice(0, 30),
      "from=2026-99-99",
      "to=2026-02-30",
      "from=2026-12-21&to=2026-12-01",
      "minWeightG=abc",
      "minWeightG=10&maxWeightG=5",
      "service=andreani",
      "cursorOn=2026-12-01",
      "cursorOn=2026-12-01&cursorAt=2026-13-01T00:00:00Z&cursorId=" + SIMULATION,
      "cursorOn=2026-12-01&cursorAt=2026-12-01T10:00:00Z&cursorId=------------------------------------",
    ]
    for (const query of invalid) {
      const response = await r.observations.GET(request("GET", undefined, { url: `${BASE}/observations?${query}` }))
      assert.equal(response.status, 400, query)
      const body = await response.json() as { error: string; field: string }
      assert.match(body.error, /Datos inválidos/)
      assert.doesNotMatch(body.error, /invalid input syntax|uuid|date\/time/i, "sin errores internos")
    }
    assert.equal(rpcCalls.length, 0, "ninguna entrada inválida llegó a la base")
    // Válidas: siguen funcionando.
    const ok = await r.observations.GET(request("GET", undefined, { url: `${BASE}/observations?from=2024-02-29&tariffVersionId=${TARIFF.toUpperCase()}` }))
    assert.equal(ok.status, 200)
    assert.equal(rpcCalls.length, 1)
    assert.deepEqual(rpcCalls[0].body.p_filters, { from: "2024-02-29", tariffVersionId: TARIFF })
  })
  // Un error real de la base sigue siendo 500 (sin detalles internos).
  await withSupabase({ role: "admin", rpc: () => Response.json({ code: "XX000", message: "could not read block" }, { status: 500 }) }, async () => {
    const response = await r.observations.GET(request("GET", undefined, { url: `${BASE}/observations` }))
    assert.equal(response.status, 500)
    assert.doesNotMatch(JSON.stringify(await response.json()), /could not read block/)
  })
  // Si una entrada inválida llegara igual a la base, la RPC la rechaza controladamente: 400.
  await withSupabase({ role: "admin", rpc: () => Response.json({ code: "22023", message: "CORREO_SIM_INVALID_FILTERS" }, { status: 400 }) }, async () => {
    const response = await r.observations.GET(request("GET", undefined, { url: `${BASE}/observations` }))
    assert.equal(response.status, 400)
  })
})

// ---------------------------------------------------------------------------
// H-01 / H-04: coherencia de modalidad y observaciones repetidas
// ---------------------------------------------------------------------------

test("admin: cotizar con datos incoherentes con la modalidad → 400 sin cotizar", async () => {
  const r = await routes()
  await withSupabase({ role: "admin", mode: "simulation" }, async (rpcCalls, restCalls) => {
    const cases = [
      { ...manualQuote, simulationMode: "automatic" },
      { ...manualQuote, overrides: { ...manualQuote.overrides, heightCm: null } },
      { ...manualQuote, overrides: null },
    ]
    for (const body of cases) assert.equal((await r.quote.POST(request("POST", body))).status, 400, JSON.stringify(body.overrides))
    assert.deepEqual(rpcCalls, [])
    assert.ok(!restCalls.some((url) => url.pathname.endsWith("/correo_sim_tariff_versions")), "no se leyó la tarifa")
  })
})

test("admin: observación equivalente → 409 informativo; la repetición confirmada se envía explícitamente", async () => {
  const r = await routes()
  const duplicate = { observationId: SIMULATION, simulationId: SIMULATION, observedOn: "2026-12-21", createdAt: "2026-12-21T12:00:00+00:00" }
  await withSupabase({
    role: "admin",
    mode: "simulation",
    rpc: () => Response.json({ code: "P0001", message: "CORREO_SIM_OBSERVATION_POSSIBLE_DUPLICATE", details: JSON.stringify(duplicate), hint: null }, { status: 400 }),
  }, async (rpcCalls) => {
    const observation = { observedAmountCents: 1_178_500, observedOn: "2026-12-21", source: "Cotizador MiCorreo" }
    const response = await r.simulations.POST(request("POST", { quote: manualQuote, idempotencyKey: "sim-dup-12345678", observation }))
    assert.equal(response.status, 409)
    const body = await response.json() as { code: string; error: string; duplicate: typeof duplicate }
    assert.equal(body.code, "OBSERVATION_POSSIBLE_DUPLICATE")
    assert.match(body.error, /21\/12\/2026/)
    assert.deepEqual(body.duplicate, duplicate)
    assert.equal(rpcCalls[0].body.p_observation && (rpcCalls[0].body.p_observation as { confirmRepeat: boolean }).confirmRepeat, false)

    await r.simulations.POST(request("POST", { quote: manualQuote, idempotencyKey: "sim-dup-12345678-r", observation: { ...observation, confirmRepeat: true } }))
    assert.equal((rpcCalls[1].body.p_observation as { confirmRepeat: boolean }).confirmRepeat, true)

    // Detalle ilegible: igual 409, sin datos inventados.
    const observationsRoute = await r.observations.POST(request("POST", { simulationId: SIMULATION, idempotencyKey: "obs-dup-12345678", observation }))
    assert.equal(observationsRoute.status, 409)
  })
})
