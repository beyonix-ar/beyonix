/**
 * Recuperación de borradores de tarifa en la misma pestaña (H-02 / F-02).
 *
 * La Navigation API permite cancelar Atrás/Adelante antes de que ocurra, pero
 * no existe en todos los navegadores y Chromium sólo deja cancelar un
 * recorrido por cada interacción del usuario. Cuando el navegador no deja
 * cancelar, la navegación ocurre: para no perder los cambios, cada borrador
 * sin guardar se copia en sessionStorage y, al volver, se ofrece recuperarlo.
 *
 * Reglas:
 *   - sessionStorage: sólo esta pestaña y este origen; se borra al cerrarla.
 *   - Una entrada INDEPENDIENTE por administrador + borrador + versión base
 *     (rowVersion) + contexto de edición (cada apertura del editor). Guardar,
 *     recuperar o descartar una entrada nunca toca otras: varios trabajos
 *     pendientes coexisten, y editar antes de recuperar no pisa la copia previa.
 *   - Cada administrador sólo lee sus propias entradas (prefijo con su id).
 *   - Un borrador cuya versión base cambió (alguien guardó después) es un
 *     CONFLICTO: no se aplica ni se borra solo; se puede ver, copiar o
 *     descartar explícitamente.
 *   - Al leer se revalida con los mismos parsers estrictos que la API. Un
 *     contenido dañado nunca se aplica: se informa y se descarta a pedido.
 *   - El guardado informa si falló (sin almacenamiento, acceso denegado,
 *     cuota, serialización): quien llama debe avisar que NO hay copia.
 *   - Sólo datos del tarifario (metadatos y documento), nunca tokens.
 */

import type { TariffDocument, TariffMetadata } from "./types.ts"
import { parseTariffDocument, parseTariffMetadata } from "./validation.ts"
import { secureShortId } from "./ids.ts"

const PREFIX = "beyonix.correoSim.tariffDraft.v2"

export interface StoredTariffDraft {
  version: 2
  userId: string
  /** Id persistente del borrador, o uno local (`localDraftId`) si todavía no lo tiene. */
  draftId: string
  baseRowVersion: number
  /** Apertura del editor que la escribió (`editContextId`). */
  contextId: string
  savedAt: string
  metadata: TariffMetadata
  document: TariffDocument
}

export type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">

export type StoreFailure = "unavailable" | "denied" | "quota" | "serialization" | "write"
export type StoreResult = { ok: true; key: string } | { ok: false; reason: StoreFailure }

export interface InvalidDraftEntry { key: string; baseRowVersion: number | null }
export type LocatedDraft = StoredTariffDraft & { key: string }

export interface DraftLookup {
  /** Borradores de esta misma versión escritos por otra apertura del editor: se pueden recuperar (más reciente primero). */
  recoverable: LocatedDraft[]
  /** Borradores de este mismo borrador sobre otras versiones: conflicto, no se aplican. */
  conflicts: LocatedDraft[]
  /** Entradas propias que no superan la validación: nunca se aplican. */
  invalid: InvalidDraftEntry[]
  /** No se pudo leer el almacenamiento (denegado o no disponible). */
  readFailed: boolean
}

const part = (value: string) => encodeURIComponent(value)
const draftPrefix = (userId: string, draftId: string) => `${PREFIX}:${part(userId)}:${part(draftId)}:`

export function draftStorageKey(userId: string, draftId: string, baseRowVersion: number, contextId: string) {
  return `${draftPrefix(userId, draftId)}${baseRowVersion}:${part(contextId)}`
}

/** Contexto de una apertura del editor. Lanza SecureRandomUnavailableError sin fuente aleatoria segura. */
export function editContextId() {
  return secureShortId("ctx")
}

/** Id local para un borrador nuevo que aún no tiene id persistente: dos borradores nuevos nunca colisionan. */
export function localDraftId() {
  return secureShortId("local")
}

function parseStored(raw: string): StoredTariffDraft | null {
  try {
    const value: unknown = JSON.parse(raw)
    if (typeof value !== "object" || value === null) return null
    const userId: unknown = Reflect.get(value, "userId")
    const draftId: unknown = Reflect.get(value, "draftId")
    const baseRowVersion: unknown = Reflect.get(value, "baseRowVersion")
    const savedAt: unknown = Reflect.get(value, "savedAt")
    const contextId: unknown = Reflect.get(value, "contextId")
    if (Reflect.get(value, "version") !== 2 || typeof userId !== "string" || typeof draftId !== "string" || typeof contextId !== "string" ||
      typeof baseRowVersion !== "number" || !Number.isSafeInteger(baseRowVersion) || typeof savedAt !== "string") return null
    return {
      version: 2,
      userId,
      draftId,
      baseRowVersion,
      contextId,
      savedAt,
      metadata: parseTariffMetadata(Reflect.get(value, "metadata")),
      document: parseTariffDocument(Reflect.get(value, "document")),
    }
  } catch {
    return null
  }
}

function failureOf(error: unknown): StoreFailure {
  const name = error instanceof Error ? error.name : typeof error === "object" && error !== null ? String(Reflect.get(error, "name")) : ""
  if (name === "QuotaExceededError" || name === "NS_ERROR_DOM_QUOTA_REACHED") return "quota"
  if (name === "SecurityError" || name === "NotAllowedError") return "denied"
  return "write"
}

/** Guarda (o reemplaza) la entrada de ESTE borrador y versión. Informa siempre el resultado efectivo. */
export function storeTariffDraft(storage: DraftStorage | null, draft: Omit<StoredTariffDraft, "version">): StoreResult {
  if (!storage) return { ok: false, reason: "unavailable" }
  let serialized: string
  try {
    serialized = JSON.stringify({ version: 2, ...draft })
  } catch {
    return { ok: false, reason: "serialization" }
  }
  const key = draftStorageKey(draft.userId, draft.draftId, draft.baseRowVersion, draft.contextId)
  try {
    storage.setItem(key, serialized)
    // Escritura efectiva: se relee lo guardado.
    if (storage.getItem(key) !== serialized) return { ok: false, reason: "write" }
    return { ok: true, key }
  } catch (error) {
    return { ok: false, reason: failureOf(error) }
  }
}

/**
 * Entradas del administrador para un borrador (todas sus versiones), salvo
 * las de la apertura actual (`ownContextId`: son el trabajo en memoria). No borra nada.
 */
export function lookupTariffDraft(storage: DraftStorage | null, userId: string, draftId: string, rowVersion: number, ownContextId: string | null): DraftLookup {
  if (!storage) return { recoverable: [], conflicts: [], invalid: [], readFailed: true }
  const prefix = draftPrefix(userId, draftId)
  try {
    const keys: string[] = []
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index)
      if (key?.startsWith(prefix)) keys.push(key)
    }
    const result: DraftLookup = { recoverable: [], conflicts: [], invalid: [], readFailed: false }
    for (const key of keys) {
      const match = /^(\d+):(.+)$/.exec(key.slice(prefix.length))
      const keyVersion = match ? Number(match[1]) : null
      const raw = storage.getItem(key)
      const draft = raw === null ? null : parseStored(raw)
      // Válido sólo si el contenido coincide con su propia clave (usuario, borrador, versión y contexto).
      if (!draft || !match || draft.userId !== userId || draft.draftId !== draftId || draft.baseRowVersion !== keyVersion || part(draft.contextId) !== match[2]) {
        result.invalid.push({ key, baseRowVersion: keyVersion })
      } else if (draft.contextId === ownContextId) {
        continue
      } else if (draft.baseRowVersion === rowVersion) {
        result.recoverable.push({ ...draft, key })
      } else {
        result.conflicts.push({ ...draft, key })
      }
    }
    const newest = (a: LocatedDraft, b: LocatedDraft) => b.savedAt.localeCompare(a.savedAt) || a.key.localeCompare(b.key)
    result.recoverable.sort(newest)
    result.conflicts.sort(newest)
    return result
  } catch {
    return { recoverable: [], conflicts: [], invalid: [], readFailed: true }
  }
}

/** Elimina exactamente una entrada de recuperación. Devuelve false si no se pudo. */
export function removeTariffDraft(storage: DraftStorage | null, key: string): boolean {
  if (!storage || !key.startsWith(`${PREFIX}:`)) return false
  try {
    storage.removeItem(key)
    return true
  } catch {
    return false
  }
}

/** Texto para copiar o descargar el contenido de un borrador (rescate manual de un conflicto). */
export function draftExportText(draft: StoredTariffDraft) {
  return JSON.stringify({ draftId: draft.draftId, baseRowVersion: draft.baseRowVersion, savedAt: draft.savedAt, metadata: draft.metadata, document: draft.document }, null, 2)
}
