import assert from "node:assert/strict"
import test from "node:test"

import type { AndreaniLocality } from "../../andreani/types.ts"
import type { PackingResponse } from "../../packing/api-types.ts"
import { defaultPackingConfig } from "../../packing/config.ts"
import type { ShippingBreakdown } from "../../shipping/shipping-breakdown.ts"
import type { ActivateAutoTariffResponse, ActivateCoverageResponse, AutoTariffPreview, AutoTariffResponse, CoverageHistoryResponse, CoveragePreview, EvidenceResponse, ExtendCoverageResponse, OverviewResponse, TariffDetailResponse } from "./api-types.ts"
import { buildBaselineTariff } from "./baseline.ts"
import { ADMIN, SUPER } from "./db.test-support.ts"
import { extendNationally, setProvinceZone } from "./national-coverage.ts"
import { json, network, request, store, withApi, type Database } from "./routes.test-support.ts"
import type { TariffVersionRow } from "./types.ts"

// Rutas reales de «Ampliar cobertura nacional» sobre la migración real (PGlite). Sin red.

const API = "../../../app/api/admin/logistics/correo-argentino-simulator"
const routes = async () => ({
  coverage: await import(`${API}/coverage/route.ts`) as typeof import("../../../app/api/admin/logistics/correo-argentino-simulator/coverage/route.ts"),
  activate: await import(`${API}/coverage/activate/route.ts`) as typeof import("../../../app/api/admin/logistics/correo-argentino-simulator/coverage/activate/route.ts"),
  history: await import(`${API}/coverage/history/route.ts`) as typeof import("../../../app/api/admin/logistics/correo-argentino-simulator/coverage/history/route.ts"),
  auto: await import(`${API}/auto-tariff/route.ts`) as typeof import("../../../app/api/admin/logistics/correo-argentino-simulator/auto-tariff/route.ts"),
  autoActivate: await import(`${API}/auto-tariff/activate/route.ts`) as typeof import("../../../app/api/admin/logistics/correo-argentino-simulator/auto-tariff/activate/route.ts"),
  evidence: await import(`${API}/evidence/route.ts`) as typeof import("../../../app/api/admin/logistics/correo-argentino-simulator/evidence/route.ts"),
  tariff: await import(`${API}/tariffs/[id]/route.ts`) as typeof import("../../../app/api/admin/logistics/correo-argentino-simulator/tariffs/[id]/route.ts"),
  packing: await import(`${API}/packing/route.ts`) as typeof import("../../../app/api/admin/logistics/correo-argentino-simulator/packing/route.ts"),
  overview: await import(`${API}/route.ts`) as typeof import("../../../app/api/admin/logistics/correo-argentino-simulator/route.ts"),
})
type Routes = Awaited<ReturnType<typeof routes>>
const params = (id: string) => ({ params: Promise.resolve({ id }) })
const url = (path: string, query: Record<string, string> = {}) => new Request(`http://localhost${path}?${new URLSearchParams(query)}`, { headers: { Authorization: "Bearer t" } })
const activeBase = async (r: Routes) => json<ActivateAutoTariffResponse>(await r.autoActivate.POST(request({ expectedSettingsRowVersion: 1 })))
const preview = async (r: Routes, tariffId?: string) => json<CoveragePreview>(await r.coverage.GET(url("/api", tariffId ? { tariffId } : {})))
const bodyOf = (view: CoveragePreview) => ({ tariffId: view.source.id, expectedRowVersion: view.source.rowVersion, expectedSettingsRowVersion: view.settingsRowVersion, seenDraftRowVersion: view.existing?.rowVersion ?? null })
const read = async (r: Routes, id: string) => (await json<TariffDetailResponse>(await r.tariff.GET(request(), params(id)))).tariff
const metadataOf = ({ name, validFrom, validUntil, source, verifiedOn, notes }: TariffVersionRow) => ({ name, validFrom, validUntil, source, verifiedOn, notes })
const versions = async (db: Database) => (await db.query<{ v: string }>("select version_number || ':' || status as v from public.correo_sim_tariff_versions order by version_number")).rows.map((row) => row.v)
const settings = async (db: Database) => (await db.query<{ mode: string; active: string; version: number }>("select mode, active_tariff_version_id as active, row_version as version from public.correo_sim_settings")).rows[0]
const edit = (r: Routes, tariff: TariffVersionRow, document: object) => r.tariff.PATCH(request({ expectedRowVersion: tariff.rowVersion, metadata: metadataOf(tariff), document }, "PATCH"), params(tariff.id))

test("permisos y solicitudes inválidas", async () => {
  const r = await routes()
  const calls = () => [r.coverage.GET(url("/api")), r.coverage.POST(request({})), r.activate.POST(request({})), r.history.GET(url("/api"))]
  await withApi(async () => { for (const response of [await r.coverage.POST(request({}, "POST", false)), await r.activate.POST(request({}, "POST", false)), await r.history.GET(new Request("http://localhost/api"))]) assert.equal(response.status, 401) })
  for (const role of ["operador", "cliente"]) await withApi(async () => { for (const response of await Promise.all(calls())) assert.equal(response.status, 403) }, role)
  await withApi(async (db) => {
    assert.equal((await r.coverage.GET(url("/api"))).status, 404, "sin tarifario")
    for (const body of [null, [], {}, { tariffId: "x" }, { tariffId: ADMIN }, { tariffId: ADMIN, expectedRowVersion: "1" }]) assert.equal((await r.coverage.POST(request(body))).status, 400, JSON.stringify(body))
    assert.equal((await r.coverage.POST(request({ tariffId: ADMIN, expectedRowVersion: 1 }))).status, 404)
    assert.deepEqual(await versions(db), [])
  })
})

test("vista previa sin escribir; el borrador deriva del vigente, que no cambia, y repetir no duplica", async () => {
  const r = await routes()
  await withApi(async (db) => {
    const { tariff: base } = await activeBase(r)
    const original = await read(r, base.id)
    const view = await preview(r)
    assert.deepEqual([view.source.id, view.blocked, view.added.length, view.kept, view.existing, view.alreadyActive], [base.id, null, 24, [], null, false])
    assert.deepEqual([await versions(db), view.issues.filter((issue) => issue.level === "error")], [["1:published"], []])

    const first = await json<ExtendCoverageResponse>(await r.coverage.POST(request(bodyOf(view))), 201)
    assert.deepEqual([first.tariff.versionNumber, first.tariff.status, first.tariff.familyId, first.tariff.basedOnVersionId], [2, "draft", base.familyId, base.id])
    assert.deepEqual(first.tariff.document, view.document, "guarda exactamente lo mostrado")
    assert.match(first.tariff.notes ?? "", /Cobertura nacional/)
    assert.deepEqual((await settings(db)).active, base.id, "un borrador no cambia el vigente")
    const again = await json<ExtendCoverageResponse>(await r.coverage.POST(request(bodyOf(view))))
    assert.deepEqual([again.created, again.tariff.id], [false, first.tariff.id])
    assert.deepEqual(await read(r, base.id), original)
    assert.deepEqual(await versions(db), ["1:published", "2:draft"])

    // «Generar tarifario» sigue refiriéndose al de los destinos cotizados.
    const auto = await json<AutoTariffPreview>(await r.auto.GET(request()))
    assert.deepEqual([auto.existing?.id, auto.existing?.unchanged, auto.alreadyActive], [base.id, true, true])
    assert.equal((await json<AutoTariffResponse>(await r.auto.POST(request({ newVersion: false })))).tariff.id, base.id)
  })
})

test("activar publica la versión nacional sólo en el simulador; repetirlo o hacerlo a la vez deja una sola", async () => {
  const r = await routes()
  await withApi(async (db) => {
    const { tariff: base } = await activeBase(r)
    const view = await preview(r)
    const results = await Promise.all([1, 2, 3].map(() => r.activate.POST(request(bodyOf(view)))))
    const bodies = await Promise.all(results.map((response) => json<ActivateCoverageResponse>(response)))
    assert.equal(new Set(bodies.map((item) => item.tariff.id)).size, 1)
    assert.deepEqual(await versions(db), ["1:published", "2:published"])
    assert.deepEqual(await settings(db), { mode: "simulation", active: bodies[0].tariff.id, version: 3 })
    assert.ok(bodies.some((item) => item.replaced?.id === base.id))
    const after = await preview(r, base.id)
    assert.deepEqual([after.existing?.id, after.existing?.edited, after.alreadyActive], [bodies[0].tariff.id, false, true])
    assert.match((await preview(r)).blocked ?? "", /ya tiene cobertura nacional/)
    // Volver a los destinos cotizados sigue siendo posible.
    const auto = await json<AutoTariffPreview>(await r.auto.GET(request()))
    assert.equal(auto.alreadyActive, false)
    await json(await r.autoActivate.POST(request({ expectedSettingsRowVersion: auto.settingsRowVersion })))
    assert.equal((await settings(db)).active, base.id)
    assert.deepEqual(await versions(db), ["1:published", "2:published"])
  })
})

test("no se pisa lo editado: ni al repetir ni al activar un borrador que cambió después de verlo", async () => {
  const r = await routes()
  await withApi(async (db) => {
    const { tariff: base } = await activeBase(r)
    const stale = await preview(r)
    const { tariff } = await json<ExtendCoverageResponse>(await r.coverage.POST(request(bodyOf(stale))), 201)
    const document = setProvinceZone(tariff.document, "B", "Z3")
    const edited = await json<TariffDetailResponse>(await edit(r, tariff, document))
    assert.equal((await edit(r, tariff, document)).status, 409, "edición simultánea")

    const blocked = await r.activate.POST(request(bodyOf(stale)))
    assert.equal(blocked.status, 422)
    assert.match((await blocked.json() as { error: string }).error, /modificó ese borrador/)
    assert.equal((await settings(db)).active, base.id)

    const fresh = await preview(r)
    assert.deepEqual([fresh.existing?.edited, fresh.document.geoRules.find((rule) => rule.id === "matriz-B")?.zoneCode], [true, "Z3"])
    const done = await json<ActivateCoverageResponse>(await r.activate.POST(request(bodyOf(fresh))))
    assert.deepEqual([done.created, done.tariff.document], [false, edited.tariff.document])
    assert.deepEqual(await versions(db), ["1:published", "2:published"])
    assert.equal((await edit(r, done.tariff, document)).status, 409, "publicada: inmutable")
  })
})

test("configuración cambiada por otra persona, otro administrador y respuesta perdida", async () => {
  const r = await routes()
  await withApi(async (db) => {
    const { tariff: base } = await activeBase(r)
    const view = await preview(r)
    assert.equal((await r.activate.POST(request({ ...bodyOf(view), expectedSettingsRowVersion: 1 }))).status, 409)
    assert.equal((await settings(db)).active, base.id)
    assert.equal((await r.coverage.POST(request({ ...bodyOf(view), expectedRowVersion: 99 }))).status, 200, "ya existe: se reutiliza")
    network.committed = 0
    network.fault = (path, committed) => { if (path === "rpc/correo_sim_activate_tariff" && committed === 1) throw new TypeError("fetch failed") }
    const done = await json<ActivateCoverageResponse>(await r.activate.POST(request(bodyOf(view))))
    assert.deepEqual(await settings(db), { mode: "simulation", active: done.tariff.id, version: 3 })
    assert.deepEqual(await versions(db), ["1:published", "2:published"])
  })
  // Una creación cortada a mitad de camino, iniciada por otra persona, se completa.
  await withApi(async (db) => {
    const { tariff: base } = await activeBase(r)
    await db.query("select public.correo_sim_create_tariff_version($1, 'new_version', $2, $3::jsonb, null, $4)", [SUPER, base.id, JSON.stringify({ ...metadataOf(base), notes: "Ampliación de cobertura en curso." }), `nacional-${base.id}-r${base.rowVersion}`])
    assert.equal((await preview(r)).existing, null)
    const done = await json<ExtendCoverageResponse>(await r.coverage.POST(request(bodyOf(await preview(r)))), 201)
    assert.deepEqual([done.tariff.versionNumber, done.tariff.document.coverage?.matrix, await versions(db)], [2, "micorreo-2024-01", ["1:published", "2:draft"]])
  })
})

test("el editor puede quitar la zonificación, pero no agregarla ni alterarla", async () => {
  const r = await routes()
  await withApi(async () => {
    await activeBase(r)
    const { tariff } = await json<ExtendCoverageResponse>(await r.coverage.POST(request(bodyOf(await preview(r)))), 201)
    const forged = { ...tariff.document, coverage: { ...tariff.document.coverage!, origin: { code: "rosario-17", postalCode: "5000", provinceCode: "X" } }, evidence: undefined }
    const kept = (await json<TariffDetailResponse>(await edit(r, tariff, forged))).tariff
    assert.deepEqual([kept.document.coverage, kept.document.evidence?.cases.length], [tariff.document.coverage, 49])
    const removed = (await json<TariffDetailResponse>(await edit(r, kept, { ...kept.document, coverage: undefined }))).tariff
    assert.equal(removed.document.coverage, undefined)
    assert.equal((await json<TariffDetailResponse>(await edit(r, removed, kept.document))).tariff.document.coverage, undefined)
    assert.equal((await edit(r, removed, { ...removed.document, coverage: { schemaVersion: 9 } })).status, 400)
  })
})

test("historial de zonas desde la auditoría", async () => {
  const r = await routes()
  await withApi(async () => {
    await activeBase(r)
    const { tariff } = await json<ExtendCoverageResponse>(await r.coverage.POST(request(bodyOf(await preview(r)))), 201)
    await json(await edit(r, tariff, setProvinceZone(setProvinceZone(tariff.document, "B", "Z3"), "N", null)))
    const { entries } = await json<CoverageHistoryResponse>(await r.history.GET(url("/api", { tariffId: tariff.id })))
    assert.deepEqual([entries[0].action, entries[0].versionNumber, entries[0].by, [...entries[0].changes].sort()], ["edited", 2, "admin@beyonix.test", ["Misiones: Zona 3 → excluida", "Provincia de Buenos Aires: Zona 2 → Zona 3"]])
    assert.deepEqual(entries.map((entry) => `${entry.versionNumber}:${entry.action}`), ["2:edited", "2:edited", "2:created", "1:published", "1:created"])
    assert.deepEqual([entries[1].changes.length, entries[1].more], [6, 18])
  })
})

test("costo real: guarda zona, pesos y precio comercial de ese momento; la tarifa publicada no cambia", async () => {
  const r = await routes()
  await withApi(async (db) => {
    await activeBase(r)
    const { tariff } = await json<ActivateCoverageResponse>(await r.activate.POST(request(bodyOf(await preview(r)))))
    const observation = { id: "00000000-0000-4000-8000-0000000000aa", service: "paqar_clasico", deliveryMode: "home", postalCode: "7600", provinceCode: "B", locality: "Mar del Plata", dims: [30, 20, 21], weightG: 1000,
      contentValueCents: 5_000_000, observedCents: 1_200_000, observedOn: "2026-12-24", source: "MiCorreo", notes: null, cost: { zoneCode: "Z9", commercialCents: 1, orderRef: "BX-100", chargedCents: 0, bonusCents: 1_190_000 } }
    const body = await json<EvidenceResponse>(await r.evidence.POST(request({ tariffId: tariff.id, observation, save: true })))
    assert.deepEqual(body.cost, { zoneCode: "Z2", volumetricWeightG: 2100, billableWeightG: 2100, markupBp: 100, commercialCents: 1_190_000, orderRef: "BX-100", chargedCents: 0, bonusCents: 1_190_000 }, "lo calculado no sale del navegador")
    assert.deepEqual([body.comparison.differenceCents, body.saved?.otherVersion], [-21_500, true])
    assert.deepEqual([(await read(r, tariff.id)).document, await versions(db)], [tariff.document, ["1:published", "2:published", "3:draft"]])
    assert.equal((await r.evidence.POST(request({ tariffId: tariff.id, observation: { ...observation, cost: { ...observation.cost, orderRef: "BX-101" } }, save: true }))).status, 409)
    const overview = await json<OverviewResponse>(await r.overview.GET(request()))
    assert.deepEqual([overview.costs?.comparisons, overview.costs?.exact, overview.costs?.accumulatedCents, overview.costs?.bonuses.totalCents, overview.costs?.charged.differenceCents], [6, 5, -21_500, 1_190_000, -1_200_000])
    assert.deepEqual(overview.tariffs.find((item) => item.id === tariff.id)?.coverage, { national: true, provinces: 24, byMatrix: 24, byAdmin: 0, excluded: 0, exceptions: 6, quotedDestinations: 6, verifiedDestinations: 6 })
  })
})

test("cotizar: zona, su origen y costo absorbido en el desglose; más de 10 kg, varios bultos y exclusiones sin importe", async () => {
  const r = await routes()
  await withApi(async () => {
    await activeBase(r)
    const { tariff } = await json<ActivateCoverageResponse>(await r.activate.POST(request(bodyOf(await preview(r)))))
    const quote = async (postalCode: string, provinceCode: string, quantity = 1, tariffId = tariff.id) => {
      const data = await json<PackingResponse<ShippingBreakdown>>(await r.packing.POST(request({
        items: [{ productId: 1, variantId: null, quantity, simulationRule: null }], mode: "auto", boxId: null, extraProtectionCm: 0, manual: null, config: defaultPackingConfig(),
        quote: { tariffId, service: "paqar_clasico", deliveryMode: "home", destination: { postalCode, provinceCode, locality: null } },
      })))
      return data.logistics[data.plan.recommendedId!]
    }
    const matrix = await quote("7600", "B")
    assert.deepEqual([matrix.breakdown?.zone, matrix.breakdown?.zoneSource?.source], ["Zona 2", "matrix"])
    assert.ok(matrix.breakdown?.warnings.some((item) => /No se pudo comprobar/.test(item)), "catálogo sin respuesta: cotiza con aviso")
    assert.ok(matrix.breakdown?.warnings.some((item) => /no confirma que Correo entregue/.test(item)))
    const observed = await quote("1193", "C")
    assert.deepEqual([observed.breakdown?.zoneSource?.source, observed.breakdown?.price.baseAmount], ["observed", matrix.breakdown?.price.baseAmount])
    assert.equal((await quote("2000", "S")).breakdown?.zone, "Zona 1")
    for (const quantity of [11, 40]) { const heavy = await quote("7600", "B", quantity); assert.deepEqual([heavy.breakdown, heavy.quote?.carrierCostCents], [null, null]); assert.ok(heavy.quote?.message) }
    for (const markup of [0, 1, 5, 10]) {
      store.markup = markup
      const { price } = (await quote("7600", "B")).breakdown!
      assert.deepEqual([price.baseAmount, price.markupPercent], [matrix.breakdown!.price.baseAmount, markup])
    }
    store.markup = 1
  })
})

test("el código postal tiene que ser de la provincia elegida; que Andreani no llegue no excluye el destino", async () => {
  const { reviewDestination } = await import("./destination-review.ts")
  const { resetCheckoutDestinationStateForTests } = await import("../../andreani/checkout-destinations.ts")
  const extended = extendNationally(buildBaselineTariff().document)
  assert.ok(extended.ok)
  const catalog = (localities: Array<[string, string, string]>) => ({ getAndreaniLocalitiesByPostalCode: async () => localities.map(([provincia, localidad, postalCode]) => ({ provincia, localidad, codigosPostales: [postalCode] }) as AndreaniLocality) })
  /** Listado oficial (Georef): no depende de Andreani. null = caído. */
  const official = (names: string[] | null) => ({ fetch: (async () => (names ? Response.json({ total: names.length, asentamientos: names.map((nombre, index) => ({ id: String(index + 1), nombre, categoria: "Localidad simple" })) }) : new Response("caído", { status: 503 }))) as typeof fetch })
  const andreaniDown = { getAndreaniLocalitiesByPostalCode: async () => { throw new TypeError("fetch failed") }, getAndreaniLocalities: async () => { throw new TypeError("fetch failed") } }
  const review = (provinceCode: string, postalCode: string, dependencies: object, { document = extended.document, locality = null as string | null } = {}) => { resetCheckoutDestinationStateForTests(); return reviewDestination(document, { provinceCode, postalCode, locality }, { ...official(["Mar del Plata"]), ...dependencies }) }
  const status = async (...args: Parameters<typeof review>) => { const { blocked, address } = await review(...args); return [blocked === null, address.status] }

  assert.deepEqual(await status("B", "7600", catalog([["Buenos Aires", "Mar del Plata", "7600"]])), [true, "unverified"], "sin localidad no se afirma que la dirección coincida")
  assert.deepEqual(await status("B", "7600", catalog([["Buenos Aires", "Mar del Plata", "7600"]]), { locality: "Mar del Plata" }), [true, "verified"])
  assert.match((await review("X", "7600", catalog([["Buenos Aires", "Mar del Plata", "7600"]]))).blocked ?? "", /no corresponde a Córdoba/)
  // Andreani caído: no impide simular; con localidad oficial además se dice con qué se comprobó.
  assert.match((await review("B", "7600", { ...andreaniDown, ...official(null) })).warning ?? "", /No se pudo comprobar/)
  const byOfficial = await review("B", "7600", { ...andreaniDown, ...official(["Mar del Plata", "Tandil"]) }, { locality: "Mar del Plata" })
  assert.deepEqual([byOfficial.blocked, byOfficial.address?.status, byOfficial.address?.source], [null, "unavailable", "Listado oficial de localidades (Georef)"])
  // Un código que Andreani no conoce no es un destino inválido; una localidad inventada sí.
  assert.deepEqual(await status("X", "9998", { ...catalog([]), getAndreaniLocalities: async () => [], ...official(["Achiras"]) }, { locality: "Achiras" }), [true, "unverified"])
  assert.deepEqual(await status("X", "9998", { ...catalog([]), getAndreaniLocalities: async () => [], ...official(["Achiras"]) }, { locality: "Ciudad Inventada" }), [false, "insufficient"])
  const nothing = await review("X", "9998", catalog([]))
  assert.match(nothing.blocked ?? "", /Indicá la localidad[^]*excepción en Cobertura y zonas/, "dice cómo resolverlo")
  // Que el tarifario tenga ese código postal no dice nada de la dirección: se comprueba igual, también en una tarifa anterior.
  for (const document of [extended.document, buildBaselineTariff().document]) assert.deepEqual(await status("C", "1193", andreaniDown, { document }), [true, "unavailable"])
})
