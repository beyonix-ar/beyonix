import assert from "node:assert/strict"
import test from "node:test"

import {
  CORREO_ARGENTINO_BASE_URLS,
  CorreoArgentinoError,
  createCorreoArgentinoClient,
  getCorreoArgentinoIntegrationStatus,
  normalizeCorreoArgentinoError,
  resetCorreoArgentinoTokenCache,
  resolveCorreoArgentinoConfig,
  testCorreoArgentinoConnection,
  type CorreoArgentinoHttpRequest,
  type CorreoArgentinoHttpResponse,
} from "./client.ts"
import { toCorreoArgentinoProvinceCode } from "./provinces.ts"

const NOW = Date.parse("2026-12-14T12:00:00Z")
const ENV = {
  NODE_ENV: "test",
  CORREO_ARGENTINO_ENV: "TEST",
  CORREO_ARGENTINO_TEST_USER: "usuario-lab",
  CORREO_ARGENTINO_TEST_PASSWORD: "clave-secreta",
  CORREO_ARGENTINO_TEST_CUSTOMER_ID: "0090000025",
} as NodeJS.ProcessEnv

function jwt(expSeconds: number) {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url")
  return `${encode({ alg: "HS256" })}.${encode({ exp: expSeconds })}.firma`
}

const TOKEN = jwt(NOW / 1000 + 3600)

type Handler = (request: CorreoArgentinoHttpRequest) => CorreoArgentinoHttpResponse | Promise<CorreoArgentinoHttpResponse>

function fakeTransport(routes: Record<string, Handler | Handler[]>) {
  const calls: CorreoArgentinoHttpRequest[] = []
  const counters = new Map<string, number>()
  const transport = async (request: CorreoArgentinoHttpRequest) => {
    calls.push(request)
    const url = new URL(request.url)
    const key = `${request.method} ${url.pathname.replace("/micorreo/v1", "")}`
    const route = routes[key]
    if (!route) throw new Error(`Ruta no esperada: ${key}`)
    const index = counters.get(key) ?? 0
    counters.set(key, index + 1)
    const handler = Array.isArray(route) ? route[Math.min(index, route.length - 1)] : route
    return handler(request)
  }
  return { transport, calls }
}

const json = (status: number, body: unknown): CorreoArgentinoHttpResponse => ({ status, body: JSON.stringify(body) })
const tokenRoute: Handler = () => json(200, { token: TOKEN, expires: "2026-12-14 10:00:00" })

function client(routes: Record<string, Handler | Handler[]>, overrides: Partial<Parameters<typeof createCorreoArgentinoClient>[0]> = {}) {
  resetCorreoArgentinoTokenCache()
  const fake = fakeTransport({ "POST /token": tokenRoute, ...routes })
  const sleeps: number[] = []
  const instance = createCorreoArgentinoClient({
    env: ENV,
    transport: fake.transport,
    now: () => NOW,
    sleep: async (ms) => {
      sleeps.push(ms)
    },
    ...overrides,
  })
  return { instance, calls: fake.calls, sleeps }
}

test("configuración: TEST por defecto, URL oficial fija y credenciales completas obligatorias", () => {
  const config = resolveCorreoArgentinoConfig(ENV)
  assert.equal(config.environment, "TEST")
  assert.equal(config.baseUrl, "https://apitest.correoargentino.com.ar/micorreo/v1")
  assert.equal(CORREO_ARGENTINO_BASE_URLS.PROD, "https://api.correoargentino.com.ar/micorreo/v1")

  assert.throws(
    () => resolveCorreoArgentinoConfig({ ...ENV, CORREO_ARGENTINO_TEST_CUSTOMER_ID: "" }),
    (error: unknown) => error instanceof CorreoArgentinoError && error.code === "CONFIGURATION_ERROR",
  )
  assert.throws(
    () => resolveCorreoArgentinoConfig({ ...ENV, CORREO_ARGENTINO_ENV: "QA" }),
    (error: unknown) => error instanceof CorreoArgentinoError && error.code === "CONFIGURATION_ERROR",
  )
  const status = getCorreoArgentinoIntegrationStatus({ NODE_ENV: "test" } as NodeJS.ProcessEnv)
  assert.equal(status.configured, false)
  assert.equal(status.environment, "TEST")
})

test("configuración: PROD bloqueado sin autorización explícita y siempre bajo NODE_ENV=test", () => {
  const prod = {
    ...ENV,
    CORREO_ARGENTINO_ENV: "PROD",
    CORREO_ARGENTINO_PROD_USER: "u",
    CORREO_ARGENTINO_PROD_PASSWORD: "p",
    CORREO_ARGENTINO_PROD_CUSTOMER_ID: "1",
  } as NodeJS.ProcessEnv
  for (const env of [prod, { ...prod, CORREO_ARGENTINO_ALLOW_PROD: "true" }]) {
    assert.throws(
      () => resolveCorreoArgentinoConfig(env),
      (error: unknown) => error instanceof CorreoArgentinoError && error.code === "PRODUCTION_BLOCKED",
    )
  }
  const allowed = resolveCorreoArgentinoConfig({ ...prod, NODE_ENV: "production", CORREO_ARGENTINO_ALLOW_PROD: "true" })
  assert.equal(allowed.baseUrl, "https://api.correoargentino.com.ar/micorreo/v1")
})

test("token: Basic auth en /token, Bearer en el resto y caché hasta el vencimiento del JWT", async () => {
  const { instance, calls } = client({
    "POST /rates": () => json(200, { customerId: "0090000025", validTo: null, rates: [] }),
  })
  const request = {
    postalCodeOrigin: "1757",
    postalCodeDestination: "1704",
    dimensions: { weightGrams: 2500, heightCm: 10, widthCm: 20, lengthCm: 30 },
  }
  await instance.quoteRates(request)
  await instance.quoteRates(request)
  const tokenCalls = calls.filter((call) => call.url.endsWith("/token"))
  assert.equal(tokenCalls.length, 1)
  assert.equal(tokenCalls[0].headers.Authorization, `Basic ${Buffer.from("usuario-lab:clave-secreta").toString("base64")}`)
  const rateCalls = calls.filter((call) => call.url.endsWith("/rates"))
  assert.equal(rateCalls.length, 2)
  assert.equal(rateCalls[0].headers.Authorization, `Bearer ${TOKEN}`)
})

test("cotización: cuerpo documentado y tarifas Clásico/Expreso para domicilio y sucursal", async () => {
  const { instance, calls } = client({
    "POST /rates": () => json(200, {
      customerId: "0090000025",
      validTo: "2026-12-15T10:31:27.881-03:00",
      rates: [
        { deliveredType: "D", productType: "CP", productName: "Correo Argentino Clasico", price: 498.06, deliveryTimeMin: "2", deliveryTimeMax: "5" },
        { deliveredType: "S", productType: "EP", productName: "Correo Argentino Expreso", price: 398.06, deliveryTimeMin: "1", deliveryTimeMax: "3" },
        { deliveredType: "S", productType: "ZZ", productName: "No documentado", price: 1 },
      ],
    }),
  })
  const response = await instance.quoteRates({
    postalCodeOrigin: "1757",
    postalCodeDestination: "1704",
    dimensions: { weightGrams: 2500, heightCm: 10, widthCm: 20, lengthCm: 30 },
  })
  assert.deepEqual(JSON.parse(calls.at(-1)!.body!), {
    customerId: "0090000025",
    postalCodeOrigin: "1757",
    postalCodeDestination: "1704",
    dimensions: { weight: 2500, height: 10, width: 20, length: 30 },
  })
  assert.deepEqual(response.rates.map((rate) => [rate.deliveredType, rate.productType, rate.price, rate.deliveryTimeMin]), [
    ["D", "CP", 498.06, 2],
    ["S", "EP", 398.06, 1],
  ])
})

test("cotización: rechaza localmente lo que la API no admite, sin llamar a la red", async () => {
  const { instance, calls } = client({})
  const base = { postalCodeOrigin: "1757", postalCodeDestination: "1704" }
  for (const dimensions of [
    { weightGrams: 0, heightCm: 10, widthCm: 10, lengthCm: 10 },
    { weightGrams: 50_001, heightCm: 10, widthCm: 10, lengthCm: 10 },
    { weightGrams: 100, heightCm: 201, widthCm: 10, lengthCm: 10 },
    { weightGrams: 100, heightCm: 150, widthCm: 100, lengthCm: 51 },
    { weightGrams: 100.5, heightCm: 10, widthCm: 10, lengthCm: 10 },
  ]) {
    await assert.rejects(instance.quoteRates({ ...base, dimensions }), (error: unknown) =>
      error instanceof CorreoArgentinoError && error.code === "VALIDATION_ERROR")
  }
  await assert.rejects(instance.quoteRates({ ...base, postalCodeDestination: "B1842ZAB", dimensions: { weightGrams: 1, heightCm: 1, widthCm: 1, lengthCm: 1 } }))
  assert.equal(calls.length, 0)
})

test("cotización: una tarifa sin importe válido es una respuesta inválida (nunca se inventa un precio)", async () => {
  const { instance } = client({
    "POST /rates": () => json(200, { customerId: "1", rates: [{ deliveredType: "D", productType: "CP", price: "gratis" }] }),
  })
  await assert.rejects(
    instance.quoteRates({ postalCodeOrigin: "1757", postalCodeDestination: "1704", dimensions: { weightGrams: 1, heightCm: 1, widthCm: 1, lengthCm: 1 } }),
    (error: unknown) => error instanceof CorreoArgentinoError && error.code === "INVALID_RESPONSE",
  )
})

test("reintentos: 429 y 5xx con retroceso exponencial; 4xx no se reintenta", async () => {
  const ok = json(200, { customerId: "1", rates: [] })
  const { instance, calls, sleeps } = client({
    "POST /rates": [() => json(429, { code: "429", message: "Too Many Requests" }), () => json(503, {}), () => ok],
  })
  const input = { postalCodeOrigin: "1757", postalCodeDestination: "1704", dimensions: { weightGrams: 1, heightCm: 1, widthCm: 1, lengthCm: 1 } }
  await instance.quoteRates(input)
  assert.equal(calls.filter((call) => call.url.endsWith("/rates")).length, 3)
  assert.deepEqual(sleeps, [500, 1000])

  const failing = client({ "POST /rates": () => json(402, { code: "402", message: "Cliente FAP no identificado" }) })
  await assert.rejects(failing.instance.quoteRates(input), (error: unknown) =>
    error instanceof CorreoArgentinoError && error.code === "REQUEST_FAILED" && /Cliente FAP/.test(error.message))
  assert.equal(failing.calls.filter((call) => call.url.endsWith("/rates")).length, 1)

  const down = client({ "POST /rates": () => json(500, {}) })
  await assert.rejects(down.instance.quoteRates(input), (error: unknown) =>
    error instanceof CorreoArgentinoError && error.code === "SERVICE_UNAVAILABLE")
  assert.equal(down.calls.filter((call) => call.url.endsWith("/rates")).length, 3)
})

test("401: renueva el token una sola vez y repite la solicitud", async () => {
  const { instance, calls } = client({
    "GET /agencies": [() => json(401, { code: "401", message: "Unauthorized" }), () => json(200, [])],
  })
  assert.deepEqual(await instance.getAgencies({ provinceCode: "Buenos Aires" }), [])
  assert.equal(calls.filter((call) => call.url.endsWith("/token")).length, 2)
  const agencyCall = calls.find((call) => call.url.includes("/agencies"))!
  const url = new URL(agencyCall.url)
  assert.equal(url.searchParams.get("customerId"), "0090000025")
  assert.equal(url.searchParams.get("provinceCode"), "B")
})

test("sucursales: normaliza el formato documentado", async () => {
  const { instance } = client({
    "GET /agencies": () => json(200, [{
      code: "B0107",
      name: "Monte Grande",
      services: { packageReception: true, pickupAvailability: true },
      location: {
        address: { streetName: "Vicente Lopez", streetNumber: "448", floor: null, locality: "Monte Grande", city: "Esteban Echeverria", province: "Buenos Aires", provinceCode: "B", postalCode: "B1842ZAB" },
        latitude: "-34.81939997",
        longitude: "-58.46747615",
      },
      hours: { sunday: null, monday: { start: "0930", end: "1800" } },
      status: "ACTIVE",
    }]),
  })
  const [agency] = await instance.getAgencies({ provinceCode: "B", service: "pickup_availability" })
  assert.equal(agency.code, "B0107")
  assert.equal(agency.services.pickupAvailability, true)
  assert.equal(agency.latitude, -34.81939997)
  assert.deepEqual(agency.hours.monday, { start: "0930", end: "1800" })
  assert.equal(agency.hours.sunday, null)
  assert.equal(agency.address.postalCode, "B1842ZAB")
})

const importInput = {
  extOrderId: "BX-1042",
  orderNumber: "BX-1042",
  recipient: { name: "Iñaki Peña", email: "cliente@example.com", cellPhone: "1165446544" },
  deliveryType: "D" as const,
  productType: "CP" as const,
  address: { streetName: "Av. Güemes", streetNumber: "1234", floor: "10º A", apartment: "Dto B", city: "Córdoba", provinceCode: "Córdoba", postalCode: "5000" },
  declaredValue: 15000.456,
  dimensions: { weightGrams: 1000, heightCm: 20, widthCm: 20, lengthCm: 40 },
}

test("importación: cuerpo documentado, remitente de la cuenta en null y piso/depto truncados a 3", async () => {
  const { instance, calls } = client({ "POST /shipping/import": () => json(200, { createdAt: "2026-12-14T16:15:04.996-03:00" }) })
  const result = await instance.importShipment(importInput)
  assert.deepEqual(result, { status: "imported", createdAt: "2026-12-14T16:15:04.996-03:00" })
  const body = JSON.parse(calls.at(-1)!.body!)
  assert.equal(body.extOrderId, "BX-1042")
  assert.equal(body.sender.name, null)
  assert.equal(body.sender.originAddress.postalCode, null)
  assert.deepEqual(body.shipping, {
    deliveryType: "D",
    agency: null,
    address: { streetName: "Av. Güemes", streetNumber: "1234", floor: "10º", apartment: "Dto", city: "Córdoba", provinceCode: "X", postalCode: "5000" },
    productType: "CP",
    weight: 1000,
    declaredValue: 15000.46,
    height: 20,
    length: 40,
    width: 20,
  })
  assert.equal(body.recipient.name, "Iñaki Peña")
})

test("importación: sin reintento automático (timeout/5xx quedan inciertos); 'ya fue importada' se informa aparte", async () => {
  let attempts = 0
  const { instance, calls } = client({
    "POST /shipping/import": () => {
      attempts += 1
      if (attempts === 1) throw new CorreoArgentinoError("TIMEOUT", "timeout", { retryable: true })
      if (attempts === 2) return json(503, { message: "caído" })
      return json(402, { code: "402", message: "La orden ya fue importada con anterioridad." })
    },
  })
  await assert.rejects(instance.importShipment(importInput), (error: unknown) => error instanceof CorreoArgentinoError && error.code === "TIMEOUT")
  await assert.rejects(instance.importShipment(importInput), (error: unknown) => error instanceof CorreoArgentinoError && error.code === "SERVICE_UNAVAILABLE")
  assert.deepEqual(await instance.importShipment(importInput), { status: "already_imported" })
  const bodies = calls.filter((call) => call.url.endsWith("/shipping/import")).map((call) => JSON.parse(call.body!).extOrderId)
  assert.deepEqual(bodies, ["BX-1042", "BX-1042", "BX-1042"], "una llamada por intento explícito")
})

test("validación de usuario y apilamiento: contratos oficiales; la contraseña no aparece en errores", async () => {
  const { instance, calls } = client({
    "POST /users/validate": [
      () => json(200, { customerId: "0090000025", createdAt: "2021-03-10" }),
      () => json(404, { code: "404", message: "Usuario no valido o inexistente" }),
    ],
    "POST /rates/calculate": () => json(200, [{ id: 77, dimensions: { quantity: 0, weight: 10000.0, height: 40.0, width: 50.0, length: 60.0, locationId: null, deliveryType: null } }]),
  })
  assert.deepEqual(await instance.validateUser({ email: "cuenta@beyonix.test", password: "s3cr3t-pass" }), { customerId: "0090000025", createdAt: "2021-03-10" })
  await assert.rejects(instance.validateUser({ email: "cuenta@beyonix.test", password: "s3cr3t-pass" }), (error: unknown) =>
    error instanceof CorreoArgentinoError && error.code === "NOT_FOUND" && !/s3cr3t/.test(error.message))
  assert.deepEqual(
    await instance.calculatePackage({ orderId: 77, packages: [{ quantity: 2, weightGrams: 2500, heightCm: 35, widthCm: 45, lengthCm: 10 }] }),
    { weight: 10000, height: 40, width: 50, length: 60 },
  )
  const calculate = JSON.parse(calls.find((call) => call.url.endsWith("/rates/calculate"))!.body!)
  assert.deepEqual(calculate, { orders: [{ id: 77, dimensions: [{ quantity: 2, weight: 2500, height: 35, width: 45, length: 10 }] }] })
})

test("importación: sucursal exige código; domicilio exige dirección; nada se envía si falta", async () => {
  const { instance, calls } = client({})
  await assert.rejects(instance.importShipment({ ...importInput, deliveryType: "S", agency: null }), /código de sucursal/)
  await assert.rejects(instance.importShipment({ ...importInput, address: null }), /dirección/)
  await assert.rejects(instance.importShipment({ ...importInput, address: { ...importInput.address, provinceCode: "Narnia" } }), /provincia/)
  await assert.rejects(instance.importShipment({ ...importInput, dimensions: { ...importInput.dimensions, heightCm: 256 } }), /alto/)
  assert.equal(calls.length, 0)
})

test("seguimiento: GET con cuerpo shippingId; fechas en hora argentina; error 200 → NOT_FOUND", async () => {
  const { instance, calls } = client({
    "GET /shipping/tracking": [
      () => json(200, [{ id: "000017496", productId: "HC", trackingNumber: "000500076393019A3G0C701", events: [
        { event: "PREIMPOSICION", date: "28-08-2024 10:33", branch: "CORREO ARGENTINO", status: "", sign: "" },
      ] }]),
      () => json(200, { date: "2025-01-13T14:56:09.832-03:00", error: "No existe el cliente o pedido", code: "0" }),
    ],
  })
  const [tracking] = await instance.getTracking("000500076393019A3G0C701")
  const call = calls.find((item) => item.url.endsWith("/shipping/tracking"))!
  assert.equal(call.method, "GET")
  assert.deepEqual(JSON.parse(call.body!), { shippingId: "000500076393019A3G0C701" })
  assert.equal(tracking.events[0].occurredAt, "2024-08-28T13:33:00.000Z")
  assert.equal(tracking.events[0].status, null)
  await assert.rejects(instance.getTracking("000500076393019A3G0C701"), (error: unknown) =>
    error instanceof CorreoArgentinoError && error.code === "NOT_FOUND")
})

test("errores: nunca exponen credenciales ni tokens", () => {
  const safe = normalizeCorreoArgentinoError(
    new CorreoArgentinoError("REQUEST_FAILED", `falló con clave-secreta y Bearer ${TOKEN}`),
    ENV,
  )
  assert.doesNotMatch(safe.message, /clave-secreta/)
  assert.doesNotMatch(safe.message, /eyJ|firma/)
  assert.equal(normalizeCorreoArgentinoError(new Error("ECONNRESET")).message, "No se pudo completar la comunicación con Correo Argentino.")
})

test("prueba de conexión: token nuevo + sucursales; credenciales rechazadas informan error sin lanzar", async () => {
  resetCorreoArgentinoTokenCache()
  const ok = fakeTransport({ "POST /token": tokenRoute, "GET /agencies": () => json(200, []) })
  const success = await testCorreoArgentinoConnection({ env: ENV, transport: ok.transport, now: () => NOW })
  assert.equal(success.status, "success")
  assert.equal(success.environment, "TEST")

  resetCorreoArgentinoTokenCache()
  const denied = fakeTransport({ "POST /token": () => json(401, { code: "401", message: "Unauthorized" }) })
  const failure = await testCorreoArgentinoConnection({ env: ENV, transport: denied.transport, now: () => NOW })
  assert.equal(failure.status, "error")
  assert.match(failure.message, /credenciales/)
})

test("provincias: nombres de la tienda y del catálogo territorial a códigos MiCorreo", () => {
  assert.equal(toCorreoArgentinoProvinceCode("CABA"), "C")
  assert.equal(toCorreoArgentinoProvinceCode("Buenos Aires"), "B")
  assert.equal(toCorreoArgentinoProvinceCode("Tucumán"), "T")
  assert.equal(toCorreoArgentinoProvinceCode("NEUQUEN"), "Q")
  assert.equal(toCorreoArgentinoProvinceCode("Tierra del Fuego, Antártida e Islas del Atlántico Sur"), "V")
  assert.equal(toCorreoArgentinoProvinceCode("Z"), "Z")
  assert.equal(toCorreoArgentinoProvinceCode("I"), null)
  assert.equal(toCorreoArgentinoProvinceCode(""), null)
})
