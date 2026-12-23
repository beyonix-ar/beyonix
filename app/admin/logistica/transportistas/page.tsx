import type { Metadata } from "next"

import { AdminCarriers } from "@/app/admin/sections/logistica/transportistas/admin-carriers"

export const metadata: Metadata = { title: "Transportistas" }

export default function AdminCarriersPage() {
  return <AdminCarriers />
}
