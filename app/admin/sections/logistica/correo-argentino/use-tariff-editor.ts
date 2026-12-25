"use client"

import { useCallback, useEffect, useMemo, useState } from "react"

import { supabase } from "@/lib/supabase/client"
import type { TariffDetailResponse } from "@/lib/correo-argentino/simulator/api-types"
import {
  draftExportText,
  draftStorageKey,
  editContextId,
  lookupTariffDraft,
  removeTariffDraft,
  storeTariffDraft,
  type InvalidDraftEntry,
  type LocatedDraft,
  type StoreFailure,
} from "@/lib/correo-argentino/simulator/draft-recovery"
import type { TariffDocument, TariffMetadata, TariffVersionRow } from "@/lib/correo-argentino/simulator/types"
import { analyzeTariffDocument, type TariffIssue } from "@/lib/correo-argentino/simulator/validation"
import { adminJson, errorMessage, RequestError, SIM_API } from "./correo-sim-client"
import { sendConfirmingExclusions } from "./exclusion-confirm"

export interface TariffEditor {
  tariff: TariffVersionRow | null
  metadata: TariffMetadata | null
  document: TariffDocument | null
  issues: TariffIssue[]
  readOnly: boolean
  dirty: boolean
  loading: boolean
  saving: boolean
  error: string
  conflict: boolean
  setMetadata: (patch: Partial<TariffMetadata>) => void
  updateDocument: (updater: (current: TariffDocument) => TariffDocument) => void
  save: () => Promise<boolean>
  discard: () => void
  reload: () => void
  replace: (detail: TariffDetailResponse) => void
  /** Copias de recuperación de esta pestaña para el borrador cargado (p. ej. tras salir con Atrás). */
  recovery: DraftRecovery
  /** La copia de recuperación del trabajo actual NO se pudo guardar (motivo); null si está protegida o no hay cambios. */
  backupFailure: StoreFailure | null
  retryBackup: () => void
  /** Aplica una copia de la misma versión (sólo sin cambios en curso). */
  recoverDraft: (key: string) => void
  /** Elimina explícitamente una copia (recuperable, en conflicto o dañada). */
  discardStoredDraft: (key: string) => void
}

export interface DraftRecovery {
  /** Misma versión que la cargada: se pueden recuperar. */
  recoverable: Array<{ key: string; savedAt: string }>
  /** Basadas en otra versión (la tarifa cambió después): no se aplican; se pueden ver, copiar o descartar. */
  conflicts: Array<{ key: string; savedAt: string; baseRowVersion: number; exportText: string }>
  /** Copias que no superan la validación: nunca se aplican. */
  invalid: InvalidDraftEntry[]
  /** No se pudo leer o eliminar una copia. */
  error: string
}

/** sessionStorage puede no estar disponible (modo privado estricto, políticas del navegador). */
function draftStorage(): Storage | null {
  // sessionStorage puede lanzar con acceso denegado.
  try {
    return typeof window === "undefined" ? null : window.sessionStorage
  } catch {
    return null
  }
}

const metadataOf = (tariff: TariffVersionRow): TariffMetadata => ({
  name: tariff.name,
  validFrom: tariff.validFrom,
  validUntil: tariff.validUntil,
  source: tariff.source,
  verifiedOn: tariff.verifiedOn,
  notes: tariff.notes,
})

/**
 * Borrador en edición. Los cambios quedan locales hasta "Guardar borrador";
 * el guardado envía la versión leída y la base rechaza (409) si otra persona
 * lo modificó. Las versiones publicadas o archivadas se muestran de sólo lectura.
 */
export function useTariffEditor(tariffId: string | null, today: string, onSaved: () => void): TariffEditor {
  const [tariff, setTariff] = useState<TariffVersionRow | null>(null)
  const [metadata, setMetadataState] = useState<TariffMetadata | null>(null)
  const [document, setDocument] = useState<TariffDocument | null>(null)
  const [dirty, setDirty] = useState(false)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")
  const [conflict, setConflict] = useState(false)
  const [version, setVersion] = useState(0)
  // undefined: sesión todavía sin leer; null: sin usuario (no se puede proteger con copia local).
  const [userId, setUserId] = useState<string | null | undefined>(undefined)
  // Una apertura del editor = un contexto: sus copias no pisan las de otras aperturas.
  const [contextId] = useState<string | null>(() => { try { return editContextId() } catch { return null } })
  const [recoverable, setRecoverable] = useState<LocatedDraft[]>([])
  const [conflicts, setConflicts] = useState<LocatedDraft[]>([])
  const [invalid, setInvalid] = useState<InvalidDraftEntry[]>([])
  const [recoveryError, setRecoveryError] = useState("")
  const [backupFailure, setBackupFailure] = useState<StoreFailure | null>(null)
  const [backupAttempt, setBackupAttempt] = useState(0)
  // Copia recuperada que se absorbió en el trabajo actual: se elimina recién cuando el trabajo actual quedó protegido.
  const [absorbedKey, setAbsorbedKey] = useState<string | null>(null)

  // Usuario de la sesión: las copias quedan atadas a él (otro usuario en la misma pestaña no las ve).
  useEffect(() => {
    let active = true
    void supabase.auth.getSession().then(({ data }) => {
      if (active) setUserId(data.session?.user?.id ?? null)
    }).catch(() => { if (active) setUserId(null) })
    return () => { active = false }
  }, [])

  const replace = useCallback((detail: TariffDetailResponse) => {
    setTariff(detail.tariff)
    setMetadataState(metadataOf(detail.tariff))
    setDocument(detail.tariff.document)
    setDirty(false)
    setConflict(false)
    setError("")
  }, [])

  useEffect(() => {
    if (!tariffId) {
      setTariff(null)
      setMetadataState(null)
      setDocument(null)
      setDirty(false)
      return
    }
    const controller = new AbortController()
    setLoading(true)
    adminJson<TariffDetailResponse>(`${SIM_API}/tariffs/${tariffId}`, { signal: controller.signal })
      .then(replace)
      .catch((cause) => {
        if (!controller.signal.aborted) setError(errorMessage(cause, "No se pudo cargar la tarifa."))
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [tariffId, version, replace])

  const issues = useMemo(
    () => (document && metadata ? analyzeTariffDocument(document, metadata, today) : []),
    [document, metadata, today],
  )
  const readOnly = !tariff || tariff.status !== "draft"

  // Copia de recuperación del trabajo sin guardar (H-02/F-02): si el navegador no deja cancelar
  // Atrás/Adelante, se recupera al volver. Se verifica el resultado: si falla, se avisa (no se promete protección).
  useEffect(() => {
    if (userId === undefined || !tariff || !metadata || !document || readOnly || !dirty) return
    if (!userId || !contextId) { setBackupFailure("unavailable"); return }
    const storage = draftStorage()
    const result = storeTariffDraft(storage, { userId, draftId: tariff.id, baseRowVersion: tariff.rowVersion, contextId, savedAt: new Date().toISOString(), metadata, document })
    if (!result.ok) { setBackupFailure(result.reason); return }
    setBackupFailure(null)
    if (absorbedKey && absorbedKey !== result.key && removeTariffDraft(storage, absorbedKey)) setAbsorbedKey(null)
  }, [userId, contextId, tariff, metadata, document, readOnly, dirty, absorbedKey, backupAttempt])

  // Al cargar una versión: copias de esta pestaña para este borrador (misma versión, conflictos, dañadas).
  const loadedId = tariff?.id ?? null
  const loadedRowVersion = tariff?.rowVersion ?? null
  const loadedSnapshot = useMemo(() => (tariff ? JSON.stringify([metadataOf(tariff), tariff.document]) : ""), [tariff])
  useEffect(() => {
    setRecoverable([])
    setConflicts([])
    setInvalid([])
    setRecoveryError("")
    if (!userId || !loadedId || loadedRowVersion == null) return
    const storage = draftStorage()
    const lookup = lookupTariffDraft(storage, userId, loadedId, loadedRowVersion, contextId)
    if (lookup.readFailed) { setRecoveryError("No se pudieron leer las copias de recuperación de esta pestaña."); return }
    // Una copia idéntica a la versión guardada no tiene nada que recuperar.
    const pending = lookup.recoverable.filter((draft) => {
      if (JSON.stringify([draft.metadata, draft.document]) !== loadedSnapshot) return true
      return !removeTariffDraft(storage, draft.key)
    })
    setRecoverable(pending)
    setConflicts(lookup.conflicts)
    setInvalid(lookup.invalid)
  }, [userId, contextId, loadedId, loadedRowVersion, loadedSnapshot])

  const setMetadata = useCallback((patch: Partial<TariffMetadata>) => {
    setMetadataState((current) => (current ? { ...current, ...patch } : current))
    setDirty(true)
  }, [])

  const updateDocument = useCallback((updater: (current: TariffDocument) => TariffDocument) => {
    setDocument((current) => (current ? updater(current) : current))
    setDirty(true)
  }, [])

  const save = useCallback(async () => {
    if (!tariff || !metadata || !document || readOnly || saving) return false
    setSaving(true)
    setError("")
    try {
      const detail = await sendConfirmingExclusions<TariffDetailResponse>(`${SIM_API}/tariffs/${tariff.id}`, "PATCH", { expectedRowVersion: tariff.rowVersion, metadata, document })
      // Guardado en el servidor: la copia de este trabajo (y la absorbida) ya no hace falta. Las demás se conservan.
      const storage = draftStorage()
      if (userId && contextId) removeTariffDraft(storage, draftStorageKey(userId, tariff.id, tariff.rowVersion, contextId))
      if (absorbedKey) removeTariffDraft(storage, absorbedKey)
      setAbsorbedKey(null)
      setBackupFailure(null)
      replace(detail)
      onSaved()
      return true
    } catch (cause) {
      if (cause instanceof RequestError && cause.status === 409) setConflict(true)
      setError(errorMessage(cause, "No se pudo guardar el borrador."))
      return false
    } finally {
      setSaving(false)
    }
  }, [tariff, metadata, document, readOnly, saving, replace, onSaved, userId, contextId, absorbedKey])

  const discard = useCallback(() => {
    if (!tariff) return
    // Descartar el trabajo actual: su copia (y la absorbida, que forma parte de él). Las demás se conservan.
    const storage = draftStorage()
    if (userId && contextId) removeTariffDraft(storage, draftStorageKey(userId, tariff.id, tariff.rowVersion, contextId))
    if (absorbedKey) removeTariffDraft(storage, absorbedKey)
    setAbsorbedKey(null)
    setBackupFailure(null)
    setMetadataState(metadataOf(tariff))
    setDocument(tariff.document)
    setDirty(false)
    setError("")
  }, [tariff, userId, contextId, absorbedKey])

  const reload = useCallback(() => setVersion((current) => current + 1), [])

  const recoverDraft = useCallback((key: string) => {
    const draft = recoverable.find((item) => item.key === key)
    // Nunca se pisa trabajo en curso ni se aplica sobre otra versión.
    if (!draft || !tariff || dirty || readOnly || draft.draftId !== tariff.id || draft.baseRowVersion !== tariff.rowVersion) return
    setMetadataState(draft.metadata)
    setDocument(draft.document)
    setDirty(true)
    setAbsorbedKey(key)
    setRecoverable((current) => current.filter((item) => item.key !== key))
  }, [recoverable, tariff, dirty, readOnly])

  const discardStoredDraft = useCallback((key: string) => {
    if (!removeTariffDraft(draftStorage(), key)) {
      setRecoveryError("No se pudo eliminar la copia de recuperación: el navegador no lo permitió.")
      return
    }
    setRecoveryError("")
    setRecoverable((current) => current.filter((item) => item.key !== key))
    setConflicts((current) => current.filter((item) => item.key !== key))
    setInvalid((current) => current.filter((item) => item.key !== key))
  }, [])

  const retryBackup = useCallback(() => setBackupAttempt((current) => current + 1), [])

  const recovery = useMemo<DraftRecovery>(() => ({
    recoverable: recoverable.map((draft) => ({ key: draft.key, savedAt: draft.savedAt })),
    conflicts: conflicts.map((draft) => ({ key: draft.key, savedAt: draft.savedAt, baseRowVersion: draft.baseRowVersion, exportText: draftExportText(draft) })),
    invalid,
    error: recoveryError,
  }), [recoverable, conflicts, invalid, recoveryError])

  return {
    tariff, metadata, document, issues, readOnly, dirty, loading, saving, error, conflict, setMetadata, updateDocument, save, discard, reload, replace,
    recovery, backupFailure: dirty && !readOnly ? backupFailure : null, retryBackup, recoverDraft, discardStoredDraft,
  }
}
