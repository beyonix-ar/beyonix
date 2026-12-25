import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"

import {
  CheckoutShippingQuoteError,
  createCheckoutShippingQuoteToken,
  normalizeCheckoutShipping,
} from "../cart/checkout-shipping.ts"
import {
  getCheckoutFingerprintShipping,
  getCheckoutOrderShippingFields,
  computeCustomerCheckoutFingerprint,
  resolveCheckoutOrderShippingBranch,
} from "../orders/checkout-order-creation.ts"
import {
  BEYONIX_LAB_ATTESTATION,
  isAuthorizedCorreoArgentinoLab,
  resolveCarrierAvailabilityContext,
} from "../shipping/carrier-availability.ts"
import { getCarrierUnavailableReason, parseShippingCarriersSettingsPatch } from "../shipping/carrier-settings.ts"
import { CorreoArgentinoError } from "./client.ts"
import {
  correoArgentinoQuoteValidUntil,
  getPublicCheckoutCarriers,
  quoteCorreoArgentinoCheckout,
  resetCorreoArgentinoCheckoutQuoteStateForTests,
  selectCorreoArgentinoDestinationBranches,
  type CorreoArgentinoCheckoutDependencies,
} from "./checkout-quote.ts"
import { buildCorreoArgentinoSinglePackage, CorreoArgentinoPackagingError, kilogramsToCorreoArgentinoGrams } from "./packaging.ts"
import {
  buildCorreoArgentinoImportInput,
  classifyCorreoArgentinoImportError,
  hashCorreoArgentinoImport,
  importCorreoArgentinoOrder,
  normalizeCorreoArgentinoImportedAt,
  type CorreoArgentinoImportStore,
  type CorreoArgentinoOrderForImport,
} from "./shipment-import.ts"
import type { CorreoArgentinoAgency, CorreoArgentinoRateRequest } from "./types.ts"

// Correo Argentino de punta a punta con respuestas simuladas: nunca se llama
// a la API real. Cotización → token → orden → importación.

const SECRET = "beyonix-correo-argentino-checkout-test-secret-32b"
const NOW = Date.parse("2026-12-14T15:00:00Z")
const ENV = {
  NODE_ENV: "test",
  CORREO_ARGENTINO_ENV: "TEST",
  CORREO_ARGENTINO_TEST_USER: "usuario-lab",
  CORREO_ARGENTINO_TEST_PASSWORD: "clave-lab",
  CORREO_ARGENTINO_TEST_CUSTOMER_ID: "0090000025",
  CORREO_ARGENTINO_TEST_ORIGIN_POSTAL_CODE: "2000",
  CORREO_ARGENTINO_ALLOW_TEST_CHECKOUT: "true",
  NEXT_PUBLIC_SITE_URL: "https://beyonix.lab.invalid",
  NEXT_PUBLIC_SUPABASE_URL: "https://127.0.0.1:54321",
} as NodeJS.ProcessEnv
const LAB_ATTESTATION = () => BEYONIX_LAB_ATTESTATION

const product = { id: 10, nombre: "Producto", precio: 20_000, peso_empaquetado_kg: 1.2004, alto_paquete_cm: 10.2, ancho_paquete_cm: 20, largo_paquete_cm: 30 }
const SETTINGS = { defaultShippingCost: 0, freeShippingMinAmount: 999_999_999, shippingBonusMax: 0, freeShippingMode: "off" as const, logisticsBaseSubsidy: 0 }
const REQUEST = {
  cpDestino: "5000",
  localidad: "Córdoba",
  provincia: "Córdoba",
  items: [{ productId: 10, quantity: 2 }],
}

const agency = (code: string, overrides: Partial<CorreoArgentinoAgency["address"]> = {}, pickup = true): CorreoArgentinoAgency => ({
  code,
  name: `Sucursal ${code}`,
  services: { packageReception: true, pickupAvailability: pickup },
  address: { streetName: "Colón", streetNumber: "100", floor: null, apartment: null, locality: "Córdoba", city: "Córdoba", province: "Córdoba", provinceCode: "X", postalCode: "X5000AAA", ...overrides },
  latitude: null,
  longitude: null,
  hours: {},
  status: "ACTIVE",
})

const RATES = {
  customerId: "0090000025",
  validTo: new Date(NOW + 10 * 60 * 1000).toISOString(),
  rates: [
    { deliveredType: "D" as const, productType: "CP" as const, productName: "Correo Argentino Clasico", price: 10_001.37, deliveryTimeMin: 2, deliveryTimeMax: 5 },
    { deliveredType: "D" as const, productType: "EP" as const, productName: "Correo Argentino Expreso", price: 15_000, deliveryTimeMin: 1, deliveryTimeMax: 3 },
    { deliveredType: "S" as const, productType: "CP" as const, productName: "Correo Argentino Clasico", price: 8_000, deliveryTimeMin: 2, deliveryTimeMax: 5 },
  ],
}

function deps(overrides: Partial<CorreoArgentinoCheckoutDependencies> = {}) {
  const calls: CorreoArgentinoRateRequest[] = []
  const dependencies: CorreoArgentinoCheckoutDependencies = {
    env: ENV,
    now: () => NOW,
    readLabAttestation: LAB_ATTESTATION,
    getCarrierSettings: async () => ({ primaryCarrier: "andreani", correoArgentino: { enabled: true } }),
    getShippingQuoteSettings: async () => ({ logisticsMarkupPercent: 3 }),
    getShippingSettings: async () => SETTINGS,
    loadItems: async () => [{ product, variant: null, quantity: 2, discountPercent: 0 }],
    quoteRates: async (input) => {
      calls.push(input)
      return RATES
    },
    getAgencies: async () => [agency("X0001"), agency("X0002", { postalCode: "X5800AAA", locality: "Río Cuarto", city: "Río Cuarto" }), agency("X0003", {}, false)],
    ...overrides,
  }
  return { dependencies, calls }
}

test("empaque: un único bulto con gramos y centímetros enteros hacia arriba; varios bultos o excesos no se ofrecen", () => {
  assert.equal(kilogramsToCorreoArgentinoGrams(1.2004), 1201)
  const single = buildCorreoArgentinoSinglePackage([{ lengthCm: 30, widthCm: 20, heightCm: 10.2, weightKg: 1.2004, quantity: 2 }])
  assert.equal(single.estimate.parcels.length, 1)
  // El embalador de BEYONIX trabaja el peso a centésimas de kg (misma fuente que Andreani).
  assert.equal(single.dimensions.weightGrams, 2400)
  assert.deepEqual([single.dimensions.lengthCm, single.dimensions.widthCm, single.dimensions.heightCm], [30, 21, 20], "20,4 cm → 21 cm")
  assert.ok(Number.isInteger(single.dimensions.heightCm) && Number.isInteger(single.dimensions.widthCm))
  assert.throws(() => buildCorreoArgentinoSinglePackage([{ lengthCm: 30, widthCm: 20, heightCm: 10, weightKg: 30, quantity: 2 }]),
    (error: unknown) => error instanceof CorreoArgentinoPackagingError && error.code === "NEEDS_MULTIPLE_PACKAGES")
  assert.throws(() => buildCorreoArgentinoSinglePackage([{ lengthCm: 210, widthCm: 20, heightCm: 10, weightKg: 1, quantity: 1 }]),
    (error: unknown) => error instanceof CorreoArgentinoPackagingError && error.code === "UNIT_TOO_LARGE")
  assert.throws(() => buildCorreoArgentinoSinglePackage([{ lengthCm: 150, widthCm: 100, heightCm: 60, weightKg: 5, quantity: 1 }]),
    (error: unknown) => error instanceof CorreoArgentinoPackagingError && error.code === "SIDES_SUM_EXCEEDED")
})

test("cotización: tarifa oficial + recargo + redondeo; Clásico/Expreso a domicilio y sucursal sólo con sucursales del destino", async () => {
  resetCorreoArgentinoCheckoutQuoteStateForTests()
  const { dependencies, calls } = deps()
  const options = await quoteCorreoArgentinoCheckout(REQUEST, dependencies)
  assert.deepEqual(calls[0].postalCodeOrigin, "2000")
  assert.equal(calls[0].deliveredType, undefined, "una sola llamada para domicilio y sucursal")
  assert.deepEqual(options.map((option) => `${option.type}:${option.service}`), ["domicilio:clasico", "domicilio:expreso", "sucursal:clasico"])
  const home = options[0]
  assert.deepEqual(home.pricing, { providerAmount: 10_001.37, markupPercent: 3, markupAmount: 300.04, roundingAmount: -1.41 })
  assert.equal(home.price, 10_300)
  assert.equal(home.costCharged, 10_300)
  assert.deepEqual(home.deliveryDays, { min: 2, max: 5 })
  assert.equal(home.validUntil, NOW + 9 * 60 * 1000, "vence 1 minuto antes de validTo")
  assert.deepEqual(options[2].branches?.map((branch) => branch.id), ["X0001"], "sólo la sucursal del destino con entrega")
  assert.doesNotMatch(JSON.stringify(options.map(({ branches, ...option }) => ({ ...option, branches: branches?.map((branch) => branch.nombre) }))), /Correo Argentino/)
})

test("cotización: sin tarifa oficial no hay precio; destino rechazado o Correo desactivado no ofrecen nada", async () => {
  resetCorreoArgentinoCheckoutQuoteStateForTests()
  await assert.rejects(
    quoteCorreoArgentinoCheckout(REQUEST, deps({ quoteRates: async () => ({ ...RATES, rates: [] }) }).dependencies),
    (error: unknown) => error instanceof CorreoArgentinoError && error.code === "VALIDATION_ERROR",
  )
  resetCorreoArgentinoCheckoutQuoteStateForTests()
  await assert.rejects(
    quoteCorreoArgentinoCheckout(REQUEST, deps({ quoteRates: async () => { throw new CorreoArgentinoError("VALIDATION_ERROR", "Correo Argentino rechazó los datos", { status: 422 }) } }).dependencies),
    (error: unknown) => error instanceof CorreoArgentinoError && !/Correo Argentino/.test(error.message),
  )
  await assert.rejects(
    quoteCorreoArgentinoCheckout(REQUEST, deps({ getCarrierSettings: async () => ({ primaryCarrier: "andreani", correoArgentino: { enabled: false } }) }).dependencies),
    (error: unknown) => error instanceof CorreoArgentinoError && error.code === "CONFIGURATION_ERROR",
  )
  // Sin la autorización de laboratorio (despacho no integrado) no cotiza aunque esté guardado como activo.
  const withoutLab: NodeJS.ProcessEnv = { ...ENV, CORREO_ARGENTINO_ALLOW_TEST_CHECKOUT: undefined }
  await assert.rejects(quoteCorreoArgentinoCheckout(REQUEST, deps({ env: withoutLab }).dependencies), /no está disponible/)
  resetCorreoArgentinoCheckoutQuoteStateForTests()
  await assert.rejects(
    quoteCorreoArgentinoCheckout(REQUEST, deps({ quoteRates: async () => ({ ...RATES, validTo: new Date(NOW + 30_000).toISOString() }) }).dependencies),
    /venció/,
  )
  // Sin vigencia comprobable no hay token firmado: nada de vencimientos de respaldo.
  for (const validTo of [null, "", "mañana", "2026-12-14", "2026-12-14T15:10:00", "2026-13-40T99:00:00Z"]) {
    assert.equal(correoArgentinoQuoteValidUntil(validTo, NOW), null, String(validTo))
    resetCorreoArgentinoCheckoutQuoteStateForTests()
    await assert.rejects(
      quoteCorreoArgentinoCheckout(REQUEST, deps({ quoteRates: async () => ({ ...RATES, validTo }) }).dependencies),
      (error: unknown) => error instanceof CorreoArgentinoError && error.code === "VALIDATION_ERROR",
      String(validTo),
    )
  }
  resetCorreoArgentinoCheckoutQuoteStateForTests()
  await assert.rejects(
    quoteCorreoArgentinoCheckout(REQUEST, deps({ quoteRates: async () => ({ ...RATES, validTo: new Date(NOW - 1000).toISOString() }) }).dependencies),
    /venció/,
  )
  assert.equal(correoArgentinoQuoteValidUntil("2026-12-14T12:10:00.000-03:00", NOW), NOW + 9 * 60 * 1000)
})

test("barrera comercial: Correo Argentino sólo en el laboratorio autorizado, nunca por variables solas", async () => {
  assert.equal(isAuthorizedCorreoArgentinoLab(ENV, LAB_ATTESTATION), true)
  const variants: Array<[string, NodeJS.ProcessEnv, () => string | null]> = [
    ["sin constancia", ENV, () => null],
    ["constancia distinta", ENV, () => "otra"],
    ["sin ALLOW_TEST_CHECKOUT", { ...ENV, CORREO_ARGENTINO_ALLOW_TEST_CHECKOUT: undefined }, LAB_ATTESTATION],
    ["PROD", { ...ENV, CORREO_ARGENTINO_ENV: "PROD", CORREO_ARGENTINO_PROD_USER: "u", CORREO_ARGENTINO_PROD_PASSWORD: "p", CORREO_ARGENTINO_PROD_CUSTOMER_ID: "0090000025", CORREO_ARGENTINO_PROD_ORIGIN_POSTAL_CODE: "2000" }, LAB_ATTESTATION],
    ["dominio comercial", { ...ENV, NEXT_PUBLIC_SITE_URL: "https://beyonix.com.ar" }, LAB_ATTESTATION],
    [".invalid por http", { ...ENV, NEXT_PUBLIC_SITE_URL: "http://beyonix.lab.invalid" }, LAB_ATTESTATION],
    ["sin URL del sitio", { ...ENV, NEXT_PUBLIC_SITE_URL: undefined }, LAB_ATTESTATION],
    ["Supabase alojado", { ...ENV, NEXT_PUBLIC_SUPABASE_URL: "https://abcdefgh.supabase.co" }, LAB_ATTESTATION],
    ["comercial con todas las banderas de envíos encendidas", { ...ENV, CORREO_ARGENTINO_ENV: "PROD", BEYONIX_MULTICARRIER_ENABLED: "true", BEYONIX_CHECKOUT_SELECTOR_ENABLED: "true", BEYONIX_ANNOUNCEMENT_BAR_ENABLED: "true", NEXT_PUBLIC_SITE_URL: "https://beyonix.com.ar", NEXT_PUBLIC_SUPABASE_URL: "https://abcdefgh.supabase.co" }, () => null],
    ["Supabase loopback disfrazado", { ...ENV, NEXT_PUBLIC_SUPABASE_URL: "https://127.0.0.1.example.com" }, LAB_ATTESTATION],
  ]
  const enabledSettings = async () => ({ primaryCarrier: "correo_argentino" as const, correoArgentino: { enabled: true } })
  for (const [name, env, attestation] of variants) {
    assert.equal(isAuthorizedCorreoArgentinoLab(env, attestation), false, name)
    const context = resolveCarrierAvailabilityContext(env, attestation)
    assert.notEqual(getCarrierUnavailableReason("correo_argentino", context), null, name)
    // Admin: no se puede activar ni elegir como principal.
    assert.throws(() => parseShippingCarriersSettingsPatch({ primaryCarrier: "andreani", correoArgentino: { enabled: true } }, context), /No se puede activar/, name)
    // Tienda: aunque la base diga "activo", el checkout no lo ofrece ni cotiza.
    assert.deepEqual(await getPublicCheckoutCarriers({ env, readLabAttestation: attestation, getCarrierSettings: enabledSettings }), { primaryCarrier: "andreani", correoArgentino: false }, name)
    resetCorreoArgentinoCheckoutQuoteStateForTests()
    const { dependencies, calls } = deps({ env, readLabAttestation: attestation, getCarrierSettings: enabledSettings })
    await assert.rejects(quoteCorreoArgentinoCheckout(REQUEST, dependencies), (error: unknown) => error instanceof CorreoArgentinoError && error.code === "CONFIGURATION_ERROR", name)
    assert.equal(calls.length, 0, name)
  }
})

test("cotización: carrito que necesita dos bultos no se cotiza (MiCorreo importa uno por envío)", async () => {
  resetCorreoArgentinoCheckoutQuoteStateForTests()
  const heavy = deps({ loadItems: async () => [{ product: { ...product, peso_empaquetado_kg: 30 }, variant: null, quantity: 2, discountPercent: 0 }] })
  await assert.rejects(quoteCorreoArgentinoCheckout(REQUEST, heavy.dependencies), /más de un bulto/)
  assert.equal(heavy.calls.length, 0, "no se consulta la API")
})

test("sucursales del destino: por CP del CPA o por localidad, activas y con entrega", () => {
  const branches = selectCorreoArgentinoDestinationBranches(
    [agency("X0001"), agency("X0002", { postalCode: "X5001ZZZ", locality: "CORDOBA" }), { ...agency("X0004"), status: "INACTIVE" }, agency("bad code")],
    { cpDestino: "5000", localidad: "Córdoba" },
  )
  assert.deepEqual(branches.map((branch) => branch.id), ["X0001", "X0002"])
})

async function quotedToken(type: "domicilio" | "sucursal", service: "clasico" | "expreso", branchId: string | null) {
  resetCorreoArgentinoCheckoutQuoteStateForTests()
  const option = (await quoteCorreoArgentinoCheckout(REQUEST, deps().dependencies)).find((item) => item.type === type && item.service === service)!
  const token = createCheckoutShippingQuoteToken(
    { ...REQUEST, sucursalId: branchId },
    { provider: option.provider, service: option.service, type: option.type, price: option.price, costCharged: option.costCharged, pricing: option.pricing, estimate: option.estimate },
    { now: NOW, ttlMs: option.validUntil - NOW, secret: SECRET },
  )
  return { option, token }
}

const binding = (sucursalId: string | null) => ({ ...REQUEST, direccion: "", sucursalId, items: REQUEST.items })

test("token: firma transportista y servicio; no se puede cambiar servicio, transportista ni sucursal, y vence con validTo", async () => {
  const { option, token } = await quotedToken("domicilio", "expreso", null)
  const verified = normalizeCheckoutShipping(
    { provider: "correo_argentino", service: "expreso", type: "domicilio", quoteToken: token },
    binding(null),
    40_000,
    { markupPercent: 3, settings: SETTINGS, now: NOW + 60_000, secret: SECRET },
  )
  assert.deepEqual([verified.provider, verified.service, verified.costReal, verified.costCharged], ["correo_argentino", "expreso", option.price, option.costCharged])
  for (const shipping of [
    { provider: "correo_argentino", service: "clasico", type: "domicilio" as const, quoteToken: token },
    { provider: "andreani", service: "expreso", type: "domicilio" as const, quoteToken: token },
    { service: "expreso", type: "domicilio" as const, quoteToken: token },
  ]) {
    assert.throws(() => normalizeCheckoutShipping(shipping, binding(null), 40_000, { markupPercent: 3, settings: SETTINGS, now: NOW + 60_000, secret: SECRET }), CheckoutShippingQuoteError)
  }
  assert.throws(
    () => normalizeCheckoutShipping({ provider: "correo_argentino", service: "expreso", type: "domicilio", quoteToken: token }, binding(null), 40_000,
      { markupPercent: 3, settings: SETTINGS, now: option.validUntil + 1, secret: SECRET }),
    CheckoutShippingQuoteError,
    "la tarifa oficial ya venció",
  )

  const branch = await quotedToken("sucursal", "clasico", "X0001")
  assert.throws(
    () => normalizeCheckoutShipping({ provider: "correo_argentino", service: "clasico", type: "sucursal", quoteToken: branch.token }, binding("X0002"), 40_000,
      { markupPercent: 3, settings: SETTINGS, now: NOW, secret: SECRET }),
    CheckoutShippingQuoteError,
  )
  // Un token Andreani (sin servicio) sigue verificándose igual que antes.
  const andreani = createCheckoutShippingQuoteToken({ ...REQUEST, sucursalId: null },
    { type: "domicilio", price: 5000, costCharged: 5000, pricing: { providerAmount: 5000, markupPercent: 0, markupAmount: 0, roundingAmount: 0 }, estimate: option.estimate },
    { now: NOW, secret: SECRET })
  assert.equal(normalizeCheckoutShipping({ provider: "andreani", type: "domicilio", quoteToken: andreani }, binding(null), 40_000,
    { markupPercent: 0, settings: SETTINGS, now: NOW, secret: SECRET }).service, null)
})

test("orden: Correo reverifica habilitación y sucursal; persiste transportista, servicio y snapshot; huellas distinguen servicio", async () => {
  const correoDeps = { env: ENV, readLabAttestation: LAB_ATTESTATION, getCarrierSettings: deps().dependencies.getCarrierSettings, getAgencies: deps().dependencies.getAgencies }
  const customer = { cpDestino: "5000", localidad: "Córdoba", provincia: "Córdoba" }
  const branch = await resolveCheckoutOrderShippingBranch({ provider: "correo_argentino", type: "sucursal", sucursalId: "x0001" }, customer, undefined, correoDeps)
  assert.deepEqual(branch, { carrier: "correo_argentino", id: "X0001", code: "X0001", name: "Sucursal X0001", address: "Colón 100, Córdoba", locality: "Córdoba", postalCode: "X5000AAA" })
  await assert.rejects(resolveCheckoutOrderShippingBranch({ provider: "correo_argentino", type: "sucursal", sucursalId: "X0003" }, customer, undefined, correoDeps), CheckoutShippingQuoteError)
  await assert.rejects(
    resolveCheckoutOrderShippingBranch({ provider: "correo_argentino", type: "domicilio" }, customer, undefined,
      { ...correoDeps, getCarrierSettings: async () => ({ primaryCarrier: "andreani", correoArgentino: { enabled: false } }) }),
    CheckoutShippingQuoteError,
    "desactivado entre cotizar y pagar",
  )
  // Barrera comercial también al crear el pedido: fuera del laboratorio autorizado no se crea.
  await assert.rejects(
    resolveCheckoutOrderShippingBranch({ provider: "correo_argentino", type: "domicilio" }, customer, undefined, { ...correoDeps, readLabAttestation: () => null }),
    CheckoutShippingQuoteError,
    "sin constancia de laboratorio",
  )
  await assert.rejects(
    resolveCheckoutOrderShippingBranch({ provider: "correo_argentino", type: "domicilio" }, customer, undefined, { ...correoDeps, env: { ...ENV, NEXT_PUBLIC_SITE_URL: "https://beyonix.com.ar" } }),
    CheckoutShippingQuoteError,
    "instalación comercial",
  )

  const { token } = await quotedToken("sucursal", "clasico", "X0001")
  const normalized = normalizeCheckoutShipping({ provider: "correo_argentino", service: "clasico", type: "sucursal", quoteToken: token }, binding("X0001"), 40_000,
    { markupPercent: 3, settings: SETTINGS, now: NOW, secret: SECRET })
  const fields = getCheckoutOrderShippingFields(normalized, branch)
  assert.equal(fields.shipping_provider, "correo_argentino")
  assert.equal(fields.shipping_service, "clasico")
  assert.deepEqual(fields.shipping_branch, { code: "X0001", name: "Sucursal X0001", address: "Colón 100, Córdoba", locality: "Córdoba", postalCode: "X5000AAA" })
  assert.equal(fields.andreani_sucursal_id, null)
  assert.throws(() => getCheckoutOrderShippingFields(normalized, null), CheckoutShippingQuoteError, "sucursal sin verificación")

  const fingerprint = (service: string) => computeCustomerCheckoutFingerprint({ userId: randomUUID().replace(/.*/, "u1"), items: [], shipping: { ...getCheckoutFingerprintShipping(fields), service } })
  assert.notEqual(fingerprint("clasico"), fingerprint("expreso"))
})

test("orden Andreani: misma forma de campos y huella que antes (sin servicio ni sucursal propia)", () => {
  const fields = getCheckoutOrderShippingFields({
    provider: "andreani", service: null, type: "domicilio", costReal: 5000, costCharged: 5000, freeShippingApplied: false,
    pricing: { providerAmount: 5000, markupPercent: 0, markupAmount: 0, roundingAmount: 0 }, benefitAmount: 0,
    estimate: { version: "v", parcels: [], productsWeightKg: 1, productsVolumeCm3: 1 },
  })
  assert.equal("shipping_service" in fields, false)
  assert.equal("shipping_branch" in fields, false)
  assert.deepEqual(getCheckoutFingerprintShipping(fields), { provider: "andreani", type: "domicilio", sucursalId: null })
})

const ORDER: CorreoArgentinoOrderForImport = {
  id: 1042,
  cliente_nombre: "Iñaki Peña",
  cliente_email: "inaki@example.test",
  cliente_telefono: "3415550000",
  cliente_direccion: "Belgrano 55, piso 3, depto B",
  localidad: "Córdoba",
  provincia: "Córdoba",
  cp_destino: "5000",
  shipping_type: "domicilio",
  shipping_service: "expreso",
  shipping_branch: null,
  shipping_estimate: { parcels: [{ lengthCm: 30, widthCm: 20, heightCm: 20.4, weightKg: 2.4008 }] },
}

function memoryStore() {
  const state = { status: null as string | null, attempts: 0, hash: null as string | null, token: null as string | null }
  const store: CorreoArgentinoImportStore = {
    async claim({ claimToken, payloadHash }) {
      if (state.status === "imported") return { outcome: "already_imported", status: "imported" }
      if (state.status === "conflict" || state.status === "verification_required") return { outcome: "blocked", status: state.status }
      // Misma regla que claim_correo_argentino_import: un incierto nunca se reenvía sin reconciliar.
      if (state.status === "uncertain") {
        state.status = "verification_required"
        return { outcome: "blocked", status: "verification_required" }
      }
      state.status = "claimed"
      state.attempts += 1
      state.hash = payloadHash
      state.token = claimToken
      return { outcome: "claimed", status: "claimed" }
    },
    async record({ claimToken, result }) {
      assert.equal(claimToken, state.token)
      state.status = result === "imported" ? "imported" : result === "already_imported" ? (state.attempts > 1 ? "verification_required" : "conflict") : result
      return state.status
    },
  }
  return { store, state }
}

test("importación: arma el envío desde el pedido (servicio, bulto, dirección) y hashea el contenido", () => {
  const input = buildCorreoArgentinoImportInput(ORDER, 40_000)
  assert.equal(input.extOrderId, "BX-1042")
  assert.equal(input.productType, "EP")
  assert.equal(input.deliveryType, "D")
  assert.deepEqual(input.dimensions, { weightGrams: 2401, heightCm: 21, widthCm: 20, lengthCm: 30 })
  assert.deepEqual(input.address, { streetName: "Belgrano", streetNumber: "55", floor: "3", apartment: "B", city: "Córdoba", provinceCode: "X", postalCode: "5000" })
  assert.equal(hashCorreoArgentinoImport(input, "1"), hashCorreoArgentinoImport({ ...input }, "1"))
  assert.notEqual(hashCorreoArgentinoImport(input, "1"), hashCorreoArgentinoImport({ ...input, declaredValue: 40_001 }, "1"))
  assert.throws(() => buildCorreoArgentinoImportInput({ ...ORDER, shipping_estimate: { parcels: [] } }, 40_000), /único bulto/)
  assert.throws(() => buildCorreoArgentinoImportInput({ ...ORDER, shipping_type: "sucursal" }, 40_000), /sucursal/)
  assert.equal(normalizeCorreoArgentinoImportedAt("2022-06-07T16:15:04.996-03:00"), "2022-06-07T19:15:04.996Z")
  assert.equal(normalizeCorreoArgentinoImportedAt("2022-04-28 12:08:16.847"), "2022-04-28T15:08:16.847Z")
})

test("importación: incierto (timeout o 429) → sin reenvío hasta reconciliar; 'ya fue importada' nunca es éxito ni duplica", async () => {
  const { store, state } = memoryStore()
  const sent: string[] = []
  let attempt = 0
  const client = {
    environment: "TEST" as const,
    customerId: "0090000025",
    importShipment: async (input: { extOrderId: string }) => {
      sent.push(input.extOrderId)
      attempt += 1
      if (attempt === 1) throw new CorreoArgentinoError("TIMEOUT", "timeout", { retryable: true })
      return { status: "already_imported" as const }
    },
  }
  assert.equal((await importCorreoArgentinoOrder({ order: ORDER, declaredValue: 40_000, client, store })).outcome, "uncertain")
  assert.deepEqual(await importCorreoArgentinoOrder({ order: ORDER, declaredValue: 40_000, client, store }), { outcome: "blocked", status: "verification_required" })
  assert.equal(state.status, "verification_required")
  assert.deepEqual(sent, ["BX-1042"], "sin reconciliar no se reenvía")
  // Reconciliado (Admin verificó en MiCorreo que no se importó): nuevo intento, mismo identificador.
  state.status = "rejected"
  assert.equal((await importCorreoArgentinoOrder({ order: ORDER, declaredValue: 40_000, client, store })).outcome, "verification_required")
  assert.deepEqual(sent, ["BX-1042", "BX-1042"], "nunca con otro identificador")

  // 429: incierto (pudo procesarse), mismo bloqueo.
  const limited = memoryStore()
  const limitedClient = { ...client, importShipment: async () => { throw new CorreoArgentinoError("RATE_LIMITED", "429", { status: 429, retryable: true }) } }
  assert.equal((await importCorreoArgentinoOrder({ order: ORDER, declaredValue: 40_000, client: limitedClient, store: limited.store })).outcome, "uncertain")
  assert.equal((await importCorreoArgentinoOrder({ order: ORDER, declaredValue: 40_000, client: limitedClient, store: limited.store })).outcome, "blocked")

  // Contenido distinto después de un incierto: bloqueado sin llamar a la API.
  const fresh = memoryStore()
  attempt = 0
  sent.length = 0
  await importCorreoArgentinoOrder({ order: ORDER, declaredValue: 40_000, client, store: fresh.store })
  assert.equal((await importCorreoArgentinoOrder({ order: ORDER, declaredValue: 39_000, client, store: fresh.store })).outcome, "blocked")
  assert.equal(sent.length, 1)

  // Primer intento con "ya fue importada": conflicto.
  const conflict = memoryStore()
  const conflictResult = await importCorreoArgentinoOrder({ order: ORDER, declaredValue: 40_000, client: { ...client, importShipment: async () => ({ status: "already_imported" as const }) }, store: conflict.store })
  assert.equal(conflictResult.outcome, "conflict")
})

test("importación: clasificación de errores (incierto vs rechazo)", () => {
  assert.equal(classifyCorreoArgentinoImportError(new CorreoArgentinoError("TIMEOUT", "t", { retryable: true })), "uncertain")
  assert.equal(classifyCorreoArgentinoImportError(new CorreoArgentinoError("SERVICE_UNAVAILABLE", "s", { status: 503 })), "uncertain")
  assert.equal(classifyCorreoArgentinoImportError(new CorreoArgentinoError("INVALID_RESPONSE", "i", { status: 200 })), "uncertain")
  assert.equal(classifyCorreoArgentinoImportError(new CorreoArgentinoError("VALIDATION_ERROR", "v", { status: 422 })), "rejected")
  assert.equal(classifyCorreoArgentinoImportError(new CorreoArgentinoError("VALIDATION_ERROR", "local")), "rejected")
  assert.equal(classifyCorreoArgentinoImportError(new Error("red")), "uncertain")
  // 429: la operación pudo haberse procesado; nunca es un rechazo que habilite reenviar.
  assert.equal(classifyCorreoArgentinoImportError(new CorreoArgentinoError("RATE_LIMITED", "r", { status: 429, retryable: true })), "uncertain")
  assert.equal(classifyCorreoArgentinoImportError(new CorreoArgentinoError("VALIDATION_ERROR", "r", { status: 429 })), "uncertain")
})
