import assert from "node:assert/strict"
import test from "node:test"

import type { AndreaniLocality } from "../../andreani/types.ts"
import type { PackingResponse } from "../../packing/api-types.ts"
import { defaultPackingConfig } from "../../packing/config.ts"
import type { ShippingBreakdown } from "../../shipping/shipping-breakdown.ts"
import type { ActivateAutoTariffResponse, ActivateCoverageResponse, AutoTariffPreview, CoverageHistoryResponse, CoveragePreview, TariffDetailResponse } from "./api-types.ts"
import { buildBaselineTariff } from "./baseline.ts"
import { applySuggestions, evidenceSuggestions, quotePackage } from "./evidence.ts"
import { extendNationally, setException, setProvinceZone } from "./national-coverage.ts"
import { json, network, request, withApi, type Database } from "./routes.test-support.ts"
import type { EvidenceCase, GeoRule, SimDestination, TariffDocument, TariffVersionRow } from "./types.ts"
import { resolveZone } from "./zones.ts"

// Regresión de la auditoría de las etapas 3A y 3A.1: P2-01 (exclusiones) y P2-02 (coherencia de la dirección).

const BASE = buildBaselineTariff().document
const extended = extendNationally(BASE)
if (!extended.ok) throw new Error("tarifa nacional")
const NATIONAL = extended.document

const ROSARIO: SimDestination = { postalCode: "2000", provinceCode: "S", locality: "Rosario" }
const codeAt = (document: TariffDocument, destination: SimDestination) => { const zone = resolveZone(document, destination, document.origin.code); return zone.ok ? zone.zone.code : zone.code }

let sequence = 0
/** Dos cotizaciones reales de ese destino, en escalones distintos, con los importes de `zone`: lo que vuelve lista a una sugerencia. */
function quotedIn(document: TariffDocument, zone: string, destination: SimDestination): TariffDocument {
  const cases = [1000, 2000].map((weightG): EvidenceCase => ({
    id: `regresion-${++sequence}`, role: "validation", service: "paqar_clasico", deliveryMode: "home", ...destination, dims: [10, 10, 10], weightG, contentValueCents: null,
    observedCents: document.rates.find((rate) => rate.zoneCode === zone && rate.maxWeightG === weightG)!.baseCents,
    observedOn: "2027-01-10", source: "MiCorreo", notes: null, estimatedCents: null, recordedAt: null, recordedBy: null,
  }))
  return { ...document, evidence: { ...document.evidence!, cases: [...document.evidence!.cases, ...cases] } }
}
const exclude = (kind: GeoRule["kind"], values: Partial<GeoRule>): GeoRule => ({ id: `excluye-${kind}`, kind, effect: "exclude", zoneCode: null, provinceCode: "S", locality: null, postalCode: null, postalFrom: null, postalTo: null, originCode: null, notes: null, ...values })

// ---------------------------------------------------------------------------
// P2-01
// ---------------------------------------------------------------------------

test("P2-01 el caso de la auditoría: CP 2000 excluido no pasa a Zona 1 por una sugerencia", () => {
  for (const [name, source] of [["nacional", NATIONAL], ["destinos cotizados", BASE]] as const) {
    const document = quotedIn(setException(source, { postalCode: "2000", provinceCode: "S", locality: null }, null, "Excluido", "ex"), "Z1", ROSARIO)
    assert.equal(codeAt(document, ROSARIO), "DESTINATION_EXCLUDED", name)
    const suggestions = evidenceSuggestions(document)
    assert.deepEqual(suggestions.filter((item) => item.ready || item.kind === "assign_zone"), [], `${name}: ninguna sugerencia aplicable`)
    assert.ok(suggestions.some((item) => item.kind === "review" && /2000/.test(item.title) && /exclui/.test(item.title)), `${name}: se explica por qué no`)
    // Pedida a mano, con el id que tenía antes, tampoco se aplica.
    const forced = applySuggestions(document, ["zona-2000-S-Z1"])
    assert.ok(forced === null || codeAt(forced, ROSARIO) === "DESTINATION_EXCLUDED", name)
  }
})

test("P2-01 exclusiones por código postal, rango, localidad y provincia, con reglas generales y excepciones", () => {
  const FUNES: SimDestination = { postalCode: "2132", provinceCode: "S", locality: "Funes" }
  const scopes = { codigo: exclude("postal_code", { postalCode: "2132" }), rango: exclude("postal_range", { postalFrom: "2130", postalTo: "2139" }), localidad: exclude("locality", { locality: "FUNES" }), provincia: exclude("province", {}) }
  for (const source of [NATIONAL, BASE]) for (const [scope, rule] of Object.entries(scopes)) {
    const rest = source.geoRules.filter((item) => !(scope === "provincia" && item.provinceCode === "S"))
    for (const locality of ["Funes", null]) {
      const document = quotedIn({ ...source, geoRules: [...rest, rule] }, "Z3", { ...FUNES, locality })
      const ready = evidenceSuggestions(document).filter((item) => item.ready)
      assert.deepEqual(ready.map((item) => item.id), [], `${scope}, localidad ${locality}`)
    }
  }
  // Un destino de la misma provincia que no está excluido se sigue corrigiendo, y la exclusión queda igual.
  const document = quotedIn({ ...NATIONAL, geoRules: [...NATIONAL.geoRules, scopes.codigo] }, "Z3", { postalCode: "3000", provinceCode: "S", locality: "Santa Fe" })
  const next = applySuggestions(document, evidenceSuggestions(document).filter((item) => item.ready && item.kind === "assign_zone").map((item) => item.id))!
  assert.deepEqual([codeAt(next, { postalCode: "3000", provinceCode: "S", locality: "Santa Fe" }), codeAt(next, FUNES)], ["Z3", "DESTINATION_EXCLUDED"])
  assert.deepEqual(next.geoRules.filter((rule) => rule.effect === "exclude"), [scopes.codigo])
})

test("P2-01 corregir una provincia o localidad entera no arrastra a lo excluido adentro", () => {
  const inside = [["1900", "La Plata"], ["8000", "Bahía Blanca"]] as const
  let document: TariffDocument = { ...NATIONAL, geoRules: [...NATIONAL.geoRules, exclude("postal_code", { postalCode: "7600", provinceCode: "B" })] }
  for (const [postalCode, locality] of inside) document = quotedIn(document, "Z4", { postalCode, provinceCode: "B", locality })
  const broad = evidenceSuggestions(document).find((item) => item.kind === "assign_province")
  assert.ok(broad?.ready)
  const next = applySuggestions(document, [broad.id])!
  assert.deepEqual([codeAt(next, { postalCode: "1640", provinceCode: "B", locality: null }), codeAt(next, { postalCode: "7600", provinceCode: "B", locality: null })], ["Z4", "DESTINATION_EXCLUDED"])
})

const API = "../../../app/api/admin/logistics/correo-argentino-simulator"
const routes = async () => ({
  auto: await import(`${API}/auto-tariff/route.ts`) as typeof import("../../../app/api/admin/logistics/correo-argentino-simulator/auto-tariff/route.ts"),
  autoActivate: await import(`${API}/auto-tariff/activate/route.ts`) as typeof import("../../../app/api/admin/logistics/correo-argentino-simulator/auto-tariff/activate/route.ts"),
  coverage: await import(`${API}/coverage/route.ts`) as typeof import("../../../app/api/admin/logistics/correo-argentino-simulator/coverage/route.ts"),
  activate: await import(`${API}/coverage/activate/route.ts`) as typeof import("../../../app/api/admin/logistics/correo-argentino-simulator/coverage/activate/route.ts"),
  history: await import(`${API}/coverage/history/route.ts`) as typeof import("../../../app/api/admin/logistics/correo-argentino-simulator/coverage/history/route.ts"),
  settings: await import(`${API}/settings/route.ts`) as typeof import("../../../app/api/admin/logistics/correo-argentino-simulator/settings/route.ts"),
  suggestions: await import(`${API}/evidence/suggestions/route.ts`) as typeof import("../../../app/api/admin/logistics/correo-argentino-simulator/evidence/suggestions/route.ts"),
  status: await import(`${API}/tariffs/[id]/status/route.ts`) as typeof import("../../../app/api/admin/logistics/correo-argentino-simulator/tariffs/[id]/status/route.ts"),
  tariffs: await import(`${API}/tariffs/route.ts`) as typeof import("../../../app/api/admin/logistics/correo-argentino-simulator/tariffs/route.ts"),
  tariff: await import(`${API}/tariffs/[id]/route.ts`) as typeof import("../../../app/api/admin/logistics/correo-argentino-simulator/tariffs/[id]/route.ts"),
  packing: await import(`${API}/packing/route.ts`) as typeof import("../../../app/api/admin/logistics/correo-argentino-simulator/packing/route.ts"),
})
type Routes = Awaited<ReturnType<typeof routes>>
interface Lifting { code: string; exclusions: Array<{ id: string; label: string }> }

const params = (id: string) => ({ params: Promise.resolve({ id }) })
const get = (query: Record<string, string> = {}) => new Request(`http://localhost/api?${new URLSearchParams(query)}`, { headers: { Authorization: "Bearer t" } })
const metadataOf = ({ name, validFrom, validUntil, source, verifiedOn, notes }: TariffVersionRow) => ({ name, validFrom, validUntil, source, verifiedOn, notes })
const save = (r: Routes, tariff: TariffVersionRow, document: TariffDocument, confirmedExclusions?: string[]) =>
  r.tariff.PATCH(request({ expectedRowVersion: tariff.rowVersion, metadata: metadataOf(tariff), document, ...(confirmedExclusions ? { confirmedExclusions } : {}) }, "PATCH"), params(tariff.id))
const read = async (r: Routes, id: string) => (await json<TariffDetailResponse>(await r.tariff.GET(get(), params(id)))).tariff
const settingsOf = async (db: Database) => (await db.query<{ active: string; version: number }>("select active_tariff_version_id as active, row_version as version from public.correo_sim_settings")).rows[0]
/** Borrador nacional, a partir del tarifario generado y vigente. */
async function nationalDraft(r: Routes) {
  await json<ActivateAutoTariffResponse>(await r.autoActivate.POST(request({ expectedSettingsRowVersion: 1 })))
  const view = await json<CoveragePreview>(await r.coverage.GET(get()))
  return (await json<{ tariff: TariffVersionRow }>(await r.coverage.POST(request({ tariffId: view.source.id, expectedRowVersion: view.source.rowVersion })), 201)).tariff
}

test("P2-01 levantar una exclusión al editar exige confirmarla por nombre, y queda en el historial", async () => {
  const r = await routes()
  await withApi(async () => {
    const draft = await nationalDraft(r)
    const target = { postalCode: "2000", provinceCode: "S", locality: null }
    const excluded = (await json<TariffDetailResponse>(await save(r, draft, setProvinceZone(setException(draft.document, target, null, null, "ex-2000"), "H", null)))).tariff
    const without = (rules: readonly GeoRule[], id: string) => rules.filter((rule) => rule.id !== id)
    const attempts: Array<[string, TariffDocument, string[]]> = [
      ["quitar la regla", { ...excluded.document, geoRules: without(excluded.document.geoRules, "ex-2000") }, ["CP 2000"]],
      ["reemplazarla por una zona", setException(excluded.document, target, "Z1", null, "otra"), ["CP 2000"]],
      ["elegir una zona para la provincia", setProvinceZone(excluded.document, "H", "Z2"), ["Chaco"]],
      ["cambiar el origen de la regla", { ...excluded.document, geoRules: excluded.document.geoRules.map((rule) => (rule.id === "ex-2000" ? { ...rule, originCode: "OTRO" } : rule)) }, ["CP 2000"]],
    ]
    for (const [name, document, labels] of attempts) {
      const refused = await json<Lifting>(await save(r, excluded, document), 422)
      assert.deepEqual([refused.code, refused.exclusions.map((item) => item.label)], ["EXCLUSION_CONFIRMATION_REQUIRED", labels], name)
      assert.equal((await save(r, excluded, document, ["otra-exclusion"])).status, 422, `${name}: confirmar otra no alcanza`)
      assert.deepEqual((await read(r, excluded.id)).rowVersion, excluded.rowVersion, `${name}: no se guardó nada`)
    }
    // Lo demás se sigue guardando sin preguntas, y confirmarla sí la levanta.
    const other = (await json<TariffDetailResponse>(await save(r, excluded, setProvinceZone(excluded.document, "B", "Z3")))).tariff
    const lifted = (await json<TariffDetailResponse>(await save(r, other, { ...other.document, geoRules: without(other.document.geoRules, "ex-2000") }, ["ex-2000"]))).tariff
    assert.equal(lifted.document.geoRules.some((rule) => rule.id === "ex-2000"), false)
    const { entries } = await json<CoverageHistoryResponse>(await r.history.GET(get({ tariffId: draft.id })))
    assert.ok(entries.some((entry) => entry.by === "admin@beyonix.test" && entry.changes.some((change) => /CP 2000: excluida → /.test(change))), JSON.stringify(entries))
  })
})

test("P2-01 aplicar sugerencias por la ruta conserva la exclusión y no toca la versión publicada", async () => {
  const r = await routes()
  await withApi(async (db) => {
    const draft = await nationalDraft(r)
    const document = quotedIn(setException(draft.document, { postalCode: "2000", provinceCode: "S", locality: null }, null, null, "ex-2000"), "Z1", ROSARIO)
    // Las cotizaciones registradas sólo las escribe el servidor: se cargan directo en la base de prueba.
    await db.query("update public.correo_sim_tariff_versions set document = $1, row_version = row_version + 1 where id = $2", [JSON.stringify(document), draft.id])
    const published = (await json<TariffDetailResponse>(await r.status.POST(request({ status: "published", expectedRowVersion: draft.rowVersion + 1 }), params(draft.id)))).tariff
    const response = await r.suggestions.POST(request({ tariffId: published.id, expectedRowVersion: published.rowVersion, ids: ["zona-2000-S-Z1"] }))
    assert.equal(response.status, 409, "esa sugerencia ya no existe")
    assert.deepEqual((await read(r, published.id)).document, published.document)
    assert.equal((await db.query<{ n: number }>("select count(*)::int as n from public.correo_sim_tariff_versions")).rows[0].n, 2, "ni siquiera crea un borrador")
  })
})

test("P2-01 regenerar el tarifario conserva lo excluido, sin duplicar al repetir", async () => {
  const r = await routes()
  await withApi(async (db) => {
    const { tariff } = await json<{ tariff: TariffVersionRow }>(await r.auto.POST(request({ newVersion: false })), 201)
    const document = { ...setException(tariff.document, { postalCode: "2000", provinceCode: "S", locality: null }, null, null, "ex-2000"), rates: tariff.document.rates.map((rate, index) => (index ? rate : { ...rate, baseCents: rate.baseCents + 100 })) }
    await json(await save(r, tariff, document))
    const view = await json<AutoTariffPreview>(await r.auto.GET(get()))
    assert.equal(codeAt(view.document, ROSARIO), "DESTINATION_EXCLUDED", "la vista previa muestra lo que se va a crear")
    const next = await json<{ tariff: TariffVersionRow; created: boolean }>(await r.auto.POST(request({ newVersion: true })), 201)
    assert.deepEqual([next.created, next.tariff.versionNumber, codeAt(next.tariff.document, ROSARIO), next.tariff.document.rates[0].baseCents], [true, 2, "DESTINATION_EXCLUDED", BASE.rates[0].baseCents])
    const again = await json<{ tariff: TariffVersionRow; created: boolean }>(await r.auto.POST(request({ newVersion: true })))
    assert.deepEqual([again.created, again.tariff.id], [false, next.tariff.id])
    assert.equal((await json<AutoTariffPreview>(await r.auto.GET(get()))).existing?.unchanged, true)
    await json(await r.autoActivate.POST(request({ expectedSettingsRowVersion: 1 })))
    assert.equal((await settingsOf(db)).active, next.tariff.id)
  })
})

test("P2-01 cambiar la tarifa vigente no levanta una exclusión por atrás", async () => {
  const r = await routes()
  await withApi(async (db) => {
    const draft = await nationalDraft(r)
    const base = (await settingsOf(db)).active
    const excluded = (await json<TariffDetailResponse>(await save(r, draft, setException(draft.document, { postalCode: "2000", provinceCode: "S", locality: null }, null, null, "ex-2000")))).tariff
    const published = (await json<TariffDetailResponse>(await r.status.POST(request({ status: "published", expectedRowVersion: excluded.rowVersion }), params(excluded.id)))).tariff
    const choose = async (id: string, confirmedExclusions?: string[]) => r.settings.PUT(request({ mode: "simulation", activeTariffVersionId: id, expectedRowVersion: (await settingsOf(db)).version, ...(confirmedExclusions ? { confirmedExclusions } : {}) }, "PUT"))
    await json(await choose(published.id))
    for (const [name, attempt] of [["elegir otra", () => choose(base)], ["generar y activar", async () => r.autoActivate.POST(request({ expectedSettingsRowVersion: (await settingsOf(db)).version }))]] as const) {
      const refused = await json<Lifting>(await attempt(), 422)
      assert.deepEqual([refused.code, refused.exclusions.map((item) => item.label)], ["EXCLUSION_CONFIRMATION_REQUIRED", ["CP 2000"]], name)
      assert.equal((await settingsOf(db)).active, published.id, name)
    }
    await json<ActivateCoverageResponse>(await r.autoActivate.POST(request({ expectedSettingsRowVersion: (await settingsOf(db)).version, confirmedExclusions: ["ex-2000"] })))
    assert.equal((await settingsOf(db)).active, base)
  })
})

// Pasar por «Sin tarifa vigente» no borra lo que la última vigente tenía excluido.
const NO_2000 = { postalCode: "2000", provinceCode: "S", locality: null }
/** A (vigente) excluye el CP 2000; `base` no. `put` manda la configuración como cualquier cliente: sin nada en memoria. */
async function throughNone(r: Routes, db: Database) {
  const draft = await nationalDraft(r)
  const base = (await settingsOf(db)).active
  const excluded = (await json<TariffDetailResponse>(await save(r, draft, setException(draft.document, NO_2000, null, null, "ex-2000")))).tariff
  const publish = async (tariff: TariffVersionRow) => (await json<TariffDetailResponse>(await r.status.POST(request({ status: "published", expectedRowVersion: tariff.rowVersion }), params(tariff.id)))).tariff
  const put = async (id: string | null, extra: object = {}) => r.settings.PUT(request({ mode: "simulation", activeTariffVersionId: id, expectedRowVersion: (await settingsOf(db)).version, ...extra }, "PUT"))
  const copy = async (key: string) => (await json<{ tariff: TariffVersionRow }>(await r.tariffs.POST(request({ kind: "duplicate", sourceId: excluded.id, metadata: metadataOf(excluded), idempotencyKey: `transicion-${key}` })), 201)).tariff
  const a = await publish(excluded)
  await json(await put(a.id))
  return { a, base, put, copy, publish }
}
const refusal = async (response: Response) => { const body = await json<Lifting>(response, 422); return [body.code, body.exclusions.map((item) => item.label)] }
const ASKS = ["EXCLUSION_CONFIRMATION_REQUIRED", ["CP 2000"]]

test("P2-01 A con exclusiones → sin tarifa → B sin ellas: se pide confirmar, por cualquier camino", async () => {
  const r = await routes()
  await withApi(async (db) => {
    const { a, base, put } = await throughNone(r, db)
    await json(await put(null))
    assert.equal((await settingsOf(db)).active, null, "quedarse sin tarifa vigente no se pregunta")
    // Varios pasos intermedios, y el simulador apagado, tampoco la olvidan.
    await json(await put(null, { mode: "disabled" }))
    await json(await put(null))
    const before = await settingsOf(db)
    assert.deepEqual(await refusal(await put(base)), ASKS, "elegir otra")
    assert.deepEqual(await refusal(await put(base, { mode: "disabled" })), ASKS, "elegir otra con el simulador apagado")
    assert.deepEqual(await refusal(await put(base, { confirmedExclusions: ["otra"] })), ASKS, "confirmar otra cosa")
    assert.deepEqual(await refusal(await r.autoActivate.POST(request({ expectedSettingsRowVersion: before.version }))), ASKS, "generar y activar")
    assert.deepEqual(await settingsOf(db), before, "no se guardó nada")
    // Archivada, sigue siendo la última vigente.
    await json(await r.status.POST(request({ status: "archived", expectedRowVersion: a.rowVersion }), params(a.id)))
    assert.deepEqual(await refusal(await put(base)), ASKS, "archivada")
    await json(await put(base, { confirmedExclusions: ["ex-2000"] }))
    assert.equal((await settingsOf(db)).active, base)
    // Ya levantada y confirmada, no se vuelve a preguntar.
    await json(await put(null))
    await json(await put(base))
    const { rows } = await db.query<{ n: number }>("select count(*)::int as n from public.audit_logs where table_name = 'correo_sim_settings' and record_id = '1'")
    assert.equal(rows[0].n, (await settingsOf(db)).version - 1, "cada cambio quedó auditado una vez")
  })
})

test("P2-01 sin tarifa → volver a la original, o a otra con las mismas exclusiones, no pregunta", async () => {
  const r = await routes()
  await withApi(async (db) => {
    const { a, put, copy, publish } = await throughNone(r, db)
    await json(await put(null))
    await json(await put(a.id))
    await json(await put(null))
    // Igual alcance con otro identificador de regla.
    const twin = await copy("igual")
    const renamed = (await json<TariffDetailResponse>(await save(r, twin, { ...twin.document, geoRules: twin.document.geoRules.map((rule) => rule.id === "ex-2000" ? { ...rule, id: "ex-otra" } : rule) }))).tariff
    const same = await publish(renamed)
    await json(await put(same.id))
    assert.equal((await settingsOf(db)).active, same.id)
  })
})

test("P2-01 sin tarifa: ampliar la cobertura también pide confirmar", async () => {
  const r = await routes()
  await withApi(async (db) => {
    const { base, put } = await throughNone(r, db)
    await json(await put(null))
    // La ampliación ya existente de la original es A: una copia de la original genera otra, sin la exclusión.
    const source = await read(r, base)
    const other = (await json<{ tariff: TariffVersionRow }>(await r.tariffs.POST(request({ kind: "duplicate", sourceId: base, metadata: metadataOf(source), idempotencyKey: "transicion-ampliar" })), 201)).tariff
    const body = { tariffId: other.id, expectedRowVersion: other.rowVersion, expectedSettingsRowVersion: (await settingsOf(db)).version, seenDraftRowVersion: null }
    assert.deepEqual(await refusal(await r.activate.POST(request(body))), ASKS)
    assert.equal((await settingsOf(db)).active, null)
    const done = await json<ActivateCoverageResponse>(await r.activate.POST(request({ ...body, confirmedExclusions: ["ex-2000"] })))
    // Repetir el pedido confirmado (respuesta perdida) no escribe de nuevo.
    const again = await json<ActivateCoverageResponse>(await r.activate.POST(request({ ...body, confirmedExclusions: ["ex-2000"] })))
    assert.deepEqual(again.settings, done.settings)
  })
})

test("P2-01 sin tarifa: versiones viejas, adelantadas o historial ilegible no eluden la confirmación", async () => {
  const r = await routes()
  await withApi(async (db) => {
    const { base, put } = await throughNone(r, db)
    await json(await put(null))
    const { version } = await settingsOf(db)
    for (const [name, expected] of [["vieja", version - 1], ["adelantada", version + 1]] as const) {
      await json(await put(base, { expectedRowVersion: expected }), 409)
      assert.equal((await r.autoActivate.POST(request({ expectedSettingsRowVersion: expected, confirmedExclusions: ["ex-2000"] }))).status, 409, name)
    }
    // Adelantada: otra persona llega a esa versión justo después de la lectura. La base la aceptaría; no tiene que llegarle.
    let raced = false
    network.fault = (path) => {
      if (path !== "rpc/correo_sim_update_settings" || raced) return
      raced = true
      return Response.json({ message: "llegó a la base sin control" }, { status: 400 })
    }
    await json(await put(base, { expectedRowVersion: version + 1 }), 409)
    assert.equal(raced, false)
    // Si no se puede saber cuál fue la última vigente, no se activa.
    network.fault = (path) => { if (path === "audit_logs") return Response.json({ message: "caída" }, { status: 500 }) }
    assert.equal((await put(base)).status, 500)
    assert.equal((await r.autoActivate.POST(request({ expectedSettingsRowVersion: version }))).status, 500)
    network.fault = null
    assert.deepEqual(await settingsOf(db), { active: null, version })
  })
})

test("P2-01 un simulador que nunca tuvo tarifa vigente activa la primera sin preguntas", async () => {
  const r = await routes()
  await withApi(async (db) => {
    const { tariff } = await json<{ tariff: TariffVersionRow }>(await r.auto.POST(request({ newVersion: false })), 201)
    const published = (await json<TariffDetailResponse>(await r.status.POST(request({ status: "published", expectedRowVersion: tariff.rowVersion }), params(tariff.id)))).tariff
    await json(await r.settings.PUT(request({ mode: "simulation", activeTariffVersionId: null, expectedRowVersion: 1 }, "PUT")))
    await json(await r.settings.PUT(request({ mode: "simulation", activeTariffVersionId: published.id, expectedRowVersion: 2 }, "PUT")))
    assert.equal((await settingsOf(db)).active, published.id)
  })
})

test("P2-01 historial perdido, entero o en parte, no se toma como «nunca hubo tarifa vigente»", async () => {
  const r = await routes()
  await withApi(async (db) => {
    const { a, base, put } = await throughNone(r, db)
    await json(await put(null))
    const before = await settingsOf(db)
    for (const lost of ["before_data->>'active_tariff_version_id' is not null", "true"]) {
      await db.query(`delete from public.audit_logs where table_name = 'correo_sim_settings' and ${lost}`)
      for (const id of [base, a.id]) assert.equal((await put(id, { confirmedExclusions: ["ex-2000"] })).status, 500, lost)
      assert.equal((await r.autoActivate.POST(request({ expectedSettingsRowVersion: before.version }))).status, 500, lost)
      assert.deepEqual(await settingsOf(db), before, "no se guardó nada")
    }
  })
})

// ---------------------------------------------------------------------------
// P2-02
// ---------------------------------------------------------------------------

const OFFICIAL: Record<string, string[]> = { "Santa Fe": ["Rosario", "Funes", "Santa Fe", "San Lorenzo", "Paraje Sin Catalogar"], "Buenos Aires": ["Mar del Plata"], Mendoza: ["Godoy Cruz", "Mendoza"], Corrientes: ["San Lorenzo"] }
const CATALOG: Array<[string, string, string[]]> = [
  ["Santa Fe", "Rosario", ["2000", "2001", "2002"]], ["Santa Fe", "Funes", ["2132"]], ["Santa Fe", "San Lorenzo", ["2200"]], ["Corrientes", "San Lorenzo", ["3416"]],
  ["Mendoza", "Godoy Cruz", ["5501"]], ["Mendoza", "Mendoza", ["5500", "5501"]], ["Capital Federal", "Ciudad Autónoma de Buenos Aires", ["1193", "1425"]],
]
const GEOREF: Record<string, string> = { "82": "Santa Fe", "06": "Buenos Aires", "50": "Mendoza", "18": "Corrientes" }
const locality = ([provincia, localidad, codigosPostales]: [string, string, string[]]) => ({ provincia, localidad, codigosPostales }) as AndreaniLocality
const official = async (input: string | URL | Request) => {
  const url = String(input instanceof Request ? input.url : input)
  const names = OFFICIAL[GEOREF[/provincia=(\d+)/.exec(url)?.[1] ?? ""]] ?? []
  return Response.json({ total: names.length, asentamientos: names.map((nombre, index) => ({ id: String(index + 1), nombre, categoria: "Localidad simple" })) })
}
const UP = {
  fetch: official as typeof fetch,
  getAndreaniLocalitiesByPostalCode: async (code: string) => CATALOG.filter(([, , codes]) => codes.includes(code)).map(locality),
  getAndreaniLocalities: async (name: string) => CATALOG.filter(([, item]) => item.toLowerCase() === name.toLowerCase()).map(locality),
}
const DOWN = { ...UP, getAndreaniLocalitiesByPostalCode: async () => { throw new TypeError("fetch failed") }, getAndreaniLocalities: async () => { throw new TypeError("fetch failed") } }

async function review(provinceCode: SimDestination["provinceCode"], name: string | null, postalCode: string, dependencies: object = UP, document = NATIONAL) {
  const { reviewDestination } = await import("./destination-review.ts")
  const { resetCheckoutDestinationStateForTests } = await import("../../andreani/checkout-destinations.ts")
  resetCheckoutDestinationStateForTests()
  const { blocked, address } = await reviewDestination(document, { provinceCode, locality: name, postalCode }, dependencies)
  return [address?.status ?? null, blocked !== null]
}

test("P2-02 el caso de la auditoría: Funes con CP 2000 no es una dirección verificada, aunque el tarifario tenga ese código", async () => {
  assert.equal(codeAt(NATIONAL, { postalCode: "2000", provinceCode: "S", locality: "Funes" }), "Z1", "la zona existe: es otra pregunta")
  for (const [name, document] of [["nacional", NATIONAL], ["destinos cotizados", BASE]] as const) {
    assert.deepEqual(await review("S", "Rosario", "2000", UP, document), ["verified", false], name)
    assert.deepEqual(await review("S", "Funes", "2000", UP, document), ["conflict", true], name)
    assert.deepEqual(await review("S", "Rosario", "2132", UP, document), ["conflict", true], name)
    assert.deepEqual(await review("S", "Funes", "2132", UP, document), ["verified", false], name)
    assert.deepEqual(await review("C", "Ciudad Autónoma de Buenos Aires", "1193", UP, document), ["verified", false], name)
    assert.deepEqual(await review("S", "Rosario", "1193", UP, document), ["conflict", true], name)
  }
})

test("P2-02 homónimas, códigos compartidos y datos insuficientes", async () => {
  assert.deepEqual(await review("S", "San Lorenzo", "2200"), ["verified", false])
  assert.deepEqual(await review("W", "San Lorenzo", "3416"), ["verified", false])
  assert.deepEqual(await review("W", "San Lorenzo", "2200"), ["conflict", true], "la homónima de otra provincia no sirve")
  assert.deepEqual(await review("M", "Godoy Cruz", "5501"), ["verified", false])
  assert.deepEqual(await review("M", "Mendoza", "5501"), ["verified", false], "código compartido")
  assert.deepEqual(await review("S", null, "2000"), ["unverified", false], "sin localidad no se afirma que la dirección esté bien")
  assert.deepEqual(await review("B", null, "2000"), ["conflict", true])
  assert.deepEqual(await review("S", "Paraje Sin Catalogar", "2000"), ["unverified", false], "el catálogo no la contradice")
  // Código que el catálogo no conoce: con regla propia se cotiza con aviso; si la zona sale de la provincia, no.
  const incomplete = { ...UP, getAndreaniLocalitiesByPostalCode: async () => [], getAndreaniLocalities: async () => [] }
  assert.deepEqual(await review("S", "Rosario", "2000", incomplete), ["unverified", false])
  assert.deepEqual(await review("S", "Localidad Inventada", "2000", incomplete), ["insufficient", false])
  assert.deepEqual(await review("S", "Localidad Inventada", "2999", incomplete), ["insufficient", true])
})

test("P2-02 catálogo caído: se dice que no se pudo comprobar, y la tarifa propia no depende de Andreani", async () => {
  for (const [name, code] of [["Rosario", "2000"], ["Funes", "2000"], ["Funes", "2132"]] as const) assert.deepEqual(await review("S", name, code, DOWN), ["unavailable", false], `${name} ${code}`)
  const nothing = { ...DOWN, fetch: (async () => { throw new TypeError("fetch failed") }) as typeof fetch }
  assert.deepEqual(await review("S", "Rosario", "2000", nothing), ["unavailable", false])
  assert.deepEqual(await review("B", null, "7600", nothing), ["unavailable", false])
})

test("P2-02 una dirección incompatible no muestra precio; con el catálogo caído, la misma cotización avisa", async () => {
  const r = await routes()
  const { resetCheckoutDestinationStateForTests } = await import("../../andreani/checkout-destinations.ts")
  await withApi(async () => {
    const draft = await nationalDraft(r)
    resetCheckoutDestinationStateForTests()
    const quote = async (destination: SimDestination) => json<PackingResponse<ShippingBreakdown>>(await r.packing.POST(request({
      items: [{ productId: 1, variantId: null, quantity: 1, simulationRule: null }], mode: "auto", boxId: null, extraProtectionCm: 0, manual: null, config: defaultPackingConfig(),
      quote: { tariffId: draft.id, service: "paqar_clasico", deliveryMode: "home", destination },
    })))
    const data = await quote(ROSARIO)
    // En este arnés no hay red: el catálogo está caído.
    const chosen = data.logistics[data.plan.recommendedId!]
    assert.equal(data.address?.status, "unavailable")
    assert.equal(chosen.breakdown?.price.baseAmount, quotePackage(NATIONAL, { service: "paqar_clasico", deliveryMode: "home", ...ROSARIO, dims: chosen.breakdown!.parcels[0].dims, weightG: chosen.breakdown!.parcels[0].realWeightG!, contentValueCents: null } as EvidenceCase).price!.carrierCostCents / 100)
    assert.ok(chosen.breakdown?.warnings.some((warning) => /no respondió/.test(warning)))
    // Lo que respondió el catálogo queda en memoria: la ruta lo usa sin volver a consultarlo.
    assert.deepEqual(await review("S", "Funes", "2000"), ["conflict", true])
    const wrong = await quote({ ...ROSARIO, locality: "Funes" })
    assert.deepEqual([wrong.address?.status, wrong.logistics[wrong.plan.recommendedId!].quote?.issue, wrong.logistics[wrong.plan.recommendedId!].breakdown], ["conflict", "destination", null])
  })
})
