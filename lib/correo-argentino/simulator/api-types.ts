/** Contratos JSON entre la API de Admin del simulador y su interfaz. */

import type { CalibrationMetrics, CalibrationSuggestion, ObservationRepetitionSummary, WeightedCalibrationMetrics } from "./calibration.ts"
import type { ObservationView, SimulationView } from "./history.ts"
import type { ComparisonResult, ReproductionResult } from "./reproduction.ts"
import type { CorreoSimEnabledMode, CorreoSimTariffStatus, QuoteResult, TariffVersionRow } from "./types.ts"
import type { TariffIssue } from "./validation.ts"

export interface TariffSummary {
  id: string
  familyId: string
  versionNumber: number
  name: string
  status: CorreoSimTariffStatus
  validFrom: string
  validUntil: string | null
  rowVersion: number
  updatedAt: string
  publishedAt: string | null
  zones: number
  geoRules: number
  rates: number
  errors: number
  warnings: number
}

export interface OverviewResponse {
  settings: { mode: CorreoSimEnabledMode; activeTariffVersionId: string | null; rowVersion: number; updatedAt: string }
  tariffs: TariffSummary[]
  simulationsCount: number
  observations: { count: number; meanDeviationBp: number | null; meanAbsolutePercentErrorBp: number | null }
  warnings: string[]
  today: string
}

export interface TariffDetailResponse {
  tariff: TariffVersionRow
  issues: TariffIssue[]
}

export interface QuoteResponse {
  result: QuoteResult
  tariff: { id: string; status: CorreoSimTariffStatus; versionNumber: number; name: string }
  quoteDate: string
}

export interface SaveSimulationResponse {
  simulation: SimulationView
  observationId: string | null
  /** Observación original a la que quedó vinculada (repetición confirmada); null si se registró como nueva. */
  repeatOfObservationId: string | null
  result: QuoteResult
  replayed: boolean
}

export interface SimulationsResponse {
  simulations: SimulationView[]
}

/** Cursor de paginación estable del historial (orden: fecha observada, alta, id; descendente). */
export interface ObservationsCursor {
  observedOn: string
  createdAt: string
  id: string
}

export interface ObservationsResponse {
  /** Página visible. */
  observations: ObservationView[]
  /** Coincidencias totales del filtro (todas las páginas). */
  total: number
  /** Métricas y sugerencias sobre TODO el conjunto filtrado, nunca sobre la página. */
  metrics: CalibrationMetrics
  /** Originales, repeticiones confirmadas, posibles duplicados y escenarios del conjunto filtrado. */
  repetitions: ObservationRepetitionSummary
  /** Métricas donde cada escenario comparable pesa 1 (ver weightedCalibrationMetrics). */
  weighted: WeightedCalibrationMetrics
  suggestions: CalibrationSuggestion[]
  nextCursor: ObservationsCursor | null
}

export interface TariffRef { id: string; name: string; versionNumber: number; status: CorreoSimTariffStatus }

export interface ReproductionResponse {
  simulationId: string
  tariff: TariffRef
  reproduction: Omit<ReproductionResult, "result">
  /** null cuando la versión del motor no está disponible (sólo se muestra el original guardado). */
  result: QuoteResult | null
}

export interface ComparisonResponse {
  simulationId: string
  originalTariff: TariffRef | null
  newTariff: TariffRef
  comparison: Omit<ComparisonResult, "input" | "result" | "snapshot">
  result: QuoteResult
  saved: SaveSimulationResponse | null
}
