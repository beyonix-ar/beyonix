import type { AdminNotification } from "../admin/admin-notification-rules.ts"
import type { ArcaCertificateStatus } from "./certificate-status.ts"

/**
 * Alertas fiscales de la campana de Admin (Admin y Super Admin):
 *
 * - Configuración ARCA inválida, sólo cuando ARCA se espera operativo (hay
 *   variables ARCA cargadas, el kill switch o el control automático están
 *   activos). Con ARCA apagado a propósito (sin ninguna variable) no avisa.
 * - Vencimiento del certificado (30, 15, 7 días y vencido).
 * - Correos de comprobantes fallidos o en revisión.
 * - Obligaciones fiscales pendientes que la campana no ve por pedido: misma
 *   fuente que el listado y el contador de Facturación
 *   (admin_pending_fiscal_obligations, sin tope de 500). Las de pedidos que la
 *   campana ya cargó generan su tarea por pedido ("Emitir/Revisar factura");
 *   acá sólo se cuentan las demás, para no duplicarlas.
 */
export interface ArcaFiscalAlertSummary {
  certificate: Pick<ArcaCertificateStatus, "state" | "threshold" | "expiresAt" | "label" | "message">
  configuration: {
    /** ARCA debería poder emitir (no está apagado a propósito). */
    expected: boolean
    valid: boolean
  }
  /** Correos de comprobantes que agotaron los reintentos, sin destinatario o en revisión. */
  failedEmails: number
  /** Pedidos con obligación fiscal pendiente (sin CAE, fuera de "procesando", sin pedidos de prueba). */
  pendingObligationOrderIds: number[]
}

const ARCA_CONFIGURATION_VARIABLES = ["ARCA_ENV", "ARCA_CUIT", "ARCA_PTO_VTA", "ARCA_CERT", "ARCA_PRIVATE_KEY"] as const

/** ¿ARCA se espera operativo? false sólo si está apagado a propósito. */
export function isArcaOperationallyExpected(
  env: { readonly [key: string]: string | undefined },
  { autoInvoicingEnabled, controlEnabled }: { autoInvoicingEnabled: boolean; controlEnabled: boolean },
) {
  return autoInvoicingEnabled || controlEnabled ||
    ARCA_CONFIGURATION_VARIABLES.some((name) => Boolean(env[name]?.trim()))
}

const FACTURACION_URL = "/admin/facturacion"

export function buildArcaFiscalNotifications(
  summary: ArcaFiscalAlertSummary,
  { now = new Date().toISOString(), coveredOrderIds = new Set<number>() }:
    { now?: string; coveredOrderIds?: ReadonlySet<number> } = {},
): AdminNotification[] {
  const notifications: AdminNotification[] = []
  const { certificate } = summary

  if (summary.configuration.expected && !summary.configuration.valid) {
    notifications.push({
      id: "arca-configuration",
      type: "invoice",
      eventKey: "arca-configuration:error",
      eventAt: now,
      title: "Configuración ARCA con errores",
      body: "No se pueden emitir Facturas C ni Notas de Crédito C hasta corregir la configuración del servidor.",
      actionLabel: "Revisar ARCA",
      actionUrl: FACTURACION_URL,
      isRead: false,
      kind: "action",
      priority: "attention",
    })
  }

  if (certificate.state === "expiring" || certificate.state === "expired") {
    notifications.push({
      id: "arca-certificate",
      type: "invoice",
      // Cada umbral (30, 15, 7) y el vencimiento vuelven a avisar aunque se haya leído el anterior.
      eventKey: `arca-certificate:${certificate.state}:${certificate.threshold ?? "none"}:${certificate.expiresAt ?? ""}`,
      eventAt: now,
      title: certificate.state === "expired" ? "Certificado ARCA vencido" : "Certificado ARCA próximo a vencer",
      body: certificate.message,
      actionLabel: "Revisar ARCA",
      actionUrl: FACTURACION_URL,
      isRead: false,
      kind: "action",
      priority: certificate.state === "expired" || certificate.threshold === 7 ? "attention" : undefined,
    })
  }

  if (summary.failedEmails > 0) {
    notifications.push({
      id: "arca-voucher-emails",
      type: "invoice",
      eventKey: `arca-voucher-emails:${summary.failedEmails}`,
      eventAt: now,
      title: summary.failedEmails === 1
        ? "1 comprobante sin enviar por correo"
        : `${summary.failedEmails} comprobantes sin enviar por correo`,
      body: "El comprobante está autorizado y disponible para descarga; falló el envío al cliente.",
      actionLabel: "Revisar envíos",
      actionUrl: FACTURACION_URL,
      isRead: false,
      kind: "action",
    })
  }

  const uncovered = [...new Set(summary.pendingObligationOrderIds)]
    .filter((orderId) => !coveredOrderIds.has(orderId))
    .sort((left, right) => left - right)
  if (uncovered.length > 0) {
    notifications.push({
      id: "arca-fiscal-obligations",
      type: "invoice",
      eventKey: `arca-fiscal-obligations:${uncovered.length}:${uncovered[uncovered.length - 1]}`,
      eventAt: now,
      title: uncovered.length === 1
        ? "1 venta con Factura C pendiente"
        : `${uncovered.length} ventas con Factura C pendiente`,
      body: "Ventas fuera de los pedidos recientes que siguen sin comprobante fiscal.",
      actionLabel: "Revisar facturación",
      actionUrl: FACTURACION_URL,
      isRead: false,
      kind: "action",
    })
  }

  return notifications
}

export const ARCA_FISCAL_ALERTS_UNAVAILABLE: Omit<AdminNotification, "eventAt"> = {
  id: "arca-fiscal-alerts:unavailable",
  type: "invoice",
  eventKey: "arca-fiscal-alerts:unavailable",
  title: "No se pudo verificar el estado fiscal",
  body: "Revisá Facturación: no se pudieron consultar la configuración ARCA, las facturas pendientes ni los envíos de comprobantes.",
  actionLabel: "Revisar facturación",
  actionUrl: FACTURACION_URL,
  isRead: false,
  kind: "action",
}
