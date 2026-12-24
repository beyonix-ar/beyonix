import assert from "node:assert/strict"
import test, { mock } from "node:test"
import { AuthClient } from "@supabase/supabase-js"

import type { PackingResponse } from "../../packing/api-types.ts"
import type { ShippingBreakdown } from "../../shipping/shipping-breakdown.ts"
import { defaultPackingConfig } from "../../packing/config.ts"
import type { ActivateAutoTariffResponse, AutoTariffPreview, AutoTariffResponse, EvidenceResponse, OverviewResponse, TariffDetailResponse } from "./api-types.ts"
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
/** Fallas de la base que arma cada prueba. `committed`: la activación ya se confirmó. Lo que lanza simula un corte de red. */
const network = { committed: 0, reads: [] as string[], fault: null as null | ((path: string, committed: number) => Response | void) }
/** Configuración de envíos de la tienda; la cambia cada prueba. */
const store = { markup: 1, shipping: { defaultShippingCost: 0, freeShippingMinAmount: 1_000_000, shippingBonusMax: 3000, freeShippingMode: "full", logisticsBaseSubsidy: 0 } }
async function withApi(run: (db: Database) => Promise<void>, role = "admin") {
  const previous = Object.fromEntries(Object.keys(ENV).map((name) => [name, process.env[name]]))
  Object.assign(process.env, ENV)
  const db = await setup()
  const claims = mock.method(AuthClient.prototype, "getClaims", async () => ({ data: { claims: { sub: ADMIN, email: "admin@beyonix.test" } }, error: null }))
  const fetchMock = mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    assert.equal(url.hostname, HOST, "ninguna llamada externa")
    const path = url.pathname.replace("/rest/v1/", "")
    network.reads.push(path)
    const broken = path === "rpc/correo_sim_activate_tariff" ? undefined : network.fault?.(path, network.committed)
    if (broken) return broken
    const single = (new Headers(init?.headers).get("accept") ?? "").includes("vnd.pgrst.object")
    const reply = (rows: unknown[]) => Response.json(single ? rows[0] ?? null : rows, { headers: { "content-range": `0-0/${rows.length}` } })
    if (path === "profiles") return Response.json({ id: ADMIN, email: "admin@beyonix.test", rol: role })
    if (path === "productos") return Response.json([PRODUCT])
    if (path === "site_settings") {
      const key = url.searchParams.get("key") ?? ""
      const rows = Object.entries({ shipping: store.shipping, shipping_quote: { logisticsMarkupPercent: store.markup } }).filter(([name]) => key === "" || key === `eq.${name}` || (key.startsWith("in.") && key.includes(name)))
      return reply(rows.map(([name, value]) => ({ key: name, value, updated_at: "2026-12-23T12:00:00+00:00" })))
    }
    if (path === "storefront_logistics_config") return reply([{ document: {}, row_version: 1 }])
    if (/stock/.test(path)) return reply([])
    if (path === "packing_sim_config") return reply([{ document: {}, row_version: 1 }])
    if (path.startsWith("rpc/")) {
      const args = Object.entries(JSON.parse(String(init?.body)) as Record<string, unknown>)
      const list = args.map(([name], index) => `${name} => $${index + 1}`).join(", ")
      try {
        const { rows } = await db.query<{ r: unknown }>(`select to_jsonb(public.${path.slice(4)}(${list})) as r`, args.map(([, value]) => (value !== null && typeof value === "object" ? JSON.stringify(value) : value)))
        if (path === "rpc/correo_sim_activate_tariff") {
          network.committed += 1
          const lost = network.fault?.(path, network.committed)
          if (lost) return lost
        }
        return Response.json(rows[0].r)
      } catch (error) {
        if (error instanceof TypeError) throw error
        return Response.json({ code: "P0001", message: error instanceof Error ? error.message : "error" }, { status: 400 })
      }
    }
    if (!/^correo_sim_(settings|tariff_versions|simulations|observations)$/.test(path)) return new Response("inesperado", { status: 599 })
    const id = url.searchParams.get("id")?.replace("eq.", "")
    const order = path === "correo_sim_tariff_versions" ? " order by updated_at desc" : ""
    const { rows } = await db.query<{ r: unknown }>(`select to_jsonb(t) as r from (select * from public.${path}${id && path !== "correo_sim_settings" ? " where id = $1" : ""}${order}) t`, id && path !== "correo_sim_settings" ? [id] : [])
    return reply(rows.map((row) => row.r))
  })
  Object.assign(network, { committed: 0, reads: [], fault: null })
  try { await run(db) } finally {
    network.fault = null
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
  activate: await import(`${API}/auto-tariff/activate/route.ts`) as typeof import("../../../app/api/admin/logistics/correo-argentino-simulator/auto-tariff/activate/route.ts"),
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
  const calls = (auth: boolean) => [r.auto.GET(request(undefined, "GET", auth)), r.auto.POST(request({ newVersion: false }, "POST", auth)), r.activate.POST(request({ expectedSettingsRowVersion: 1 }, "POST", auth)), r.evidence.POST(request({}, "POST", auth)), r.suggestions.POST(request({}, "POST", auth))]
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

const settingsOf = async (db: Database) => (await db.query<{ mode: string; active: string | null; version: number }>("select mode, active_tariff_version_id as active, row_version as version from public.correo_sim_settings")).rows[0]
const statuses = async (db: Database) => (await db.query<{ status: string }>("select status from public.correo_sim_tariff_versions order by created_at")).rows.map((row) => row.status)

test("generar y activar: genera, publica, elige como vigente y activa; repetir no duplica", async () => {
  const r = await routes()
  await withApi(async (db) => {
    const preview = await json<AutoTariffPreview>(await r.auto.GET(request()))
    assert.deepEqual([preview.settingsRowVersion, preview.active, preview.alreadyActive], [1, null, false])
    const first = await json<ActivateAutoTariffResponse>(await r.activate.POST(request({ expectedSettingsRowVersion: 1 })))
    assert.deepEqual([first.tariff.status, first.settings.mode, first.settings.activeTariffVersionId, first.replaced], ["published", "simulation", first.tariff.id, null])
    // Reintento con los datos viejos (doble clic o respuesta perdida).
    const again = await json<ActivateAutoTariffResponse>(await r.activate.POST(request({ expectedSettingsRowVersion: 1 })))
    assert.deepEqual([again.tariff.id, again.settings.rowVersion], [first.tariff.id, first.settings.rowVersion])
    assert.equal(await count(db), 1)
    assert.equal((await json<AutoTariffPreview>(await r.auto.GET(request()))).alreadyActive, true)
  })
})

test("generar y activar a la vez deja un solo tarifario vigente", async () => {
  const r = await routes()
  await withApi(async (db) => {
    const all = await Promise.all(Array.from({ length: 4 }, () => r.activate.POST(request({ expectedSettingsRowVersion: 1 }))))
    assert.deepEqual(all.map((response) => response.status), [200, 200, 200, 200])
    assert.deepEqual(await statuses(db), ["published"])
    assert.equal((await settingsOf(db)).version, 2)
  })
})

test("generar y activar: si algo falla sigue la vigente anterior y el borrador se reutiliza", async () => {
  const r = await routes()
  await withApi(async (db) => {
    const other = await json<TariffDetailResponse>(await r.tariffs.POST(request({ kind: "new", sourceId: null, metadata: { ...buildBaselineTariff().metadata, name: "Vigente anterior" }, document: buildBaselineTariff().document, idempotencyKey: "tariff-anterior" })), 201)
    // Sin la marca de origen no es "el generado": es una tarifa cargada a mano.
    await db.query("update public.correo_sim_tariff_versions set document = document - 'evidence', row_version = row_version + 1 where id = $1", [other.tariff.id])
    await setStatus(db, other.tariff.id, other.tariff.rowVersion + 1, "published")
    await setMode(db, "simulation", 1, other.tariff.id)
    const before = await settingsOf(db)

    const stale = await r.activate.POST(request({ expectedSettingsRowVersion: 1 }))
    assert.equal(stale.status, 409)
    const body = await stale.json() as { error: string; draft: { name: string; versionNumber: number } }
    assert.match(body.error, /sigue como estaba/)
    assert.equal(body.draft.versionNumber, 1)
    assert.deepEqual(await settingsOf(db), before)
    assert.deepEqual(await statuses(db), ["published", "draft"])

    const preview = await json<AutoTariffPreview>(await r.auto.GET(request()))
    assert.equal(preview.active?.name, "Vigente anterior")
    const done = await json<ActivateAutoTariffResponse>(await r.activate.POST(request({ expectedSettingsRowVersion: preview.settingsRowVersion })))
    assert.equal(done.replaced?.name, "Vigente anterior")
    assert.deepEqual(await statuses(db), ["published", "published"], "la anterior sigue publicada y no se generó otra")
  })
})

test("activación confirmada y falla al leer el detalle: responde que quedó activo, sin duplicar al repetir", async () => {
  const r = await routes()
  await withApi(async (db) => {
    network.fault = (path, committed) => committed > 0 && path === "correo_sim_tariff_versions" ? Response.json({ code: "57014", message: "canceling statement" }, { status: 500 }) : undefined
    const first = await json<ActivateAutoTariffResponse>(await r.activate.POST(request({ expectedSettingsRowVersion: 1 })))
    assert.deepEqual([first.detailsPending, first.tariff.status, first.settings.mode, first.settings.activeTariffVersionId], [true, "published", "simulation", first.tariff.id])
    assert.deepEqual(await settingsOf(db), { mode: "simulation", active: first.tariff.id, version: 2 })
    network.fault = null
    const again = await json<ActivateAutoTariffResponse>(await r.activate.POST(request({ expectedSettingsRowVersion: 1 })))
    assert.deepEqual([again.tariff.id, again.detailsPending], [first.tariff.id, false])
    assert.deepEqual(await statuses(db), ["published"])
    assert.equal((await settingsOf(db)).version, 2)
  })
})

test("activación confirmada pero la respuesta de la base se pierde: se comprueba y no se publica dos veces", async () => {
  const r = await routes()
  await withApi(async (db) => {
    network.fault = (path, committed) => { if (path === "rpc/correo_sim_activate_tariff" && committed === 1) throw new TypeError("fetch failed") }
    const result = await json<ActivateAutoTariffResponse>(await r.activate.POST(request({ expectedSettingsRowVersion: 1 })))
    assert.deepEqual(await settingsOf(db), { mode: "simulation", active: result.tariff.id, version: 2 })
    assert.deepEqual(await statuses(db), ["published"])
  })
})

test("sin poder comprobar el resultado, no se afirma que falló ni que quedó activo", async () => {
  const r = await routes()
  await withApi(async (db) => {
    network.fault = (path, committed) => { if (committed > 0 && path !== "profiles") throw new TypeError("fetch failed") }
    const response = await r.activate.POST(request({ expectedSettingsRowVersion: 1 }))
    assert.equal(response.status, 503)
    const body = await response.json() as { error: string; uncertain: boolean }
    assert.equal(body.uncertain, true)
    assert.doesNotMatch(body.error, /sigue como estaba/)
    assert.match(body.error, /No pudimos confirmar/)
    network.fault = null
    assert.equal((await json<AutoTariffPreview>(await r.auto.GET(request()))).alreadyActive, true)
    assert.deepEqual(await statuses(db), ["published"])
  })
})

test("embalajes: el catálogo se lee una sola vez por cálculo, con y sin cotización", async () => {
  const r = await routes()
  await withApi(async () => {
    const active = await json<ActivateAutoTariffResponse>(await r.activate.POST(request({ expectedSettingsRowVersion: 1 })))
    const calculate = async (tariffId: string | null) => {
      network.reads = []
      const data = await json<PackingResponse<ShippingBreakdown>>(await r.packing.POST(request({
        items: [{ productId: 1, variantId: null, quantity: 2, simulationRule: null }], mode: "auto", boxId: null, extraProtectionCm: 0, manual: null, config: defaultPackingConfig(),
        quote: tariffId && { tariffId, service: "paqar_clasico", deliveryMode: "home", destination: { postalCode: "2000", provinceCode: "S", locality: "Rosario" } },
      })))
      return { data, reads: network.reads.filter((path) => path === "productos").length }
    }
    const quoted = await calculate(active.tariff.id)
    assert.equal(quoted.reads, 1)
    const breakdown = quoted.data.logistics[quoted.data.plan.recommendedId!].breakdown
    assert.ok(breakdown && breakdown.price.finalAmount > 0, "el desglose usa los precios del mismo catálogo")
    assert.equal((await calculate(null)).reads, 1)
  })
})

test("generar y activar valida la solicitud y avisa si falta la migración, sin perder nada", async () => {
  const r = await routes()
  await withApi(async (db) => {
    for (const body of [{}, { expectedSettingsRowVersion: "1" }, { expectedSettingsRowVersion: 0 }]) assert.equal((await r.activate.POST(request(body))).status, 400)
    assert.equal(await count(db), 0)
    await db.exec("drop function public.correo_sim_activate_tariff(uuid, uuid, integer, integer)")
    const response = await r.activate.POST(request({ expectedSettingsRowVersion: 1 }))
    assert.equal(response.status, 503)
    assert.match((await response.json() as { error: string }).error, /actualización de la base/)
    assert.deepEqual(await settingsOf(db), { mode: "disabled", active: null, version: 1 })
    assert.deepEqual(await statuses(db), ["draft"])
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
      const data = await json<PackingResponse<ShippingBreakdown>>(await r.packing.POST(request({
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
    // Desglose calculado por el servidor, con el mismo importe y pesos de la cotización.
    const breakdown = logistics.breakdown!
    assert.deepEqual([breakdown.price.baseAmount, breakdown.price.markupPercent, breakdown.zone], [carrierCostCents! / 100, 1, "Zona 2"])
    assert.deepEqual(breakdown.parcels.map((parcel) => [parcel.realWeightG, parcel.volumetricWeightG, parcel.billableWeightG]), [[chosen.packages[0].declared.weightG, billing.volumetricWeightG, billing.billableWeightG]])
    assert.deepEqual(breakdown.weightRange, { minWeightG: detail!.minWeightG, maxWeightG: detail!.maxWeightG })
    assert.match(breakdown.warnings.join(" "), /6000, provisional/)
    assert.ok((await pack("9410", "V")).logistics.quote!.carrierCostCents! > carrierCostCents!)

    const uncovered = (await pack("8300", "Q")).logistics.quote!
    assert.deepEqual([uncovered.status, uncovered.carrierCostCents], ["unavailable", null])
    assert.match(uncovered.message!, /^Cobertura pendiente/)
  })
})

test("vista previa: Rosario y CABA con recargos de 0, 1, 5 y 10 %, bonificación y estados con solución", async () => {
  const r = await routes()
  const { POST } = await import("../../../app/api/admin/logistics/carriers/preview/route.ts")
  const { DEFAULT_CARRIER_RULES } = await import("../../shipping/multicarrier/modalities.ts")
  const { DEFAULT_LOCAL_SCHEDULE } = await import("../../shipping/local-delivery-schedule.ts")
  type Preview = import("../../shipping/multicarrier/admin-types.ts").PreviewResponse
  const KEY = "correo_argentino:clasico:domicilio"
  const preview = async (provincia: string, localidad: string, cpDestino: string, rules: object = {}, quantity = 1) => json<Preview>(await POST(request({
    items: [{ productId: 1, variantId: null, quantity }], destination: { provincia, localidad, cpDestino }, carriers: { beyonix: true, correo_argentino: true, andreani: false },
    now: "2026-12-28T10:00", accreditedAt: null, payment: "mercadopago", schedule: DEFAULT_LOCAL_SCHEDULE, rules: { ...DEFAULT_CARRIER_RULES, correoArgentino: { preview: true, home: true, branch: false, ...rules } },
  })))
  const correo = (data: Preview) => data.carriers.find((item) => item.provider === "correo_argentino")!
  await withApi(async (db) => {
    assert.equal(correo(await preview("Santa Fe", "Rosario", "2000")).issue, "simulator_disabled")
    await setMode(db, "simulation", 1)
    assert.equal(correo(await preview("Santa Fe", "Rosario", "2000")).issue, "no_tariff")
    const { tariff } = await json<ActivateAutoTariffResponse>(await r.activate.POST(request({ expectedSettingsRowVersion: 2 })))
    const bases: Record<string, number> = {}
    try {
      for (const [markup, rosario, caba] of [[0, 9_040, 10_840], [1, 9_130, 10_950], [5, 9_490, 11_380], [10, 9_950, 11_930]]) {
        store.markup = markup
        for (const [province, locality, cp, expected] of [["Santa Fe", "Rosario", "2000", rosario], ["CABA", "Ciudad Autónoma de Buenos Aires", "1193", caba]] as const) {
          const data = await preview(province, locality, cp)
          const option = data.options.find((item) => item.key === KEY)!
          const { price } = data.breakdowns[KEY]
          bases[cp] = price.baseAmount
          assert.deepEqual([option.finalPrice, price.finalAmount, price.markupPercent], [expected, expected, markup], `${cp} al ${markup} %`)
          // Envío BEYONIX: sin recargo, sólo donde hay cobertura.
          const local = data.breakdowns["beyonix:domicilio"]
          if (cp === "2000") assert.deepEqual([local.price.markupPercent, local.price.markupAmount, local.price.finalAmount], [null, 0, 2500])
          else assert.equal(local, undefined)
        }
      }
      assert.deepEqual(bases, { 1193: 10_841, 2000: 9_041 })
      store.markup = 5
      store.shipping = { ...store.shipping, freeShippingMinAmount: 1 }
      const { invalidateSiteSettingsCache } = await import("../../site-settings.ts")
      invalidateSiteSettingsCache()
      const partial = await preview("Santa Fe", "Rosario", "2000")
      assert.deepEqual([partial.breakdowns[KEY].price.bonusAmount, partial.options.find((item) => item.key === KEY)!.finalPrice, partial.options.find((item) => item.key === KEY)!.previousPrice], [3000, 6_490, 9_490])
    } finally {
      store.markup = 1
      store.shipping = { ...store.shipping, freeShippingMinAmount: 1_000_000 }
    }
    assert.equal(correo(await preview("Neuquén", "Neuquén", "8300")).issue, "no_coverage")
    assert.equal(correo(await preview("Santa Fe", "Rosario", "2000", { home: false })).issue, "modality_unavailable")
    assert.match(correo(await preview("Santa Fe", "Rosario", "2000", {}, 12)).issue!, /weight_out_of_range|multiple_parcels/)
    assert.equal((await count(db)), 1, "la vista previa no escribe")
    assert.equal(tariff.status, "published")
  })
})
