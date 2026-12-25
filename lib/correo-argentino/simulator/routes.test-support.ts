/** Arnés compartido por las pruebas de rutas del simulador. */

import assert from "node:assert/strict"
import { mock } from "node:test"
import { AuthClient } from "@supabase/supabase-js"

import { ADMIN, setup } from "./db.test-support.ts"

// Rutas reales contra la migración real en PGlite: el cliente de Supabase habla
// con un PostgREST mínimo. Sin red.

const HOST = "correo-evidence.invalid"
const ENV = { NEXT_PUBLIC_SUPABASE_URL: `https://${HOST}`, NEXT_PUBLIC_SUPABASE_ANON_KEY: "anon", SUPABASE_SERVICE_ROLE_KEY: "service" }
const PRODUCT = { id: 1, nombre: "CAJA", sku: null, activo: true, precio: 1000, imagen: null, categoria_id: null, peso_empaquetado_kg: 1, largo_paquete_cm: 20, ancho_paquete_cm: 15, alto_paquete_cm: 10, producto_variantes: [] }

export type Database = Awaited<ReturnType<typeof setup>>
/** Fallas de la base que arma cada prueba. `committed`: la activación ya se confirmó. Lo que lanza simula un corte de red. */
export const network = { committed: 0, reads: [] as string[], fault: null as null | ((path: string, committed: number) => Response | void) }
/** Configuración de envíos de la tienda; la cambia cada prueba. */
export const store = { markup: 1, shipping: { defaultShippingCost: 0, freeShippingMinAmount: 1_000_000, shippingBonusMax: 3000, freeShippingMode: "full", logisticsBaseSubsidy: 0 } }
export async function withApi(run: (db: Database) => Promise<void>, role = "admin") {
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
    if (path === "audit_logs") {
      // Columnas con ruta JSON, como las resuelve PostgREST: alias:columna->a->b (o ->> para texto).
      const columns = url.searchParams.get("select")!.split(",").map((part) => {
        const [alias, source] = part.trim().includes(":") ? part.trim().split(":") : [part.trim(), part.trim()]
        return `${source.replace(/(->>?)([a-zA-Z_]+)/g, "$1'$2'")} as ${alias}`
      })
      const record = url.searchParams.get("record_id")!
      const ids = record.startsWith("eq.") ? [record.slice(3)] : record.slice(4, -1).split(",")
      const present = url.searchParams.get("before_data->>active_tariff_version_id") === "not.is.null" ? " and before_data->>'active_tariff_version_id' is not null" : ""
      const { rows } = await db.query<Record<string, unknown>>(`select ${columns.join(", ")} from public.audit_logs where table_name = $1 and record_id = any($2)${present} order by id desc limit ${Number(url.searchParams.get("limit") ?? 1000)}`, [url.searchParams.get("table_name")!.slice(3), ids])
      return reply(rows)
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

export const request = (body?: unknown, method = body === undefined ? "GET" : "POST", auth = true) =>
  new Request("http://localhost/api", { method, headers: { "Content-Type": "application/json", ...(auth ? { Authorization: "Bearer t" } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) })
export async function json<T>(response: Response, status = 200): Promise<T> {
  const text = await response.text()
  assert.equal(response.status, status, text)
  return JSON.parse(text) as T
}
