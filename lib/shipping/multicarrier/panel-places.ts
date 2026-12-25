/**
 * Lugares del panel Logística → Transportistas. Sin "use client": la página
 * (servidor), los avisos y el panel (cliente) comparten estas definiciones.
 */
export const PANEL_TABS = [["transportistas", "Transportistas"], ["anuncios", "Barra de anuncios"], ["simulador", "Simulador de envíos"]] as const
export type PanelTab = (typeof PANEL_TABS)[number][0]
/** Configuración de cada operador: se abre dentro de la pestaña Transportistas. */
export const CARRIER_VIEWS = ["andreani", "correo", "beyonix"] as const
export type CarrierView = (typeof CARRIER_VIEWS)[number]
export type PanelView = PanelTab | CarrierView
export interface PanelPlace { view: PanelView; /** Sección dentro de la configuración de un operador. */ tool?: string }

export const isCarrierView = (view: PanelView): view is CarrierView => (CARRIER_VIEWS as readonly string[]).includes(view)
export const tabOf = (view: PanelView): PanelTab => (isCarrierView(view) ? "transportistas" : view)

const PANEL_PATH = "/admin/logistica/transportistas"
/** Nombres anteriores de las pestañas: los enlaces guardados siguen abriendo lo mismo. */
const OLD_VIEWS: Record<string, PanelPlace> = { cadeteria: { view: "beyonix", tool: "horarios" }, previa: { view: "simulador" }, "correo-argentino": { view: "correo" } }

/** Lo que no se vende sólo aparece en la simulación experimental. */
export const simulatorPlace = ({ status }: { status: string }): PanelPlace => (status === "active" ? { view: "simulador" } : { view: "simulador", tool: "experimental" })

export function panelQuery({ view, tool }: PanelPlace) {
  return view === "transportistas" ? "" : `?seccion=${view}${tool ? `&herramienta=${encodeURIComponent(tool)}` : ""}`
}
export const panelHref = (place: PanelPlace) => `${PANEL_PATH}${panelQuery(place)}`

/** `?seccion=&herramienta=` de un enlace directo; un valor desconocido abre el inicio del panel. */
export function parsePanelPlace(view: unknown, tool?: unknown): PanelPlace {
  if (typeof view !== "string") return { view: "transportistas" }
  const known = [...PANEL_TABS.map(([value]) => value), ...CARRIER_VIEWS].find((value) => value === view)
  if (!known) return Object.hasOwn(OLD_VIEWS, view) ? OLD_VIEWS[view] : { view: "transportistas" }
  return known !== "transportistas" && known !== "anuncios" && typeof tool === "string" && /^[a-z]{1,20}$/.test(tool) ? { view: known, tool } : { view: known }
}
