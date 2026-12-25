/** Contratos JSON entre la API de Admin del simulador y su interfaz. */

import type { CalibrationMetrics, CalibrationSuggestion, ObservationRepetitionSummary, WeightedCalibrationMetrics } from "./calibration.ts"
import type { CostStatistics } from "./cost-metrics.ts"
import type { EvidenceComparison, QuoteEvidence } from "./evidence.ts"
import type { ObservationView, SimulationView } from "./history.ts"
import type { CoverageSummary } from "./national-coverage.ts"
import type { ComparisonResult, ReproductionResult } from "./reproduction.ts"
import type { CorreoSimEnabledMode, CorreoSimTariffStatus, QuoteResult, RecordedCost, TariffDocument, TariffMetadata, TariffVersionRow } from "./types.ts"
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
  /** Códigos postales asignados uno por uno: permiten completar la provincia sin preguntarla. */
  postalCodes: Array<{ postalCode: string; provinceCode: string }>
  /** Creada por el generador automático. */
  automatic: boolean
  /** Cotizaciones de MiCorreo con las que se armó y las hechas después para comprobarlo. */
  evidence?: { observations: number; validations: number; exactValidations: number }
  /** Provincias, respaldo y excepciones de esta versión. */
  coverage?: CoverageSummary
}

export interface OverviewResponse {
  settings: { mode: CorreoSimEnabledMode; activeTariffVersionId: string | null; rowVersion: number; updatedAt: string }
  tariffs: TariffSummary[]
  simulationsCount: number
  observations: { count: number; meanDeviationBp: number | null; meanAbsolutePercentErrorBp: number | null }
  warnings: string[]
  today: string
  /** Comparación con costos reales de la familia de la tarifa vigente; null sin tarifa vigente. */
  costs?: CostStatistics | null
}

export interface TariffDetailResponse {
  tariff: TariffVersionRow
  issues: TariffIssue[]
}

export interface QuoteResponse {
  result: QuoteResult
  tariff: { id: string; status: CorreoSimTariffStatus; versionNumber: number; name: string }
  quoteDate: string
  /** Respaldo del importe en cotizaciones de MiCorreo; null si la tarifa no registra ninguna. */
  evidence: QuoteEvidence | null
}

export interface AutoTariffPreview {
  metadata: TariffMetadata
  document: TariffDocument
  issues: TariffIssue[]
  /** Cotizaciones de origen recalculadas con las reglas generales. */
  reproduction: { total: number; exact: number }
  /** Cotizaciones posteriores a la construcción, contra lo que el tarifario ya predecía. */
  validation: { total: number; exact: number }
  /** Última versión ya generada. unchanged: mismas zonas, importes y parámetros. missingValidations: validaciones de origen que le faltan. */
  existing: { id: string; name: string; versionNumber: number; status: CorreoSimTariffStatus; unchanged: boolean; missingValidations: number } | null
  simulationEnabled: boolean
  /** Tarifario vigente, el que se reemplazaría al activar. */
  active: { id: string; name: string; versionNumber: number } | null
  /** Ya está todo hecho: el generado es el vigente y el simulador está activo. */
  alreadyActive: boolean
  /** Versión de la configuración que se está viendo: si cambia antes de confirmar, no se activa. */
  settingsRowVersion: number
}
export interface ActivationResult {
  settings: { mode: CorreoSimEnabledMode; activeTariffVersionId: string | null; rowVersion: number }
  /** Tarifario que dejó de ser el vigente (sigue publicado). */
  replaced: { id: string; name: string; versionNumber: number } | null
  /** La activación quedó confirmada, pero no se pudieron releer los detalles: alcanza con recargarlos. */
  detailsPending: boolean
}
export type ActivateAutoTariffResponse = AutoTariffResponse & ActivationResult

export interface VersionRef { id: string; name: string; versionNumber: number; status: CorreoSimTariffStatus }

/** «Ampliar cobertura nacional»: qué cambia y qué no. No escribe nada. */
export interface CoveragePreview {
  /** Tarifa de la que deriva. Nunca se modifica. */
  source: VersionRef & { rowVersion: number }
  /** Motivo por el que no se puede ampliar; null si se puede. */
  blocked: string | null
  /** Contenido de la versión nueva (o de la ya creada, con lo que se le haya editado). */
  document: TariffDocument
  issues: TariffIssue[]
  /** Provincias que ganan zona y las que ya tenían regla propia. */
  added: string[]
  kept: string[]
  /** Versión ya creada desde esta misma tarifa: se reutiliza. edited: alguien la modificó después. */
  existing: (VersionRef & { rowVersion: number; edited: boolean }) | null
  simulationEnabled: boolean
  active: { id: string; name: string; versionNumber: number } | null
  alreadyActive: boolean
  settingsRowVersion: number
}
export interface ExtendCoverageResponse extends TariffDetailResponse { created: boolean }
export type ActivateCoverageResponse = ExtendCoverageResponse & ActivationResult

/** Un cambio de zonas ya guardado, leído de la auditoría. */
export interface CoverageHistoryEntry { id: string; versionNumber: number; at: string; by: string | null; action: "created" | "edited" | "published" | "archived"; changes: string[]; more: number }
export interface CoverageHistoryResponse { entries: CoverageHistoryEntry[] }
/** created: false = ya existía y no se creó nada. */
export interface AutoTariffResponse extends TariffDetailResponse {
  created: boolean
  /** Validaciones de origen agregadas a un tarifario que ya existía. */
  validationsAdded: number
}

export interface EvidenceResponse {
  comparison: EvidenceComparison
  /** Zona, pesos e importe comercial con la tarifa y el recargo actuales. */
  cost: RecordedCost | null
  /** null: sólo se comparó. otherVersion: quedó en un borrador distinto de la tarifa elegida, que no se puede editar. */
  saved: { tariffId: string; name: string; versionNumber: number; otherVersion: boolean } | null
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
