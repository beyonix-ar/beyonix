import type { PanelPlace } from "./panel-places.ts"

/** Por qué un transportista no cotiza en el simulador y cómo se resuelve. */
export type CarrierIssue =
  | "simulator_disabled" | "no_tariff" | "invalid_tariff" | "no_coverage" | "weight_out_of_range" | "multiple_parcels"
  | "product_data" | "packaging" | "modality_unavailable" | "destination" | "geography" | "integration" | "temporary" | "local_suspended" | "not_sold"

/** Lugar del panel de Transportistas u otra página de Admin donde se corrige. */
export type IssueAction = { label: string; href: string } | { label: string; place: PanelPlace }

const correo = (label: string, tool: string): IssueAction => ({ label, place: { view: "correo", tool } })

export const CARRIER_ISSUES: Record<CarrierIssue, { title: string; action: IssueAction | null }> = {
  simulator_disabled: { title: "Simulación desactivada", action: correo("Activar la simulación", "resumen") },
  no_tariff: { title: "Sin tarifario vigente", action: correo("Generar tarifario", "tarifas") },
  invalid_tariff: { title: "Tarifario inválido", action: correo("Revisar tarifario", "tarifas") },
  no_coverage: { title: "Destino sin cobertura", action: null },
  weight_out_of_range: { title: "Peso fuera de rango", action: null },
  multiple_parcels: { title: "Necesita más de un bulto", action: null },
  product_data: { title: "Producto sin medidas suficientes", action: { label: "Completar en Productos", href: "/admin/productos" } },
  packaging: { title: "Paquete fuera de los límites", action: null },
  modality_unavailable: { title: "Modalidad no disponible", action: { label: "Ver modalidades", place: { view: "andreani" } } },
  destination: { title: "Destino con datos que no coinciden", action: null },
  geography: { title: "Destino sin comprobar", action: correo("Agregarlo como excepción", "zonas") },
  integration: { title: "Integración sin configurar", action: { label: "Ver integración", place: { view: "andreani" } } },
  temporary: { title: "Sin respuesta por ahora", action: null },
  local_suspended: { title: "Cadetería suspendida", action: { label: "Ver excepciones", place: { view: "beyonix", tool: "excepciones" } } },
  not_sold: { title: "No se ofrece en la tienda", action: { label: "Ver transportistas", place: { view: "transportistas" } } },
}
