import assert from "node:assert/strict"
import test, { mock } from "node:test"
import { AuthClient } from "@supabase/supabase-js"

import type { CarriersOverview, PreviewResponse } from "./admin-types.ts"
import { DEFAULT_LOCAL_SCHEDULE } from "../local-delivery-schedule.ts"
import { DEFAULT_ANNOUNCEMENT_BAR } from "../../announcements/announcement-bar.ts"
import { DEFAULT_CARRIER_RULES } from "./modalities.ts"

// Rutas con Supabase simulado a nivel HTTP: permisos, versiones, y que la vista
// previa y la tienda con banderas apagadas no escriben ni leen de más.

const ADMIN = "10000000-0000-4000-8000-000000000001"
const HOST = "carriers.invalid"
const FLAGS = ["BEYONIX_MULTICARRIER_ENABLED", "BEYONIX_CHECKOUT_SELECTOR_ENABLED", "BEYONIX_ANNOUNCEMENT_BAR_ENABLED"]
const ENV: Record<string, string> = { NEXT_PUBLIC_SUPABASE_URL: `https://${HOST}`, NEXT_PUBLIC_SUPABASE_ANON_KEY: "test-anon", SUPABASE_SERVICE_ROLE_KEY: "test-service-role-key-with-enough-length" }
const PRODUCT = { id: 24, nombre: "BALANZA DE BAÑO", sku: null, activo: true, precio: 40_000, imagen_principal: null, categoria_id: 3, peso_empaquetado_kg: 0.9, largo_paquete_cm: 28, ancho_paquete_cm: 28, alto_paquete_cm: 4, producto_variantes: [] }

interface Options { role?: string; table?: "missing" | "ok"; rpc?: () => Response; settings?: Record<string, unknown>; documents?: Record<string, unknown>; flags?: string[] }
type Call = { method: string; path: string; body: unknown }

async function withBackend(options: Options, run: (calls: Call[]) => Promise<void>) {
  const keys = [...Object.keys(ENV), ...FLAGS, "CORREO_ARGENTINO_ENV"]
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
  for (const key of keys) delete process.env[key]
  Object.assign(process.env, ENV, Object.fromEntries((options.flags ?? []).map((flag) => [flag, "true"])))
  const calls: Call[] = []
  const claims = mock.method(AuthClient.prototype, "getClaims", async () => ({ data: { claims: { sub: ADMIN } }, error: null }))
  const fetchMock = mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    assert.equal(url.hostname, HOST, `llamada externa inesperada a ${url.hostname}`)
    const path = url.pathname.replace("/rest/v1/", "")
    calls.push({ method: init?.method ?? "GET", path, body: init?.body ? JSON.parse(String(init.body)) : null })
    const single = (new Headers(init?.headers).get("accept") ?? "").includes("vnd.pgrst.object")
    const reply = (rows: object[]) => Response.json(single ? rows[0] ?? null : rows)
    if (path === "profiles") return Response.json({ id: ADMIN, email: null, rol: options.role ?? "admin" })
    if (path === "productos") return reply([PRODUCT])
    if (path === "site_settings") {
      const wanted = /^eq\.(.+)$/.exec(url.searchParams.get("key") ?? "")?.[1]
      const rows = Object.entries({ andreani_commercial: { enabled: true }, pricing: { transferDiscountPercent: 10, nationalTaxesIncidencePercent: 21 }, ...options.settings }).map(([key, value]) => ({ key, value }))
      return reply(wanted ? rows.filter((row) => row.key === wanted) : rows)
    }
    if (path === "storefront_logistics_config") {
      if (options.table !== "ok") return Response.json({ code: "PGRST205", message: "no existe" }, { status: 404 })
      const section = (url.searchParams.get("section") ?? "").replace("eq.", "")
      return reply([{ document: options.documents?.[section] ?? {}, row_version: 4 }])
    }
    if (path === "rpc/storefront_commercial_switch" || path === "rpc/andreani_operations_set") return options.rpc?.() ?? Response.json(true)
    if (path === "rpc/storefront_logistics_save") return options.rpc?.() ?? Response.json(5)
    if (path.startsWith("correo_sim") || path.startsWith("packing_sim") || path === "stock_condicionado" || path === "conditioned_stock") return reply([])
    return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } })
  })
  const { invalidateSiteSettingsCache } = await import("../../site-settings.ts")
  invalidateSiteSettingsCache()
  try { await run(calls) } finally {
    claims.mock.restore()
    fetchMock.mock.restore()
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
  }
}

const request = (method: string, body?: unknown, auth = true) => new Request("http://localhost/api", { method, headers: { "Content-Type": "application/json", ...(auth ? { Authorization: "Bearer test" } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) })
const admin = () => import("../../../app/api/admin/logistics/carriers/route.ts")
const preview = () => import("../../../app/api/admin/logistics/carriers/preview/route.ts")
const PREVIEW = {
  items: [{ productId: 24, variantId: null, quantity: 1 }], destination: { provincia: "Santa Fe", localidad: "Rosario", cpDestino: "2000" },
  carriers: { beyonix: true, correo_argentino: false, andreani: false }, now: "2027-02-01T13:59", accreditedAt: null, payment: "transferencia", rules: DEFAULT_CARRIER_RULES, schedule: DEFAULT_LOCAL_SCHEDULE,
}

test("sólo Admin y Super Admin", async () => {
  const { GET, PUT } = await admin()
  const { POST } = await preview()
  for (const role of ["operador", "cliente"]) await withBackend({ role }, async () => {
    for (const response of [await GET(request("GET")), await PUT(request("PUT", {})), await POST(request("POST", PREVIEW))]) assert.equal(response.status, 403)
  })
  await withBackend({}, async () => { assert.equal((await GET(request("GET", undefined, false))).status, 401) })
})

test("panel sin migración: valores iniciales, banderas apagadas y guardado explicado", async () => {
  const { GET, PUT } = await admin()
  await withBackend({ rpc: () => Response.json({ code: "PGRST202", message: "no existe" }, { status: 404 }) }, async (calls) => {
    const data = await (await GET(request("GET"))).json() as CarriersOverview
    assert.deepEqual(data.flags, { multicarrier: false, checkoutSelector: false, announcementBar: false })
    assert.deepEqual([data.carriers.rowVersion, data.schedule.document, data.announcements.document.enabled], [null, DEFAULT_LOCAL_SCHEDULE, false])
    assert.ok(calls.every((call) => call.method === "GET"))
    const saved = await PUT(request("PUT", { section: "carriers", rowVersion: 1, document: DEFAULT_CARRIER_RULES }))
    assert.equal(saved.status, 503)
    assert.match((await saved.json() as { error: string }).error, /migración/)
  })
})

test("guardar: valida, controla la versión y usa el actor autenticado", async () => {
  const { PUT } = await admin()
  await withBackend({ table: "ok" }, async (calls) => {
    assert.equal((await PUT(request("PUT", { section: "local_schedule", rowVersion: 4, document: { ...DEFAULT_LOCAL_SCHEDULE, cutoff: "99:00" } }))).status, 400)
    assert.equal((await PUT(request("PUT", { section: "announcements", rowVersion: 4, document: { ...DEFAULT_ANNOUNCEMENT_BAR, items: [{ id: "a", kind: "custom", text: "Envío gratis a todo el país desde {{envio_gratis_local}}", reviewedText: null, href: null, enabled: true, startsAt: null, endsAt: null }] } }))).status, 400)
    assert.equal((await PUT(request("PUT", { section: "site_settings", rowVersion: 4, document: {} }))).status, 400)
    assert.equal(calls.filter((call) => call.path.startsWith("rpc")).length, 0)
    const ok = await PUT(request("PUT", { section: "carriers", rowVersion: 4, document: DEFAULT_CARRIER_RULES }))
    assert.equal((await ok.json() as { rowVersion: number }).rowVersion, 5)
    assert.deepEqual(calls.at(-1)!.body, { p_actor_id: ADMIN, p_section: "carriers", p_expected_row_version: 4, p_document: DEFAULT_CARRIER_RULES })
  })
  await withBackend({ table: "ok", rpc: () => Response.json({ code: "P0001", message: "STOREFRONT_LOGISTICS_VERSION_CONFLICT" }, { status: 400 }) }, async () => {
    assert.equal((await PUT(request("PUT", { section: "carriers", rowVersion: 3, document: DEFAULT_CARRIER_RULES }))).status, 409)
  })
})

test("vista previa: 13:59 y 14:00, CP no habilitado, pago pendiente y acreditado; nunca escribe", async () => {
  const { POST } = await preview()
  await withBackend({}, async (calls) => {
    const run = async (patch: object) => { const response = await POST(request("POST", { ...PREVIEW, ...patch })); const data = await response.json() as PreviewResponse & { error?: string }; assert.equal(response.status, 200, data.error); return data }
    const before = await run({})
    assert.deepEqual([before.options.length, before.options[0].finalPrice, before.delivery], [1, 2500, null])
    assert.match(before.options[0].note!, /podrías recibir tu pedido hoy/)
    assert.ok(before.paymentDiscount > 0)
    const after = await run({ now: "2027-02-01T14:00", accreditedAt: "2027-02-01T14:00", payment: "mercadopago" })
    assert.deepEqual([after.options[0].note, after.delivery!.sameDayPossible, after.delivery!.text, after.paymentDiscount], [null, false, "Entrega estimada: entre el martes 2/2 y el jueves 4/2.", 0])
    const outside = await run({ destination: { ...PREVIEW.destination, cpDestino: "2001" } })
    assert.deepEqual([outside.options, outside.carriers[0].status], [[], "no_coverage"])
    const free = await run({ items: [{ productId: 24, variantId: null, quantity: 2 }] })
    assert.deepEqual([free.options[0].finalPrice, free.options[0].previousPrice], [0, 2500])
    assert.equal((await POST(request("POST", { ...PREVIEW, destination: { ...PREVIEW.destination, cpDestino: "x" } }))).status, 400)
    assert.ok(calls.every((call) => call.method === "GET"), JSON.stringify(calls.filter((call) => call.method !== "GET")))
  })
})

test("interruptores de venta: con la bandera apagada el servidor los rechaza; encendida cambia sólo enabled", async () => {
  const { PATCH } = await admin()
  const off = { carrier: "beyonix", enabled: false }
  await withBackend({}, async (calls) => {
    const refused = await PATCH(request("PATCH", off))
    assert.equal(refused.status, 409)
    assert.equal((await refused.json() as { code: string }).code, "PREVIEW_ONLY")
    assert.equal(calls.some((call) => call.method !== "GET"), false)
  })
  const flags = ["BEYONIX_MULTICARRIER_ENABLED"]
  await withBackend({ flags, role: "operador" }, async () => { assert.equal((await PATCH(request("PATCH", off))).status, 403) })
  await withBackend({ flags }, async (calls) => {
    for (const bad of [{ carrier: "correo_argentino", enabled: true }, { carrier: "andreani" }, { ...off, customerPrice: 1 }, { ...off, enabled: "no" }]) assert.equal((await PATCH(request("PATCH", bad))).status, 400)
    assert.equal((await PATCH(request("PATCH", off))).status, 200)
    const writes = calls.filter((call) => call.method !== "GET")
    assert.equal(writes.length, 1)
    assert.deepEqual([writes[0].path, (writes[0].body as { p_key: string }).p_key, (writes[0].body as { p_enabled: boolean }).p_enabled], ["rpc/storefront_commercial_switch", "local_delivery", false])
  })
  await withBackend({ flags, rpc: () => Response.json({ code: "PGRST202", message: "no existe" }, { status: 404 }) }, async () => { assert.equal((await PATCH(request("PATCH", off))).status, 503) })
})

test("tienda con banderas apagadas: rutas nuevas inexistentes y configuración pública sin cambios", async () => {
  const quote = await import("../../../app/api/shipping/quote/route.ts")
  const announcements = await import("../../../app/api/store/announcements/route.ts")
  const settings = await import("../../../app/api/store/settings/route.ts")
  await withBackend({ table: "ok" }, async (calls) => {
    assert.equal((await quote.POST(request("POST", {}))).status, 404)
    assert.equal((await announcements.GET()).status, 404)
    assert.equal(calls.length, 0, "sin lecturas")
    const data = await (await settings.GET()).json() as { settings: object }
    assert.equal(Object.hasOwn(data.settings, "shippingExperience"), false)
    assert.equal(calls.some((call) => call.path === "storefront_logistics_config"), false)
  })
})

test("con la barra encendida se publica lo vigente; desactivada o sin poder leer, nada", async () => {
  const announcements = await import("../../../app/api/store/announcements/route.ts")
  const read = async () => (await (await announcements.GET()).json() as { bar: { items: Array<{ text: string }> } | null }).bar
  const flags = ["BEYONIX_MULTICARRIER_ENABLED", "BEYONIX_ANNOUNCEMENT_BAR_ENABLED"]
  const on = { announcements: { ...DEFAULT_ANNOUNCEMENT_BAR, enabled: true } }
  await withBackend({ table: "ok", flags, documents: on }, async () => { assert.ok((await read())!.items.some((item) => /zonas habilitadas de Rosario/.test(item.text))) })
  await withBackend({ table: "ok", flags, documents: on, settings: { local_delivery: { enabled: false, customerPrice: 2500, internalDeliveryCost: 1, freeThreshold: 50_000, postalCodes: ["2000"] } } }, async () => {
    assert.doesNotMatch(JSON.stringify(await read()), /BEYONIX|Rosario/)
  })
  await withBackend({ table: "ok", flags }, async () => { assert.equal(await read(), null) })
})
