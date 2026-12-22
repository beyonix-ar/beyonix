import assert from "node:assert/strict"
import test from "node:test"

import { quoteCorreoSimulation } from "./engine.ts"
import { quoteInput, testDocument, testTariff } from "./fixtures.test-support.ts"
import type { GeoRule } from "./types.ts"
import { resolveZone } from "./zones.ts"

// Precedencia geográfica documentada: el TIPO de regla manda (CP > rango > localidad > provincia);
// el origen específico sólo desempata dentro del mismo tipo. Estas pruebas fijan las prioridades
// existentes (no las cambian) y la explicación que se muestra en Admin.

const rule = (patch: Partial<GeoRule> & Pick<GeoRule, "id" | "kind">): GeoRule => ({
  effect: "include", zoneCode: "Z1", provinceCode: null, locality: null, postalCode: null, postalFrom: null, postalTo: null,
  originCode: null, notes: null, ...patch,
})
const zones = [1, 2, 3, 4].map((n) => ({ code: `Z${n}`, name: `Zona ${n}`, description: null }))
const resolve = (geoRules: GeoRule[], origin: string, postalCode = "1900", locality: string | null = null) =>
  resolveZone({ zones, geoRules }, { provinceCode: "B", postalCode, locality }, origin)

test("CP exacto genérico gana sobre provincia específica del origen (el tipo manda)", () => {
  const result = resolve([
    rule({ id: "prov-ros", kind: "province", provinceCode: "B", zoneCode: "Z2", originCode: "ros-17" }),
    rule({ id: "cp-generico", kind: "postal_code", postalCode: "1900", zoneCode: "Z3" }),
  ], "ros-17")
  assert.ok(result.ok)
  assert.equal(result.rule.id, "cp-generico")
  assert.match(result.trace.explanation, /Ganó CP 1900 · .* · cualquier origen · zona Z3 \[cp-generico\]/)
  assert.deepEqual(result.trace.discarded, [{ rule: "provincia B · provincia · sólo origen ros-17 · zona Z2 [prov-ros]", reason: "tipo menos específico (provincia < código postal exacto)" }])
})

test("mismo tipo: la regla del origen gana a la genérica; para otro origen se ignora", () => {
  const rules = [
    rule({ id: "cp-generico", kind: "postal_code", postalCode: "1900", zoneCode: "Z3" }),
    rule({ id: "cp-ros", kind: "postal_code", postalCode: "1900", zoneCode: "Z4", originCode: "ros-17" }),
  ]
  const own = resolve(rules, "ros-17")
  assert.ok(own.ok)
  assert.equal(own.rule.id, "cp-ros")
  assert.equal(own.trace.discarded[0].reason, "mismo tipo, pero genérica frente a una regla del origen")
  const other = resolve(rules, "cba-1")
  assert.ok(other.ok)
  assert.equal(other.rule.id, "cp-generico")
  assert.deepEqual(other.trace.discarded, [], "la regla de otro origen no coincide: no figura como descartada")
})

test("combinaciones origen × destino sobre la misma tabla de reglas", () => {
  const rules = [
    rule({ id: "prov", kind: "province", provinceCode: "B", zoneCode: "Z1" }),
    rule({ id: "prov-ros", kind: "province", provinceCode: "B", zoneCode: "Z2", originCode: "ros-17" }),
    rule({ id: "loc-cba", kind: "locality", provinceCode: "B", locality: "La Plata", zoneCode: "Z3", originCode: "cba-1" }),
    rule({ id: "rango", kind: "postal_range", postalFrom: "1900", postalTo: "1999", zoneCode: "Z4" }),
    rule({ id: "excl-ros", kind: "postal_code", postalCode: "1950", effect: "exclude", zoneCode: null, originCode: "ros-17" }),
  ]
  const cases: Array<[string, string, string | null, string]> = [
    ["ros-17", "7000", null, "prov-ros"],      // provincia: la del origen gana a la genérica
    ["cba-1", "7000", null, "prov"],           // otro origen: sólo la genérica
    ["cba-1", "7000", "La Plata", "loc-cba"],  // localidad del origen > provincia
    ["ros-17", "7000", "La Plata", "prov-ros"],// la localidad es de otro origen: no aplica
    ["ros-17", "1905", null, "rango"],         // rango genérico > provincia del origen
    ["cba-1", "1905", "La Plata", "rango"],    // rango > localidad del origen
    ["ros-17", "1950", null, "DESTINATION_EXCLUDED"], // exclusión por CP del origen gana a todo
    ["cba-1", "1950", null, "rango"],          // la exclusión es de otro origen
  ]
  for (const [origin, postalCode, locality, expected] of cases) {
    const result = resolve(rules, origin, postalCode, locality)
    assert.equal(result.ok ? result.rule.id : result.code, expected, `${origin} → ${postalCode} ${locality ?? ""}`)
  }
})

test("el resultado del simulador incluye la regla ganadora y las descartadas", () => {
  const doc = testDocument()
  doc.geoRules.push(rule({ id: "cp-1193", kind: "postal_code", postalCode: "1193", zoneCode: "Z2" }))
  const result = quoteCorreoSimulation(testTariff(doc), quoteInput())
  assert.equal(result.status, "quoted")
  assert.equal(result.zone?.ruleId, "cp-1193")
  assert.match(result.zone?.explanation ?? "", /\[cp-1193\]/)
  assert.ok(result.zone?.discarded.some((item) => /provincia C/.test(item.rule) && /tipo menos específico/.test(item.reason)))
})
