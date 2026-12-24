import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import {
  checkCheckoutDestination,
  getCheckoutPostalCodes,
  getCheckoutProvinceLocalities,
  isCheckoutDestinationCached,
  resetCheckoutDestinationStateForTests,
} from "./checkout-destinations.ts"
import { AndreaniError } from "./client.ts"
import type { AndreaniLocality } from "./types.ts"

function georefResponse(names: string[]) {
  return {
    asentamientos: names.map((nombre, index) => ({
      id: String(index + 1).padStart(8, "0"),
      nombre,
    })),
  }
}

function fakeGeorefFetch(body: unknown) {
  return async () =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })
}

test("Georef: CABA siempre colapsa a una única localidad, sin importar los barrios reales", async () => {
  resetCheckoutDestinationStateForTests()

  const localities = await getCheckoutProvinceLocalities("CABA", {
    fetch: fakeGeorefFetch(georefResponse(["RECOLETA", "CABALLITO", "PALERMO"])),
  })

  assert.equal(localities.length, 1)
  assert.equal(localities[0].name, "CIUDAD AUTÓNOMA DE BUENOS AIRES")
})

test("Georef: Santa Fe conserva las localidades reales, incluida Rosario", async () => {
  resetCheckoutDestinationStateForTests()

  const localities = await getCheckoutProvinceLocalities("Santa Fe", {
    fetch: fakeGeorefFetch(georefResponse(["ROSARIO", "SANTA FE", "LA ROSARIO"])),
  })

  const names = localities.map((l) => l.name)
  assert.ok(names.includes("ROSARIO"))
  assert.ok(names.includes("LA ROSARIO"))
  assert.notEqual(
    names.indexOf("ROSARIO"),
    names.indexOf("LA ROSARIO"),
    "Rosario y La Rosario deben quedar como localidades separadas, no colapsarse",
  )
})

test("Andreani: los códigos postales de una localidad se filtran por la provincia pedida (homónimos)", async () => {
  resetCheckoutDestinationStateForTests()

  const andreaniLocalities: AndreaniLocality[] = [
    { idDeProvLocalidad: 1, localidad: "SAN MARTIN", provincia: "MENDOZA", codigosPostales: ["5570"] },
    { idDeProvLocalidad: 2, localidad: "SAN MARTIN", provincia: "BUENOS AIRES", codigosPostales: ["1650", "1654"] },
  ]

  const mendoza = await getCheckoutPostalCodes("Mendoza", "San Martín", {
    fetch: fakeGeorefFetch(georefResponse(["SAN MARTÍN"])),
    getAndreaniLocalities: async () => andreaniLocalities,
  })
  assert.deepEqual(mendoza.postalCodes, ["5570"])

  resetCheckoutDestinationStateForTests()
  const buenosAires = await getCheckoutPostalCodes("Buenos Aires", "San Martín", {
    fetch: fakeGeorefFetch(georefResponse(["SAN MARTÍN"])),
    getAndreaniLocalities: async () => andreaniLocalities,
  })
  assert.deepEqual(buenosAires.postalCodes, ["1650", "1654"])
})

test("Andreani: la localidad se resuelve igual con o sin tilde (Córdoba)", async () => {
  resetCheckoutDestinationStateForTests()

  const result = await getCheckoutPostalCodes("Cordoba", "Cordoba", {
    fetch: fakeGeorefFetch(georefResponse(["CÓRDOBA"])),
    getAndreaniLocalities: async () => [
      { idDeProvLocalidad: 1, localidad: "CORDOBA", provincia: "CORDOBA", codigosPostales: ["5000", "5001"] },
    ],
  })

  assert.equal(result.locality, "CÓRDOBA")
  assert.deepEqual(result.postalCodes, ["5000", "5001"])
})

test("Andreani: sin cobertura para la localidad, devuelve lista vacía (no un error)", async () => {
  resetCheckoutDestinationStateForTests()

  const result = await getCheckoutPostalCodes("San Juan", "San Juan", {
    fetch: fakeGeorefFetch(georefResponse(["SAN JUAN"])),
    getAndreaniLocalities: async () => {
      throw new AndreaniError("REQUEST_FAILED", "no encontrado", { status: 404 })
    },
  })

  assert.deepEqual(result.postalCodes, [])
})

test("una localidad que no pertenece a la provincia elegida se rechaza server-side", async () => {
  resetCheckoutDestinationStateForTests()

  await assert.rejects(
    () =>
      getCheckoutPostalCodes("Jujuy", "Puerto Madryn", {
        fetch: fakeGeorefFetch(georefResponse(["SAN SALVADOR DE JUJUY"])),
        getAndreaniLocalities: async () => {
          throw new Error("no debería llamarse a Andreani sin localidad válida")
        },
      }),
    (error: unknown) =>
      error instanceof AndreaniError &&
      error.code === "VALIDATION_ERROR" &&
      error.message === "La localidad no corresponde a la provincia seleccionada.",
  )
})

test("isCheckoutDestinationCached sólo confirma un CP realmente cacheado para esa localidad", async () => {
  resetCheckoutDestinationStateForTests()

  assert.equal(isCheckoutDestinationCached("Chubut", "Puerto Madryn", "9120"), false)

  await getCheckoutPostalCodes("Chubut", "Puerto Madryn", {
    fetch: fakeGeorefFetch(georefResponse(["PUERTO MADRYN"])),
    getAndreaniLocalities: async () => [
      { idDeProvLocalidad: 1, localidad: "PUERTO MADRYN", provincia: "CHUBUT", codigosPostales: ["9120"] },
    ],
  })

  assert.equal(isCheckoutDestinationCached("Chubut", "Puerto Madryn", "9120"), true)
  assert.equal(
    isCheckoutDestinationCached("Chubut", "Puerto Madryn", "9999"),
    false,
    "un CP que no vino en la respuesta real nunca debe darse por cacheado",
  )
})

test("cambiar de provincia no reutiliza el catálogo de localidades de otra (sin contaminación de caché)", async () => {
  resetCheckoutDestinationStateForTests()

  const jujuy = await getCheckoutProvinceLocalities("Jujuy", {
    fetch: fakeGeorefFetch(georefResponse(["SAN SALVADOR DE JUJUY"])),
  })
  const chubut = await getCheckoutProvinceLocalities("Chubut", {
    fetch: fakeGeorefFetch(georefResponse(["PUERTO MADRYN", "TRELEW"])),
  })

  assert.deepEqual(jujuy.map((l) => l.name), ["SAN SALVADOR DE JUJUY"])
  assert.deepEqual(chubut.map((l) => l.name).sort(), ["PUERTO MADRYN", "TRELEW"])
})

function bulkSettlement(id: string, nombre: string, provinceId: string) {
  return { id, nombre, provincia: { id: provinceId, nombre: "x" } }
}

function fakeGeorefApiDownFetch(bulkBody: unknown, calls: string[] = []) {
  return async (input: URL | RequestInfo) => {
    const url = String(input)
    calls.push(url)
    if (url.includes("apis.datos.gob.ar")) {
      return new Response("error code: 521", { status: 521 })
    }
    return new Response(JSON.stringify(bulkBody), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })
  }
}

test("Georef API caída (521): las localidades salen de la descarga oficial, filtradas por provincia", async () => {
  resetCheckoutDestinationStateForTests()
  const calls: string[] = []
  const fetchImpl = fakeGeorefApiDownFetch(
    {
      asentamientos: [
        bulkSettlement("82084270", "Rosario", "82"),
        bulkSettlement("82063170", "Santa Fe", "82"),
        bulkSettlement("14014010", "Córdoba", "14"),
      ],
    },
    calls,
  )

  const santaFe = await getCheckoutProvinceLocalities("Santa Fe", { fetch: fetchImpl })
  const cordoba = await getCheckoutProvinceLocalities("Córdoba", { fetch: fetchImpl })

  assert.deepEqual(santaFe.map((l) => l.name), ["ROSARIO", "SANTA FE"])
  assert.deepEqual(cordoba.map((l) => l.name), ["CÓRDOBA"])
  assert.equal(
    calls.filter((url) => url.includes("infra.datos.gob.ar")).length,
    1,
    "la descarga completa se baja una sola vez y se reutiliza para todas las provincias",
  )
})

test("Georef API caída: los códigos postales siguen validando la localidad contra el catálogo oficial", async () => {
  resetCheckoutDestinationStateForTests()
  const result = await getCheckoutPostalCodes("Santa Fe", "rosario", {
    fetch: fakeGeorefApiDownFetch({
      asentamientos: [bulkSettlement("82084270", "Rosario", "82")],
    }),
    getAndreaniLocalities: async (): Promise<AndreaniLocality[]> => [
      {
        idDeProvLocalidad: 1,
        localidad: "ROSARIO",
        provincia: "SANTA FE",
        codigosPostales: ["2000", "2001"],
      },
    ],
  })

  assert.equal(result.locality, "ROSARIO")
  assert.deepEqual(result.postalCodes, ["2000", "2001"])

  await assert.rejects(
    getCheckoutPostalCodes("Santa Fe", "Inventada", {
      fetch: fakeGeorefApiDownFetch({
        asentamientos: [bulkSettlement("82084270", "Rosario", "82")],
      }),
      getAndreaniLocalities: async () => [],
    }),
    (error: unknown) => error instanceof AndreaniError && error.code === "VALIDATION_ERROR",
  )
})

test("CABA no depende de Georef: responde aunque toda la red territorial esté caída", async () => {
  resetCheckoutDestinationStateForTests()
  let fetchCalls = 0
  const localities = await getCheckoutProvinceLocalities("CABA", {
    fetch: async () => {
      fetchCalls += 1
      return new Response("error code: 521", { status: 521 })
    },
  })

  assert.deepEqual(localities.map((l) => l.name), ["CIUDAD AUTÓNOMA DE BUENOS AIRES"])
  assert.equal(fetchCalls, 0)
})

test("API y descarga oficial caídas: error reintentable, nunca una lista inventada", async () => {
  resetCheckoutDestinationStateForTests()
  await assert.rejects(
    getCheckoutProvinceLocalities("Santa Fe", {
      fetch: async () => new Response("error code: 521", { status: 521 }),
    }),
    (error: unknown) =>
      error instanceof AndreaniError &&
      error.code === "SERVICE_UNAVAILABLE" &&
      error.retryable === true,
  )
})

test("el catálogo de referencia territorial ya no fuerza QA -- usa el mismo ambiente que la tarifa", () => {
  const source = readFileSync(new URL("./checkout-destinations.ts", import.meta.url), "utf8")

  assert.doesNotMatch(
    source,
    /ANDREANI_ENV:\s*["']QA["']/,
    "checkout-destinations.ts no debe volver a hardcodear QA: el catálogo de localidades/CP debe resolver el ambiente igual que la cotización real (ver resolveAndreaniReferenceEnvironment), o QA y PROD pueden devolver nomenclatura distinta para el mismo destino",
  )
  assert.match(source, /resolveAndreaniReferenceEnvironment/)
})

test("la ruta de destinos territoriales nunca usa Cache-Control público/compartido", () => {
  const source = readFileSync(
    new URL("../../app/api/andreani/destinos/route.ts", import.meta.url),
    "utf8",
  )

  assert.doesNotMatch(
    source,
    /Cache-Control["']?\s*:\s*["']public/,
    "un Cache-Control público en esta ruta ya causó que una caché de borde (hosting anterior) sirviera la respuesta de una provincia para otra distinta (no varía por query string)",
  )
})

// ── Destinos por código postal ──────────────────────────────────────────

function provinceGeorefFetch(byProvinceId: Record<string, Array<[string, string]>>) {
  return async (input: RequestInfo | URL) => {
    const records = byProvinceId[new URL(String(input)).searchParams.get("provincia") ?? ""] ?? []
    return new Response(JSON.stringify({
      asentamientos: records.map(([nombre, department], index) => ({ id: String(index), nombre, departamento: { nombre: department } })),
    }), { status: 200 })
  }
}
const andreani = (localidad: string, provincia: string, ...codigosPostales: string[]): AndreaniLocality =>
  ({ idDeProvLocalidad: 1, localidad, provincia, codigosPostales })

test("CP: 2000 es Rosario sólo porque el catálogo lo confirma como única localidad", async () => {
  resetCheckoutDestinationStateForTests()
  const { getCheckoutDestinationsByPostalCode } = await import("./checkout-destinations.ts")
  let calls = 0
  const dependencies = {
    fetch: provinceGeorefFetch({ "82": [["Rosario", "Rosario"], ["Funes", "Rosario"]] }),
    getAndreaniLocalitiesByPostalCode: async () => { calls += 1; return [andreani("ROSARIO", "Santa Fe", "2000", "2001"), andreani("FUNES", "Santa Fe", "2132")] },
  }
  const [first, second] = await Promise.all([getCheckoutDestinationsByPostalCode("2000", dependencies), getCheckoutDestinationsByPostalCode("2000", dependencies)])
  assert.deepEqual(first, { postalCode: "2000", provinces: ["Santa Fe"], matches: [{ province: "Santa Fe", locality: "ROSARIO" }], complete: true })
  assert.deepEqual(second, first)
  await getCheckoutDestinationsByPostalCode("2000", dependencies)
  assert.equal(calls, 1, "una sola consulta: simultáneas y repetidas comparten el resultado")
})

test("CP: 1193 es CABA, una única localidad y sin consultar Georef", async () => {
  resetCheckoutDestinationStateForTests()
  const { getCheckoutDestinationsByPostalCode } = await import("./checkout-destinations.ts")
  const result = await getCheckoutDestinationsByPostalCode("1193", {
    fetch: async () => { throw new Error("CABA no consulta Georef") },
    getAndreaniLocalitiesByPostalCode: async () => [andreani("CIUDAD AUTÓNOMA DE BUENOS AIRES", "CAPITAL FEDERAL", "1192", "1193")],
  })
  assert.deepEqual(result, { postalCode: "1193", provinces: ["CABA"], matches: [{ province: "CABA", locality: "CIUDAD AUTÓNOMA DE BUENOS AIRES" }], complete: true })
})

test("CP: una localidad fuera del catálogo oficial deja el resultado incompleto", async () => {
  resetCheckoutDestinationStateForTests()
  const { getCheckoutDestinationsByPostalCode } = await import("./checkout-destinations.ts")
  const result = await getCheckoutDestinationsByPostalCode("5501", {
    fetch: provinceGeorefFetch({ "50": [["Mendoza", "Capital"], ["Godoy Cruz", "Godoy Cruz"]] }),
    getAndreaniLocalitiesByPostalCode: async () => [andreani("GODOY CRUZ", "Mendoza", "5501"), andreani("PARAJE X", "Mendoza", "5501")],
  })
  assert.equal(result.complete, false)
  assert.deepEqual(result.matches, [{ province: "Mendoza", locality: "GODOY CRUZ" }])
})

test("CP: desconocido (404) no es un error; una falla real no se guarda; un formato inválido se rechaza", async () => {
  resetCheckoutDestinationStateForTests()
  const { getCheckoutDestinationsByPostalCode } = await import("./checkout-destinations.ts")
  const missing = async (): Promise<AndreaniLocality[]> => { throw new AndreaniError("REQUEST_FAILED", "sin resultados", { status: 404 }) }
  assert.deepEqual(await getCheckoutDestinationsByPostalCode("9999", { getAndreaniLocalitiesByPostalCode: missing }), { postalCode: "9999", provinces: [], matches: [], complete: true })
  const down = async (): Promise<AndreaniLocality[]> => { throw new AndreaniError("SERVICE_UNAVAILABLE", "caído", { status: 503 }) }
  await assert.rejects(getCheckoutDestinationsByPostalCode("2000", { getAndreaniLocalitiesByPostalCode: down }))
  const ok = await getCheckoutDestinationsByPostalCode("2000", { fetch: provinceGeorefFetch({ "82": [["Rosario", "Rosario"]] }), getAndreaniLocalitiesByPostalCode: async () => [andreani("ROSARIO", "SANTA FE", "2000")] })
  assert.equal(ok.matches.length, 1)
  await assert.rejects(getCheckoutDestinationsByPostalCode("20000"), /4 números/)
})

test("Georef: un nombre repetido en la provincia es una opción que informa sus departamentos", async () => {
  resetCheckoutDestinationStateForTests()
  const localities = await getCheckoutProvinceLocalities("Buenos Aires", {
    fetch: provinceGeorefFetch({ "06": [["Gerli", "Lanús"], ["Gerli", "Avellaneda"], ["La Plata", "La Plata"], ["La Plata", "La Plata"]] }),
  })
  assert.deepEqual(localities.map(({ name, departments }) => [name, departments]), [["GERLI", ["Avellaneda", "Lanús"]], ["LA PLATA", undefined]])
})

const GAZETTEER: AndreaniLocality[] = ([["ROSARIO", ["2000", "2001"]], ["FUNES", ["2132"]], ["PARAJE SIN OFICIALIZAR", ["2000"]]] as const)
  .map(([localidad, codigosPostales]) => ({ localidad, provincia: "SANTA FE", codigosPostales: [...codigosPostales], idDeProvLocalidad: 1 }))
const checkDependencies = {
  fetch: fakeGeorefFetch(georefResponse(["ROSARIO", "FUNES", "PARAJE EL ALBA"])),
  getAndreaniLocalities: async (name: string) => GAZETTEER.filter((item) => item.localidad === name),
  getAndreaniLocalitiesByPostalCode: async (code: string) => GAZETTEER.filter((item) => item.codigosPostales.includes(code)),
}

test("guardar domicilio: sólo se rechaza lo que el catálogo confirma como incompatible", async () => {
  resetCheckoutDestinationStateForTests()
  const check = (province: string, locality: string, postalCode: string) => checkCheckoutDestination({ province, locality, postalCode }, checkDependencies)
  assert.deepEqual(await check("SANTA FE", "Rosario", "2000"), { status: "ok" })
  // El CP 2000 incluye un paraje sin oficializar (catálogo incompleto): igual se sabe que Funes tiene otro código.
  assert.deepEqual(await check("SANTA FE", "FUNES", "2000"), { status: "conflict", field: "locality", message: "El código postal 2000 no corresponde a FUNES. Revisá el domicilio." })
  assert.equal((await check("SANTA FE", "ROSARIO", "2132")).status, "conflict")
  assert.deepEqual(await check("MENDOZA", "GODOY CRUZ", "2000"), { status: "conflict", field: "province", message: "El código postal 2000 no corresponde a MENDOZA. Revisá el domicilio." })
  assert.equal((await check("SANTA FE", "PARAJE EL ALBA", "2000")).status, "unverified", "localidad oficial sin códigos informados")
  assert.equal((await check("SANTA FE", "BARRIO NUEVO", "2000")).status, "unverified", "localidad fuera del catálogo")
  assert.equal((await check("SANTA FE", "ROSARIO", "9999")).status, "unknown")
  assert.equal((await check("SANTA FE", "", "2000")).status, "unverified")
})

test("guardar domicilio: con el catálogo caído o colgado no se bloquea ni se espera sin límite", async () => {
  resetCheckoutDestinationStateForTests()
  const address = { province: "SANTA FE", locality: "FUNES", postalCode: "2000" }
  assert.deepEqual(await checkCheckoutDestination(address, { ...checkDependencies, getAndreaniLocalitiesByPostalCode: async () => { throw new AndreaniError("SERVICE_UNAVAILABLE", "caído") } }), { status: "unavailable" })
  resetCheckoutDestinationStateForTests()
  assert.deepEqual(await checkCheckoutDestination(address, { ...checkDependencies, timeoutMs: 5, getAndreaniLocalitiesByPostalCode: () => new Promise(() => {}) }), { status: "unavailable" })
  resetCheckoutDestinationStateForTests()
})
