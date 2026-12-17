import type { Metadata } from "next"

import { AdminFacturacionManual } from "@/app/admin/sections/facturacion-manual/admin-facturacion-manual"

export const metadata: Metadata = { title: "Facturación manual" }

export default function AdminManualBillingPage() {
  return <AdminFacturacionManual />
}
