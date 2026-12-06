import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import {
  FIELD_LIMITS,
  validateLocality,
  validateProfileFields,
  validateRegisterFields,
  type RegisterFormValues,
} from "./account-fields.ts"
import {
  ANDREANI_LOCALITY_MAX_LENGTH,
  getAndreaniLocalityTooLongMessage,
} from "../andreani/shipment-limits.ts"
import { getCheckoutOrderCustomerValidationError } from "../orders/checkout-order-creation.ts"

// Copia del catálogo territorial que ofrece BEYONIX (Georef v1.0
// asentamientos, las 24 jurisdicciones, normalizado igual que
// parseGeorefLocalities). Si el catálogo cambia, se vuelve a generar.
const catalog = JSON.parse(
  readFileSync(new URL("../andreani/fixtures/georef-asentamientos.json", import.meta.url), "utf8"),
) as { provinces: Record<string, string[]> }

const allLocalities = Object.entries(catalog.provinces).flatMap(([province, names]) =>
  names.map((name) => ({ province, name })),
)

// Las diez localidades oficiales que la auditoría encontró rechazadas.
const AUDITED_LONG_LOCALITIES: Array<[string, string]> = [
  ["BUENOSAIRES", "BARRIO LISANDRO DE LA TORRE Y SANTA MARTA"],
  ["CHUBUT", "DOCTOR OSCAR ATILIO VIGLIONE (FRONTERA DE RÍO PICO)"],
  ["CORDOBA", "COUNTRY SAN ISIDRO - COUNTRY CHACRAS DE LA VILLA"],
  ["CORDOBA", "PARQUE NORTE - CIUDAD DE LOS NIÑOS - GUIÑAZÚ NORTE"],
  ["ENTRERIOS", "VILLA SAN MARCIAL (EST. GOBERNADOR URQUIZA)"],
  ["FORMOSA", "COMUNIDAD ABORIGEN BARTOLOMÉ DE LAS CASAS"],
  ["JUJUY", "CONFLUENCIA DEL RÍO GRANDE DE SAN JUAN Y MOJINETE"],
  ["MISIONES", "DOS DE MAYO NUCLEO III (Bº BERNARDINO RIVADAVIA)"],
  ["TUCUMAN", "DIAGONAL NORTE - LUZ Y FUERZA - LOS POCITOS - VILLA NUEVA ITALIA"],
  ["TUCUMAN", "EL EMPALME (COMUNA RANCHILLOS Y SAN MIGUEL)"],
]

const VALID: RegisterFormValues = {
  username: "juan.pablo",
  password: "Ficticia2026",
  confirmPassword: "Ficticia2026",
  firstName: "Juan Pablo",
  lastName: "Pérez",
  dni: "30123456",
  email: "juan.pablo@example.com",
  phone: "2804123456",
  street: "Av. Gales",
  streetNumber: "123",
  floor: "",
  apartment: "",
  province: "TUCUMÁN",
  locality: "",
  postalCode: "4000",
  references: "",
}

test("catálogo completo: el registro acepta TODOS los asentamientos oficiales que BEYONIX ofrece", () => {
  assert.equal(Object.keys(catalog.provinces).length, 24)
  assert.equal(allLocalities.length, 13_278)
  const rejected = allLocalities
    .map(({ province, name }) => ({ province, name, error: validateLocality(name) }))
    .filter(({ error }) => error)
  assert.deepEqual(rejected, [], `${rejected.length} rechazadas`)

  const longest = Math.max(...allLocalities.map(({ name }) => name.length))
  assert.equal(longest, 64)
  assert.ok(FIELD_LIMITS.locality >= longest, "el límite de la cuenta cubre el catálogo real")
})

test("las diez localidades de la auditoría existen en el catálogo y se aceptan íntegras en registro y en Mis datos", () => {
  for (const [province, name] of AUDITED_LONG_LOCALITIES) {
    assert.ok(catalog.provinces[province].includes(name), `${province}: ${name}`)
    assert.ok(name.length > ANDREANI_LOCALITY_MAX_LENGTH, name)
    assert.equal(validateLocality(name), "", name)
    assert.equal(validateRegisterFields({ ...VALID, locality: name }).locality, undefined, name)
    assert.equal(
      validateProfileFields({
        name: "Juan Pablo Pérez",
        calle: "Av. Gales",
        numero: "123",
        localidad: name,
        province: "TUCUMÁN",
        postalCode: "4000",
        phone: "2804123456",
        dni: "30123456",
      }).localidad,
      undefined,
      name,
    )
  }
})

test("bordes de largo: 40, 41, 64 y 80 se aceptan; 81 se informa con el largo (nunca se recorta)", () => {
  for (const length of [40, 41, 64, 80]) assert.equal(validateLocality("L".repeat(length)), "", String(length))
  assert.match(validateLocality("L".repeat(81)), /Máximo 80 caracteres para la localidad \(ingresaste 81\)/)
})

test("ordinales, paréntesis, acentos, Bº y nombres compuestos ingresados a mano", () => {
  for (const name of ["1° DE AGOSTO", "25 DE MAYO", "GENERAL RACEDO (EL CARMEN)", "SAN JOSÉ DE METÁN (EST. METÁN)", "Bº NUEVO", "VILLA GENERAL BELGRANO", "O'HIGGINS"]) {
    assert.equal(validateLocality(name), "", name)
  }
})

test("Andreani: el límite de 40 se conserva en la creación del pedido, con un mensaje explícito y sin alterar el dato", () => {
  const name = "DIAGONAL NORTE - LUZ Y FUERZA - LOS POCITOS - VILLA NUEVA ITALIA"
  const message = getAndreaniLocalityTooLongMessage(name)
  assert.match(message, new RegExp(`«${name}»`))
  assert.match(message, /tiene 64 caracteres/)
  assert.match(message, /admite hasta 40/)
  assert.match(message, /Tus datos quedan guardados sin cambios/)

  const customer = {
    cliente_nombre: "Juan Pablo Pérez",
    cliente_email: "jp@example.com",
    cliente_telefono: "3814123456",
    cliente_dni: "30123456",
    cliente_direccion: "Av. Gales 123",
    cp_destino: "4000",
    localidad: name,
    provincia: "TUCUMÁN",
    billing_kind: "consumer_final" as const,
    billing_doc_type: 96,
    billing_doc_number: 30123456,
    billing_name: "Ana Pérez",
    billing_vat_condition: 5,
  }
  assert.equal(getCheckoutOrderCustomerValidationError(customer), message, "se frena ANTES de crear el pedido y cobrar")
  assert.equal(getCheckoutOrderCustomerValidationError({ ...customer, localidad: "SAN MIGUEL DE TUCUMÁN" }), "")
})

test("el checkout lo anticipa en el paso de datos, junto a Localidad, con el mismo mensaje", () => {
  const checkout = readFileSync("app/checkout/page.tsx", "utf8").replace(/\r\n/g, "\n")
  assert.match(checkout, /localidad\.length > ANDREANI_LOCALITY_MAX_LENGTH \|\|/)
  assert.match(checkout, /\{formData\.localidad\.trim\(\)\.length > ANDREANI_LOCALITY_MAX_LENGTH && \(\n\s+<p role="alert"[^>]*>\n\s+\{getAndreaniLocalityTooLongMessage\(formData\.localidad\)\}/)
  // El ingreso manual del checkout no recorta por debajo del límite de la cuenta.
  assert.match(checkout, /placeholder="Ingresá tu localidad"\n\s+maxLength=\{80\}/)
  assert.equal(FIELD_LIMITS.locality, 80)
})
