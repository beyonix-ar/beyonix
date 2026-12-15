import assert from "node:assert/strict"
import test from "node:test"

import { CorreoArgentinoError, type CorreoArgentinoHttpRequest, type CorreoArgentinoHttpResponse } from "./client.ts"
import {
  createPaqarClient,
  formatPaqarSaleDate,
  getPaqarIntegrationStatus,
  PAQAR_BASE_URLS,
  resolvePaqarConfig,
  testPaqarConnection,
  type PaqarOrderInput,
} from "./paqar-client.ts"

// PAQ.AR API 2.0 (apiPaqAr-v2.pdf) con un transporte simulado: nunca se
// llama a Correo Argentino.

const ENV = {
  NODE_ENV: "test",
  CORREO_ARGENTINO_PAQAR_ENV: "TEST",
  CORREO_ARGENTINO_PAQAR_TEST_AGREEMENT: "18017",
  CORREO_ARGENTINO_PAQAR_TEST_API_KEY: "clave-api-paqar-lab",
} as NodeJS.ProcessEnv

type Handler = (request: CorreoArgentinoHttpRequest) => CorreoArgentinoHttpResponse
const json = (status: number, body: unknown): CorreoArgentinoHttpResponse => ({ status, body: JSON.stringify(body) })

function client(routes: Record<string, Handler | Handler[]>, env: NodeJS.ProcessEnv = ENV) {
  const calls: CorreoArgentinoHttpRequest[] = []
  const counters = new Map<string, number>()
  const instance = createPaqarClient({
    env,
    sleep: async () => {},
    transport: async (request) => {
      calls.push(request)
      const key = `${request.method} ${new URL(request.url).pathname.replace("/paqar/v1", "")}`
      const route = routes[key]
      if (!route) throw new Error(`Ruta no esperada: ${key}`)
      const index = counters.get(key) ?? 0
      counters.set(key, index + 1)
      return (Array.isArray(route) ? route[Math.min(index, route.length - 1)] : route)(request)
    },
  })
  return { instance, calls }
}

const ORDER: PaqarOrderInput = {
  sender: {
    businessName: "BEYONIX",
    email: "envios@beyonix.test",
    address: { streetName: "San Martín", streetNumber: "1234", cityName: "Rosario", state: "S", zipCode: "2000" },
  },
  recipient: {
    name: "Iñaki Peña",
    cellphoneNumber: "3415550000",
    address: { streetName: "Belgrano", streetNumber: "55", cityName: "Córdoba", floor: "3", department: "B", state: "X", zipCode: "5000" },
  },
  parcel: { heightCm: 20, widthCm: 30, depthCm: 40, weightGrams: 2500, declaredValue: 15000.456 },
  deliveryType: "homeDelivery",
  saleDate: new Date("2026-12-14T15:30:00Z"),
  serviceType: "CP",
}

test("configuración: credenciales propias de PAQ.AR (acuerdo + API-Key), URL oficial y PROD bloqueado", () => {
  assert.deepEqual(resolvePaqarConfig(ENV), { environment: "TEST", baseUrl: PAQAR_BASE_URLS.TEST, agreement: "18017", apiKey: "clave-api-paqar-lab" })
  assert.equal(PAQAR_BASE_URLS.TEST, "https://apitest.correoargentino.com.ar/paqar/v1")
  assert.equal(PAQAR_BASE_URLS.PROD, "https://api.correoargentino.com.ar/paqar/v1")
  assert.throws(() => resolvePaqarConfig({ ...ENV, CORREO_ARGENTINO_PAQAR_ENV: "PROD", CORREO_ARGENTINO_PAQAR_ALLOW_PROD: "true" }), /no está autorizado/)
  // Las credenciales MiCorreo no sirven para PAQ.AR.
  const micorreoOnly = { NODE_ENV: "test", CORREO_ARGENTINO_TEST_USER: "u", CORREO_ARGENTINO_TEST_PASSWORD: "p", CORREO_ARGENTINO_TEST_CUSTOMER_ID: "1" } as NodeJS.ProcessEnv
  assert.equal(getPaqarIntegrationStatus(micorreoOnly).configured, false)
})

test("validar credenciales: GET /auth con Apikey y agreement; 401 informa sin exponer la clave", async () => {
  const { instance, calls } = client({ "GET /auth": [() => ({ status: 204, body: "" }), () => json(401, { status: 401, message: "Account not found by apiKey" })] })
  assert.equal(await instance.validateCredentials(), true)
  assert.equal(calls[0].headers.Authorization, "Apikey clave-api-paqar-lab")
  assert.equal(calls[0].headers.agreement, "18017")
  await assert.rejects(instance.validateCredentials(), (error: unknown) => error instanceof CorreoArgentinoError && error.code === "UNAUTHORIZED")
  const result = await testPaqarConnection({ env: ENV, transport: async () => json(401, { message: "Apikey clave-api-paqar-lab inválida" }) })
  assert.equal(result.status, "error")
  assert.doesNotMatch(result.message, /clave-api-paqar-lab/)
})

test("alta de orden: un solo bulto, strings como el manual, saleDate -03:00 y trackingNumber; sin reintento", async () => {
  const { instance, calls } = client({
    "POST /orders": [() => json(200, { trackingNumber: "3333007773" }), () => json(503, { message: "caído" })],
  })
  assert.deepEqual(await instance.createOrder(ORDER), { trackingNumber: "3333007773" })
  const body = JSON.parse(calls[0].body!)
  assert.equal(body.sellerId, "18017", "sin sellerId se usa el acuerdo")
  assert.deepEqual(body.order.parcels, [{ dimensions: { height: "20", width: "30", depth: "40" }, productWeight: "2500", productCategory: "", declaredValue: "15000.46" }])
  assert.equal(body.order.deliveryType, "homeDelivery")
  assert.equal(body.order.saleDate, "2026-12-14T12:30:00-03:00")
  assert.equal(body.order.shippingData.address.state, "X")
  assert.equal(body.order.shippingData.name, "Iñaki Peña")
  await assert.rejects(instance.createOrder(ORDER), (error: unknown) => error instanceof CorreoArgentinoError && error.code === "SERVICE_UNAVAILABLE")
  assert.equal(calls.filter((call) => call.url.endsWith("/orders")).length, 2, "un 5xx en el alta no se reintenta solo")
})

test("alta de orden: validaciones locales del manual; nada se envía si fallan", async () => {
  const { instance, calls } = client({})
  await assert.rejects(instance.createOrder({ ...ORDER, parcel: { ...ORDER.parcel, weightGrams: 100_000 } }), /peso/)
  await assert.rejects(instance.createOrder({ ...ORDER, parcel: { ...ORDER.parcel, heightCm: 1000 } }), /alto/)
  await assert.rejects(instance.createOrder({ ...ORDER, serviceType: "CPX" }), /tipo de servicio/)
  await assert.rejects(instance.createOrder({ ...ORDER, deliveryType: "agency", agencyId: "" }), /código PAQ.AR/)
  await assert.rejects(instance.createOrder({ ...ORDER, recipient: { ...ORDER.recipient, address: null } }), /dirección/)
  await assert.rejects(instance.createOrder({ ...ORDER, sender: { ...ORDER.sender, address: { ...ORDER.sender.address, state: "Ñ" } } }), /provincia/)
  assert.equal(calls.length, 0)
  assert.equal(formatPaqarSaleDate(new Date("2026-01-01T02:00:00Z")), "2025-12-31T23:00:00-03:00")
})

test("rótulos 10x15: POST /labels con labelFormat; PDF decodificado y errores por número", async () => {
  const pdf = Buffer.from("%PDF-1.7\nrotulo").toString("base64")
  const { instance, calls } = client({
    "POST /labels": [
      () => json(200, [
        { trackingNumber: "TN1", fileBase64: pdf, fileName: "18017_18017_TN1.pdf", result: "OK" },
        { trackingNumber: "TN2", fileBase64: "", fileName: null, result: "ERROR: TN inexistente" },
      ]),
      () => json(200, [{ trackingNumber: "TN3", fileBase64: Buffer.from("<html>").toString("base64"), result: "OK" }]),
    ],
  })
  const labels = await instance.getLabels(["TN1", "TN2"])
  assert.equal(new URL(calls[0].url).searchParams.get("labelFormat"), "10x15")
  assert.deepEqual(JSON.parse(calls[0].body!), [{ sellerId: "18017", trackingNumber: "TN1" }, { sellerId: "18017", trackingNumber: "TN2" }])
  assert.equal(labels[0].ok, true)
  assert.equal(labels[0].pdf?.subarray(0, 5).toString(), "%PDF-")
  assert.deepEqual([labels[1].ok, labels[1].pdf, labels[1].result], [false, null, "ERROR: TN inexistente"])
  await assert.rejects(instance.getLabels(["TN3"]), /no es un PDF/)
})

test("cancelación, historial y sucursales según el manual", async () => {
  const { instance, calls } = client({
    "PATCH /orders/1801740CPTLEL9A501/cancel": () => json(200, { codigo: 200, mensaje: "Tracking Number: 12 – Description: Pedido Cancelado - No fue impuesto" }),
    "GET /tracking": () => json(200, [
      { id: null, quantity: 0, trackingNumber: "180176G2204I471801", event: [] },
      { id: null, quantity: 2, serviceType: "CP", trackingNumber: "1801740CPTLEL9A501", event: [
        { facilityCode: "CORREO ARGENTINO", statusId: "CAN", status: "EN PROCESO DE CANCELACION", date: "28-06-2022 11:53", sign: "", facility: "CORREO ARGENTINO" },
      ] },
    ]),
    "GET /agencies": () => json(200, [{
      location: { geolocation: { latitude: "-32.370737", longitude: "-61.360767" }, state_name: "SANTA FE", city_name: "SAN GENARO", street_name: "JUAN LAZARTE", street_number: "1498", zip_code: "S2146ZAA" },
      agency_id: "SCQ", agency_name: "SAN GENARO", package_reception: true, pickup_availability: true, schedule: "LUN A VIE 08.00 A 14.30",
    }]),
  })
  assert.match((await instance.cancelOrder("1801740CPTLEL9A501")).message, /Pedido Cancelado/)
  const tracking = await instance.getTracking(["180176G2204I471801", "1801740CPTLEL9A501"])
  assert.deepEqual(tracking.map((entry) => entry.found), [false, true])
  assert.equal(tracking[1].events[0].statusId, "CAN")
  const trackingCall = calls.find((call) => call.url.includes("/tracking"))!
  assert.deepEqual(JSON.parse(trackingCall.body!), [{ trackingNumber: "180176G2204I471801" }, { trackingNumber: "1801740CPTLEL9A501" }])
  const agencies = await instance.getAgencies({ stateId: "S", pickupAvailability: true })
  assert.deepEqual([agencies[0].agencyId, agencies[0].latitude, agencies[0].pickupAvailability], ["SCQ", -32.370737, true])
  const agenciesCall = calls.find((call) => call.url.includes("/agencies"))!
  assert.equal(new URL(agenciesCall.url).searchParams.get("pickup_availability"), "true")
  assert.equal(agenciesCall.headers.stateId, "S")
  await assert.rejects(instance.getTracking(["TN"], "12"), /extClient/)
})
