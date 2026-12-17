import { NextResponse } from "next/server"

import { UUID_PATTERN, authorizeManualInvoicing, jsonError } from "@/lib/admin/manual-invoices-api"
import { buildManualVoucherPdf } from "@/lib/arca/manual-invoice-pdf"

export const runtime = "nodejs"

/**
 * PDF de la factura manual autorizada, de una de sus NC o la vista previa sin
 * validez fiscal de un borrador. Sólo lectura: nunca emite.
 * ?kind=invoice|credit_note|preview&note=<uuid>&download=1
 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authorizeManualInvoicing(request)
  if ("error" in auth) return auth.error
  const { id } = await params
  if (!UUID_PATTERN.test(id)) return jsonError("Factura inválida.")

  const url = new URL(request.url)
  const kind = url.searchParams.get("kind") ?? "invoice"
  if (kind !== "invoice" && kind !== "credit_note" && kind !== "preview") return jsonError("Comprobante inválido.")
  const noteId = url.searchParams.get("note")
  if (kind === "credit_note" && (!noteId || !UUID_PATTERN.test(noteId))) return jsonError("Nota de crédito inválida.")

  const result = await buildManualVoucherPdf(auth.admin, id, kind, kind === "credit_note" ? noteId : null)
  if (!result.ok) return jsonError(result.error, result.status)

  const disposition = url.searchParams.get("download") === "1" ? "attachment" : "inline"
  return new NextResponse(Buffer.from(result.pdf), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `${disposition}; filename="${result.filename}"`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  })
}
