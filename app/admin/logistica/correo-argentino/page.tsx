import { redirect } from "next/navigation"

import { parsePlace } from "@/app/admin/sections/logistica/correo-argentino/places"
import { panelHref } from "@/lib/shipping/multicarrier/panel-places"

/** Dirección anterior del simulador: abre la misma herramienta dentro de Transportistas. */
export default async function AdminCorreoArgentinoSimulatorPage({ searchParams }: { searchParams: Promise<{ seccion?: string | string[] }> }) {
  const place = parsePlace((await searchParams).seccion)
  redirect(panelHref({ view: "correo", tool: place === "resumen" ? undefined : place }))
}
