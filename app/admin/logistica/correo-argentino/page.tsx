import type { Metadata } from "next"

import { AdminCorreoSimulator } from "@/app/admin/sections/logistica/correo-argentino/admin-correo-simulator"
import { parsePlace } from "@/app/admin/sections/logistica/correo-argentino/places"

export const metadata: Metadata = { title: "Correo Argentino · Simulador" }

export default async function AdminCorreoArgentinoSimulatorPage({ searchParams }: { searchParams: Promise<{ seccion?: string | string[] }> }) {
  return <AdminCorreoSimulator initialPlace={parsePlace((await searchParams).seccion)} />
}
