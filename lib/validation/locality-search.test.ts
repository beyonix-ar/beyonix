import assert from "node:assert/strict"
import test from "node:test"

import { filterGeographicOptions, LOCALITY_SEARCH_HINT, LOCALITY_SEARCH_MIN_CHARS } from "./locality-search.ts"

const options = ["CÓRDOBA", "CORONEL MOLDES", "RÍO CUARTO", "VILLA MARÍA", "ÑORQUINCÓ"].map((label) => ({ value: label, label }))

test("localidades: mínimo 3 caracteres, sin distinguir tildes, ñ ni mayúsculas", () => {
  assert.equal(LOCALITY_SEARCH_MIN_CHARS, 3)
  assert.equal(LOCALITY_SEARCH_HINT, "Escribí al menos 3 caracteres para buscar tu localidad")
  assert.deepEqual(filterGeographicOptions(options, ""), [])
  assert.deepEqual(filterGeographicOptions(options, "co"), [])
  assert.deepEqual(filterGeographicOptions(options, " c o "), [], "los espacios no cuentan como caracteres")
  assert.deepEqual(filterGeographicOptions(options, "cor").map((option) => option.label), ["CÓRDOBA", "CORONEL MOLDES"])
  assert.deepEqual(filterGeographicOptions(options, "rio cu").map((option) => option.label), ["RÍO CUARTO"])
  assert.deepEqual(filterGeographicOptions(options, "MARIA").map((option) => option.label), ["VILLA MARÍA"])
  assert.deepEqual(filterGeographicOptions(options, "ñor").map((option) => option.label), ["ÑORQUINCÓ"])
})
