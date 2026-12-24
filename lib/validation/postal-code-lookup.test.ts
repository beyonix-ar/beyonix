import assert from "node:assert/strict"
import test from "node:test"

import { lookupIncludes, resolvePostalCode, type PostalCodeLookup } from "./postal-code-lookup.ts"

const at = (province: string, locality: string) => ({ province, locality })
const NOTHING = at("", "")
const lookup = (postalCode: string, matches: Array<{ province: string; locality: string }>, complete = true): PostalCodeLookup =>
  ({ postalCode, matches, provinces: [...new Set(matches.map((match) => match.province))], complete })

const rosario = lookup("2000", [at("Santa Fe", "ROSARIO")])
const caba = lookup("1193", [at("CABA", "CIUDAD AUTÓNOMA DE BUENOS AIRES")])
const mendoza = lookup("5501", [at("Mendoza", "GODOY CRUZ"), at("Mendoza", "MENDOZA")])
const twoProvinces = lookup("3000", [at("Santa Fe", "SANTA FE"), at("Entre Ríos", "PARANÁ")])

test("A: una única localidad completa provincia y localidad", () => {
  assert.deepEqual(resolvePostalCode(rosario, NOTHING), { kind: "fill", destination: at("Santa Fe", "ROSARIO") })
  assert.deepEqual(resolvePostalCode(caba, NOTHING), { kind: "fill", destination: at("CABA", "CIUDAD AUTÓNOMA DE BUENOS AIRES") })
  assert.deepEqual(resolvePostalCode(rosario, at("SANTA FE", "")), { kind: "fill", destination: at("Santa Fe", "ROSARIO") })
})

test("B: varias localidades completan la provincia y dejan elegir, nunca una arbitraria", () => {
  assert.deepEqual(resolvePostalCode(mendoza, NOTHING), { kind: "choose", province: "Mendoza", options: mendoza.matches })
})

test("C: varias provincias no imponen ninguna; al elegir una, se resuelve dentro de ella", () => {
  assert.deepEqual(resolvePostalCode(twoProvinces, NOTHING), { kind: "choose", province: "", options: twoProvinces.matches })
  assert.deepEqual(resolvePostalCode(twoProvinces, at("ENTRE RÍOS", "")), { kind: "fill", destination: at("Entre Ríos", "PARANÁ") })
})

test("D: lo elegido a mano no se reemplaza; si no coincide se avisa con las alternativas", () => {
  assert.deepEqual(resolvePostalCode(rosario, at("SANTA FE", "FUNES")), { kind: "conflict", field: "locality", options: rosario.matches })
  assert.deepEqual(resolvePostalCode(rosario, at("CÓRDOBA", "")), { kind: "conflict", field: "province", options: rosario.matches })
  assert.deepEqual(resolvePostalCode(rosario, at("Santa Fe", "Rosario")), { kind: "ok" })
  assert.deepEqual(resolvePostalCode(caba, at("CIUDAD AUTÓNOMA DE BUENOS AIRES", "Ciudad Autonoma de Buenos Aires")), { kind: "ok" })
})

test("E: un código postal desconocido no completa ni bloquea", () => {
  assert.deepEqual(resolvePostalCode(lookup("9999", []), NOTHING), { kind: "unknown" })
  assert.deepEqual(resolvePostalCode(lookup("9999", []), at("SANTA FE", "ROSARIO")), { kind: "unknown" })
})

test("catálogo incompleto: no se decide por la única conocida ni se marca un error", () => {
  const partial: PostalCodeLookup = { ...rosario, complete: false }
  assert.deepEqual(resolvePostalCode(partial, NOTHING), { kind: "choose", province: "Santa Fe", options: rosario.matches })
  assert.deepEqual(resolvePostalCode(partial, at("Santa Fe", "PARAJE SIN CATALOGAR")), { kind: "ok" })
  const onlyProvince: PostalCodeLookup = { postalCode: "2000", provinces: ["Santa Fe"], matches: [], complete: false }
  assert.deepEqual(resolvePostalCode(onlyProvince, NOTHING), { kind: "choose", province: "Santa Fe", options: [] })
})

test("lookupIncludes compara sin tildes ni mayúsculas", () => {
  assert.equal(lookupIncludes(twoProvinces, at("entre rios", "parana")), true)
  assert.equal(lookupIncludes(twoProvinces, at("Santa Fe", "Paraná")), false)
})
