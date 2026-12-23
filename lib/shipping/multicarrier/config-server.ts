import "server-only"

import { createAdminClient } from "../../supabase/admin.ts"
import { DEFAULT_ANNOUNCEMENT_BAR, parseAnnouncementBar, type AnnouncementBarConfig } from "../../announcements/announcement-bar.ts"
import { DEFAULT_LOCAL_SCHEDULE, parseLocalSchedule, type LocalDeliverySchedule } from "../local-delivery-schedule.ts"
import { DEFAULT_CARRIER_RULES, parseCarrierRules, type CarrierRules } from "./modalities.ts"

/** Documentos de Transportistas (tabla storefront_logistics_config, sólo service_role). */
export interface LogisticsDocuments {
  carriers: CarrierRules
  local_schedule: LocalDeliverySchedule
  announcements: AnnouncementBarConfig
}
export type LogisticsSection = keyof LogisticsDocuments

const PARSERS: { [K in LogisticsSection]: (value: unknown) => LogisticsDocuments[K] } = {
  carriers: parseCarrierRules,
  local_schedule: parseLocalSchedule,
  announcements: parseAnnouncementBar,
}
const DEFAULTS: LogisticsDocuments = { carriers: DEFAULT_CARRIER_RULES, local_schedule: DEFAULT_LOCAL_SCHEDULE, announcements: DEFAULT_ANNOUNCEMENT_BAR }

export const isLogisticsSection = (value: unknown): value is LogisticsSection => typeof value === "string" && Object.hasOwn(PARSERS, value)
export const parseLogisticsDocument = <K extends LogisticsSection>(section: K, value: unknown): LogisticsDocuments[K] => PARSERS[section](value)

export class LogisticsConfigUnavailableError extends Error {
  readonly reason: "read" | "invalid" | "missing_table" | "conflict" | "forbidden" | "write"
  constructor(reason: LogisticsConfigUnavailableError["reason"]) {
    super(`STOREFRONT_LOGISTICS_${reason.toUpperCase()}`)
    this.reason = reason
    this.name = "LogisticsConfigUnavailableError"
  }
}

type Admin = ReturnType<typeof createAdminClient>
const isMissing = (code: string | undefined) => code === "42P01" || code === "PGRST205" || code === "PGRST202" || code === "42883"

/** `rowVersion` null = la migración todavía no se aplicó: valores iniciales, sin poder guardar. */
export interface StoredLogisticsDocument<K extends LogisticsSection> { document: LogisticsDocuments[K]; rowVersion: number | null }

/**
 * Lectura estricta: una falla o un documento inválido lanza y cada consumidor
 * decide su lado seguro (no vender, no prometer, no anunciar).
 */
export async function loadLogisticsDocument<K extends LogisticsSection>(section: K, admin: Admin = createAdminClient()): Promise<StoredLogisticsDocument<K>> {
  const { data, error } = await admin.from("storefront_logistics_config").select("document, row_version").eq("section", section).maybeSingle()
  if (error) {
    if (isMissing(error.code)) return { document: DEFAULTS[section], rowVersion: null }
    throw new LogisticsConfigUnavailableError("read")
  }
  if (!data) throw new LogisticsConfigUnavailableError("read")
  const stored: unknown = data.document
  // {} = sin personalizar.
  if (stored && typeof stored === "object" && Object.keys(stored).length === 0) return { document: DEFAULTS[section], rowVersion: data.row_version }
  try {
    return { document: PARSERS[section](stored), rowVersion: data.row_version }
  } catch {
    throw new LogisticsConfigUnavailableError("invalid")
  }
}

export async function saveLogisticsDocument<K extends LogisticsSection>(admin: Admin, actorId: string, section: K, rowVersion: number, document: LogisticsDocuments[K]): Promise<number> {
  const { data, error } = await admin.rpc("storefront_logistics_save", { p_actor_id: actorId, p_section: section, p_expected_row_version: rowVersion, p_document: document })
  if (error) {
    if (isMissing(error.code)) throw new LogisticsConfigUnavailableError("missing_table")
    if (error.message.includes("VERSION_CONFLICT")) throw new LogisticsConfigUnavailableError("conflict")
    if (error.code === "42501") throw new LogisticsConfigUnavailableError("forbidden")
    throw new LogisticsConfigUnavailableError("write")
  }
  return data as number
}
