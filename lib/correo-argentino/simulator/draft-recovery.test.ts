import assert from "node:assert/strict"
import test from "node:test"

import {
  draftExportText,
  draftStorageKey,
  localDraftId,
  lookupTariffDraft,
  removeTariffDraft,
  storeTariffDraft,
  type DraftStorage,
  type StoredTariffDraft,
} from "./draft-recovery.ts"
import { testDocument } from "./fixtures.test-support.ts"

function memoryStorage(): DraftStorage & { values: Map<string, string> } {
  const values = new Map<string, string>()
  return {
    values,
    get length() { return values.size },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
    removeItem: (key: string) => { values.delete(key) },
  }
}

const metadata = (name: string) => ({ name, validFrom: "2026-12-01", validUntil: null, source: null, verifiedOn: null, notes: null })
const draft = (overrides: Partial<Omit<StoredTariffDraft, "version">> = {}): Omit<StoredTariffDraft, "version"> => ({
  userId: "admin-1", draftId: "tarifa-a", baseRowVersion: 3, contextId: "ctx-1", savedAt: "2026-12-21T10:00:00Z",
  metadata: metadata("Tarifa A — Ñandú"), document: testDocument(), ...overrides,
})
const stored = (storage: DraftStorage, value: Omit<StoredTariffDraft, "version">) => {
  const result = storeTariffDraft(storage, value)
  assert.equal(result.ok, true)
  return result.ok ? result.key : ""
}

test("borradores A y B independientes: guardar B no pisa A; recuperar A o B; descartar A conserva B", () => {
  const storage = memoryStorage()
  const keyA = stored(storage, draft({ draftId: "tarifa-a", metadata: metadata("Borrador A") }))
  const keyB = stored(storage, draft({ draftId: "tarifa-b", metadata: metadata("Borrador B") }))
  assert.notEqual(keyA, keyB)
  const a = lookupTariffDraft(storage, "admin-1", "tarifa-a", 3, "otro-contexto")
  const b = lookupTariffDraft(storage, "admin-1", "tarifa-b", 3, "otro-contexto")
  assert.equal(a.recoverable[0]?.metadata.name, "Borrador A")
  assert.equal(b.recoverable[0]?.metadata.name, "Borrador B")
  // Descartar A (o guardarlo definitivamente: misma operación sobre su clave) conserva B, y viceversa.
  assert.equal(removeTariffDraft(storage, keyA), true)
  assert.equal(lookupTariffDraft(storage, "admin-1", "tarifa-a", 3, null).recoverable.length, 0)
  assert.equal(lookupTariffDraft(storage, "admin-1", "tarifa-b", 3, null).recoverable[0]?.metadata.name, "Borrador B")
  stored(storage, draft({ draftId: "tarifa-a", metadata: metadata("Borrador A") }))
  removeTariffDraft(storage, keyB)
  assert.equal(lookupTariffDraft(storage, "admin-1", "tarifa-a", 3, null).recoverable[0]?.metadata.name, "Borrador A")
})

test("misma tarifa, otra apertura del editor: editar antes de recuperar no pisa la copia previa", () => {
  const storage = memoryStorage()
  stored(storage, draft({ contextId: "ctx-anterior", metadata: metadata("Trabajo anterior") }))
  stored(storage, draft({ contextId: "ctx-actual", metadata: metadata("Trabajo actual") }))
  const lookup = lookupTariffDraft(storage, "admin-1", "tarifa-a", 3, "ctx-actual")
  assert.deepEqual(lookup.recoverable.map((item) => item.metadata.name), ["Trabajo anterior"], "la propia apertura no se ofrece")
})

test("versiones distintas: la de otra versión es conflicto, se conserva y su contenido se puede exportar", () => {
  const storage = memoryStorage()
  stored(storage, draft({ baseRowVersion: 3, metadata: metadata("Sobre v3") }))
  stored(storage, draft({ baseRowVersion: 4, contextId: "ctx-2", metadata: metadata("Sobre v4") }))
  const lookup = lookupTariffDraft(storage, "admin-1", "tarifa-a", 4, null)
  assert.deepEqual(lookup.recoverable.map((item) => item.metadata.name), ["Sobre v4"])
  assert.deepEqual(lookup.conflicts.map((item) => item.metadata.name), ["Sobre v3"])
  assert.equal(storage.values.size, 2, "el conflicto no se elimina solo")
  const exported = JSON.parse(draftExportText(lookup.conflicts[0]))
  assert.equal(exported.metadata.name, "Sobre v3")
  assert.equal(exported.baseRowVersion, 3)
  assert.deepEqual(exported.document, testDocument())
  // Descarte explícito.
  assert.equal(removeTariffDraft(storage, lookup.conflicts[0].key), true)
  assert.equal(lookupTariffDraft(storage, "admin-1", "tarifa-a", 4, null).conflicts.length, 0)
})

test("administradores diferentes: cada uno ve sólo lo suyo y nadie borra lo ajeno", () => {
  const storage = memoryStorage()
  stored(storage, draft({ userId: "admin-1", metadata: metadata("De admin-1") }))
  stored(storage, draft({ userId: "admin-2", metadata: metadata("De admin-2") }))
  assert.deepEqual(lookupTariffDraft(storage, "admin-2", "tarifa-a", 3, null).recoverable.map((item) => item.metadata.name), ["De admin-2"])
  assert.deepEqual(lookupTariffDraft(storage, "admin-1", "tarifa-a", 3, null).recoverable.map((item) => item.metadata.name), ["De admin-1"])
  assert.equal(storage.values.size, 2)
})

test("dos borradores nuevos sin id persistente: ids locales distintos, sin colisión", () => {
  const storage = memoryStorage()
  const first = localDraftId()
  const second = localDraftId()
  assert.notEqual(first, second)
  assert.match(first, /^local-[0-9a-f]{12}$/)
  stored(storage, draft({ draftId: first, baseRowVersion: 0, metadata: metadata("Nuevo 1") }))
  stored(storage, draft({ draftId: second, baseRowVersion: 0, metadata: metadata("Nuevo 2") }))
  assert.equal(lookupTariffDraft(storage, "admin-1", first, 0, null).recoverable[0]?.metadata.name, "Nuevo 1")
  assert.equal(lookupTariffDraft(storage, "admin-1", second, 0, null).recoverable[0]?.metadata.name, "Nuevo 2")
})

test("fallos de almacenamiento: no disponible, denegado, cuota, serialización, escritura y lectura se informan", () => {
  const failing = (error: unknown): DraftStorage => ({
    length: 0, key: () => null, getItem: () => null, removeItem: () => undefined,
    setItem: () => { throw error },
  })
  const domError = (name: string) => Object.assign(new Error(name), { name })
  assert.deepEqual(storeTariffDraft(null, draft()), { ok: false, reason: "unavailable" })
  assert.deepEqual(storeTariffDraft(failing(domError("SecurityError")), draft()), { ok: false, reason: "denied" })
  assert.deepEqual(storeTariffDraft(failing(domError("QuotaExceededError")), draft()), { ok: false, reason: "quota" })
  assert.deepEqual(storeTariffDraft(failing(new Error("x")), draft()), { ok: false, reason: "write" })
  // Escritura que no lanza pero no persiste.
  const silent: DraftStorage = { length: 0, key: () => null, getItem: () => null, removeItem: () => undefined, setItem: () => undefined }
  assert.deepEqual(storeTariffDraft(silent, draft()), { ok: false, reason: "write" })
  // Serialización imposible.
  const cyclic: Record<string, unknown> = {}
  cyclic.self = cyclic
  const unserializable = draft()
  Reflect.set(unserializable.metadata, "loop", cyclic)
  assert.deepEqual(storeTariffDraft(memoryStorage(), unserializable), { ok: false, reason: "serialization" })
  // Lectura imposible.
  const unreadable: DraftStorage = { get length(): number { throw domError("SecurityError") }, key: () => null, getItem: () => null, setItem: () => undefined, removeItem: () => undefined }
  assert.equal(lookupTariffDraft(unreadable, "admin-1", "tarifa-a", 3, null).readFailed, true)
  assert.equal(lookupTariffDraft(null, "admin-1", "tarifa-a", 3, null).readFailed, true)
  assert.equal(removeTariffDraft(null, "x"), false)
})

test("documentos inválidos o alterados: se informan como dañados, nunca como recuperables, y no se borran solos", () => {
  const storage = memoryStorage()
  const key = draftStorageKey("admin-1", "tarifa-a", 3, "ctx-roto")
  storage.setItem(key, "{no es json")
  const tampered = draftStorageKey("admin-1", "tarifa-a", 3, "ctx-alterado")
  storage.setItem(tampered, JSON.stringify({ version: 2, ...draft({ contextId: "ctx-alterado" }), document: { ...testDocument(), rates: "x" } }))
  // Contenido válido pero bajo la clave de otra versión: no coincide con su clave.
  const mismatched = draftStorageKey("admin-1", "tarifa-a", 9, "ctx-1")
  storage.setItem(mismatched, JSON.stringify({ version: 2, ...draft() }))
  const lookup = lookupTariffDraft(storage, "admin-1", "tarifa-a", 3, null)
  assert.equal(lookup.recoverable.length, 0)
  assert.deepEqual(lookup.invalid.map((item) => item.key).sort(), [key, tampered, mismatched].sort())
  assert.equal(storage.values.size, 3)
  for (const item of lookup.invalid) removeTariffDraft(storage, item.key)
  assert.equal(storage.values.size, 0)
  // Sólo se eliminan claves propias del módulo.
  storage.setItem("otra-app", "x")
  assert.equal(removeTariffDraft(storage, "otra-app"), false)
  assert.equal(storage.values.get("otra-app"), "x")
})
