import type { Metadata } from "next"

import { AdminCorreoSimulator } from "@/app/admin/sections/logistica/correo-argentino/admin-correo-simulator"

export const metadata: Metadata = { title: "Correo Argentino · Simulador" }

export default function AdminCorreoArgentinoSimulatorPage() {
  return <AdminCorreoSimulator />
}
