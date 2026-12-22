import assert from "node:assert/strict"
import test, { mock } from "node:test"
import { AuthClient } from "@supabase/supabase-js"

import type { MeasurementResponse, PackingConfigResponse, PackingResponse } from "../../packing/api-types.ts"
import type { WeightMeasurement } from "../../packing/types.ts"
import { defaultPackingConfig } from "../../packing/config.ts"
import { testDocument } from "./fixtures.test-support.ts"

// Rutas del armado automático con Supabase simulado a nivel HTTP: roles, datos
// físicos leídos del catálogo, funcionamiento sin tarifas y sin llamadas externas.

const ADMIN = "10000000-0000-4000-8000-000000000001"
const TARIFF = "20000000-0000-4000-8000-000000000001"
const HOST = "packing-simulator.invalid"
const ENV = { NEXT_PUBLIC_SUPABASE_URL: `https://${HOST}`, NEXT_PUBLIC_SUPABASE_ANON_KEY: "test-anon", SUPABASE_SERVICE_ROLE_KEY: "test-service-role-key-with-enough-length" }

const product = (id: number, nombre: string, kg: number | null, l: number, a: number, h: number) => ({
  id, nombre, sku: null, activo: true, precio: 10_000, imagen_principal: `https://${HOST}/img/${id}.png`, categoria_id: 3,
  peso_empaquetado_kg: kg, largo_paquete_cm: l, ancho_paquete_cm: a, alto_paquete_cm: h, producto_variantes: [],
})
const CATALOG = [product(24, "BALANZA DE BAÑO", 0.9, 28, 28, 4), product(1, "ENCENDEDOR", 0.1, 34, 7, 3.5), product(50, "SIN PESO", null, 10, 10, 10), product(60, "PESA", 18, 25, 20, 20)]

interface Options { role?: string; mode?: "disabled" | "simulation"; configError?: string; document?: unknown; verifiedOn?: string; rpc?: () => Response }

async function withSupabase(options: Options, run: (calls: Array<{ method: string; path: string; body: unknown }>) => Promise<void>) {
  const previous = Object.fromEntries(Object.keys(ENV).map((key) => [key, process.env[key]]))
  Object.assign(process.env, ENV)
  const calls: Array<{ method: string; path: string; body: unknown }> = []
  const claims = mock.method(AuthClient.prototype, "getClaims", async () => ({ data: { claims: { sub: ADMIN } }, error: null }))
  const fetchMock = mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    assert.equal(url.hostname, HOST, `llamada externa inesperada a ${url.hostname}`)
    const path = url.pathname.replace("/rest/v1/", "")
    calls.push({ method: init?.method ?? "GET", path, body: init?.body ? JSON.parse(String(init.body)) : null })
    const single = (new Headers(init?.headers).get("accept") ?? "").includes("vnd.pgrst.object")
    const reply = (row: object) => Response.json(single ? row : [row])
    if (path === "profiles") return Response.json({ id: ADMIN, email: null, rol: options.role ?? "admin" })
    if (path === "productos") return Response.json(CATALOG.filter((item) => (url.searchParams.get("id") ?? "").match(/\d+/g)?.includes(String(item.id))))
    if (path === "correo_sim_settings") return reply({ mode: options.mode ?? "disabled", active_tariff_version_id: null, row_version: 1, updated_at: "2026-12-01T00:00:00Z" })
    if (path === "correo_sim_tariff_versions") {
      return reply({ id: TARIFF, family_id: TARIFF, version_number: 1, name: "Tarifa ficticia", status: "published", valid_from: "2026-01-01", valid_until: null, source: null, verified_on: options.verifiedOn ?? null, notes: null, document: testDocument(), based_on_version_id: null, restored_from_version_id: null, row_version: 2, created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-01T00:00:00Z", published_at: "2026-12-01T00:00:00Z" })
    }
    if (path === "packing_sim_config") return options.configError ? Response.json({ code: options.configError, message: "no existe" }, { status: 404 }) : reply({ document: options.document ?? {}, row_version: 4 })
    if (path === "rpc/packing_sim_save_config") return options.rpc?.() ?? Response.json(5)
    return new Response("inesperado", { status: 599 })
  })
  try { await run(calls) } finally {
    claims.mock.restore()
    fetchMock.mock.restore()
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
  }
}

const post = (body: unknown, method = "POST", auth = true) => new Request("http://localhost/api", { method, headers: { "Content-Type": "application/json", ...(auth ? { Authorization: "Bearer test" } : {}) }, body: method === "GET" ? undefined : JSON.stringify(body) })
const body = (items: Array<[number, number]>, extra: object = {}) => ({ items: items.map(([productId, quantity]) => ({ productId, variantId: null, quantity })), mode: "optimized", config: defaultPackingConfig(), ...extra })
const quote = { tariffId: TARIFF, service: "paqar_clasico", deliveryMode: "home", destination: { postalCode: "1193", provinceCode: "C", locality: null } }

test("sólo Admin y Super Admin", async () => {
  const { POST } = await import("../../../app/api/admin/logistics/correo-argentino-simulator/packing/route.ts")
  const config = await import("../../../app/api/admin/logistics/correo-argentino-simulator/packing/config/route.ts")
  for (const role of ["operador", "cliente"]) await withSupabase({ role }, async () => {
    assert.equal((await POST(post(body([[24, 1]])))).status, 403)
    assert.equal((await config.GET(post(null, "GET"))).status, 403)
    assert.equal((await config.PUT(post({}, "PUT"))).status, 403)
  })
  await withSupabase({}, async () => { assert.equal((await POST(post(body([[24, 1]]), "POST", false))).status, 401) })
})

test("cálculo físico sin tarifa ni simulador activo, con datos del catálogo y sin escrituras", async () => {
  const { POST } = await import("../../../app/api/admin/logistics/correo-argentino-simulator/packing/route.ts")
  await withSupabase({}, async (calls) => {
    const response = await POST(post(body([[24, 1], [1, 1]])))
    assert.equal(response.status, 200)
    const data = await response.json() as PackingResponse
    assert.equal(data.plan.status, "ok")
    assert.deepEqual(data.plan.items.map((item) => [item.name, item.weightG]), [["BALANZA DE BAÑO", 900], ["ENCENDEDOR", 100]])
    assert.match(data.plan.items[0].imageUrl!, /24\.png/)
    assert.equal(data.quoteNotice?.code, "NO_TARIFF")
    assert.equal(data.logistics[data.plan.recommendedId!].quote, null)
    assert.equal(data.logistics[data.plan.recommendedId!].billing, null, "sin divisor configurado no hay peso volumétrico")
    assert.ok(calls.every((call) => call.method === "GET"), "no escribe nada")
  })
  await withSupabase({}, async () => {
    const data = await (await POST(post(body([[24, 1]], { quote })))).json() as PackingResponse
    assert.equal(data.plan.status, "ok")
    assert.equal(data.quoteNotice?.code, "SIMULATOR_DISABLED")
  })
})

test("con tarifa: costo, volumétrico y límites propios; varios bultos no se cotizan ni se suman", async () => {
  const { POST } = await import("../../../app/api/admin/logistics/correo-argentino-simulator/packing/route.ts")
  await withSupabase({ mode: "simulation" }, async () => {
    const data = await (await POST(post(body([[24, 1], [1, 1]], { quote })))).json() as PackingResponse
    assert.equal(data.plan.recommendedId, data.plan.alternatives[0].id, "sin tarifa verificada, el costo se muestra pero no decide")
  })
  await withSupabase({ mode: "simulation", verifiedOn: "2026-12-01" }, async () => {
    const data = await (await POST(post(body([[24, 1], [1, 1]], { quote })))).json() as PackingResponse
    const chosen = data.logistics[data.plan.recommendedId!]
    assert.equal(chosen.quote?.status, "quoted", chosen.quote?.message ?? "")
    assert.ok(chosen.quote!.carrierCostCents! > 0)
    assert.ok(chosen.billing![0].volumetricWeightG > 0)
    assert.match(data.plan.limits.source, /Tarifa ficticia/)
    const best = data.plan.alternatives.find((item) => item.id === data.plan.recommendedId)!
    assert.equal(chosen.experimental, true, "sin reglas confirmadas el costo es experimental")
    const costs = data.plan.alternatives.filter((item) => item.kind === "optimized" && item.assessment.level === best.assessment.level && item.unconfirmedSupports <= best.unconfirmedSupports).map((item) => data.logistics[item.id].quote!.carrierCostCents!)
    // Volumétrico y facturable salen de las medidas declarables, las mismas que irían a MiCorreo.
    const [pack] = best.packages
    const divisor = testDocument().packaging.volumetricDivisor!
    assert.equal(chosen.billing![0].volumetricWeightG, Math.ceil((pack.declared.volumeCm3 * 1000) / divisor))
    assert.deepEqual(chosen.miCorreo.ok && [chosen.miCorreo.dimensions.lengthCm, chosen.miCorreo.dimensions.widthCm, chosen.miCorreo.dimensions.heightCm], pack.declared.dims)
    assert.equal(chosen.quote!.carrierCostCents, Math.min(...costs))

    const many = await (await POST(post(body([[60, 8]], { quote })))).json() as PackingResponse
    const parcels = many.logistics[many.plan.recommendedId!]
    assert.ok(parcels.shipment.parcels.length > 1)
    assert.equal(parcels.quote?.carrierCostCents, null)
    assert.match(parcels.quote?.message ?? "", /pendiente de compatibilidad/)

    const incomplete = await (await POST(post(body([[24, 1]], { quote: { ...quote, destination: { postalCode: "", provinceCode: "" } } })))).json() as PackingResponse
    assert.equal(incomplete.quoteNotice?.code, "NO_DESTINATION")
  })
})

test("datos faltantes, producto inexistente y solicitud inválida", async () => {
  const { POST } = await import("../../../app/api/admin/logistics/correo-argentino-simulator/packing/route.ts")
  await withSupabase({}, async () => {
    const data = await (await POST(post(body([[50, 1]])))).json() as PackingResponse
    assert.equal(data.plan.status, "needs_data")
    assert.deepEqual(data.plan.items[0].missing, ["weightG"])
    assert.equal((await POST(post(body([[999, 1]])))).status, 422)
    assert.equal((await POST(post(body([[24, 0]])))).status, 400)
    assert.equal((await POST(post({ ...body([[24, 1]]), config: null }))).status, 400)
  })
})

test("configuración: sin la migración usa el navegador; con ella guarda con actor de la sesión y versión", async () => {
  const { GET, PUT } = await import("../../../app/api/admin/logistics/correo-argentino-simulator/packing/config/route.ts")
  await withSupabase({ configError: "PGRST205", rpc: () => Response.json({ code: "PGRST202", message: "x" }, { status: 404 }) }, async () => {
    const data = await (await GET(post(null, "GET"))).json() as PackingConfigResponse
    assert.deepEqual([data.storage, data.rowVersion, data.config], ["browser", null, defaultPackingConfig()])
    assert.deepEqual(data.owner, { adminId: ADMIN, context: "packing-simulator" })
    assert.equal((await PUT(post({ config: defaultPackingConfig(), rowVersion: 1 }, "PUT"))).status, 503)
  })
  await withSupabase({}, async (calls) => {
    const data = await (await GET(post(null, "GET"))).json() as PackingConfigResponse
    assert.deepEqual([data.storage, data.rowVersion], ["database", 4])
    const saved = await PUT(post({ config: defaultPackingConfig(), rowVersion: 4, actorId: "otro" }, "PUT"))
    assert.equal((await saved.json() as PackingConfigResponse).rowVersion, 5)
    const rpc = calls.find((call) => call.path.startsWith("rpc/"))!.body as Record<string, unknown>
    assert.deepEqual([rpc.p_actor_id, rpc.p_expected_row_version], [ADMIN, 4])
  })
  await withSupabase({ rpc: () => Response.json({ code: "P0001", message: "PACKING_VERSION_CONFLICT" }, { status: 400 }) }, async () => {
    assert.equal((await PUT(post({ config: defaultPackingConfig(), rowVersion: 4 }, "PUT"))).status, 409)
  })
})

test("P1-01 errores de configuración diferenciados: sólo la tabla inexistente habilita el modo navegador", async () => {
  const { GET, PUT } = await import("../../../app/api/admin/logistics/correo-argentino-simulator/packing/config/route.ts")
  const log = mock.method(console, "error", () => {})
  try {
    for (const [configError, status, reason] of [["42501", 403, "permission"], ["57P03", 503, "connection"], ["XX000", 500, "unexpected"]] as const) {
      await withSupabase({ configError }, async () => {
        const response = await GET(post(null, "GET"))
        assert.deepEqual([response.status, (await response.json() as { reason: string }).reason], [status, reason])
      })
    }
    await withSupabase({ document: { schemaVersion: 2, boxes: "roto" } }, async (calls) => {
      assert.equal((await (await GET(post(null, "GET"))).json() as { reason: string }).reason, "invalid_document")
      assert.equal((await PUT(post({ config: defaultPackingConfig(), rowVersion: 4 }, "PUT"))).status, 500)
      assert.ok(!calls.some((call) => call.path.startsWith("rpc/")), "un documento dañado no se pisa")
    })
  } finally { log.mock.restore() }
})

type SavedConfig = { p_document: ReturnType<typeof defaultPackingConfig> }
const savedMeasurements = (calls: Array<{ path: string; body: unknown }>) => (calls.find((call) => call.path.startsWith("rpc/"))!.body as SavedConfig).p_document.measurements
const stored = (id: string, extra: object = {}) => ({
  id, signature: `p3:${id}`, composition: "1:-x1", label: "Guardada", weightG: 500, outer: null, boxLabel: null, materials: null, method: "declared" as const, origin: "server" as const, active: true,
  recordedAt: "2026-12-01T00:00:00.000Z", recordedBy: "otra@beyonix.test", estimate: null, ...extra,
})

test("N2 guardar la configuración no permite inventar, alterar ni borrar mediciones: sólo dejar de usarlas", async () => {
  const { PUT } = await import("../../../app/api/admin/logistics/correo-argentino-simulator/packing/config/route.ts")
  const [one, two] = [stored("uno"), stored("dos")]
  await withSupabase({ document: { ...defaultPackingConfig(), measurements: [one, two] } }, async (calls) => {
    const forged = stored("falsa", { method: "instrument", recordedAt: "2020-01-01T00:00:00.000Z", recordedBy: "falso" })
    await PUT(post({ config: { ...defaultPackingConfig(), measurements: [{ ...one, weightG: 1, recordedBy: "falso", active: false }, forged] }, rowVersion: 4 }, "PUT"))
    const saved = savedMeasurements(calls)
    assert.deepEqual(saved.slice(0, 2), [{ ...one, active: false }, two], "ni cambia el peso ni desaparece la omitida")
    assert.deepEqual([saved[2].origin, saved[2].method], ["imported", "declared"])
    assert.notEqual(saved[2].recordedBy, "falso")
    assert.ok(Date.parse(saved[2].recordedAt) > Date.parse("2026-01-01"))
  })
})

test("N2 registrar una medición: la firma, la fecha y el autor salen del servidor", async () => {
  const { POST } = await import("../../../app/api/admin/logistics/correo-argentino-simulator/packing/route.ts")
  const record = (await import("../../../app/api/admin/logistics/correo-argentino-simulator/packing/measurements/route.ts")).POST
  const request = body([[24, 1], [1, 1]])
  const calculate = async (input: object = request) => { const { plan } = await (await POST(post(input))).json() as PackingResponse; const alternative = plan.alternatives.find((item) => item.id === plan.recommendedId)!; return { plan, alternative, pack: alternative.packages[0] } }
  const measurement = (pack: { signature: string; weightG: number }, alternativeId: string, extra: object = {}) => ({ request, alternativeId, packageIndex: 1, signature: pack.signature, weightG: pack.weightG + 40, outer: [37.5, 36.5, 10.4], materials: "  papel   kraft ", confirmed: true, rowVersion: 4, ...extra })

  let document: unknown = {}
  await withSupabase({}, async (calls) => {
    const { alternative, pack } = await calculate()
    const response = await record(post(measurement(pack, alternative.id, { method: "instrument", recordedBy: "falso", origin: "imported" })))
    assert.equal(response.status, 200)
    const data = await response.json() as MeasurementResponse
    assert.equal(data.saved?.rowVersion, 5)
    const [saved] = savedMeasurements(calls)
    assert.deepEqual([saved.signature, saved.weightG, saved.outer, saved.materials, saved.method, saved.origin, saved.active], [pack.signature, pack.weightG + 40, [37.5, 36.5, 10.4], "papel kraft", "declared", "server", true])
    assert.notEqual(saved.recordedBy, "falso")
    assert.equal(saved.estimate?.weight.boxG, pack.weight.boxG)
    document = (calls.find((call) => call.path.startsWith("rpc/"))!.body as SavedConfig).p_document

    const rejected: Array<[object, number]> = [
      [{ signature: "p3:otra" }, 422], [{ alternativeId: "no-existe" }, 422], [{ packageIndex: 9 }, 422], [{ weightG: 1000 }, 400], [{ outer: [10, 10, 10] }, 400], [{ outer: [10, 10] }, 400], [{ confirmed: false }, 400], [{ rowVersion: 3 }, 409],
    ]
    const writes = calls.filter((call) => call.path.startsWith("rpc/")).length
    for (const [extra, status] of rejected) assert.equal((await record(post(measurement(pack, alternative.id, extra)))).status, status, JSON.stringify(extra))
    assert.equal(calls.filter((call) => call.path.startsWith("rpc/")).length, writes, "un rechazo no escribe")
  })
  // Con la medición guardada se usa sola; una que sólo mande el navegador no se mira.
  await withSupabase({ document }, async () => {
    const { pack } = await calculate()
    assert.deepEqual([pack.packagingWeightSource, pack.declared.dims], ["measured", [38, 37, 11]])
  })
  await withSupabase({}, async () => {
    const { pack } = await calculate({ ...request, config: document })
    assert.equal(pack.packagingWeightSource, "estimated")
  })
  // Sin la tabla no hay dónde guardar: el servidor calcula la firma, pero la medición es local.
  await withSupabase({ configError: "PGRST205" }, async (calls) => {
    const { alternative, pack } = await calculate()
    const data = await (await record(post(measurement(pack, alternative.id, { rowVersion: null })))).json() as MeasurementResponse
    assert.deepEqual([data.saved, data.measurement.signature, data.measurement.origin], [null, pack.signature, "local"])
    assert.ok(calls.every((call) => call.method === "GET"))
    assert.equal((await calculate({ ...request, config: { ...defaultPackingConfig(), measurements: [data.measurement] } })).pack.packagingWeightSource, "local")
  })
  for (const role of ["operador", "cliente"]) await withSupabase({ role }, async () => { assert.equal((await record(post({}))).status, 403) })
})

test("P2-N2-01 una medición del navegador nunca figura como registrada por el servidor, y al migrar pasa al historial", async () => {
  const { POST } = await import("../../../app/api/admin/logistics/correo-argentino-simulator/packing/route.ts")
  const { PUT } = await import("../../../app/api/admin/logistics/correo-argentino-simulator/packing/config/route.ts")
  const missing = { configError: "PGRST205" }
  // Caso de la auditoría: firma válida y peso inventado, declarado como del servidor y de un equipo.
  let forged: WeightMeasurement = stored("inventada")
  // Con 500 g de más el armado queda "para revisar" y se recomienda otro: se mira siempre el armado medido.
  const calculate = async (config: object) => {
    const data = await (await POST(post(body([[24, 1], [1, 1]], { config })))).json() as PackingResponse
    const alternative = data.plan.alternatives.find((item) => (forged.signature === "p3:inventada" ? item.id === data.plan.recommendedId : item.packages[0].signature === forged.signature))!
    return { pack: alternative.packages[0], logistics: data.logistics[alternative.id], recommended: alternative.id === data.plan.recommendedId }
  }
  await withSupabase(missing, async () => {
    const { pack } = await calculate(defaultPackingConfig())
    assert.equal(pack.weightG, 1483)
    forged = { ...forged, signature: pack.signature, composition: pack.composition, weightG: 1983 }
    for (const extra of [{}, { method: "instrument" }, { origin: "local" }]) {
      const local = await calculate({ ...defaultPackingConfig(), measurements: [{ ...forged, ...extra }] })
      assert.equal(local.pack.weightG, 1983, "el modo experimental local sigue funcionando")
      assert.deepEqual([local.pack.packagingWeightSource, local.pack.weight.measured?.origin, local.pack.weight.measured?.method], ["local", "local", "declared"])
      assert.deepEqual([local.logistics.experimental, local.logistics.shipment.parcels[0].estimated], [true, true], "no cuenta como dato comprobado")
    }
    // Con una diferencia creíble llega a ser la recomendada: también ahí figura como local.
    const near = await calculate({ ...defaultPackingConfig(), measurements: [{ ...forged, weightG: 1523 }] })
    assert.deepEqual([near.recommended, near.pack.weightG, near.pack.packagingWeightSource], [true, 1523, "local"])
    // Un producto en su propio embalaje tampoco pasa a ser un dato comprobado.
    const data = await (await POST(post(body([[24, 1]])))).json() as PackingResponse
    const own = data.plan.alternatives.find((item) => item.id === data.plan.recommendedId)!.packages[0]
    const again = await (await POST(post(body([[24, 1]], { config: { ...defaultPackingConfig(), measurements: [{ ...forged, signature: own.signature, composition: own.composition }] } })))).json() as PackingResponse
    const alone = again.plan.alternatives.find((item) => item.id === again.plan.recommendedId)!
    assert.deepEqual([alone.packages[0].packagingWeightSource, again.logistics[alone.id].experimental], ["local", true])
  })

  // Con la tabla aplicada y vacía: la del navegador no se usa.
  const local = { ...defaultPackingConfig(), measurements: [forged] }
  let document: ReturnType<typeof defaultPackingConfig> | undefined
  await withSupabase({}, async (calls) => {
    const { pack } = await calculate(local)
    assert.deepEqual([pack.weightG, pack.packagingWeightSource, pack.weight.measured], [1483, "estimated", null])
    // Importar la copia local la conserva, como historial.
    assert.equal((await PUT(post({ config: local, rowVersion: 4 }, "PUT"))).status, 200)
    document = (calls.find((call) => call.path.startsWith("rpc/"))!.body as SavedConfig).p_document
    assert.deepEqual(document.measurements.map((item) => [item.id, item.weightG, item.origin]), [["inventada", 1983, "imported"]])
  })
  await withSupabase({ document }, async () => {
    const { pack } = await calculate(local)
    assert.deepEqual([pack.weightG, pack.packagingWeightSource], [1483, "estimated"])
    assert.match(pack.obsoleteMeasurement?.reasons.join() ?? "", /no se registró en este sistema/)
  })
  // Una registrada en la base sí es del servidor; un "local" escrito en la base no se aplica.
  await withSupabase({ document: { ...defaultPackingConfig(), measurements: [forged] } }, async () => {
    const { pack } = await calculate(defaultPackingConfig())
    assert.deepEqual([pack.weightG, pack.packagingWeightSource, pack.weight.measured?.origin], [1983, "measured", "server"])
  })
  await withSupabase({ document: { ...defaultPackingConfig(), measurements: [{ ...forged, origin: "local" }] } }, async () => {
    assert.equal((await calculate(local)).pack.packagingWeightSource, "estimated")
  })
  // La base existe pero falla: no se cae en las del navegador.
  await withSupabase({ configError: "08006" }, async () => { assert.equal((await calculate(local)).pack.packagingWeightSource, "estimated") })
})

test("cálculo parcial: se simula lo completo, pero nunca se cotiza", async () => {
  const { POST } = await import("../../../app/api/admin/logistics/correo-argentino-simulator/packing/route.ts")
  await withSupabase({ mode: "simulation" }, async () => {
    const data = await (await POST(post(body([[24, 1], [50, 1]], { quote })))).json() as PackingResponse
    assert.equal(data.plan.partial, true)
    const chosen = data.logistics[data.plan.recommendedId!]
    assert.deepEqual([chosen.quote?.status, chosen.quote?.carrierCostCents, chosen.experimental], ["unavailable", null, true])
  })
})
