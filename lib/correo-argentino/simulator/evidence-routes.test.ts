import assert from "node:assert/strict"
import test, { mock } from "node:test"
import { AuthClient } from "@supabase/supabase-js"

import type { PackingResponse } from "../../packing/api-types.ts"
import { defaultPackingConfig } from "../../packing/config.ts"
import type { AutoTariffPreview, AutoTariffResponse, EvidenceResponse, OverviewResponse, TariffDetailResponse } from "./api-types.ts"
import { buildBaselineTariff } from "./baseline.ts"
import { ADMIN, SUPER, setMode, setStatus, setup } from "./db.test-support.ts"
import { evidenceSuggestions } from "./evidence.ts"

// Rutas reales contra la migración real en PGlite: el cliente de Supabase habla
// con un PostgREST mínimo. Sin red.

const HOST = "correo-evidence.invalid"
const ENV = { NEXT_PUBLIC_SUPABASE_URL: `https://${HOST}`, NEXT_PUBLIC_SUPABASE_ANON_KEY: "anon", SUPABASE_SERVICE_ROLE_KEY: "service" }
const API = "../../../app/api/admin/logistics/correo-argentino-simulator"
const PRODUCT = { id: 1, nombre: "CAJA", sku: null, activo: true, precio: 1000, imagen: null, categoria_id: null, peso_empaquetado_kg: 1, largo_paquete_cm: 20, ancho_paquete_cm: 15, alto_paquete_cm: 10, producto_variantes: [] }

type Database = Awaited<ReturnType<typeof setup>>
async function withApi(run: (db: Database) => Promise<void>, role = "admin") {
  const previous = Object.fromEntries(Object.keys(ENV).map((name) => [name, process.env[name]]))
  Object.assign(process.env, ENV)
  const db = await setup()
  const claims = mock.method(AuthClient.prototype, "getClaims", async () => ({ data: { claims: { sub: ADMIN, email: "admin@beyonix.test" } }, error: null }))
  const fetchMock = mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    assert.equal(url.hostname, HOST, "ninguna llamada externa")
    const path = url.pathname.replace("/rest/v1/", "")
    const single = (new Headers(init?.headers).get("accept") ?? "").includes("vnd.pgrst.object")
    const reply = (rows: unknown[]) => Response.json(single ? rows[0] ?? null : rows, { headers: { "content-range": `0-0/${rows.length}` } })
    if (path === "profiles") return Response.json({ id: ADMIN, email: "admin@beyonix.test", rol: role })
    if (path === "productos") return Response.json([PRODUCT])
    if (path === "packing_sim_config") return reply([{ document: {}, row_version: 1 }])
    if (path.startsWith("rpc/")) {
      const args = Object.entries(JSON.parse(String(init?.body)) as Record<string, unknown>)
      const list = args.map(([name], index) => `${name} => $${index + 1}`).join(", ")
      try {
        const { rows } = await db.query<{ r: unknown }>(`select to_jsonb(public.${path.slice(4)}(${list})) as r`, args.map(([, value]) => (value !== null && typeof value === "object" ? JSON.stringify(value) : value)))
        return Response.json(rows[0].r)
      } catch (error) {
        return Response.json({ code: "P0001", message: error instanceof Error ? error.message : "error" }, { status: 400 })
      }
    }
    if (!/^correo_sim_(settings|tariff_versions|simulations|observations)$/.test(path)) return new Response("inesperado", { status: 599 })
    const id = url.searchParams.get("id")?.replace("eq.", "")
    const order = path === "correo_sim_tariff_versions" ? " order by updated_at desc" : ""
    const { rows } = await db.query<{ r: unknown }>(`select to_jsonb(t) as r from (select * from public.${path}${id && path !== "correo_sim_settings" ? " where id = $1" : ""}${order}) t`, id && path !== "correo_sim_settings" ? [id] : [])
    return reply(rows.map((row) => row.r))
  })
  try { await run(db) } finally {
    claims.mock.restore()
    fetchMock.mock.restore()
    await db.close()
    for (const [name, value] of Object.entries(previous)) { if (value === undefined) delete process.env[name]; else process.env[name] = value }
  }
}

const request = (body?: unknown, method = body === undefined ? "GET" : "POST", auth = true) =>
  new Request("http://localhost/api", { method, headers: { "Content-Type": "application/json", ...(auth ? { Authorization: "Bearer t" } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) })
async function json<T>(response: Response, status = 200): Promise<T> {
  const text = await response.text()
  assert.equal(response.status, status, text)
  return JSON.parse(text) as T
}
const routes = async () => ({
  auto: await import(`${API}/auto-tariff/route.ts`) as typeof import("../../../app/api/admin/logistics/correo-argentino-simulator/auto-tariff/route.ts"),
  evidence: await import(`${API}/evidence/route.ts`) as typeof import("../../../app/api/admin/logistics/correo-argentino-simulator/evidence/route.ts"),
  suggestions: await import(`${API}/evidence/suggestions/route.ts`) as typeof import("../../../app/api/admin/logistics/correo-argentino-simulator/evidence/suggestions/route.ts"),
  tariffs: await import(`${API}/tariffs/route.ts`) as typeof import("../../../app/api/admin/logistics/correo-argentino-simulator/tariffs/route.ts"),
  tariff: await import(`${API}/tariffs/[id]/route.ts`) as typeof import("../../../app/api/admin/logistics/correo-argentino-simulator/tariffs/[id]/route.ts"),
  packing: await import(`${API}/packing/route.ts`) as typeof import("../../../app/api/admin/logistics/correo-argentino-simulator/packing/route.ts"),
  overview: await import(`${API}/route.ts`) as typeof import("../../../app/api/admin/logistics/correo-argentino-simulator/route.ts"),
})
type Routes = Awaited<ReturnType<typeof routes>>
const generate = async (r: Routes, status: number, newVersion = false) => json<AutoTariffResponse>(await r.auto.POST(request({ newVersion })), status)
const count = async (db: Database) => (await db.query<{ n: number }>("select count(*)::int as n from public.correo_sim_tariff_versions")).rows[0].n
const params = (id: string) => ({ params: Promise.resolve({ id }) })
const metadataOf = ({ name, validFrom, validUntil, source, verifiedOn, notes }: TariffDetailResponse["tariff"]) => ({ name, validFrom, validUntil, source, verifiedOn, notes })

let sequence = 0
const observation = (values: object = {}) => ({
  id: `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`, service: "paqar_clasico", deliveryMode: "home", postalCode: "3000", provinceCode: "S", locality: "Santa Fe",
  dims: [20, 15, 10], weightG: 1000, contentValueCents: null, observedCents: 1_084_100, observedOn: "2026-12-22", source: "MiCorreo", notes: null, ...values,
})

test("permisos: sin sesión 401, otros roles 403, sin leer ni escribir tarifas", async () => {
  const r = await routes()
  const calls = (auth: boolean) => [r.auto.GET(request(undefined, "GET", auth)), r.auto.POST(request({ newVersion: false }, "POST", auth)), r.evidence.POST(request({}, "POST", auth)), r.suggestions.POST(request({}, "POST", auth))]
  await withApi(async (db) => { for (const response of await Promise.all(calls(false))) assert.equal(response.status, 401); assert.equal(await count(db), 0) })
  for (const role of ["operador", "cliente"]) await withApi(async (db) => { for (const response of await Promise.all(calls(true))) assert.equal(response.status, 403); assert.equal(await count(db), 0) }, role)
})

test("generar: la vista previa no escribe, repetir no duplica y una versión editada no se pisa", async () => {
  const r = await routes()
  await withApi(async (db) => {
    const preview = await json<AutoTariffPreview>(await r.auto.GET(request()))
    assert.deepEqual([preview.reproduction, preview.existing, preview.document.rates.length], [{ total: 43, exact: 43 }, null, 20])
    assert.equal(await count(db), 0)

    const first = await generate(r, 201)
    assert.deepEqual([first.tariff.status, first.tariff.versionNumber, first.tariff.document], ["draft", 1, preview.document], "persiste exactamente lo mostrado")
    const again = await Promise.all([generate(r, 200), generate(r, 200, true)])
    assert.deepEqual(again.map((item) => [item.created, item.tariff.id]), [[false, first.tariff.id], [false, first.tariff.id]])
    assert.equal(await count(db), 1)
    assert.equal((await json<OverviewResponse>(await r.overview.GET(request()))).tariffs[0].automatic, true)

    // Editar un importe con el editor de siempre: la evidencia enviada por el navegador se ignora.
    const document = { ...first.tariff.document, rates: first.tariff.document.rates.map((rate, index) => (index ? rate : { ...rate, baseCents: 950_000 })), evidence: { schemaVersion: 1, baseline: null, cases: [] } }
    const edited = await json<TariffDetailResponse>(await r.tariff.PATCH(request({ expectedRowVersion: first.tariff.rowVersion, metadata: metadataOf(first.tariff), document }, "PATCH"), params(first.tariff.id)))
    assert.equal(edited.tariff.document.rates[0].baseCents, 950_000)
    assert.equal(edited.tariff.document.evidence?.cases.length, 49)

    assert.equal((await json<AutoTariffPreview>(await r.auto.GET(request()))).existing?.unchanged, false)
    assert.equal((await generate(r, 200)).tariff.id, first.tariff.id, "sin pedirlo, no crea otra")
    const second = await generate(r, 201, true)
    assert.deepEqual([second.tariff.versionNumber, second.tariff.familyId, second.tariff.document.rates[0].baseCents], [2, first.tariff.familyId, 904_100])
    assert.equal((await json<TariffDetailResponse>(await r.tariff.GET(request(), params(first.tariff.id)))).tariff.document.rates[0].baseCents, 950_000, "la anterior queda como estaba")
    assert.equal((await generate(r, 200, true)).created, false)
    assert.equal(await count(db), 2)

    // Restaurar la versión 1, ya publicada, conserva su contenido y su respaldo.
    await setStatus(db, edited.tariff.id, edited.tariff.rowVersion, "published")
    const restored = await json<TariffDetailResponse>(await r.tariffs.POST(request({ kind: "restore", sourceId: first.tariff.id, metadata: metadataOf(first.tariff), idempotencyKey: "restaurar-0001" })), 201)
    assert.deepEqual([restored.tariff.document.rates[0].baseCents, restored.tariff.document.evidence?.cases.length], [950_000, 49])
  })
})

test("generar a la vez desde dos pestañas deja un solo tarifario", async () => {
  const r = await routes()
  await withApi(async (db) => {
    const results = await Promise.all([1, 2, 3].map(async () => { const response = await r.auto.POST(request({ newVersion: false })); assert.ok(response.ok); return await response.json() as AutoTariffResponse }))
    assert.equal(new Set(results.map((item) => item.tariff.id)).size, 1)
    assert.equal(await count(db), 1)
  })
})

test("registrar: compara sin guardar, guarda una vez, no toca precios y propone la zona recién con dos escalones", async () => {
  const r = await routes()
  await withApi(async () => {
    const { tariff } = await generate(r, 201)
    const post = async <T,>(body: object, status = 200) => json<T>(await r.evidence.POST(request({ tariffId: tariff.id, ...body })), status)
    const read = async () => (await json<TariffDetailResponse>(await r.tariff.GET(request(), params(tariff.id)))).tariff

    const first = observation()
    const compared = await post<EvidenceResponse>({ observation: first, save: false })
    assert.deepEqual([compared.saved, compared.comparison.estimatedCents, compared.comparison.cause.code], [null, null, "compatible_zone"])
    assert.equal((await read()).rowVersion, tariff.rowVersion)

    // Rol, estimación y autor enviados por el navegador no valen.
    await post({ observation: { ...first, role: "construction", estimatedCents: 5, recordedBy: "otro" }, save: true })
    await post({ observation: first, save: true })
    const stored = (await read()).document.evidence!.cases.at(-1)!
    assert.deepEqual([stored.role, stored.estimatedCents, stored.recordedBy], ["validation", null, "admin@beyonix.test"])
    assert.equal((await read()).document.evidence!.cases.length, 50, "un reintento no duplica")
    await post({ observation: observation(), save: true }, 409)
    await post({ observation: observation({ observedOn: "2999-01-01" }) }, 400)
    await post({ observation: observation({ observedCents: 0 }) }, 400)
    await post({ observation: observation({ id: "base-01" }) }, 400)

    let current = await read()
    assert.deepEqual(current.document.geoRules, tariff.document.geoRules)
    const [hint] = evidenceSuggestions(current.document)
    const accept = (ids: string[], rowVersion: number) => r.suggestions.POST(request({ tariffId: tariff.id, expectedRowVersion: rowVersion, ids }))
    await json(await accept([hint.id], current.rowVersion), 409)

    await post({ observation: observation({ weightG: 3000, observedCents: 1_178_500 }), save: true })
    current = await read()
    const [ready] = evidenceSuggestions(current.document)
    assert.equal(ready.ready, true)
    await json(await accept([ready.id], current.rowVersion - 1), 409)
    const applied = await json<TariffDetailResponse>(await accept([ready.id], current.rowVersion))
    assert.deepEqual([applied.tariff.status, applied.tariff.document.geoRules.length], ["draft", 7])
  })
})

test("registrar sobre una tarifa publicada escribe en un borrador nuevo y la publicada no cambia", async () => {
  const r = await routes()
  await withApi(async (db) => {
    const { tariff } = await generate(r, 201)
    await setStatus(db, tariff.id, tariff.rowVersion, "published")
    const post = async () => json<EvidenceResponse>(await r.evidence.POST(request({ tariffId: tariff.id, observation: observation({ weightG: 1000 + sequence }), save: true })))
    const [first, second] = [await post(), await post()]
    assert.deepEqual([first.saved?.versionNumber, first.saved?.otherVersion, second.saved?.tariffId], [2, true, first.saved?.tariffId])
    assert.equal(await count(db), 2)
    const cases = async (id: string) => (await json<TariffDetailResponse>(await r.tariff.GET(request(), params(id)))).tariff.document.evidence!.cases.length
    assert.deepEqual([await cases(tariff.id), await cases(first.saved!.tariffId)], [49, 51])
  })
})

const stored = async (r: Routes, id: string) => (await json<TariffDetailResponse>(await r.tariff.GET(request(), params(id)))).tariff
const record = (r: Routes, tariffId: string, item: object) => r.evidence.POST(request({ tariffId, observation: item, save: true }))

test("idempotencia: mismo ID y contenido equivalente → éxito; cualquier dato distinto → 409 sin escribir", async () => {
  const r = await routes()
  await withApi(async (db) => {
    const { tariff } = await generate(r, 201)
    const item = observation({ locality: "Córdoba", notes: "Primera" })
    await json(await record(r, tariff.id, item))
    const before = await stored(r, tariff.id)
    const retry = await json<EvidenceResponse>(await record(r, tariff.id, { ...item, dims: [10, 20, 15], locality: " Co\u0301rdoba " }))
    assert.equal(retry.saved?.tariffId, tariff.id)
    const changes = [{ service: "paqar_expreso" }, { deliveryMode: "branch" }, { postalCode: "3001" }, { provinceCode: "X" }, { locality: "Otra" }, { dims: [20, 15, 11] }, { weightG: 1001 }, { contentValueCents: 100 }, { observedCents: 1_084_200 }, { observedOn: "2026-12-21" }, { source: "Otra" }, { notes: "Segunda" }]
    for (const change of changes) {
      const body = await json<{ error: string; saved?: unknown }>(await record(r, tariff.id, { ...item, ...change }), 409)
      assert.match(body.error, /datos distintos/, JSON.stringify(change))
      assert.equal(body.saved, undefined)
    }
    assert.deepEqual(await stored(r, tariff.id), before, "nada se sobrescribió ni cambió de versión")

    // Publicada: ni el reintento ni el conflicto crean una versión.
    await setStatus(db, tariff.id, before.rowVersion, "published")
    assert.equal((await json<EvidenceResponse>(await record(r, tariff.id, item))).saved?.otherVersion, false)
    await json(await record(r, tariff.id, { ...item, observedCents: 1_084_200 }), 409)
    assert.equal(await count(db), 1)
  })
})

test("concurrencia: reintentos iguales guardan uno, contenidos opuestos dejan un ganador y observaciones distintas no se pisan", async () => {
  const r = await routes()
  await withApi(async (db) => {
    const { tariff } = await generate(r, 201)
    const statuses = async (id: string, items: object[]) => (await Promise.all(items.map((item) => record(r, id, item)))).map((response) => response.status).sort()
    const equal = observation()
    assert.deepEqual(await statuses(tariff.id, [equal, equal, equal]), [200, 200, 200])
    const opposed = observation({ weightG: 1500 })
    assert.deepEqual(await statuses(tariff.id, [opposed, { ...opposed, observedCents: 1_116_100 }]), [200, 409])
    assert.deepEqual(await statuses(tariff.id, [1, 2, 3].map((n) => observation({ weightG: 2000 + n }))), [200, 200, 200])
    let current = await stored(r, tariff.id)
    assert.equal(current.document.evidence!.cases.length, 49 + 5)
    assert.equal(new Set(current.document.evidence!.cases.map((item) => item.id)).size, 54)

    // Sobre una publicada, todas terminan en el mismo borrador nuevo.
    await setStatus(db, tariff.id, current.rowVersion, "published")
    assert.deepEqual(await statuses(tariff.id, [1, 2, 3].map((n) => observation({ weightG: 2100 + n }))), [200, 200, 200])
    assert.equal(await count(db), 2)
    const [draft] = (await json<OverviewResponse>(await r.overview.GET(request()))).tariffs.filter((item) => item.status === "draft")
    assert.equal((await stored(r, draft.id)).document.evidence!.cases.length, 57)
    current = await stored(r, tariff.id)
    assert.equal(current.document.evidence!.cases.length, 54)
  })
})

/** Tarifario como lo creaba el generador antes de las validaciones independientes. */
async function legacy(db: Database, actor = ADMIN) {
  const { metadata, document } = buildBaselineTariff()
  const old = { ...document, evidence: { ...document.evidence!, cases: document.evidence!.cases.filter((item) => item.role !== "validation") }, rates: document.rates.map((rate, index) => (index ? rate : { ...rate, baseCents: 950_000 })) }
  const notes = `${metadata.notes} Córdoba y Salta: los escalones de 2 y 5 kg se infieren de CABA y Mendoza.`
  const { rows } = await db.query<{ r: { id: string; row_version: number } }>("select to_jsonb(public.correo_sim_create_tariff_version($1, 'new', null, $2::jsonb, $3::jsonb, $4)) as r", [actor, JSON.stringify({ ...metadata, notes }), JSON.stringify(old), "auto-rosario17-clasico-domicilio-2026-12"])
  return rows[0].r
}

test("tarifario generado antes: suma las 5 validaciones una vez y conserva los importes editados", async () => {
  const r = await routes()
  await withApi(async (db) => {
    const old = await legacy(db, SUPER)
    const before = await stored(r, old.id)
    const preview = await json<AutoTariffPreview>(await r.auto.GET(request()))
    assert.deepEqual([preview.existing?.unchanged, preview.existing?.missingValidations, preview.validation], [false, 5, { total: 5, exact: 5 }])
    assert.deepEqual(await stored(r, old.id), before, "la vista previa no escribe")

    const results = await Promise.all([generate(r, 200), generate(r, 200)])
    assert.equal(results.reduce((sum, item) => sum + item.validationsAdded, 0), 5, "a la vez, se agregan una sola vez")
    const after = await stored(r, old.id)
    assert.deepEqual({ ...after.document, evidence: null }, { ...before.document, evidence: null })
    assert.deepEqual(after.document.evidence!.cases.slice(0, 44), before.document.evidence!.cases, "la procedencia histórica queda igual")
    assert.equal(after.document.evidence!.cases.length, 49)
    assert.doesNotMatch(after.notes!, /se infieren/)
    assert.equal((await generate(r, 200)).validationsAdded, 0)
    assert.equal(await count(db), 1)
  })
})

test("tarifario publicado antes: queda inmutable y las validaciones van a un único borrador", async () => {
  const r = await routes()
  await withApi(async (db) => {
    const old = await legacy(db)
    await setStatus(db, old.id, old.row_version, "published")
    const before = await stored(r, old.id)
    const result = await generate(r, 200)
    assert.deepEqual([result.validationsAdded, result.tariff.versionNumber, result.tariff.status, result.tariff.document.rates[0].baseCents], [5, 2, "draft", 950_000])
    await generate(r, 200)
    assert.deepEqual(await stored(r, old.id), before)
    assert.equal(await count(db), 2)
  })
})

test("armado automático: producto → zona, escalón, importe y procedencia; sin cobertura no hay costo", async () => {
  const r = await routes()
  await withApi(async (db) => {
    const { tariff } = await generate(r, 201)
    await setMode(db, "simulation", 1)
    const pack = async (postalCode: string, provinceCode: string, quantity = 1) => {
      const data = await json<PackingResponse>(await r.packing.POST(request({
        items: [{ productId: 1, variantId: null, quantity }], mode: "optimized", config: defaultPackingConfig(),
        quote: { tariffId: tariff.id, service: "paqar_clasico", deliveryMode: "home", destination: { postalCode, provinceCode, locality: null } },
      })))
      const chosen = data.plan.alternatives.find((item) => item.id === data.plan.recommendedId)!
      return { chosen, logistics: data.logistics[chosen.id] }
    }
    const { chosen, logistics } = await pack("1193", "C")
    const [billing] = logistics.billing!
    assert.equal(billing.billableWeightG, Math.max(chosen.packages[0].declared.weightG, billing.volumetricWeightG))
    assert.equal(logistics.quote?.status, "quoted", logistics.quote?.message ?? "")
    const { detail, zoneName, carrierCostCents, evidence } = logistics.quote!
    assert.ok(detail!.minWeightG < billing.billableWeightG && billing.billableWeightG <= detail!.maxWeightG)
    assert.equal(zoneName, "Zona 2")
    assert.equal(carrierCostCents, tariff.document.rates.find((rate) => rate.id === detail!.rateId)!.baseCents)
    assert.match(evidence!.level, /observed|deduced/)
    assert.equal(logistics.experimental, true, "un borrador nunca se muestra como confirmado")
    assert.ok((await pack("9410", "V")).logistics.quote!.carrierCostCents! > carrierCostCents!)

    const uncovered = (await pack("8300", "Q")).logistics.quote!
    assert.deepEqual([uncovered.status, uncovered.carrierCostCents], ["unavailable", null])
    assert.match(uncovered.message!, /^Cobertura pendiente/)
  })
})
