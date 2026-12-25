import assert from "node:assert/strict"
import test, { mock } from "node:test"
import { AuthClient } from "@supabase/supabase-js"

import { DEFAULT_CARRIER_RULES, type CarrierRules } from "./modalities.ts"

// Regresión de la auditoría de las etapas 3A y 3A.1 en el servidor: P1 (cada
// transportista guarda sólo lo suyo) y P2-03 (versión obligatoria). La base se
// simula con lo único que importa acá: filas con versión y escrituras condicionadas.

const ACTOR = "10000000-0000-4000-8000-000000000001", HOST = "correcciones.invalid"
const ENV: Record<string, string> = { NEXT_PUBLIC_SUPABASE_URL: `https://${HOST}`, NEXT_PUBLIC_SUPABASE_ANON_KEY: "test-anon", SUPABASE_SERVICE_ROLE_KEY: "test-service-role-key-with-enough-length" }
const FLAGS = ["BEYONIX_MULTICARRIER_ENABLED", "BEYONIX_CHECKOUT_SELECTOR_ENABLED", "BEYONIX_ANNOUNCEMENT_BAR_ENABLED"]
const T0 = "2027-01-01T00:00:00.000Z"
const LOCAL = { enabled: false, customerPrice: 2500, internalDeliveryCost: 2000, freeThreshold: 50_000, postalCodes: ["2000"], returnReservationDays: 3 }
const SHIPPING = { defaultShippingCost: 0, freeShippingMinAmount: 80_000, shippingBonusMax: 3000, freeShippingMode: "partial", logisticsBaseSubsidy: 0 }

interface Row { value: Record<string, unknown>; updated_at: string; updated_by: string | null }
function database() {
  const settings = new Map<string, Row>(Object.entries({
    shipping: SHIPPING, shipping_quote: { logisticsMarkupPercent: 1 }, local_delivery: LOCAL, shipping_carriers: { primaryCarrier: "andreani", correoArgentino: { enabled: false } },
    andreani_commercial: { enabled: true }, stock: { lowStockThreshold: 5 }, pricing: { transferDiscountPercent: 10, nationalTaxesIncidencePercent: 21 },
  }).map(([key, value]) => [key, { value, updated_at: T0, updated_by: null }]))
  return { settings, carriers: { document: DEFAULT_CARRIER_RULES as CarrierRules, version: 1 }, audits: 0, beforeWrite: null as null | (() => void) }
}

async function withDatabase(run: (db: ReturnType<typeof database>) => Promise<void>, live = false) {
  const keys = [...Object.keys(ENV), ...FLAGS]
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
  for (const key of keys) delete process.env[key]
  Object.assign(process.env, ENV, live ? Object.fromEntries(FLAGS.map((flag) => [flag, "true"])) : {})
  const db = database()
  const claims = mock.method(AuthClient.prototype, "getClaims", async () => ({ data: { claims: { sub: ACTOR } }, error: null }))
  const fetchMock = mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input)), method = init?.method ?? "GET"
    if (url.hostname !== HOST) throw new TypeError("sin red")
    const path = url.pathname.replace("/rest/v1/", ""), body = init?.body ? JSON.parse(String(init.body)) : null
    const single = (new Headers(init?.headers).get("accept") ?? "").includes("vnd.pgrst.object")
    const reply = (rows: object[]) => Response.json(single ? rows[0] ?? null : rows)
    if (path === "profiles") return Response.json({ id: ACTOR, email: null, rol: "admin" })
    if (path === "audit_logs") { db.audits += 1; return new Response(null, { status: 201 }) }
    if (path === "storefront_logistics_config") return reply([{ document: db.carriers.document, row_version: db.carriers.version }])
    if (path === "rpc/storefront_logistics_save") {
      db.beforeWrite?.(); db.beforeWrite = null
      // Igual que la función de la base: idéntico no escribe; si no, compara la versión.
      if (JSON.stringify(body.p_document) === JSON.stringify(db.carriers.document)) return Response.json(db.carriers.version)
      if (body.p_expected_row_version !== db.carriers.version) return Response.json({ code: "P0001", message: "STOREFRONT_LOGISTICS_VERSION_CONFLICT" }, { status: 400 })
      db.carriers = { document: body.p_document, version: db.carriers.version + 1 }
      return Response.json(db.carriers.version)
    }
    if (path !== "site_settings") return reply([])
    const filter = url.searchParams.get("key") ?? ""
    const chosen = filter.startsWith("eq.") ? [filter.slice(3)] : filter.startsWith("in.(") ? filter.slice(4, -1).split(",").map((key) => key.replaceAll('"', "")) : [...db.settings.keys()]
    if (method === "GET") return reply(chosen.flatMap((key) => (db.settings.has(key) ? [{ key, ...db.settings.get(key)! }] : [])))
    db.beforeWrite?.(); db.beforeWrite = null
    if (method === "PATCH") {
      const row = db.settings.get(chosen[0]), expected = url.searchParams.get("updated_at")?.slice(3)
      if (!row || (expected !== undefined && Date.parse(expected) !== Date.parse(row.updated_at))) return Response.json([])
      db.settings.set(chosen[0], { ...row, ...body })
      return Response.json([{ key: chosen[0] }])
    }
    if (!url.searchParams.has("on_conflict") && db.settings.has(body.key)) return Response.json({ code: "23505", message: "duplicate key" }, { status: 409 })
    for (const { key, ...row } of Array.isArray(body) ? body : [body]) db.settings.set(key, row)
    return new Response(null, { status: 201 })
  })
  const { invalidateSiteSettingsCache } = await import("../../site-settings.ts")
  invalidateSiteSettingsCache()
  try { await run(db) } finally {
    claims.mock.restore()
    fetchMock.mock.restore()
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
  }
}

const send = async (route: (request: Request) => Promise<Response>, method: string, body: unknown) => {
  const response = await route(new Request("http://localhost/api", { method, headers: { "Content-Type": "application/json", Authorization: "Bearer test" }, body: JSON.stringify(body) }))
  return { status: response.status, data: await response.json() as Record<string, unknown> }
}
const carriers = async (body: unknown) => send((await import("../../../app/api/admin/logistics/carriers/route.ts")).PUT, "PUT", body)
const settings = async (body: unknown) => send((await import("../../../app/api/admin/settings/route.ts")).PATCH, "PATCH", body)

const OFF = { home: false, branch: false }

for (const live of [false, true]) {
  const flags = live ? "111" : "000"
  test(`P1 guardar Correo no cambia Andreani, ni aunque un formulario anterior mande los dos (${flags})`, async () => {
    await withDatabase(async (db) => {
      // El pedido de la auditoría: el documento entero con Andreani apagado, desde la pantalla de Correo.
      const old = await carriers({ section: "carriers", rowVersion: 1, document: { ...DEFAULT_CARRIER_RULES, andreani: OFF, correoArgentino: { preview: false, home: false, branch: false } } })
      assert.deepEqual([db.carriers.document.andreani, db.carriers.version], [DEFAULT_CARRIER_RULES.andreani, 1], "nada quedó guardado")
      assert.equal(old.status, 428)
      assert.match(String(old.data.error), /actualizá la página/i)

      const saved = await carriers({ section: "carriers", carrier: "correoArgentino", rowVersion: 1, document: { preview: false, home: false, branch: false } })
      assert.deepEqual([saved.status, db.carriers.document], [200, { ...DEFAULT_CARRIER_RULES, correoArgentino: { preview: false, home: false, branch: false } }])
      // Colar los datos del otro dentro de la parte propia es una solicitud inválida.
      assert.equal((await carriers({ section: "carriers", carrier: "correoArgentino", rowVersion: 2, document: { ...DEFAULT_CARRIER_RULES, andreani: OFF } })).status, 400)
      assert.equal((await carriers({ section: "carriers", carrier: "beyonix", rowVersion: 2, document: OFF })).status, 428)
    }, live)
  })
}

test("P1 concurrencia: versión vieja rechazada, reintento idéntico aceptado y carrera entre la lectura y la escritura", async () => {
  await withDatabase(async (db) => {
    const correo = { preview: false, home: false, branch: false }
    assert.equal((await carriers({ section: "carriers", carrier: "andreani", rowVersion: 1, document: { home: true, branch: false } })).status, 200)
    assert.equal((await carriers({ section: "carriers", carrier: "correoArgentino", rowVersion: 1, document: correo })).status, 409, "la versión que vio ya no es la guardada")
    const retry = await carriers({ section: "carriers", carrier: "andreani", rowVersion: 1, document: { home: true, branch: false } })
    assert.deepEqual([retry.status, retry.data.rowVersion, db.carriers.version], [200, 2, 2], "mismo pedido: sin versión nueva")
    db.beforeWrite = () => { db.carriers = { document: { ...db.carriers.document, andreani: OFF }, version: 3 } }
    assert.equal((await carriers({ section: "carriers", carrier: "correoArgentino", rowVersion: 2, document: correo })).status, 409)
    assert.deepEqual(db.carriers.document.andreani, OFF, "lo que guardó la otra persona sigue")
  })
})

const BLOCKS = [
  ["shipping", { shipping: { ...SHIPPING, shippingBonusMax: 4000 } }, "shipping"],
  ["shippingQuote", { shippingQuote: { logisticsMarkupPercent: 7 } }, "shipping_quote"],
  ["shippingCarriers", { shippingCarriers: { primaryCarrier: "andreani", correoArgentino: { enabled: false } } }, "shipping_carriers"],
  ["localDelivery", { localDelivery: { ...LOCAL, customerPrice: 3000 } }, "local_delivery"],
  ["andreaniCommercial", { andreaniCommercial: { enabled: false } }, "andreani_commercial"],
] as const
const versioned = (block: string, body: object, version: string | null) => ({ ...body, ...(block === "localDelivery" ? { localDeliveryVersion: version } : { versions: { [block]: version } }) })

test("P2-03 ningún bloque de envíos se guarda sin versión, con una vieja o mal formada", async () => {
  for (const [block, body, key] of BLOCKS) await withDatabase(async (db) => {
    const before = structuredClone(db.settings.get(key))
    const missing = await settings(body)
    assert.deepEqual([missing.status, missing.data.code], [428, "SETTINGS_VERSION_REQUIRED"], block)
    assert.match(String(missing.data.error), /no guardó nada[^]*actualizá la página/i)
    if (block !== "localDelivery") assert.equal((await settings({ ...body, versions: {} })).status, 428, `${block}: sin la suya`)
    for (const bad of ["ayer", 1, true]) assert.equal((await settings(versioned(block, body, bad as string))).status, 400, `${block}: ${bad}`)
    assert.equal((await settings(versioned(block, body, "2020-01-01T00:00:00.000Z"))).status, 409, block)
    assert.equal((await settings(versioned(block, body, null))).status, 409, `${block}: «nunca guardada» no pisa lo que existe`)
    // Con otro bloque adentro no se aplica ninguno.
    assert.equal((await settings({ ...versioned(block, body, T0), stock: { lowStockThreshold: 9 } })).status, 400, block)
    assert.deepEqual([db.settings.get(key), db.settings.get("stock")?.updated_at, db.audits], [before, T0, 0], `${block}: nada cambió`)
    const saved = await settings(versioned(block, body, T0))
    assert.equal(saved.status, 200, `${block}: ${JSON.stringify(saved.data).slice(0, 200)}`)
    assert.notEqual(db.settings.get(key)!.updated_at, T0)
  })
})

test("P2-03 dos administradores a la vez: gana uno; bloques distintos no se estorban", async () => {
  await withDatabase(async (db) => {
    const markup = (percent: number) => settings({ shippingQuote: { logisticsMarkupPercent: percent }, versions: { shippingQuote: T0 } })
    assert.deepEqual((await Promise.all([markup(5), markup(6)])).map((item) => item.status).sort(), [200, 409])
    const both = await Promise.all([settings({ shipping: { ...SHIPPING, shippingBonusMax: 4000 }, versions: { shipping: T0 } }), settings({ localDelivery: { ...LOCAL, customerPrice: 3000 }, localDeliveryVersion: T0 })])
    assert.deepEqual(both.map((item) => item.status), [200, 200])
    assert.deepEqual([db.settings.get("shipping")!.value.shippingBonusMax, db.settings.get("local_delivery")!.value.customerPrice], [4000, 3000])
    // La versión se compara al escribir, no al leer.
    const version = db.settings.get("shipping")!.updated_at
    db.beforeWrite = () => { db.settings.set("shipping", { value: { ...SHIPPING, shippingBonusMax: 1 }, updated_at: "2027-05-05T00:00:00.000Z", updated_by: "otra" }) }
    assert.equal((await settings({ shipping: { ...SHIPPING, shippingBonusMax: 9 }, versions: { shipping: version } })).status, 409)
    assert.equal(db.settings.get("shipping")!.value.shippingBonusMax, 1)
  })
})

test("P2-03 reintentar el mismo guardado no es un conflicto ni audita dos veces; lo ajeno a envíos sigue igual", async () => {
  await withDatabase(async (db) => {
    for (const [block, body, key] of BLOCKS) {
      const audits = db.audits
      assert.equal((await settings(versioned(block, body, T0))).status, 200, block)
      const version = db.settings.get(key)!.updated_at
      const retry = await settings(versioned(block, body, T0))
      assert.deepEqual([retry.status, db.settings.get(key)!.updated_at, db.audits], [200, version, audits + 1], block)
      // Si lo dejó así otra persona, sí se avisa.
      db.settings.get(key)!.updated_by = "otra"
      assert.equal((await settings(versioned(block, body, T0))).status, 409, block)
    }
    assert.equal((await settings({ stock: { lowStockThreshold: 9 } })).status, 200)
    assert.equal((await settings({ pricing: { transferDiscountPercent: 12, nationalTaxesIncidencePercent: 21 } })).status, 200)
    assert.equal((await settings({ stock: { lowStockThreshold: 9 }, versions: { shipping: T0 } })).status, 400)
  })
})
