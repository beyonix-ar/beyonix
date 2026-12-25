import type { Metadata } from "next"

import { AdminCarriers } from "@/app/admin/sections/logistica/transportistas/admin-carriers"
import { parsePanelPlace } from "@/lib/shipping/multicarrier/panel-places"

export const metadata: Metadata = { title: "Transportistas" }

export default async function AdminCarriersPage({ searchParams }: { searchParams: Promise<{ seccion?: string | string[]; herramienta?: string | string[] }> }) {
  const { seccion, herramienta } = await searchParams
  return <AdminCarriers initialPlace={parsePanelPlace(seccion, herramienta)} />
}
