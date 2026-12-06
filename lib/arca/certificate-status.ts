import type { ArcaConfigurationStatus } from "./configuration.ts"

/**
 * Vencimiento del certificado ARCA (WSAA). Sin renovación automática: la
 * renovación exige generar un CSR y cargar el certificado nuevo en ARCA,
 * que es una tarea humana (docs/arca/ACTIVACION-PRODUCCION.md).
 *
 * Umbrales de aviso: 30, 15 y 7 días. No expone el certificado ni el CUIT.
 */

export const CERTIFICATE_ALERT_THRESHOLDS_DAYS = [30, 15, 7] as const

export type ArcaCertificateState = "valid" | "expiring" | "expired" | "config_error"

export interface ArcaCertificateStatus {
  state: ArcaCertificateState
  /** Días enteros que faltan (negativo si ya venció); null sin fecha. */
  daysRemaining: number | null
  /** Umbral alcanzado (30, 15 o 7); null fuera de los umbrales. */
  threshold: (typeof CERTIFICATE_ALERT_THRESHOLDS_DAYS)[number] | null
  expiresAt: string | null
  label: string
  message: string
}

const DAY_MS = 24 * 60 * 60 * 1000

const STATE_LABELS: Readonly<Record<ArcaCertificateState, string>> = {
  valid: "Vigente",
  expiring: "Próximo a vencer",
  expired: "Vencido",
  config_error: "Error de configuración",
}

function formatDate(value: string) {
  return new Intl.DateTimeFormat("es-AR", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    timeZone: "America/Argentina/Buenos_Aires",
  }).format(new Date(value))
}

export function arcaCertificateStatus(
  status: Pick<ArcaConfigurationStatus, "certificateExpiresAt" | "certificateType"> | null,
  now: number = Date.now(),
): ArcaCertificateStatus {
  const expiresAt = status?.certificateExpiresAt ?? null
  const expiresMs = expiresAt ? new Date(expiresAt).getTime() : Number.NaN
  if (!status?.certificateType || !expiresAt || !Number.isFinite(expiresMs)) {
    return {
      state: "config_error",
      daysRemaining: null,
      threshold: null,
      expiresAt: null,
      label: STATE_LABELS.config_error,
      message: "No se pudo leer un certificado ARCA válido. Revisá la configuración del servidor.",
    }
  }

  if (expiresMs <= now) {
    return {
      state: "expired",
      daysRemaining: Math.floor((expiresMs - now) / DAY_MS),
      threshold: null,
      expiresAt,
      label: STATE_LABELS.expired,
      message: `El certificado ARCA venció el ${formatDate(expiresAt)}. No se pueden emitir comprobantes hasta renovarlo.`,
    }
  }

  const daysRemaining = Math.ceil((expiresMs - now) / DAY_MS)
  const threshold = [...CERTIFICATE_ALERT_THRESHOLDS_DAYS].reverse().find((days) => daysRemaining <= days) ?? null
  if (threshold === null) {
    return {
      state: "valid",
      daysRemaining,
      threshold: null,
      expiresAt,
      label: STATE_LABELS.valid,
      message: `El certificado ARCA vence el ${formatDate(expiresAt)}.`,
    }
  }

  return {
    state: "expiring",
    daysRemaining,
    threshold,
    expiresAt,
    label: STATE_LABELS.expiring,
    message: `El certificado ARCA vence el ${formatDate(expiresAt)} (${daysRemaining === 1 ? "falta 1 día" : `faltan ${daysRemaining} días`}). Renovalo antes de esa fecha.`,
  }
}
