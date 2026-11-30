import assert from "node:assert/strict"
import test from "node:test"

import {
  FIELD_LIMITS,
  REGISTER_FIELD_ORDER,
  getFirstFieldError,
  normalizeArgentinePostalCode,
  normalizeDni,
  validateDni,
  validateEmail,
  validateFloor,
  validateApartment,
  validateLocality,
  validateNamePart,
  validatePostalCode,
  validateProfileFields,
  validateReferences,
  validateRegisterFields,
  validateRegisterPayload,
  validateStreet,
  validateStreetNumber,
  type RegisterFormValues,
} from "./account-fields.ts"
import { getUsernameCharacterError, validateUsername } from "./content-filter.ts"
import { buildDeliveryAddressDraft, validateDeliveryAddress } from "../account/account-utils.ts"
import { ANDREANI_LOCALITY_MAX_LENGTH } from "../andreani/shipment-limits.ts"

// Datos ficticios: Chubut, Puerto Madryn, CP 9120.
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
  province: "CHUBUT",
  locality: "PUERTO MADRYN",
  postalCode: "9120",
  references: "",
}

const ZERO_WIDTH_SPACE = String.fromCharCode(0x200b)
const RIGHT_TO_LEFT_OVERRIDE = String.fromCharCode(0x202e)

test("formulario válido de referencia (Chubut / Puerto Madryn / 9120): sin errores", () => {
  assert.deepEqual(validateRegisterFields(VALID), {})
})

test("incidente: \"juan pablo\" da un error ESPECÍFICO del usuario (espacios), no el genérico de caracteres", () => {
  const errors = validateRegisterFields({ ...VALID, username: "juan pablo" })
  assert.deepEqual(Object.keys(errors), ["username"])
  assert.match(errors.username ?? "", /no puede contener espacios/)
  assert.match(errors.username ?? "", /juan\.pablo/)
  assert.doesNotMatch(errors.username ?? "", /^Usá solo letras, números, punto, guion o guion bajo\.$/)
})

test("incidente: un email en el campo usuario lo explica y sugiere un ejemplo", () => {
  assert.match(validateUsername("juan@example.com"), /no puede ser un email ni contener @/)
  assert.match(validateUsername("juan.perez.largo@example.com"), /no puede ser un email/, "aunque además sea largo, se informa el @ primero")
})

test("usuario con caracteres invisibles (pegado): se dice explícitamente que son invisibles", () => {
  assert.match(validateUsername(`juan${ZERO_WIDTH_SPACE}pablo`), /caracteres invisibles/)
})

test("usuario: un símbolo no admitido se nombra en el mensaje", () => {
  assert.match(validateUsername("juan#pablo"), /no admite «#»/)
})

test("usuario: letras Unicode, punto, guion y guion bajo siguen aceptados; trim conserva el valor interno", () => {
  for (const username of ["juan.pablo", "josé_23", "Ñandú-99", "  juan.pablo  "]) {
    assert.equal(validateUsername(username), "", username)
  }
})

test("usuario: largo 5-18 con mensajes claros (vacío, corto, largo con cantidad)", () => {
  assert.match(validateUsername(""), /Ingresá un nombre de usuario/)
  assert.match(validateUsername("abcd"), /al menos 5/)
  assert.match(validateUsername("a".repeat(19)), /no puede superar los 18 caracteres \(tiene 19\)/)
  assert.equal(validateUsername("a".repeat(18)), "")
  assert.equal(validateUsername("abcde"), "")
})

test("usuario: getUsernameCharacterError sólo marca TIPO de caracteres (para avisar mientras se escribe), nunca el largo", () => {
  assert.equal(getUsernameCharacterError("ju"), "")
  assert.equal(getUsernameCharacterError(""), "")
  assert.notEqual(getUsernameCharacterError("ju an"), "")
  assert.notEqual(getUsernameCharacterError("ju@"), "")
})

test("errores simultáneos: TODOS los campos inválidos se informan en una pasada, en orden visual", () => {
  const errors = validateRegisterFields({
    ...VALID,
    username: "juan pablo",
    email: "juan@",
    phone: "1234",
    confirmPassword: "Otra2026",
    references: `Casa ${RIGHT_TO_LEFT_OVERRIDE}x`,
  })
  assert.deepEqual(Object.keys(errors).sort(), ["confirmPassword", "email", "phone", "references", "username"].sort())
  assert.equal(getFirstFieldError(errors, REGISTER_FIELD_ORDER), "username")
  assert.match(errors.email ?? "", /correo electrónico válido/)
  assert.match(errors.phone ?? "", /incompleto/)
  assert.equal(errors.confirmPassword, "Las contraseñas no coinciden.")
})

test("todos los campos vacíos: cada obligatorio tiene su mensaje y los opcionales no", () => {
  const empty = Object.fromEntries(REGISTER_FIELD_ORDER.map((field) => [field, ""])) as RegisterFormValues
  const errors = validateRegisterFields(empty)
  for (const field of ["username", "password", "confirmPassword", "firstName", "lastName", "dni", "email", "phone", "street", "streetNumber", "province", "locality", "postalCode"] as const) {
    assert.ok(errors[field], `${field} obligatorio`)
  }
  for (const field of ["floor", "apartment", "references"] as const) {
    assert.equal(errors[field], undefined, `${field} es opcional`)
  }
})

test("nombres y apellidos legítimos: compuestos, tildes, ñ, apóstrofe recto y tipográfico (iPhone), guiones, largos", () => {
  for (const name of [
    "María de los Ángeles",
    "José María",
    "O’Brien",
    "D'Alessandro",
    "Pérez-Gómez",
    "Ñandú",
    "Müller",
    "Fernández de la Fuente Rodríguez Alvarado",
  ]) {
    assert.equal(validateNamePart(name, "tu nombre"), "", name)
  }
  const long = "A".repeat(FIELD_LIMITS.namePart)
  assert.equal(validateNamePart(long, "tu apellido"), "", "60 caracteres: sin el viejo límite HTML de 28")
  assert.match(validateNamePart(`${long}b`, "tu apellido"), /Máximo 60 caracteres para tu apellido \(ingresaste 61\)/)
  assert.match(validateNamePart("J", "tu nombre"), /al menos 2 caracteres en tu nombre/)
})

test("nombres: sin filtro de contenido ofensivo (datos personales privados)", () => {
  for (const name of ["Culotta", "Putignano", "Ortiz", "Gil", "Pene"]) {
    assert.equal(validateNamePart(name, "tu apellido"), "", name)
  }
})

test("validateRegisterPayload (defensa del contexto de auth) acepta nombre completo de dos partes largas", () => {
  const payload = {
    ...VALID,
    name: `${"A".repeat(60)} ${"B".repeat(60)}`,
    address: "",
  }
  assert.equal(validateRegisterPayload(payload), "")
})

test("localidad: un único límite de cuenta (80, el del endpoint territorial), separado del límite logístico de Andreani (40)", () => {
  assert.equal(FIELD_LIMITS.locality, 80)
  assert.ok(FIELD_LIMITS.locality > ANDREANI_LOCALITY_MAX_LENGTH, "el límite del transportista no se aplica a la cuenta")
  assert.equal(validateLocality("a".repeat(41)), "", "41 se acepta (antes era una regresión)")
  assert.equal(validateLocality("a".repeat(80)), "")
  assert.match(validateLocality("a".repeat(81)), /Máximo 80 caracteres para la localidad \(ingresaste 81\)/)
})

test("localidad: nombres oficiales con °, paréntesis, números y compuestos (antes rechazados aun desde el catálogo)", () => {
  for (const locality of [
    "PUERTO MADRYN",
    "1° de Agosto",
    "General Racedo (El Carmen)",
    "Posadas (Extensión)",
    "Dique N° 1",
    "Villa Bolaños (Médano de Oro)",
    "25 de Mayo",
    "Bº Bernardino Rivadavia",
  ]) {
    assert.equal(validateLocality(locality), "", locality)
  }
  assert.match(validateLocality(""), /Seleccioná o ingresá tu localidad/)
})

test("referencias: texto humano habitual con paréntesis, dos puntos, comas y acentos", () => {
  for (const references of [
    "Casa (portón negro).",
    "Timbre 2, departamento B.",
    "Entre San Martín y Belgrano.",
    "Entrada por el lateral.",
    "Portón blanco: llamar al llegar.",
    "¿Timbre roto? Golpear fuerte; perro bueno!",
  ]) {
    assert.equal(validateReferences(references), "", references)
  }
  assert.equal(validateReferences(""), "", "opcional")
  assert.equal(validateReferences("x".repeat(80)), "")
  assert.match(validateReferences("x".repeat(81)), /Máximo 80 caracteres para las referencias \(ingresaste 81\)/)
})

test("referencias: se rechazan controles y marcas de dirección (pueden alterar cómo se ve en Admin/etiquetas)", () => {
  assert.match(validateReferences(`Casa ${RIGHT_TO_LEFT_OVERRIDE}azul`), /caracteres invisibles o de control/)
  assert.match(validateReferences(`Casa${String.fromCharCode(7)}`), /caracteres invisibles o de control/)
})

test("código postal: 4 números; CPA completo aceptado y normalizado sin ambigüedad; CPA de otra provincia, explicado", () => {
  assert.equal(validatePostalCode("9120", "CHUBUT"), "")
  assert.equal(validatePostalCode("U9120ABC", "CHUBUT"), "")
  assert.equal(validatePostalCode("u9120abc", "Chubut"), "")
  assert.equal(normalizeArgentinePostalCode("U9120ABC"), "9120")
  assert.equal(normalizeArgentinePostalCode(" u 9120 abc "), "9120")
  assert.equal(normalizeArgentinePostalCode("9120"), "9120")
  assert.match(validatePostalCode("U9120ABC", "CÓRDOBA"), /corresponde a Chubut, pero seleccionaste CÓRDOBA/)
  assert.match(validatePostalCode("91201", "CHUBUT"), /4 números/)
  assert.match(validatePostalCode("912", "CHUBUT"), /4 números/)
  assert.match(validatePostalCode("", "CHUBUT"), /Seleccioná o ingresá tu código postal/)
})

test("DNI: separadores de miles aceptados; letras o dígitos de más se informan, nunca se recortan", () => {
  assert.equal(validateDni("30.123.456"), "")
  assert.equal(normalizeDni("30.123.456"), "30123456")
  assert.equal(validateDni("1234567"), "")
  assert.match(validateDni("301234567"), /7 u 8 números \(tiene 9\)/)
  assert.equal(normalizeDni("301234567"), "301234567", "no se recorta a 8")
  assert.match(validateDni("30a23456"), /solo admite números/)
  assert.match(validateDni(""), /Ingresá tu DNI/)
})

test("altura: sólo números, hasta 6 dígitos (límite real de Andreani), sin recortar", () => {
  assert.equal(validateStreetNumber("1234"), "")
  assert.equal(validateStreetNumber("123456"), "")
  assert.match(validateStreetNumber("1234567"), /no puede superar los 6 dígitos/)
  assert.match(validateStreetNumber("12B"), /solo admite números/)
  assert.match(validateStreetNumber(""), /Ingresá la altura/)
})

test("piso y departamento: PB, alfanuméricos y opcionales", () => {
  for (const floor of ["PB", "3", "12", "Entrepiso"]) assert.equal(validateFloor(floor), "", floor)
  for (const apartment of ["B", "12A", "3-B", "Of. 4"]) assert.equal(validateApartment(apartment), "", apartment)
  assert.equal(validateFloor(""), "")
  assert.equal(validateApartment(""), "")
  assert.match(validateFloor("x".repeat(13)), /Máximo 12 caracteres para el piso/)
})

test("calle: paréntesis y numeración permitidos; se exige al menos una letra (mismo criterio que checkout)", () => {
  assert.equal(validateStreet("Ruta 3 (km 1450)"), "")
  assert.equal(validateStreet("Calle 7"), "")
  assert.match(validateStreet("123"), /nombre de la calle/)
  assert.match(validateStreet("x".repeat(41)), /Máximo 40 caracteres para la calle/)
})

test("email: mensajes específicos", () => {
  assert.match(validateEmail(""), /Ingresá tu correo electrónico/)
  assert.match(validateEmail("juan pablo@example.com"), /no puede contener espacios/)
  assert.match(validateEmail("juan@"), /correo electrónico válido/)
  assert.equal(validateEmail("juan.pablo@example.com"), "")
})

test("Mis datos: misma política por campo que el registro, con el campo identificado", () => {
  const errors = validateProfileFields({
    name: "Juan Pablo Pérez",
    calle: "Av. Gales",
    numero: "123",
    piso: "PB",
    departamento: "",
    localidad: "General Racedo (El Carmen)",
    province: "ENTRE RÍOS",
    postalCode: "E3114ABC",
    phone: "280 4123456",
    dni: "30.123.456",
    references: "Casa (portón negro).",
  })
  assert.deepEqual(errors, {})
  assert.deepEqual(
    Object.keys(validateProfileFields({
      name: "Juan Pablo Pérez",
      calle: "Av. Gales",
      numero: "12B",
      localidad: "PUERTO MADRYN",
      province: "CHUBUT",
      postalCode: "91201",
      phone: "2804123456",
      dni: "30123456",
    })).sort(),
    ["numero", "postalCode"],
  )
})

test("validateDeliveryAddress usa las mismas reglas (ya no repite CP 4-8 ni rechaza paréntesis)", () => {
  const draft = buildDeliveryAddressDraft({
    postalCode: "3114",
    street: "Av. Gales",
    streetNumber: "123",
    floor: "",
    apartment: "",
    locality: "General Racedo (El Carmen)",
    province: "ENTRE RÍOS",
  })
  assert.equal(validateDeliveryAddress(draft), "")
  assert.match(validateDeliveryAddress({ ...draft, codigoPostal: "31140" }), /4 números/)
})
