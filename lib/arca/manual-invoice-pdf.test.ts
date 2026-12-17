import assert from "node:assert/strict"
import test from "node:test"
import { inflateSync } from "node:zlib"

import { generateInvoicePdf, invoicePdfFilename, type InvoicePdfOrder } from "./invoice-pdf"
import { manualInvoiceAddressLines, manualInvoicePdfOrder } from "./manual-invoice-pdf"
import type { ManualCreditNoteRow, ManualInvoiceItemRow, ManualInvoiceRow } from "./manual-invoice"

// Comprobantes de facturación manual con la MISMA plantilla de la tienda:
// referencia de la venta externa en lugar del pedido, domicilio opcional,
// vista previa sin validez fiscal y NC asociada.

process.env.ARCA_CUIT = "20372812924"

const invoice: ManualInvoiceRow = {
  id: "5b0c2a52-8a1f-4c55-9a52-3a0c4f1e2d11", invoice_code: 12, status: "authorized", sale_mode: "new_sale",
  stock_effect: "consume", sale_date: "2026-12-17", channel: "whatsapp", channel_label: null, payment_method: "transfer",
  payment_label: null, notes: null, receiver_doc_type: 96, receiver_doc_number: 30111222, receiver_name: "Lucía Ñandú",
  receiver_vat_condition: 5, receiver_email: "lucia@example.com", include_address: false, address_street: null,
  address_number: null, address_floor: null, address_apartment: null, address_locality: null, address_province: null,
  address_postal_code: null, subtotal: 31000, discount_total: 1000, total: 30000, version: 1, confirmed_at: "2026-12-17T15:00:00Z",
  discarded_at: null, discard_reason: null, invoice_attempts: 1, invoice_error: null, block_reason: null, requested_point: 3,
  requested_number: 8, requested_date: "20261217", arca_environment: "production", voucher_point: 3, voucher_type: 11,
  voucher_number: 8, cae: "86390927873264", cae_due: "2026-12-27", authorized_at: "2026-12-17T15:00:00Z",
  created_at: "2026-12-17T14:00:00Z", updated_at: "2026-12-17T15:00:00Z",
}

const items: ManualInvoiceItemRow[] = [
  { id: 1, position: 1, kind: "catalog", product_id: 1, variant_id: 2, external_sale_id: null, description: "Cámara", variant_name: "Negra", sku: "CAM-N", quantity: 2, unit_price: 15000, discount_amount: 1000, line_total: 29000 },
  { id: 2, position: 2, kind: "custom", product_id: null, variant_id: null, external_sale_id: null, description: "Instalación a domicilio", variant_name: null, sku: null, quantity: 1, unit_price: 1000, discount_amount: 0, line_total: 1000 },
]

async function pdfContent(order: InvoicePdfOrder) {
  const raw = Buffer.from(await generateInvoicePdf(order)).toString("latin1")
  const decoded: string[] = []
  for (const match of raw.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
    try {
      decoded.push(inflateSync(Buffer.from(match[1], "latin1")).toString("latin1"))
    } catch {
      decoded.push(match[1])
    }
  }
  return { content: decoded.join("\n").toLowerCase(), images: raw.match(/\/Subtype\s*\/Image/g)?.length ?? 0 }
}
const hex = (text: string) => Buffer.from(text, "latin1").toString("hex").toLowerCase()

test("factura manual autorizada: referencia de la venta externa, sin pedido, con QR fiscal y descuento conciliado", async () => {
  const order = manualInvoicePdfOrder(invoice, items)
  assert.equal(order.reference_text, "Venta externa: FM-000012")
  assert.deepEqual(order.address_lines, ["Domicilio:", "No informado"])
  assert.equal(order.total, 30000)
  const { content, images } = await pdfContent(order)
  assert.ok(content.includes(hex("Venta externa: FM-000012")))
  assert.ok(!content.includes(hex("Pedido: BX-")))
  assert.ok(content.includes(hex("Lucía Ñandú")))
  assert.ok(content.includes(hex("Descuento aplicado")), "la suma de ítems supera el total: se concilia con la línea de descuento")
  assert.equal(images, 1, "producción: QR fiscal")
  assert.equal(invoicePdfFilename(order), "Factura-BEYONIX-0003-00000008.pdf")
})

test("domicilio incluido: se imprime el del receptor", async () => {
  const withAddress: ManualInvoiceRow = {
    ...invoice, include_address: true, address_street: "Bv. Oroño", address_number: "1234", address_floor: "3",
    address_apartment: "B", address_locality: "Rosario", address_province: "Santa Fe", address_postal_code: "2000",
  }
  assert.deepEqual(manualInvoiceAddressLines(withAddress), [
    "Domicilio:", "Dirección: Bv. Oroño 1234", "Piso: 3    Dpto: B", "Rosario, Santa Fe", "CP: 2000",
  ])
  const { content } = await pdfContent(manualInvoicePdfOrder(withAddress, items))
  assert.ok(content.includes(hex("Rosario, Santa Fe")))
})

test("vista previa: sin número, sin CAE, sin QR y con marca de agua sin validez fiscal", async () => {
  const draft: ManualInvoiceRow = { ...invoice, status: "draft", voucher_point: null, voucher_number: null, cae: null, cae_due: null, authorized_at: null, requested_point: null, requested_number: null, arca_environment: null }
  const order = manualInvoicePdfOrder(draft, items, { preview: true })
  assert.equal(order.preview, true)
  const { content, images } = await pdfContent(order)
  assert.equal(images, 0)
  assert.ok(content.includes(hex("VISTA PREVIA - SIN VALIDEZ FISCAL")))
  assert.ok(content.includes(hex("BORRADOR")))
  assert.ok(!content.includes(hex("86390927873264")))
})

test("nota de crédito manual: asociada a la Factura C, receptor de la NC e importe parcial", async () => {
  const note: ManualCreditNoteRow = {
    id: "8d0c2a52-8a1f-4c55-9a52-3a0c4f1e2d12", credit_note_code: 1, manual_invoice_id: invoice.id, status: "authorized",
    amount: 5000, reason: "Devolución parcial", receiver_doc_type: 96, receiver_doc_number: 30111222, receiver_name: "Lucía Ñandú",
    receiver_vat_condition: 5, error: null, block_reason: null, requested_point: 3, requested_number: 2, requested_date: "20261218",
    arca_environment: "production", voucher_point: 3, voucher_number: 2, cae: "86390927873265", cae_due: "2026-12-28",
    authorized_at: "2026-12-18T15:00:00Z", created_at: "2026-12-18T14:00:00Z",
  }
  const order = manualInvoicePdfOrder(invoice, items, { creditNote: note })
  assert.equal(order.voucher_type, 13)
  assert.deepEqual(order.credit_note_for_invoice, { point: 3, number: 8 })
  assert.equal(order.total, 5000)
  const { content } = await pdfContent(order)
  assert.ok(content.includes(hex("Crédito parcial sobre Factura C")))
  assert.equal(invoicePdfFilename(order), "Nota-Credito-BEYONIX-0003-00000002.pdf")
})

test("pedido web: sin los campos nuevos la plantilla sigue mostrando el pedido y la entrega", async () => {
  const { content } = await pdfContent({
    id: 12, total: 900, invoice_number: 74, invoice_point: 1, invoice_cae: "86390927873264", invoice_cae_due: "2026-10-05",
    invoice_created_at: "2026-09-25T12:26:29.294Z", arca_environment: "homologation",
    receiver: { docType: 99, docNumber: 0, name: null, vatCondition: 5 },
    orden_items: [{ cantidad: 1, precio: 900, productos: { nombre: "Trípode" } }],
  })
  assert.ok(content.includes(hex("Pedido: BX-1012")))
  assert.ok(content.includes(hex("Entrega:")))
  assert.ok(!content.includes(hex("VISTA PREVIA")))
})
