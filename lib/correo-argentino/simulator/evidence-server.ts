import "server-only"

import type { ActivateAutoTariffResponse, ActivationResult, AutoTariffResponse, AutoTariffPreview, EvidenceResponse, TariffDetailResponse } from "./api-types"
import { BASELINE_ID, buildBaselineTariff, missingValidations, sameTariffContent, withoutOutdatedNote } from "./baseline"
import { applySuggestions, compareCase, evidenceCases, findRepeatedCase, quotePackage, reproduceCases, sameObservation, validationMetrics, type ObservedQuote } from "./evidence"
import { preserveExclusions } from "./exclusions"
import { argentinaToday, databaseErrorResponse, exclusionGuard, loadProtectedTariff, loadSettings, loadTariff, loadTariffs, mapTariffRow, NO_STORE, type SupabaseAdmin, type TariffDbRow } from "./server"
import type { EvidenceCase, RecordedCost, TariffDocument, TariffMetadata, TariffVersionRow } from "./types"
import { analyzeTariffDocument, hasBlockingIssues, TARIFF_LIMITS } from "./validation"
import { buildShippingPriceBreakdown, markupPercentToBasisPoints } from "@/lib/shipping/shipping-pricing"
import { getShippingQuoteSettings } from "@/lib/shipping/shipping-quote-settings"

/**
 * Tarifario automático y cotizaciones registradas. Usa las mismas RPC con
 * control de versión y auditoría que el editor de tarifas: siempre escribe en
 * borradores, nunca en una versión publicada, y nunca publica.
 */

export type Outcome<T> = { ok: true; body: T } | { ok: false; response: Response }
export const failure = (status: number, error: string): { ok: false; response: Response } => ({ ok: false, response: Response.json({ error }, { status, headers: NO_STORE }) })

export const detailOf = (tariff: TariffVersionRow): TariffDetailResponse => ({ tariff, issues: analyzeTariffDocument(tariff.document, tariff, argentinaToday()) })
export const metadataOf = ({ name, validFrom, validUntil, source, verifiedOn, notes }: TariffVersionRow): TariffMetadata => ({ name, validFrom, validUntil, source, verifiedOn, notes })

type DbError = { message?: string; code?: string; details?: string | null }
type Written = { ok: true; tariff: TariffVersionRow } | { ok: false; error: DbError }

export async function createDraft(admin: SupabaseAdmin, actorId: string, source: TariffVersionRow | null, metadata: TariffMetadata, document: TariffDocument | null, key: string): Promise<Written> {
  const { data, error } = await admin.rpc("correo_sim_create_tariff_version", {
    p_actor_id: actorId, p_kind: source ? "new_version" : "new", p_source_id: source?.id ?? null, p_metadata: metadata, p_document: document, p_idempotency_key: key,
  })
  return error ? { ok: false, error } : { ok: true, tariff: mapTariffRow(data as TariffDbRow) }
}

export async function updateDraft(admin: SupabaseAdmin, actorId: string, draft: TariffVersionRow, metadata: TariffMetadata, document: TariffDocument): Promise<Written> {
  const { data, error } = await admin.rpc("correo_sim_update_tariff_draft", {
    p_actor_id: actorId, p_id: draft.id, p_expected_row_version: draft.rowVersion, p_metadata: metadata, p_document: document,
  })
  return error ? { ok: false, error } : { ok: true, tariff: mapTariffRow(data as TariffDbRow) }
}

/** Otra solicitud escribió primero: se relee y se decide de nuevo. Ningún otro error se reintenta. */
export const STALE = /CORREO_SIM_VERSION_CONFLICT|CORREO_SIM_TARIFF_NOT_DRAFT|CORREO_SIM_TARIFF_IMMUTABLE|IDEMPOTENCY_PAYLOAD_MISMATCH/
export const MAX_ATTEMPTS = 6

export const newestFirst = (tariffs: readonly TariffVersionRow[]) => [...tariffs].sort((a, b) => b.versionNumber - a.versionNumber)

// ---------------------------------------------------------------------------
// Tarifario automático
// ---------------------------------------------------------------------------

/** Marca de un borrador creado como copia que todavía no recibió el contenido generado: un reintento lo completa. */
const IN_PROGRESS = "Generación automática en curso."
/** Lo mismo para una ampliación nacional (coverage-server.ts). */
export const NATIONAL_IN_PROGRESS = "Ampliación de cobertura en curso."

/**
 * Última versión del tarifario generado. Si hay más de una familia (duplicados),
 * la de la versión original. Las versiones con cobertura nacional derivan de él,
 * pero no son él: ni se comparan ni se activan como si lo fueran.
 */
async function findGenerated(admin: SupabaseAdmin): Promise<TariffVersionRow | null> {
  const generated = (await loadTariffs(admin)).filter((tariff) => tariff.document.evidence?.baseline === BASELINE_ID && !tariff.document.coverage && tariff.notes !== NATIONAL_IN_PROGRESS)
  const [first] = [...generated].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  return first ? newestFirst(generated.filter((tariff) => tariff.familyId === first.familyId))[0] : null
}

const existingView = (tariff: TariffVersionRow, document: TariffDocument): AutoTariffPreview["existing"] => ({
  id: tariff.id, name: tariff.name, versionNumber: tariff.versionNumber, status: tariff.status, unchanged: sameTariffContent(tariff.document, document) && tariff.notes !== IN_PROGRESS,
  missingValidations: missingValidations(evidenceCases(tariff.document)).length,
})

export const shortView = ({ id, name, versionNumber }: TariffVersionRow) => ({ id, name, versionNumber })

export async function previewAutoTariff(admin: SupabaseAdmin): Promise<AutoTariffPreview> {
  const { metadata, document: baseline } = buildBaselineTariff()
  const [existing, settings] = await Promise.all([findGenerated(admin), loadSettings(admin)])
  const document = existing ? preserveExclusions(existing.document, baseline) : baseline
  const rows = reproduceCases(document)
  const validation = validationMetrics(document)
  const current = existing && existingView(existing, document)
  const active = settings.activeTariffVersionId ? await loadTariff(admin, settings.activeTariffVersionId) : null
  return {
    metadata, document, issues: analyzeTariffDocument(document, metadata, argentinaToday()),
    reproduction: { total: rows.length, exact: rows.filter((row) => row.differenceCents === 0).length },
    validation: { total: validation.count + validation.withoutEstimate, exact: validation.count - validation.overestimates - validation.underestimates },
    existing: current,
    simulationEnabled: settings.mode === "simulation",
    active: active && shortView(active),
    alreadyActive: settings.mode === "simulation" && current !== null && current.id === active?.id && current.unchanged && current.missingValidations === 0,
    settingsRowVersion: settings.rowVersion,
  }
}

/**
 * Idempotente: si la última versión ya tiene este contenido, la devuelve sin
 * crear nada. Si alguien la editó, sólo con `newVersion` agrega otra versión y
 * deja la anterior como estaba, conservando las cotizaciones registradas.
 * A un tarifario generado antes se le agregan las validaciones que le falten,
 * sin tocar zonas, importes ni parámetros (en un borrador, si ya no se edita).
 */
export async function generateAutoTariff(admin: SupabaseAdmin, actorId: string, newVersion: boolean): Promise<Outcome<AutoTariffResponse>> {
  const { metadata, document: baseline } = buildBaselineTariff()
  const latest = await findGenerated(admin)
  // Volver a los valores iniciales no vuelve a habilitar lo que la administración excluyó.
  const document = latest ? preserveExclusions(latest.document, baseline) : baseline
  if (latest && (existingView(latest, document)!.unchanged || !newVersion)) {
    if (latest.notes === IN_PROGRESS) return { ok: true, body: { ...detailOf(latest), created: false, validationsAdded: 0 } }
    const result = await appendCases(admin, actorId, latest.id, (row) => ({ ok: true, body: missingValidations(evidenceCases(row.document)) }))
    return result.ok ? { ok: true, body: { ...detailOf(result.body.tariff), created: false, validationsAdded: result.body.added } } : result
  }

  if (!latest) {
    const created = await createDraft(admin, actorId, null, metadata, document, `auto-${BASELINE_ID}`)
    if (created.ok) return { ok: true, body: { ...detailOf(created.tariff), created: true, validationsAdded: 0 } }
    // Otra persona lo generó a la vez con la misma clave: se usa el suyo.
    const winner = await findGenerated(admin)
    return winner ? { ok: true, body: { ...detailOf(winner), created: false, validationsAdded: 0 } } : { ok: false, response: databaseErrorResponse(created.error, "auto_tariff_create") }
  }

  let draft = latest
  if (!(latest.status === "draft" && latest.notes === IN_PROGRESS)) {
    const copy = await createDraft(admin, actorId, latest, { ...metadata, notes: IN_PROGRESS }, null, `auto-${latest.familyId}-v${latest.versionNumber + 1}`)
    if (!copy.ok) return { ok: false, response: databaseErrorResponse(copy.error, "auto_tariff_version") }
    draft = copy.tariff
  }
  const base = evidenceCases(document)
  const ids = new Set(base.map((item) => item.id))
  // Con el contenido inicial restituido, las demás cotizaciones no lo construyeron: vuelven a medirlo.
  const recorded = evidenceCases(draft.document).filter((item) => !ids.has(item.id)).map((item): EvidenceCase => (item.role === "construction" ? { ...item, role: "validation" } : item))
  const updated = await updateDraft(admin, actorId, draft, metadata, { ...document, evidence: { ...document.evidence!, cases: [...base.filter((item) => item.role !== "validation" || !findRepeatedCase(recorded, item)), ...recorded] } })
  return updated.ok ? { ok: true, body: { ...detailOf(updated.tariff), created: true, validationsAdded: 0 } } : { ok: false, response: databaseErrorResponse(updated.error, "auto_tariff_update") }
}

/** Sin código de la base (se cortó la conexión) o cortada durante la operación: pudo haberse confirmado. */
const isUncertain = ({ code }: { code?: string }) => !code || /^(08|57P|PGRST00)/.test(code)

/** No se sabe si se confirmó. No se afirma ninguna de las dos cosas; repetir no duplica nada. */
const uncertainResult = (): { ok: false; response: Response } => ({ ok: false, response: Response.json({
  error: "No pudimos confirmar si el tarifario quedó activo. Volvé a abrir esta ventana para ver el estado: repetir la operación no crea duplicados.", uncertain: true,
}, { status: 503, headers: NO_STORE }) })

/**
 * Genera (o reutiliza) el tarifario de la vista previa, lo valida y, en una
 * única transacción de la base, lo publica, lo elige como vigente y activa el
 * simulador administrativo. Repetirlo no duplica. Si falla, la configuración
 * anterior sigue vigente y el borrador queda guardado para el reintento.
 */
export function activateAutoTariff(admin: SupabaseAdmin, actorId: string, expectedSettingsRowVersion: number, confirmedExclusions: readonly string[] = []): Promise<Outcome<ActivateAutoTariffResponse>> {
  return prepareAndActivate(admin, actorId, expectedSettingsRowVersion, () => generateAutoTariff(admin, actorId, true), confirmedExclusions)
}

/** Prepara una versión con `prepare` (idempotente) y la activa. Mismo cuidado con reintentos, concurrencia y respuestas perdidas para todo lo que se activa en un paso. */
export async function prepareAndActivate<T extends TariffDetailResponse>(admin: SupabaseAdmin, actorId: string, expectedSettingsRowVersion: number, prepare: () => Promise<Outcome<T>>, confirmedExclusions: readonly string[] = []): Promise<Outcome<T & ActivationResult>> {
  const before = await loadSettings(admin)
  // Una versión que todavía no existe: la comparación de abajo sería contra otra configuración.
  if (before.rowVersion < expectedSettingsRowVersion) return failure(409, "La configuración del simulador no coincide con la que se mostró. Revisala y confirmá de nuevo.")
  const replacing = await loadProtectedTariff(admin, before)
  let last: Outcome<T> | null = null
  // La base no respondió a una activación: la operación es idempotente, así que
  // se repite una vez para conocer el resultado. Hasta saberlo no se dice que falló.
  let uncertain = false
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    try {
      last = await prepare()
    } catch (error) {
      if (uncertain) return uncertainResult()
      throw error
    }
    if (!last.ok) {
      // Otra solicitud está escribiendo el mismo borrador: se relee y se usa ese.
      if (last.response.status === 409) continue
      return uncertain ? uncertainResult() : last
    }
    const { tariff, issues } = last.body
    if (tariff.notes === IN_PROGRESS || tariff.notes === NATIONAL_IN_PROGRESS) continue
    const draft = shortView(tariff)
    const keep = (status: number, error: string): Outcome<never> => uncertain ? uncertainResult() : ({ ok: false, response: Response.json({ error: `${error} El simulador sigue como estaba y el tarifario generado quedó guardado.`, draft }, { status, headers: NO_STORE }) })
    if (hasBlockingIssues(issues)) return keep(422, "El tarifario tiene errores y no puede activarse.")
    const lifted = replacing && replacing.id !== tariff.id ? exclusionGuard(replacing.document, tariff.document, confirmedExclusions) : null
    if (lifted) return uncertain ? uncertainResult() : { ok: false, response: lifted }

    const { data, error } = await admin.rpc("correo_sim_activate_tariff", {
      p_actor_id: actorId, p_tariff_id: tariff.id, p_expected_tariff_row_version: tariff.rowVersion, p_expected_settings_row_version: expectedSettingsRowVersion,
    })
    if (error) {
      if (isUncertain(error)) {
        if (uncertain) return uncertainResult()
        uncertain = true
        continue
      }
      if (error.code === "PGRST202" || error.code === "42883" || /correo_sim_activate_tariff.*does not exist/.test(error.message)) return keep(503, "Falta aplicar una actualización de la base para activarlo en un paso.")
      if (/CORREO_SIM_VERSION_CONFLICT/.test(error.message)) {
        // Si lo que cambió fue el borrador (otra solicitud igual), se vuelve a leer.
        if ((await loadSettings(admin)).rowVersion === expectedSettingsRowVersion) continue
        return keep(409, "Otra persona cambió la configuración del simulador. Revisala y confirmá de nuevo.")
      }
      const { status } = databaseErrorResponse(error, "auto_tariff_activate")
      return keep(status, "No se pudo activar el tarifario.")
    }
    const settings = data as { mode: ActivateAutoTariffResponse["settings"]["mode"]; active_tariff_version_id: string | null; row_version: number }
    // Desde acá la activación está confirmada: que falle una lectura no la deshace.
    const [current, previous] = await Promise.allSettled([
      loadTariff(admin, tariff.id),
      before.activeTariffVersionId && before.activeTariffVersionId !== tariff.id ? loadTariff(admin, before.activeTariffVersionId) : null,
    ])
    const detail = current.status === "fulfilled" ? current.value : null
    const replaced = previous.status === "fulfilled" ? previous.value : null
    const detailsPending = detail === null || previous.status === "rejected"
    if (detailsPending) console.warn("CORREO_SIM_ACTIVATED_DETAILS_PENDING", { tariffId: tariff.id })
    return { ok: true, body: {
      ...last.body, ...detailOf(detail ?? { ...tariff, status: "published" }),
      settings: { mode: settings.mode, activeTariffVersionId: settings.active_tariff_version_id, rowVersion: settings.row_version },
      replaced: replaced && shortView(replaced),
      detailsPending,
    } }
  }
  return last && !last.ok ? last : failure(409, "Otra persona está generando el mismo tarifario. Esperá unos segundos y probá de nuevo.")
}

// ---------------------------------------------------------------------------
// Cotizaciones registradas
// ---------------------------------------------------------------------------

/** La versión sobre la que se trabaja: la elegida si es borrador; si no, la última de su familia. */
async function workingVersion(admin: SupabaseAdmin, tariff: TariffVersionRow): Promise<TariffVersionRow> {
  if (tariff.status === "draft") return tariff
  // La versión nacional y la de los destinos cotizados son líneas distintas de la misma familia: ninguna sigue en la otra.
  const sameLine = (item: TariffVersionRow) => item.familyId === tariff.familyId && Boolean(item.document.coverage) === Boolean(tariff.document.coverage) && item.notes !== NATIONAL_IN_PROGRESS
  return newestFirst((await loadTariffs(admin)).filter(sameLine))[0] ?? tariff
}

/** Una versión publicada o archivada no se toca: se sigue en una copia en borrador. */
const ensureDraft = async (admin: SupabaseAdmin, actorId: string, source: TariffVersionRow): Promise<Written> => source.status === "draft"
  ? { ok: true, tariff: source }
  : createDraft(admin, actorId, source, metadataOf(source), null, `cotizaciones-${source.familyId}-v${source.versionNumber + 1}`)

/**
 * Agrega cotizaciones sin tocar nada más. `plan` decide con lo que hay guardado
 * y se vuelve a consultar si otra solicitud escribió mientras tanto, así un
 * reintento simultáneo encuentra la primera y nadie pisa lo ajeno. Sin nada
 * para agregar no escribe ni crea versiones.
 */
async function appendCases(admin: SupabaseAdmin, actorId: string, tariffId: string, plan: (working: TariffVersionRow, chosen: TariffVersionRow) => Outcome<EvidenceCase[]>): Promise<Outcome<{ tariff: TariffVersionRow; added: number }>> {
  let conflict: DbError = { message: "CORREO_SIM_VERSION_CONFLICT" }
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const chosen = await loadTariff(admin, tariffId)
    if (!chosen) return failure(404, "No se encontró la tarifa.")
    const working = await workingVersion(admin, chosen)
    const added = plan(working, chosen)
    if (!added.ok) return added
    if (added.body.length === 0) return { ok: true, body: { tariff: working, added: 0 } }
    if (evidenceCases(working.document).length + added.body.length > TARIFF_LIMITS.evidenceCases) return failure(422, `La tarifa admite hasta ${TARIFF_LIMITS.evidenceCases} cotizaciones registradas.`)
    const draft = await ensureDraft(admin, actorId, working)
    let result = draft
    if (draft.ok) {
      const { tariff } = draft
      // La copia recién creada tiene que ser la de esta lectura: si ya avanzó, se decide de nuevo.
      if (tariff.id !== working.id && evidenceCases(tariff.document).length !== evidenceCases(working.document).length) continue
      const evidence = { schemaVersion: 1 as const, baseline: tariff.document.evidence?.baseline ?? null, cases: [...evidenceCases(tariff.document), ...added.body] }
      result = await updateDraft(admin, actorId, tariff, { ...metadataOf(tariff), notes: missingValidations(evidence.cases).length === 0 ? withoutOutdatedNote(tariff.notes) : tariff.notes }, { ...tariff.document, evidence })
    }
    if (result.ok) return { ok: true, body: { tariff: result.tariff, added: added.body.length } }
    if (!STALE.test(result.error.message ?? "")) return { ok: false, response: databaseErrorResponse(result.error, "evidence_append") }
    conflict = result.error
  }
  return { ok: false, response: databaseErrorResponse(conflict, "evidence_append") }
}

/** Recargo logístico vigente; null si no se pudo leer (se registra igual, sin importe comercial). */
async function currentMarkup(admin: SupabaseAdmin): Promise<number | null> {
  try {
    return markupPercentToBasisPoints((await getShippingQuoteSettings(admin)).logisticsMarkupPercent)
  } catch (error) {
    console.warn("CORREO_SIM_MARKUP_UNAVAILABLE", { message: error instanceof Error ? error.message : "unknown" })
    return null
  }
}

/** Zona, pesos y precio comercial con los que se habría cotizado ese envío ahora. El navegador sólo informa pedido, cobro y bonificación. */
function recordedCost(document: TariffDocument, observed: ObservedQuote, estimatedCents: number | null, markupBp: number | null): RecordedCost {
  const { zone, parcel } = quotePackage(document, observed)
  return {
    zoneCode: zone?.code ?? null, volumetricWeightG: parcel?.volumetricWeightG ?? null, billableWeightG: parcel?.billableWeightG ?? null,
    markupBp, commercialCents: estimatedCents === null || markupBp === null ? null : buildShippingPriceBreakdown(estimatedCents / 100, markupBp).logisticsCents,
    orderRef: observed.cost?.orderRef ?? null, chargedCents: observed.cost?.chargedCents ?? null, bonusCents: observed.cost?.bonusCents ?? null,
  }
}

/**
 * Compara y, con `save`, registra la cotización como validación. No cambia
 * zonas ni importes. Repetir el mismo envío no agrega nada; el mismo
 * identificador con otros datos es un conflicto, no un éxito.
 */
export async function recordEvidence(admin: SupabaseAdmin, actor: { id: string; email?: string | null }, tariffId: string, observed: ObservedQuote, save: boolean): Promise<Outcome<EvidenceResponse>> {
  const [tariff, markupBp] = await Promise.all([loadTariff(admin, tariffId), currentMarkup(admin)])
  if (!tariff) return failure(404, "No se encontró la tarifa.")
  const comparison = compareCase(tariff.document, observed)
  if (!save) return { ok: true, body: { comparison, cost: recordedCost(tariff.document, observed, comparison.estimatedCents, markupBp), saved: null } }

  let current = comparison
  let previous: TariffVersionRow | null = null
  const result = await appendCases(admin, actor.id, tariffId, (working, chosen) => {
    current = compareCase(chosen.document, observed)
    for (const row of [working, chosen]) {
      const same = evidenceCases(row.document).find((item) => item.id === observed.id)
      if (!same) continue
      if (!sameObservation(same, observed)) return failure(409, "Ese identificador ya corresponde a otra cotización con datos distintos. No se guardó nada.")
      previous = row
      return { ok: true, body: [] }
    }
    if (findRepeatedCase(evidenceCases(working.document), observed)) return failure(409, "Esa cotización ya está registrada: mismo destino, paquete, fecha e importe.")
    return { ok: true, body: [{ ...observed, role: "validation", estimatedCents: current.estimatedCents, recordedAt: new Date().toISOString(), recordedBy: actor.email ?? actor.id, cost: recordedCost(chosen.document, observed, current.estimatedCents, markupBp) }] }
  })
  if (!result.ok) return result
  const row: TariffVersionRow = previous ?? result.body.tariff
  return { ok: true, body: { comparison: current, cost: evidenceCases(row.document).find((item) => item.id === observed.id)?.cost ?? null, saved: { tariffId: row.id, name: row.name, versionNumber: row.versionNumber, otherVersion: row.id !== tariffId } } }
}

/** Aplica las sugerencias elegidas, recalculadas acá con lo guardado: el navegador sólo manda cuáles. */
export async function acceptSuggestions(admin: SupabaseAdmin, actorId: string, tariffId: string, rowVersion: number, ids: readonly string[]): Promise<Outcome<TariffDetailResponse>> {
  const tariff = await loadTariff(admin, tariffId)
  if (!tariff) return failure(404, "No se encontró la tarifa.")
  if (tariff.rowVersion !== rowVersion) return failure(409, "La tarifa cambió. Recargá y revisá las sugerencias de nuevo.")
  const working = await workingVersion(admin, tariff)
  const document = applySuggestions(working.document, ids)
  if (!document) return failure(409, "Alguna sugerencia ya no corresponde. Recargá y revisalas de nuevo.")
  const draft = await ensureDraft(admin, actorId, working)
  if (!draft.ok) return { ok: false, response: databaseErrorResponse(draft.error, "evidence_draft") }
  // Otra solicitud ya creó y editó esa copia: lo suyo no se pisa.
  if (draft.tariff.id !== working.id && JSON.stringify(draft.tariff.document) !== JSON.stringify(working.document)) return failure(409, "La tarifa cambió. Recargá y revisá las sugerencias de nuevo.")
  const updated = await updateDraft(admin, actorId, draft.tariff, metadataOf(draft.tariff), document)
  return updated.ok ? { ok: true, body: detailOf(updated.tariff) } : { ok: false, response: databaseErrorResponse(updated.error, "evidence_accept") }
}
