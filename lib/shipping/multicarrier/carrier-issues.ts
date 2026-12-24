/** Por qué un transportista no cotiza en la vista previa y cómo se resuelve. */
export type CarrierIssue =
  | "simulator_disabled" | "no_tariff" | "invalid_tariff" | "no_coverage" | "weight_out_of_range" | "multiple_parcels"
  | "product_data" | "packaging" | "modality_unavailable" | "destination" | "integration" | "temporary" | "local_suspended"

/** Pestaña de Transportistas o página de Admin donde se corrige. */
export type IssueAction = { label: string; href: string } | { label: string; tab: "transportistas" | "cadeteria" }

const CORREO = "/admin/logistica/correo-argentino?seccion="

export const CARRIER_ISSUES: Record<CarrierIssue, { title: string; action: IssueAction | null }> = {
  simulator_disabled: { title: "Simulador desactivado", action: { label: "Activar el simulador", href: `${CORREO}resumen` } },
  no_tariff: { title: "Sin tarifario vigente", action: { label: "Generar tarifario", href: `${CORREO}tarifas` } },
  invalid_tariff: { title: "Tarifario inválido", action: { label: "Revisar tarifario", href: `${CORREO}tarifas` } },
  no_coverage: { title: "Destino sin cobertura", action: null },
  weight_out_of_range: { title: "Peso fuera de rango", action: null },
  multiple_parcels: { title: "Necesita más de un bulto", action: null },
  product_data: { title: "Producto sin medidas suficientes", action: { label: "Completar en Productos", href: "/admin/productos" } },
  packaging: { title: "Paquete fuera de los límites", action: null },
  modality_unavailable: { title: "Modalidad no disponible", action: { label: "Ver modalidades", tab: "transportistas" } },
  destination: { title: "Destino con datos que no coinciden", action: null },
  integration: { title: "Integración sin configurar", action: { label: "Abrir Configuración", href: "/admin/modificaciones" } },
  temporary: { title: "Sin respuesta por ahora", action: null },
  local_suspended: { title: "Cadetería suspendida", action: { label: "Ver calendario", tab: "cadeteria" } },
}
