import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { inflateSync } from "node:zlib"

import { generateInvoicePdf, type InvoicePdfOrder } from "./invoice-pdf"
import { buildFiscalArcaQrUrl } from "./qr"
import { buildFecaeRequestXml, parseConsultedVoucher, type FecaeRequest } from "./wsfe"

// Lo que viaja a ARCA, lo que ARCA informa y lo que se imprime describen al
// MISMO receptor: el PDF y el QR salen del receptor autorizado, nunca del
// destinatario del envío.

process.env.ARCA_CUIT = "20372812924"
const CUIT = 20111111112

const request: FecaeRequest = {
  pointOfSale: 3,
  voucherType: 11,
  voucherNumber: 8,
  voucherDate: "20261205",
  total: 1500,
  receiver: { docType: 80, docNumber: CUIT, vatCondition: 6 },
}

test("FECAESolicitar lleva el receptor resuelto; sin receptor no se arma el pedido", () => {
  const xml = buildFecaeRequestXml(request)
  assert.match(xml, /<ar:DocTipo>80<\/ar:DocTipo>\s*<ar:DocNro>20111111112<\/ar:DocNro>/)
  assert.match(xml, /<ar:CondicionIVAReceptorId>6<\/ar:CondicionIVAReceptorId>/)
  assert.match(xml, /<ar:MonId>PES<\/ar:MonId>/)
  assert.doesNotMatch(xml, /<ar:DocTipo>99<\/ar:DocTipo>/)
  assert.throws(() => buildFecaeRequestXml({ ...request, receiver: undefined as unknown as FecaeRequest["receiver"] }), /Falta el receptor fiscal/)
  assert.throws(() => buildFecaeRequestXml({ ...request, receiver: { docType: 80, docNumber: Number.NaN, vatCondition: 6 } }), /Falta el receptor fiscal/)
})

test("monotributo: el receptor nunca cambia el tipo; sólo Factura C o NC C asociada a Factura C", () => {
  // Un Responsable Inscripto identificado con CUIT recibe igualmente Factura C.
  for (const vatCondition of [1, 4, 5, 6]) {
    const xml = buildFecaeRequestXml({ ...request, receiver: { docType: 80, docNumber: CUIT, vatCondition } })
    assert.ok(xml.includes("<ar:CbteTipo>11</ar:CbteTipo>"), `condición ${vatCondition}: Factura C`)
    assert.ok(!xml.includes("<ar:Iva>") && !xml.includes("<ar:AlicIva>"), "sin IVA discriminado")
    assert.ok(xml.includes("<ar:ImpIVA>0.00</ar:ImpIVA>"))
  }
  const note = buildFecaeRequestXml({
    ...request, voucherType: 13, associatedVoucher: { voucherType: 11, pointOfSale: 3, voucherNumber: 7 },
  })
  assert.ok(note.includes("<ar:CbteTipo>13</ar:CbteTipo>"))
  const forbidden = [1, 6, 3, 8] as unknown as Array<FecaeRequest["voucherType"]>
  for (const voucherType of forbidden) {
    assert.throws(() => buildFecaeRequestXml({ ...request, voucherType }), /sólo emite Factura C/)
  }
  assert.throws(() => buildFecaeRequestXml({ ...request, voucherType: 13 }), /sólo emite Factura C/, "NC sin factura asociada")
  assert.throws(() => buildFecaeRequestXml({
    ...request, associatedVoucher: { voucherType: 11, pointOfSale: 3, voucherNumber: 7 },
  }), /sólo emite Factura C/, "Factura C con asociado")
})

test("FECompConsultar: receptor, moneda y condición se leen para conciliar", () => {
  const voucher = parseConsultedVoucher({
    CbteFch: "20261205", ImpTotal: "1500", CodAutorizacion: "75000000000008", FchVto: "20261215", Resultado: "A",
    DocTipo: "80", DocNro: "20111111112", MonId: "PES ", MonCotiz: "1", CondicionIVAReceptorId: "6",
  }, 3, 8, 11)
  assert.deepEqual(
    [voucher.docType, voucher.docNumber, voucher.currency, voucher.currencyRate, voucher.receiverVatCondition],
    [80, CUIT, "PES", 1, 6],
  )
  const withoutReceiver = parseConsultedVoucher({ CbteFch: "20261205", ImpTotal: "1500" }, 3, 8, 11)
  assert.deepEqual([withoutReceiver.docType, withoutReceiver.docNumber, withoutReceiver.receiverVatCondition], [null, null, null])
})

test("QR fiscal: tipo y número de documento del receptor autorizado", () => {
  const url = buildFiscalArcaQrUrl({
    environment: "production", issueDate: "2026-12-05", cuit: "20372812924", pointOfSale: 3, voucherType: 11,
    voucherNumber: 8, total: 1500, cae: "75000000000008", documentType: 80, documentNumber: CUIT,
  })
  assert.ok(url)
  const payload = JSON.parse(Buffer.from(new URL(url).searchParams.get("p") ?? "", "base64").toString("utf8")) as Record<string, unknown>
  assert.equal(payload.tipoDocRec, 80)
  assert.equal(payload.nroDocRec, CUIT)
  // El PDF arma el QR con el receptor autorizado (no con cliente_dni).
  const source = readFileSync("lib/arca/invoice-pdf.ts", "utf8")
  assert.match(source, /documentType: order\.receiver\.docType,\s*documentNumber: order\.receiver\.docNumber,/)
})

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
  return decoded.join("\n").toLowerCase()
}
const hex = (text: string) => Buffer.from(text, "latin1").toString("hex").toLowerCase()

const order: InvoicePdfOrder = {
  id: 12,
  total: 1500,
  // Destinatario del ENVÍO: no es el receptor fiscal.
  cliente_nombre: "Destinatario Distinto",
  cliente_dni: "40999888",
  invoice_number: 8,
  invoice_point: 3,
  invoice_cae: "75000000000008",
  invoice_cae_due: "2026-12-15",
  invoice_created_at: "2026-12-05T12:00:00.000Z",
  arca_environment: "production",
  receiver: { docType: 80, docNumber: CUIT, name: "Compañía Ñandú S.A.", vatCondition: 6 },
  orden_items: [{ cantidad: 1, precio: 1500, productos: { nombre: "Trípode" } }],
}

test("PDF: imprime el receptor autorizado (razón social, CUIT, condición IVA), no el destinatario del envío", async () => {
  const content = await pdfContent(order)
  assert.ok(content.includes(hex("DATOS DEL RECEPTOR")))
  assert.ok(content.includes(hex("Compañía Ñandú S.A.")), "razón social con tildes y ñ")
  assert.ok(content.includes(hex("CUIT: 20-11111111-2")))
  assert.ok(content.includes(hex("Condición frente al IVA: Responsable Monotributo")))
  assert.ok(!content.includes(hex("Destinatario Distinto")), "el destinatario del envío no figura como receptor")
  assert.ok(!content.includes(hex("40999888")))

  const anonymous = await pdfContent({ ...order, receiver: { docType: 99, docNumber: 0, name: null, vatCondition: 5 } })
  assert.ok(anonymous.includes(hex("Consumidor final")))
  assert.ok(anonymous.includes(hex("Documento: Sin identificar")))
  // RG 1415, Anexo II, Ap. A, Título II, inc. d) (según RG 5866/2026): leyenda para todo consumidor final.
  assert.ok(anonymous.includes(hex("A CONSUMIDOR FINAL")), "consumidor final anónimo: leyenda")
  const identified = await pdfContent({ ...order, receiver: { docType: 96, docNumber: 30111222, name: "Lucía Ñandú", vatCondition: 5 } })
  assert.ok(identified.includes(hex("A CONSUMIDOR FINAL")), "consumidor final con DNI: leyenda")
  assert.ok(!content.includes(hex("A CONSUMIDOR FINAL")), "Responsable Monotributo: sin la leyenda")
})

test("PDF determinista: el mismo comprobante genera los mismos bytes aunque pase el tiempo (idempotencia del correo)", async () => {
  const { createHash } = await import("node:crypto")
  const hash = async () => createHash("sha256").update(await generateInvoicePdf(order)).digest("hex")
  const first = await hash()
  await new Promise((resolve) => setTimeout(resolve, 1200))
  assert.equal(await hash(), first, "1,2 s después: mismo hash")
  // Los metadatos llevan la fecha de autorización del comprobante, no la de generación.
  const { PDFDocument } = await import("pdf-lib")
  const loaded = await PDFDocument.load(await generateInvoicePdf(order), { updateMetadata: false })
  assert.equal(loaded.getCreationDate()?.toISOString(), order.invoice_created_at)
  assert.equal(loaded.getModificationDate()?.toISOString(), order.invoice_created_at)
})
