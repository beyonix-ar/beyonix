import "server-only"

import type { ActivateCoverageResponse, CoverageHistoryEntry, CoverageHistoryResponse, CoveragePreview, ExtendCoverageResponse, VersionRef } from "./api-types"
import { createDraft, detailOf, failure, MAX_ATTEMPTS, metadataOf, NATIONAL_IN_PROGRESS, newestFirst, prepareAndActivate, shortView, STALE, updateDraft, type Outcome } from "./evidence-server"
import { describeRuleTarget } from "./exclusions"
import { extendNationally, nationalNotes } from "./national-coverage"
import { argentinaToday, databaseErrorResponse, loadSettings, loadTariff, loadTariffs, type SupabaseAdmin } from "./server"
import type { GeoRule, SimZone, TariffDocument, TariffMetadata, TariffVersionRow } from "./types"
import { analyzeTariffDocument } from "./validation"

/**
 * Ampliación nacional: siempre una versión nueva, derivada de una existente que
 * no se toca. Reutiliza las RPC versionadas y auditadas del tarifario.
 */

const refOf = ({ id, name, versionNumber, status }: TariffVersionRow): VersionRef => ({ id, name, versionNumber, status })

/** Ya creada desde esa misma tarifa. */
const derivedFrom = (tariffs: readonly TariffVersionRow[], source: TariffVersionRow) =>
  newestFirst(tariffs.filter((tariff) => tariff.familyId === source.familyId && tariff.basedOnVersionId === source.id && tariff.status !== "archived" && (tariff.document.coverage || tariff.notes === NATIONAL_IN_PROGRESS)))[0] ?? null

const sameContent = (left: TariffDocument, right: TariffDocument) => {
  // Las cotizaciones se agregan después sin cambiar la tarifa: no cuentan como edición.
  const content = (document: TariffDocument) => JSON.stringify(Object.entries(document).filter(([key]) => key !== "evidence").sort(([a], [b]) => a.localeCompare(b)))
  return content(left) === content(right)
}

/** Tarifa a ampliar: la elegida o, sin elegir, la vigente. */
export async function previewCoverage(admin: SupabaseAdmin, sourceId: string | null): Promise<Outcome<CoveragePreview>> {
  const [tariffs, settings] = await Promise.all([loadTariffs(admin), loadSettings(admin)])
  const active = tariffs.find((tariff) => tariff.id === settings.activeTariffVersionId) ?? null
  const source = sourceId ? tariffs.find((tariff) => tariff.id === sourceId) : active ?? tariffs.find((tariff) => tariff.status !== "archived")
  if (!source) return failure(404, sourceId ? "No se encontró la tarifa." : "Todavía no hay un tarifario para ampliar. Generá uno desde Resumen.")

  const own = source.document.coverage !== undefined
  const extension = own ? null : extendNationally(source.document)
  const existing = own ? null : derivedFrom(tariffs, source)
  const extended = extension?.ok ? extension.document : source.document
  const finished = existing?.document.coverage ? existing : null
  const document = finished?.document ?? extended
  const shown = finished ?? (own ? source : null)
  return { ok: true, body: {
    source: { ...refOf(source), rowVersion: source.rowVersion },
    blocked: own ? "Esta versión ya tiene cobertura nacional." : extension?.ok === false ? extension.message : null,
    document, issues: analyzeTariffDocument(document, source, argentinaToday()),
    added: extension?.ok ? extension.added : [], kept: extension?.ok ? extension.kept : [],
    existing: finished && { ...refOf(finished), rowVersion: finished.rowVersion, edited: !sameContent(finished.document, extended) },
    simulationEnabled: settings.mode === "simulation", active: active && shortView(active),
    alreadyActive: settings.mode === "simulation" && shown !== null && shown.id === active?.id,
    settingsRowVersion: settings.rowVersion,
  } }
}

/**
 * Crea el borrador con cobertura nacional. Repetirlo, o que dos personas lo
 * pidan a la vez, devuelve el mismo: nunca pisa lo que se editó después.
 */
export async function extendCoverage(admin: SupabaseAdmin, actorId: string, sourceId: string, expectedRowVersion: number): Promise<Outcome<ExtendCoverageResponse>> {
  let conflict: { message?: string } = { message: "CORREO_SIM_VERSION_CONFLICT" }
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const tariffs = await loadTariffs(admin)
    const source = tariffs.find((tariff) => tariff.id === sourceId)
    if (!source) return failure(404, "No se encontró la tarifa.")
    if (source.document.coverage) return failure(409, "Esta versión ya tiene cobertura nacional.")
    const previous = derivedFrom(tariffs, source)
    if (previous?.document.coverage) return { ok: true, body: { ...detailOf(previous), created: false } }
    if (source.rowVersion !== expectedRowVersion) return failure(409, "La tarifa cambió desde que abriste la vista previa. Revisala de nuevo.")
    const extension = extendNationally(source.document)
    if (!extension.ok) return failure(422, extension.message)

    const metadata: TariffMetadata = { ...metadataOf(source), notes: nationalNotes(source.notes) }
    const draft = previous
      ? { ok: true as const, tariff: previous }
      : await createDraft(admin, actorId, source, { ...metadata, notes: NATIONAL_IN_PROGRESS }, null, `nacional-${source.id}-r${source.rowVersion}`)
    if (draft.ok && draft.tariff.document.coverage) return { ok: true, body: { ...detailOf(draft.tariff), created: false } }
    const result = draft.ok ? await updateDraft(admin, actorId, draft.tariff, metadata, extension.document) : draft
    if (result.ok) return { ok: true, body: { ...detailOf(result.tariff), created: true } }
    if (!STALE.test(result.error.message ?? "")) return { ok: false, response: databaseErrorResponse(result.error, "coverage_extend") }
    // Otra solicitud igual va adelante: se relee y se usa la suya.
    conflict = result.error
  }
  return { ok: false, response: databaseErrorResponse(conflict, "coverage_extend") }
}

export interface CoverageActivation {
  sourceId: string
  expectedRowVersion: number
  expectedSettingsRowVersion: number
  /** Versión del borrador ya creado que se mostró en la vista previa; null si todavía no existía. */
  seenDraftRowVersion: number | null
  /** Exclusiones de la tarifa vigente que la nueva no tiene y se confirmó levantar. */
  confirmedExclusions?: readonly string[]
}

/** Crea (o reutiliza) la versión nacional y la deja vigente sólo en el simulador, en una transacción de la base. */
export function activateCoverage(admin: SupabaseAdmin, actorId: string, { sourceId, expectedRowVersion, expectedSettingsRowVersion, seenDraftRowVersion, confirmedExclusions = [] }: CoverageActivation): Promise<Outcome<ActivateCoverageResponse>> {
  return prepareAndActivate(admin, actorId, expectedSettingsRowVersion, async () => {
    const result = await extendCoverage(admin, actorId, sourceId, expectedRowVersion)
    if (!result.ok || result.body.created || result.body.tariff.status !== "draft" || result.body.tariff.rowVersion === seenDraftRowVersion) return result
    // No es el borrador que se mostró: sólo se activa si es el mismo contenido (otra persona pidió lo mismo).
    const source = await loadTariff(admin, sourceId)
    const extension = source && extendNationally(source.document)
    return extension?.ok && sameContent(result.body.tariff.document, extension.document) ? result
      : failure(422, "Alguien modificó ese borrador después de que abriste la vista previa. Revisalo de nuevo antes de activarlo.")
  }, confirmedExclusions)
}

// ---------------------------------------------------------------------------
// Historial
// ---------------------------------------------------------------------------

const HISTORY_ROWS = 40
const HISTORY_CHANGES = 6

type Snapshot = { rules: GeoRule[] | null; zones: SimZone[] | null; status: string | null; notes: string | null }
interface AuditRow { id: number; record_id: string; created_at: string; actor_email: string | null; action: string; before: Snapshot | null; after: Snapshot | null }


function describeChanges(before: Snapshot, after: Snapshot): string[] {
  const zoneNames = new Map([...(before.zones ?? []), ...(after.zones ?? [])].map((zone) => [zone.code, zone.name]))
  const outcome = (rule: GeoRule | undefined) => !rule ? "sin regla" : rule.effect === "exclude" ? "excluida" : zoneNames.get(rule.zoneCode ?? "") ?? rule.zoneCode ?? "sin zona"
  const targets = (rules: readonly GeoRule[] | null) => new Map((rules ?? []).map((rule) => [`${rule.originCode ?? ""}|${describeRuleTarget(rule)}`, rule]))
  const [previous, next] = [targets(before.rules), targets(after.rules)]
  return [...new Set([...previous.keys(), ...next.keys()])].flatMap((key) => {
    const [from, to] = [outcome(previous.get(key)), outcome(next.get(key))]
    return from === to ? [] : [`${key.slice(key.indexOf("|") + 1)}: ${from} → ${to}`]
  })
}

/** Cambios de zonas de todas las versiones de la tarifa. Lee la auditoría existente; no guarda nada propio. */
export async function coverageHistory(admin: SupabaseAdmin, tariffId: string): Promise<Outcome<CoverageHistoryResponse>> {
  const tariff = await loadTariff(admin, tariffId)
  if (!tariff) return failure(404, "No se encontró la tarifa.")
  const versionOf = new Map((await loadTariffs(admin)).filter((item) => item.familyId === tariff.familyId).map((item) => [item.id, item.versionNumber]))
  const part = (side: "before" | "after") => {
    const data = `${side}_data`
    return [`${side}_rules:${data}->document->geoRules`, `${side}_zones:${data}->document->zones`, `${side}_status:${data}->>status`, `${side}_notes:${data}->>notes`].join(", ")
  }
  const { data, error } = await admin.from("audit_logs").select(`id, record_id, created_at, actor_email, action, ${part("before")}, ${part("after")}`)
    .eq("table_name", "correo_sim_tariff_versions").in("record_id", [...versionOf.keys()]).order("id", { ascending: false }).limit(HISTORY_ROWS)
  if (error) return { ok: false, response: databaseErrorResponse(error, "coverage_history") }
  const rows = (data as unknown as Array<Record<string, unknown>>).map((row): AuditRow => {
    const side = (name: string): Snapshot => ({
      rules: row[`${name}_rules`] as GeoRule[] | null, zones: row[`${name}_zones`] as SimZone[] | null,
      status: row[`${name}_status`] as string | null, notes: row[`${name}_notes`] as string | null,
    })
    return { id: Number(row.id), record_id: String(row.record_id), created_at: String(row.created_at), actor_email: row.actor_email as string | null, action: String(row.action), before: row.action === "INSERT" ? null : side("before"), after: side("after") }
  })
  const entries = rows.flatMap((row): CoverageHistoryEntry[] => {
    if (!row.after) return []
    const base = { id: String(row.id), versionNumber: versionOf.get(row.record_id) ?? 0, at: row.created_at, by: row.actor_email }
    if (!row.before) return [{ ...base, action: "created", changes: [], more: 0 }]
    if (row.before.status !== row.after.status) return [{ ...base, action: row.after.status === "archived" ? "archived" : "published", changes: [], more: 0 }]
    const changes = describeChanges(row.before, row.after)
    return changes.length === 0 ? [] : [{ ...base, action: "edited", changes: changes.slice(0, HISTORY_CHANGES), more: Math.max(0, changes.length - HISTORY_CHANGES) }]
  })
  return { ok: true, body: { entries } }
}
