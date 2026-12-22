"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import type { MeasurementResponse, PackingConfigResponse } from "@/lib/packing/api-types"
import { defaultPackingConfig, parsePackingConfig, trimHistory } from "@/lib/packing/config"
import {
  diffConfigs, exportConfigText, lookupLocalConfigs, mergeConfigs, removeLocalConfig, storeLocalConfig, STORAGE_FAILURE_MESSAGES,
  type ConfigDifference, type ConfigStorage, type DamagedConfig, type LocalConfig,
} from "@/lib/packing/local-config"
import type { PackingConfig } from "@/lib/packing/types"
import { adminJson, errorMessage, RequestError, SIM_API } from "../correo-sim-client"

const CONFIG_API = `${SIM_API}/packing/config`
const MEASUREMENTS_API = `${SIM_API}/packing/measurements`

function browserStorage(): ConfigStorage | null {
  try { return window.localStorage } catch { return null }
}

export function downloadText(text: string, fileName: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json;charset=utf-8" }))
  const link = document.createElement("a")
  link.href = url
  link.download = fileName
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}
export const downloadConfig = (config: PackingConfig) => downloadText(exportConfigText(config), `beyonix-embalaje-${new Date().toISOString().slice(0, 10)}.json`)

export interface PendingCopy extends LocalConfig { differences: ConfigDifference[] }

interface Loaded { response: PackingConfigResponse; copies: LocalConfig[]; damaged: DamagedConfig[]; notice: string }

/** Une lo que respondió el servidor con las copias de este navegador, sin mezclarlas. */
function assemble(response: PackingConfigResponse): Loaded {
  const storage = browserStorage()
  const { found, damaged, readFailure } = lookupLocalConfigs(storage, response.owner)
  const own = found.find((entry) => entry.origin === "own")
  if (response.storage === "browser") {
    return { response: own ? { ...response, config: own.config } : response, copies: found.filter((entry) => entry !== own), damaged, notice: readFailure ? STORAGE_FAILURE_MESSAGES[readFailure] : "" }
  }
  // La base ya contiene todo lo de la copia propia: se comprobó recién, no hace falta conservarla.
  if (own && diffConfigs(own.config, response.config).length === 0) removeLocalConfig(storage, own)
  return { response, copies: found, damaged, notice: "" }
}

/** Cajas, reglas, correcciones, perfiles, mediciones y supuestos. En la base si existe la tabla; si no, en este navegador. */
export function usePackingConfig() {
  const [state, setState] = useState<Loaded | null>(null)
  const [loadError, setLoadError] = useState("")
  const [saving, setSaving] = useState(false)
  const busy = useRef(false)

  const load = useCallback(async (): Promise<Loaded | null> => {
    try {
      const next = assemble(await adminJson<PackingConfigResponse>(CONFIG_API))
      setState(next)
      setLoadError("")
      return next
    } catch (cause) {
      setLoadError(errorMessage(cause, "No se pudo cargar la configuración de embalaje."))
      return null
    }
  }, [])
  useEffect(() => { void load() }, [load])

  /** Devuelve el error para mostrarlo donde se editó; null si se guardó. */
  const save = async (change: (config: PackingConfig) => PackingConfig): Promise<string | null> => {
    if (!state) return "La configuración todavía no se cargó."
    if (busy.current) return "Hay otro cambio guardándose. Probá de nuevo."
    busy.current = true
    setSaving(true)
    const { response } = state
    try {
      const config = parsePackingConfig(change(response.config))
      if (response.storage === "browser") {
        const storage = browserStorage()
        const stored = lookupLocalConfigs(storage, response.owner).found.find((entry) => entry.origin === "own")
        if (stored && JSON.stringify(stored.config) !== JSON.stringify(response.config)) {
          setState(assemble(response))
          return "La configuración cambió en otra pestaña. Ya se cargó la versión actual: revisá y guardá de nuevo."
        }
        const result = storeLocalConfig(storage, response.owner, config)
        // Aunque el navegador no guarde, el cambio queda en pantalla para poder exportarlo.
        setState({ ...state, response: { ...response, config }, notice: result.ok ? "" : STORAGE_FAILURE_MESSAGES[result.reason] })
        return result.ok ? null : STORAGE_FAILURE_MESSAGES[result.reason]
      }
      const saved = await adminJson<PackingConfigResponse>(CONFIG_API, { method: "PUT", body: JSON.stringify({ config, rowVersion: response.rowVersion }) })
      setState((current) => current && { ...current, response: saved })
      return null
    } catch (cause) {
      if (cause instanceof RequestError && cause.status === 409) {
        await load()
        return "Otra persona cambió la configuración. Ya se cargó la versión actual: revisá y guardá de nuevo."
      }
      return errorMessage(cause, "No se pudo guardar.")
    } finally {
      busy.current = false
      setSaving(false)
    }
  }

  /** Registra un armado real. El servidor rehace el cálculo y firma; acá sólo viajan los valores medidos. */
  const record = async (measurement: { request: unknown; alternativeId: string; packageIndex: number; signature: string; weightG: number; outer: number[] | null; materials: string | null }): Promise<string | null> => {
    if (!state) return "La configuración todavía no se cargó."
    if (busy.current) return "Hay otro cambio guardándose. Probá de nuevo."
    busy.current = true
    setSaving(true)
    let result: MeasurementResponse
    try {
      result = await adminJson<MeasurementResponse>(MEASUREMENTS_API, { method: "POST", body: JSON.stringify({ ...measurement, confirmed: true, rowVersion: state.response.rowVersion }) })
      const { saved } = result
      if (saved) { setState((current) => current && { ...current, response: saved }); return null }
    } catch (cause) {
      if (cause instanceof RequestError && cause.status === 409) await load()
      return errorMessage(cause, "No se pudo registrar la medición.")
    } finally {
      busy.current = false
      setSaving(false)
    }
    return save((config) => ({ ...config, measurements: trimHistory([...config.measurements, result.measurement]) }))
  }

  /**
   * Suma a la configuración actual las diferencias elegidas y vuelve a leerla
   * para comprobar que quedaron. No borra la copia de origen.
   */
  const importConfig = async (source: PackingConfig, chosen: ReadonlySet<string>): Promise<string | null> => {
    const problem = await save((current) => mergeConfigs(current, source, chosen))
    if (problem) return problem
    const verified = await load()
    if (!verified) return "Se guardó, pero no se pudo comprobar. La copia del navegador se conserva."
    return diffConfigs(source, verified.response.config).some((difference) => chosen.has(difference.id)) ? "No todos los cambios quedaron guardados. La copia del navegador se conserva." : null
  }

  const removeCopy = (entry: Pick<LocalConfig, "key" | "raw">) => {
    if (!removeLocalConfig(browserStorage(), entry)) return false
    setState((current) => current && { ...current, copies: current.copies.filter((copy) => copy.key !== entry.key), damaged: current.damaged.filter((copy) => copy.key !== entry.key) })
    return true
  }

  const copies = useMemo<PendingCopy[]>(() => state
    ? state.copies.map((copy) => ({ ...copy, differences: diffConfigs(copy.config, state.response.config) })).filter((copy) => copy.differences.length > 0)
    : [], [state])

  return {
    config: state?.response.config ?? (loadError ? FALLBACK : null), storage: state?.response.storage ?? null, owner: state?.response.owner ?? null,
    notice: state?.notice ?? "", copies, damaged: state?.damaged ?? [], loadError, saving, save, record, reload: load, importConfig, removeCopy,
  }
}
const FALLBACK = defaultPackingConfig()
export type PackingConfigStore = ReturnType<typeof usePackingConfig>
