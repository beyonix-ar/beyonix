import assert from "node:assert/strict"
import test from "node:test"

import { filterGeographicOptions, homonymDetail } from "./locality-search.ts"

const options = ["CÓRDOBA", "CORONEL MOLDES", "RÍO CUARTO", "VILLA MARÍA", "ÑORQUINCÓ"].map((label) => ({ value: label, label }))
const search = (query: string) => filterGeographicOptions(options, query).map((option) => option.label)

test("localidades: sin texto se ve la lista completa y se filtra desde el primer carácter", () => {
  assert.deepEqual(search(""), options.map((option) => option.label))
  assert.deepEqual(search("  "), options.map((option) => option.label))
  assert.deepEqual(search("v"), ["VILLA MARÍA"])
  assert.deepEqual(search("co"), ["CÓRDOBA", "CORONEL MOLDES", "ÑORQUINCÓ"], "también en el medio del nombre")
})

test("localidades: la búsqueda ignora tildes, ñ, mayúsculas y espacios", () => {
  assert.deepEqual(search("cor"), ["CÓRDOBA", "CORONEL MOLDES"])
  assert.deepEqual(search("rio cu"), ["RÍO CUARTO"])
  assert.deepEqual(search("MARIA"), ["VILLA MARÍA"])
  assert.deepEqual(search("ñor"), ["ÑORQUINCÓ"])
  assert.deepEqual(search("zzz"), [])
})

test("homónimos: se aclara en qué departamentos está el nombre repetido", () => {
  assert.equal(homonymDetail(undefined), undefined)
  assert.equal(homonymDetail(["Rosario"]), undefined)
  assert.equal(homonymDetail(["Avellaneda", "Lanús"]), "Hay 2: Avellaneda, Lanús. Se distingue por el código postal.")
  assert.match(homonymDetail(["A", "B", "C", "D"])!, /^Hay 4: A, B, C…/)
})
