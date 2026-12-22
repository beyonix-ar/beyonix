import assert from "node:assert/strict"
import test from "node:test"

import { defaultPackingConfig, EMPTY_RULE } from "./config.ts"
import { configKey, diffConfigs, exportConfigText, importConfigText, LEGACY_KEY, lookupLocalConfigs, mergeConfigs, removeLocalConfig, storeLocalConfig, type ConfigStorage } from "./local-config.ts"
import type { PackingConfig } from "./types.ts"

function memory(initial: Record<string, string> = {}, fail?: { read?: string; write?: string }) {
  const values = new Map(Object.entries(initial))
  const raise = (name: string) => { throw Object.assign(new Error(name), { name }) }
  const storage: ConfigStorage = {
    getItem: (key) => (fail?.read ? raise(fail.read) : values.get(key) ?? null),
    setItem: (key, value) => { if (fail?.write) raise(fail.write); values.set(key, value) },
    removeItem: (key) => { values.delete(key) },
  }
  return { storage, values }
}
const ana = { adminId: "ana", context: "proyecto" }
const luis = { adminId: "luis", context: "proyecto" }
const withRule = (targetId: number, maxTopLoadG: number): PackingConfig => ({ ...defaultPackingConfig(), rules: [{ scope: "product", targetId, label: `P${targetId}`, values: { ...EMPTY_RULE, maxTopLoadG } }] })

test("P1-01 una base vacía ya no oculta la configuración local: se detecta, sin aplicarla ni borrarla", () => {
  const { storage, values } = memory()
  assert.deepEqual(storeLocalConfig(storage, ana, withRule(24, 900)), { ok: true })
  const [copy] = lookupLocalConfigs(storage, ana).found
  assert.equal(copy.origin, "own")
  assert.deepEqual(diffConfigs(copy.config, defaultPackingConfig()).map((item) => [item.id, item.kind]), [["rules:product:24", "added"]])
  assert.equal(values.size, 1)
})

test("P1-01 separación por administrador y proyecto; la copia sin dueño se informa como tal", () => {
  const legacy = { schemaVersion: 1, boxes: [], rules: withRule(1, 5).rules, corrections: [], params: { wallMm: 4, cardboardGsm: 600, fragileProtectionCm: 2, fragileTopLoadG: 500, defaultLoadFactor: 4, heavyUnitG: 1000, applySuggestions: true } }
  const { storage, values } = memory({ [LEGACY_KEY]: JSON.stringify(legacy) })
  storeLocalConfig(storage, ana, withRule(24, 900))
  assert.deepEqual(lookupLocalConfigs(storage, luis).found.map((entry) => entry.origin), ["ownerless"])
  assert.deepEqual(lookupLocalConfigs(storage, { ...ana, context: "otro" }).found.map((entry) => entry.origin), ["ownerless"])
  const old = lookupLocalConfigs(storage, ana).found.find((entry) => entry.origin === "ownerless")!
  assert.equal(old.config.params.wallMm, 4)
  assert.equal(old.config.params.fragileTopLoadG, 0, "el límite inicial viejo pasa al conservador")
  // Una copia guardada con la clave de Ana pero contenido de Luis no se acepta.
  values.set(configKey(ana), JSON.stringify({ format: "beyonix-packing-config", version: 2, owner: luis, savedAt: null, config: defaultPackingConfig() }))
  assert.equal(lookupLocalConfigs(storage, ana).damaged.length, 1)
})

test("P1-01 diferencias e importación: sólo lo elegido, sin pisar ni borrar lo remoto, e idempotente", () => {
  const remote = { ...withRule(24, 100), corrections: [{ productId: 9, variantId: null, weightG: 10, lengthCm: null, widthCm: null, heightCm: null }] }
  const local: PackingConfig = { ...withRule(24, 900), rules: [...withRule(24, 900).rules, ...withRule(30, 50).rules], params: { ...defaultPackingConfig().params, wallMm: 5 } }
  const differences = diffConfigs(local, remote)
  assert.deepEqual(differences.map((item) => [item.id, item.kind]).sort(), [["params:wallMm", "changed"], ["rules:product:24", "changed"], ["rules:product:30", "added"]])
  assert.deepEqual(mergeConfigs(remote, local, new Set()), remote)
  const merged = mergeConfigs(remote, local, new Set(["rules:product:30"]))
  assert.equal(merged.rules.find((rule) => rule.targetId === 24)!.values.maxTopLoadG, 100)
  assert.equal(merged.rules.length, 2)
  assert.equal(merged.corrections.length, 1)
  const all = new Set(differences.map((item) => item.id))
  const complete = mergeConfigs(remote, local, all)
  assert.deepEqual(mergeConfigs(complete, local, all), complete)
  assert.deepEqual(diffConfigs(local, complete), [])
  // jsonb reordena las claves: no es una diferencia.
  const reordered = JSON.parse(JSON.stringify(complete), (_, value: unknown) => (typeof value === "object" && value !== null && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).reverse()) : value)) as PackingConfig
  assert.deepEqual(diffConfigs(complete, reordered), [])
})

test("P1-01 contenido dañado se conserva, y el almacenamiento denegado o lleno se informa", () => {
  const { storage, values } = memory({ [LEGACY_KEY]: "{roto", [configKey(ana)]: "null" })
  const { found, damaged } = lookupLocalConfigs(storage, ana)
  assert.deepEqual([found.length, damaged.map((entry) => entry.raw)], [0, ["null", "{roto"]])
  assert.equal(values.size, 2)
  assert.deepEqual(storeLocalConfig(memory({}, { write: "QuotaExceededError" }).storage, ana, defaultPackingConfig()), { ok: false, reason: "quota" })
  assert.deepEqual(storeLocalConfig(memory({}, { write: "SecurityError" }).storage, ana, defaultPackingConfig()), { ok: false, reason: "denied" })
  assert.deepEqual(storeLocalConfig(null, ana, defaultPackingConfig()), { ok: false, reason: "unavailable" })
  assert.equal(lookupLocalConfigs(memory({}, { read: "SecurityError" }).storage, ana).readFailure, "denied")
})

test("P1-01 borrar exige que la copia no haya cambiado desde que se leyó", () => {
  const { storage, values } = memory()
  storeLocalConfig(storage, ana, withRule(1, 1))
  const [copy] = lookupLocalConfigs(storage, ana).found
  storeLocalConfig(storage, ana, withRule(1, 2))
  assert.equal(removeLocalConfig(storage, copy), false)
  assert.equal(values.size, 1)
  assert.equal(removeLocalConfig(storage, lookupLocalConfigs(storage, ana).found[0]), true)
})

test("P1-01 exportar e importar por archivo valida el contenido", () => {
  const config = withRule(24, 900)
  assert.deepEqual(importConfigText(exportConfigText(config)), config)
  assert.throws(() => importConfigText("{}"))
  assert.throws(() => importConfigText("no es json"))
})
