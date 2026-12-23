export const CARRIERS_API = "/api/admin/logistics/carriers"
export const CARRIERS_TABS = [["transportistas", "Transportistas"], ["cadeteria", "Cadetería"], ["anuncios", "Barra de anuncios"], ["previa", "Vista previa del checkout"]] as const
export type CarriersTabId = (typeof CARRIERS_TABS)[number][0]
