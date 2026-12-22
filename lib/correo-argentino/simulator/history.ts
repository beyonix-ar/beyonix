/**
 * Historial de simulaciones y observaciones: vista para Admin, filtros y
 * métricas. Puro (sin E/S) para poder probarlo y usarlo desde la API.
 */

import type { ComparisonSnapshot } from "./reproduction.ts"
import {
  suggestionsFromGroups,
  type CalibrationGroupStats,
  type CalibrationMetrics,
  type ObservationRepetitionSummary,
  type WeightedCalibrationMetrics,
} from "./calibration.ts"
import type { ObservationsCursor } from "./api-types.ts"
import { isCalendarDate, isIsoTimestamp, isUuid } from "./strict-values.ts"
import { TariffValidationError } from "./validation.ts"
import { CORREO_SIM_ENGINE_VERSION, type CorreoSimDeliveryMode, type CorreoSimService, type QuoteInput, type QuoteResult } from "./types.ts"

export interface SimulationView {
  id: string
  tariffVersionId: string
  rerunOfSimulationId: string | null
  simulationMode: "automatic" | "manual"
  service: CorreoSimService
  deliveryMode: CorreoSimDeliveryMode
  provinceCode: string
  postalCode: string
  locality: string | null
  zoneCode: string
  realWeightG: number
  volumetricWeightG: number | null
  billableWeightG: number
  volumeCm3: number
  declaredValueCents: number
  carrierCostCents: number
  logisticCostCents: number
  bonusCents: number
  customerAmountCents: number
  createdAt: string
}

export interface ObservationView {
  id: string
  simulationId: string
  observedAmountCents: number
  observedOn: string
  source: string
  notes: string | null
  observedMinDays: number | null
  observedMaxDays: number | null
  estimatedCostCents: number
  differenceCents: number
  deviationBp: number
  absorbedCents: number
  /** Repetición confirmada: id de la primera observación de la serie. */
  repeatOfObservationId: string | null
  /** Equivalente a una observación anterior y no confirmada como repetición. */
  possibleDuplicate: boolean
  createdAt: string
  simulation: SimulationView
}

export interface SimulationDbRow {
  id: string
  tariff_version_id: string
  rerun_of_simulation_id: string | null
  simulation_mode: "automatic" | "manual"
  service: CorreoSimService
  delivery_mode: CorreoSimDeliveryMode
  destination_province: string
  destination_postal_code: string
  destination_locality: string | null
  zone_code: string
  real_weight_g: number
  volumetric_weight_g: number | null
  billable_weight_g: number
  volume_cm3: number | string
  declared_value_cents: number | string
  carrier_cost_cents: number | string
  logistic_cost_cents: number | string
  bonus_cents: number | string
  customer_amount_cents: number | string
  created_at: string
}

export interface ObservationDbRow {
  id: string
  simulation_id: string
  observed_amount_cents: number | string
  observed_on: string
  source: string
  notes: string | null
  observed_min_days: number | null
  observed_max_days: number | null
  estimated_cost_cents: number | string
  difference_cents: number | string
  deviation_bp: number | string
  absorbed_cents: number | string
  repeat_of_observation_id: string | null
  possible_duplicate?: boolean
  created_at: string
  correo_sim_simulations: SimulationDbRow | null
}

export const SIMULATION_COLUMNS =
  "id, tariff_version_id, rerun_of_simulation_id, simulation_mode, service, delivery_mode, destination_province, destination_postal_code, destination_locality, zone_code, real_weight_g, volumetric_weight_g, billable_weight_g, volume_cm3, declared_value_cents, carrier_cost_cents, logistic_cost_cents, bonus_cents, customer_amount_cents, created_at"

/** bigint de PostgREST puede llegar como texto: se exige entero seguro. */
function cents(value: number | string): number {
  const parsed = typeof value === "string" ? Number(value) : value
  if (!Number.isSafeInteger(parsed)) throw new Error("CORREO_SIM_INVALID_AMOUNT")
  return parsed
}

export function mapSimulation(row: SimulationDbRow): SimulationView {
  return {
    id: row.id,
    tariffVersionId: row.tariff_version_id,
    rerunOfSimulationId: row.rerun_of_simulation_id,
    simulationMode: row.simulation_mode,
    service: row.service,
    deliveryMode: row.delivery_mode,
    provinceCode: row.destination_province,
    postalCode: row.destination_postal_code,
    locality: row.destination_locality,
    zoneCode: row.zone_code,
    realWeightG: row.real_weight_g,
    volumetricWeightG: row.volumetric_weight_g,
    billableWeightG: row.billable_weight_g,
    volumeCm3: Number(row.volume_cm3),
    declaredValueCents: cents(row.declared_value_cents),
    carrierCostCents: cents(row.carrier_cost_cents),
    logisticCostCents: cents(row.logistic_cost_cents),
    bonusCents: cents(row.bonus_cents),
    customerAmountCents: cents(row.customer_amount_cents),
    createdAt: row.created_at,
  }
}

export function mapObservation(row: ObservationDbRow): ObservationView | null {
  if (!row.correo_sim_simulations) return null
  return {
    id: row.id,
    simulationId: row.simulation_id,
    observedAmountCents: cents(row.observed_amount_cents),
    observedOn: row.observed_on,
    source: row.source,
    notes: row.notes,
    observedMinDays: row.observed_min_days,
    observedMaxDays: row.observed_max_days,
    estimatedCostCents: cents(row.estimated_cost_cents),
    differenceCents: cents(row.difference_cents),
    deviationBp: cents(row.deviation_bp),
    absorbedCents: cents(row.absorbed_cents),
    repeatOfObservationId: row.repeat_of_observation_id,
    possibleDuplicate: row.possible_duplicate === true,
    createdAt: row.created_at,
    simulation: mapSimulation(row.correo_sim_simulations),
  }
}

export interface ObservationFilters {
  from: string | null
  to: string | null
  postalCode: string | null
  provinceCode: string | null
  locality: string | null
  zoneCode: string | null
  service: CorreoSimService | null
  deliveryMode: CorreoSimDeliveryMode | null
  minWeightG: number | null
  maxWeightG: number | null
  minVolumeCm3: number | null
  maxVolumeCm3: number | null
  tariffVersionId: string | null
}

export const EMPTY_OBSERVATION_FILTERS: ObservationFilters = {
  from: null, to: null, postalCode: null, provinceCode: null, locality: null, zoneCode: null, service: null, deliveryMode: null,
  minWeightG: null, maxWeightG: null, minVolumeCm3: null, maxVolumeCm3: null, tariffVersionId: null,
}

const SERVICES = new Set<string>(["paqar_clasico", "paqar_expreso"])
const MODES = new Set<string>(["home", "branch"])
const MAX_FILTER_NUMBER = 1_000_000_000

const isService = (value: string): value is CorreoSimService => SERVICES.has(value)
const isDeliveryMode = (value: string): value is CorreoSimDeliveryMode => MODES.has(value)

/**
 * Filtros desde la URL (H-03). Un parámetro ausente o vacío no filtra; uno
 * presente e inválido —fecha inexistente, identificador truncado, rango
 * invertido, número fuera de rango— es un error de validación (400) que se
 * informa ANTES de llegar a PostgreSQL. Los rangos abiertos (sólo "desde" o
 * sólo "hasta") son válidos.
 */
export function parseObservationFilters(params: URLSearchParams): ObservationFilters {
  const raw = (key: string) => {
    const value = params.get(key)?.trim() ?? ""
    return value === "" ? null : value
  }
  const matching = (key: string, valid: (value: string) => boolean, message: string) => {
    const value = raw(key)
    if (value !== null && !valid(value)) throw new TariffValidationError(key, message)
    return value
  }
  const number = (key: string) => {
    const value = raw(key)
    if (value === null) return null
    if (!/^\d{1,10}$/.test(value) || Number(value) > MAX_FILTER_NUMBER) throw new TariffValidationError(key, `debe ser un entero entre 0 y ${MAX_FILTER_NUMBER}`)
    return Number(value)
  }
  const range = <T extends string | number>(fromKey: string, from: T | null, to: T | null) => {
    if (from !== null && to !== null && from > to) throw new TariffValidationError(fromKey, "el inicio del rango no puede ser posterior al final")
  }
  // Texto humano en español: se admite cualquier letra Unicode; sin caracteres de control.
  const locality = (params.get("locality") ?? "").replace(/[\u0000-\u001F\u007F]/g, "").trim()
  if (locality.length > 120) throw new TariffValidationError("locality", "admite hasta 120 caracteres")
  const service = matching("service", isService, "servicio inválido")
  const deliveryMode = matching("deliveryMode", isDeliveryMode, "modalidad inválida")
  const filters: ObservationFilters = {
    from: matching("from", isCalendarDate, "no es una fecha válida (AAAA-MM-DD)"),
    to: matching("to", isCalendarDate, "no es una fecha válida (AAAA-MM-DD)"),
    postalCode: matching("postalCode", (value) => /^\d{4}$/.test(value), "debe tener 4 dígitos"),
    provinceCode: matching("provinceCode", (value) => /^[A-HJ-NP-Z]$/.test(value), "provincia inválida"),
    locality: locality || null,
    zoneCode: matching("zoneCode", (value) => /^[A-Za-z0-9_.-]{1,40}$/.test(value), "zona inválida"),
    service: service !== null && isService(service) ? service : null,
    deliveryMode: deliveryMode !== null && isDeliveryMode(deliveryMode) ? deliveryMode : null,
    minWeightG: number("minWeightG"),
    maxWeightG: number("maxWeightG"),
    minVolumeCm3: number("minVolumeCm3"),
    maxVolumeCm3: number("maxVolumeCm3"),
    tariffVersionId: matching("tariffVersionId", isUuid, "identificador de tarifa inválido")?.toLowerCase() ?? null,
  }
  range("from", filters.from, filters.to)
  range("minWeightG", filters.minWeightG, filters.maxWeightG)
  range("minVolumeCm3", filters.minVolumeCm3, filters.maxVolumeCm3)
  return filters
}

/**
 * Cursor de paginación desde la URL. Sin cursor = primera página; un cursor
 * incompleto o con algún componente inválido es un error (400), nunca se
 * reinterpreta como primera página ni llega a la base.
 */
export function parseObservationsCursor(params: URLSearchParams): ObservationsCursor | null {
  const observedOn = params.get("cursorOn")?.trim() ?? ""
  const createdAt = params.get("cursorAt")?.trim() ?? ""
  const id = params.get("cursorId")?.trim() ?? ""
  if (!observedOn && !createdAt && !id) return null
  if (!observedOn || !createdAt || !id) throw new TariffValidationError("cursor", "cursor incompleto")
  if (!isCalendarDate(observedOn)) throw new TariffValidationError("cursorOn", "no es una fecha válida")
  if (!isIsoTimestamp(createdAt)) throw new TariffValidationError("cursorAt", "no es un instante válido")
  if (!isUuid(id)) throw new TariffValidationError("cursorId", "identificador inválido")
  // Una observación nunca se registra antes de la fecha observada (la base admite +1 día por husos
  // horarios; se suma otro día por la zona en que viene expresado el instante): si no, el cursor es inventado.
  if (createdAt.slice(0, 10) < shiftDate(observedOn, -2)) throw new TariffValidationError("cursor", "componentes incompatibles")
  return { observedOn, createdAt, id: id.toLowerCase() }
}

function shiftDate(date: string, days: number) {
  const value = new Date(`${date}T00:00:00Z`)
  value.setUTCDate(value.getUTCDate() + days)
  return value.toISOString().slice(0, 10)
}

/** Filtros con los nombres que espera correo_sim_query_observations. */
export function observationFiltersPayload(filters: ObservationFilters) {
  return Object.fromEntries(Object.entries(filters).filter(([, value]) => value !== null))
}

export interface ObservationsQueryRpc {
  total: number
  metrics: CalibrationMetrics
  repetitions: ObservationRepetitionSummary
  weighted: WeightedCalibrationMetrics
  groups: CalibrationGroupStats[]
  rows: ObservationDbRow[]
  nextCursor: ObservationsCursor | null
}

/** Respuesta de la base → contrato de la API. Las métricas ya vienen calculadas sobre todo el filtro. */
export function mapObservationsQuery(data: ObservationsQueryRpc) {
  return {
    observations: data.rows.map(mapObservation).filter((row) => row !== null),
    total: data.total,
    metrics: data.metrics,
    repetitions: data.repetitions,
    weighted: data.weighted,
    suggestions: suggestionsFromGroups(data.groups),
    nextCursor: data.nextCursor,
  }
}

/** Snapshot sin datos personales que se guarda con cada simulación. */
export function simulationSnapshot(input: QuoteInput, result: QuoteResult, comparison: ComparisonSnapshot | null = null) {
  return {
    ...result,
    comparison,
    input: {
      engineVersion: CORREO_SIM_ENGINE_VERSION,
      originCode: input.originCode,
      destination: input.destination,
      service: input.service,
      deliveryMode: input.deliveryMode,
      simulationMode: input.simulationMode,
      overrides: input.overrides,
      policy: input.policy,
      quoteDate: input.quoteDate,
      items: input.items.map((item) => ({ ...item })),
    },
  }
}
