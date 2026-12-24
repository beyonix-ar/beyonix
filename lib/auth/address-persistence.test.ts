import assert from "node:assert/strict"
import test, { mock } from "node:test"

import { getCheckoutDestinationsByPostalCode, getCheckoutPostalCodes, resetCheckoutDestinationStateForTests } from "../andreani/checkout-destinations.ts"
import type { AndreaniLocality } from "../andreani/types.ts"

// Rutas REALES de perfil y de alta. Sólo se simula la base (PostgREST y Auth);
// el catálogo queda cargado en la caché del servidor: no hay red externa.

const HOST = "domicilios.invalid"
Object.assign(process.env, { NEXT_PUBLIC_SUPABASE_URL: `https://${HOST}`, NEXT_PUBLIC_SUPABASE_ANON_KEY: "anon", SUPABASE_SERVICE_ROLE_KEY: "service" })
const PLACES: AndreaniLocality[] = ([["ROSARIO", ["2000"]], ["FUNES", ["2132"]]] as const)
  .map(([localidad, codigosPostales]) => ({ localidad, provincia: "SANTA FE", codigosPostales: [...codigosPostales], idDeProvLocalidad: 1 }))

async function warmCatalog() {
  resetCheckoutDestinationStateForTests()
  const dependencies = {
    fetch: async () => Response.json({ asentamientos: ["ROSARIO", "FUNES"].map((nombre, index) => ({ id: String(index), nombre })) }),
    getAndreaniLocalities: async (name: string) => PLACES.filter((item) => item.localidad === name),
    getAndreaniLocalitiesByPostalCode: async (code: string) => PLACES.filter((item) => item.codigosPostales.includes(code)),
  }
  for (const code of ["2000", "2132", "9999"]) await getCheckoutDestinationsByPostalCode(code, dependencies)
  for (const name of ["ROSARIO", "FUNES"]) await getCheckoutPostalCodes("SANTA FE", name, dependencies)
}

async function withProfile(stored: Record<string, unknown>, run: (patch: (body: object) => Promise<{ status: number; body: { field?: string; error?: string } }>, writes: object[]) => Promise<void>) {
  await warmCatalog()
  const writes: object[] = []
  const profile = { id: "u1", dni: "30111222", ...stored }
  const fetchMock = mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    assert.equal(url.hostname, HOST, "ninguna llamada externa")
    if (url.pathname === "/auth/v1/user") return Response.json({ id: "u1", aud: "authenticated", user_metadata: {} })
    assert.equal(url.pathname, "/rest/v1/profiles")
    if (init?.method === "PATCH") {
      const change: object = JSON.parse(String(init.body))
      writes.push(change)
      return Response.json({ ...profile, ...change })
    }
    return Response.json([profile])
  })
  try {
    const { PATCH } = await import("../../app/api/auth/profile/route.ts")
    await run(async (body) => {
      const response = await PATCH(new Request("http://localhost/api/auth/profile", { method: "PATCH", headers: { Authorization: "Bearer t" }, body: JSON.stringify(body) }))
      return { status: response.status, body: await response.json() }
    }, writes)
  } finally { fetchMock.mock.restore() }
}
const ROSARIO = { provincia: "SANTA FE", localidad: "ROSARIO", codigo_postal: "2000" }

test("Mi cuenta: Rosario con CP 2132 se rechaza en el servidor y no escribe nada", async () => {
  await withProfile(ROSARIO, async (patch, writes) => {
    const full = await patch({ province: "SANTA FE", city: "ROSARIO", postalCode: "2132", phone: "3415551234" })
    assert.deepEqual([full.status, full.body.field], [400, "postalCode"])
    assert.match(full.body.error!, /2132 no corresponde a ROSARIO/)
    // Un cambio parcial se completa con lo guardado: tampoco se puede armar por partes.
    assert.equal((await patch({ postalCode: "2132" })).status, 400)
    assert.equal((await patch({ city: "FUNES" })).status, 400)
    assert.deepEqual(writes, [])
    assert.equal((await patch({ province: "SANTA FE", city: "FUNES", postalCode: "2132" })).status, 200)
    assert.equal(writes.length, 1)
  })
})

test("Mi cuenta: un domicilio anterior incompatible no se modifica ni impide editar otros datos", async () => {
  await withProfile({ provincia: "SANTA FE", localidad: "FUNES", codigo_postal: "2000" }, async (patch, writes) => {
    assert.equal((await patch({ phone: "3415551234" })).status, 200)
    assert.equal((await patch({ province: "Santa Fe", city: "Funes", postalCode: "2000", floor: "3" })).status, 200)
    assert.equal(writes.length, 2)
    assert.equal((await patch({ city: "ROSARIO" })).status, 200, "corregirlo se acepta")
  })
})

test("Mi cuenta: un código postal desconocido no se rechaza", async () => {
  await withProfile(ROSARIO, async (patch, writes) => {
    assert.equal((await patch({ postalCode: "9999" })).status, 200)
    assert.equal(writes.length, 1)
  })
})

test("Registro: el servidor rechaza Funes con CP 2000 antes de crear la cuenta", async () => {
  await warmCatalog()
  const { POST } = await import("../../app/api/auth/register/address/route.ts")
  const check = async (body: unknown) => {
    const response = await POST(new Request("http://localhost/api/auth/register/address", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) }))
    return { status: response.status, body: await response.json() as { ok?: boolean; field?: string; error?: string; status?: string } }
  }
  const rejected = await check({ province: "SANTA FE", locality: "FUNES", postalCode: "2000" })
  assert.deepEqual([rejected.status, rejected.body.field, rejected.body.ok], [400, "postalCode", undefined])
  assert.deepEqual((await check({ province: "SANTA FE", locality: "FUNES", postalCode: "2132" })).body, { ok: true, status: "ok" })
  assert.deepEqual((await check({ province: "SANTA FE", locality: "ROSARIO", postalCode: "9999" })).body, { ok: true, status: "unknown" })
  for (const body of ["", "null", "[]", { province: 1, locality: {}, postalCode: null }]) assert.deepEqual((await check(body)).body, { ok: true, status: "unverified" })
})
