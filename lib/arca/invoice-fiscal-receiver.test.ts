import assert from "node:assert/strict"
import test from "node:test"
import type { PGlite } from "@electric-sql/pglite"

import { CONSUMER_FINAL_IDENTIFICATION_THRESHOLD } from "./fiscal-receiver.ts"
import { processArcaInvoice } from "./invoice-automation.ts"
import {
  FakeArca,
  confirmOrder,
  insertOrder,
  loadOrder,
  rpcClient,
  setupInvoicingDb,
} from "./fixtures/arca-invoicing-db.ts"

// Receptor fiscal de punta a punta: lo que se resuelve es lo que se graba,
// lo que viaja a ARCA (FECAESolicitar) y lo que se concilia. Sin datos
// obligatorios no se contacta a ARCA y la obligación queda bloqueada.

const POINT = 3
const CUIT = 20111111112
const ADMIN = "00000000-0000-4000-8000-0000000000aa"
const BUYER = "00000000-0000-4000-8000-0000000000bb"
const now = () => new Date("2026-12-05T15:00:00-03:00")
const options = (arca: FakeArca, extra: Record<string, unknown> = {}) => ({ gateway: arca, pointOfSale: POINT, now, ...extra })

async function seedProfiles(db: PGlite, buyer: { nombre: string | null; dni: string | null }) {
  await db.query("insert into profiles (id, rol) values ($1, 'admin')", [ADMIN])
  await db.query("insert into profiles (id, nombre, dni, email, rol) values ($1, $2, $3, 'cliente@example.com', 'cliente')",
    [BUYER, buyer.nombre, buyer.dni])
}

async function paidOrder(db: PGlite, total: number, paymentMethod = "mercadopago") {
  const id = await insertOrder(db, { total, payment_method_id: paymentMethod, usuario_id: BUYER })
  await confirmOrder(db, id, paymentMethod === "transferencia" ? "confirmado" : "approved")
  return id
}

async function setReceiver(db: PGlite, orderId: number, docType: number, docNumber: number, name: string, vatCondition: number) {
  await db.query("select * from set_order_fiscal_receiver($1, $2, $3, $4, $5, 'Solicitado por el cliente', $6)",
    [orderId, docType, docNumber, name, vatCondition, ADMIN])
}

test("consumidor final anónimo: comprador sin DNI y total bajo el tope -> 99/0/5 grabado y enviado", async () => {
  const db = await setupInvoicingDb()
  const arca = new FakeArca(POINT)
  try {
    await seedProfiles(db, { nombre: "Ana", dni: null })
    const id = await paidOrder(db, 1000)
    const result = await processArcaInvoice(rpcClient(db), options(arca, { orderId: id, manual: true }))
    assert.equal(result.status, "authorized")
    assert.deepEqual(arca.requested[0].receiver, { docType: 99, docNumber: 0, vatCondition: 5 })
    const order = await loadOrder(db, id)
    assert.equal(Number(order.invoice_receiver_doc_type), 99)
    assert.equal(Number(order.invoice_receiver_doc_number), 0)
    assert.equal(order.invoice_receiver_name, null)
    assert.equal(order.invoice_receiver_source, "anonymous")
  } finally {
    await db.close()
  }
})

test("consumidor final identificado con el perfil del comprador, nunca con el destinatario del envío", async () => {
  const db = await setupInvoicingDb()
  const arca = new FakeArca(POINT)
  try {
    await seedProfiles(db, { nombre: "José Peña", dni: "30.111.222" })
    const id = await paidOrder(db, 2500, "transferencia")
    await db.query("update ordenes set cliente_nombre='Destinatario Distinto', cliente_dni='40999888' where id=$1", [id])
    assert.equal((await processArcaInvoice(rpcClient(db), options(arca, { orderId: id, manual: true }))).status, "authorized")
    assert.deepEqual(arca.requested[0].receiver, { docType: 96, docNumber: 30111222, vatCondition: 5 })
    const order = await loadOrder(db, id)
    assert.equal(order.invoice_receiver_name, "José Peña")
    assert.equal(order.invoice_receiver_source, "buyer_profile")
  } finally {
    await db.close()
  }
})

test("CUIT con condición frente al IVA informada por Admin -> se envía 80/CUIT/condición", async () => {
  const db = await setupInvoicingDb()
  const arca = new FakeArca(POINT)
  try {
    await seedProfiles(db, { nombre: "Ana", dni: "30111222" })
    const id = await paidOrder(db, 1800, "customer_credit")
    await setReceiver(db, id, 80, CUIT, "Compañía Ñandú S.A.", 6)
    assert.equal((await processArcaInvoice(rpcClient(db), options(arca, { orderId: id, manual: true }))).status, "authorized")
    assert.deepEqual(arca.requested[0].receiver, { docType: 80, docNumber: CUIT, vatCondition: 6 })
    const order = await loadOrder(db, id)
    assert.equal(order.invoice_receiver_name, "Compañía Ñandú S.A.")
    assert.equal(order.invoice_receiver_source, "admin")
    // Captura inmutable con CAE: ni Admin ni un UPDATE directo la cambian.
    await assert.rejects(setReceiver(db, id, 80, CUIT, "Otra", 6), /INVOICE_ALREADY_AUTHORIZED/)
    await assert.rejects(db.query("update ordenes set invoice_receiver_name='Otra' where id=$1", [id]), /INVOICE_RECEIVER_IMMUTABLE/)
  } finally {
    await db.close()
  }
})

test("MP, transferencia, saldo y pago combinado: el receptor no depende del medio de pago", async () => {
  const db = await setupInvoicingDb()
  const arca = new FakeArca(POINT)
  try {
    await seedProfiles(db, { nombre: "Lucía", dni: "28123456" })
    for (const method of ["mercadopago", "transferencia", "customer_credit", "mixed"]) {
      const id = await paidOrder(db, 900, method)
      assert.equal((await processArcaInvoice(rpcClient(db), options(arca, { orderId: id, manual: true }))).status, "authorized", method)
    }
    assert.equal(arca.requested.length, 4)
    for (const request of arca.requested) assert.deepEqual(request.receiver, { docType: 96, docNumber: 28123456, vatCondition: 5 })
  } finally {
    await db.close()
  }
})

test("RG 5866/2026: desde el tope sin identificación se bloquea sin contactar a ARCA; con DNI se emite", async () => {
  const db = await setupInvoicingDb()
  const arca = new FakeArca(POINT)
  try {
    await seedProfiles(db, { nombre: "Ana", dni: null })
    const id = await paidOrder(db, CONSUMER_FINAL_IDENTIFICATION_THRESHOLD)
    const client = rpcClient(db)
    const blocked = await processArcaInvoice(client, options(arca, { orderId: id, manual: true }))
    assert.equal(blocked.status, "failed")
    assert.equal(blocked.status === "failed" && blocked.blockReason, "fiscal_data_required")
    assert.equal(blocked.status === "failed" && blocked.willRetry, false)
    assert.equal(arca.requests, 0, "no se pidió CAE")
    let order = await loadOrder(db, id)
    assert.equal(order.invoice_status, "error")
    assert.equal(order.invoice_block_reason, "fiscal_data_required")
    assert.equal(order.invoice_next_attempt_at, null, "no se reintenta sola")
    assert.equal(order.invoice_requested_number, null, "no se reservó número")
    const events = await db.query("select action from order_audit_events where order_id=$1 and action='arca_invoice_blocked'", [id])
    assert.equal(events.rows.length, 1)

    // El DNI alcanza desde el tope (RG 5866/2026); el anónimo no.
    await assert.rejects(setReceiver(db, id, 99, 0, "", 5), /RECEIVER_IDENTIFICATION_REQUIRED|RECEIVER_NAME/)
    await setReceiver(db, id, 96, 30111222, "Ana Pérez", 5)
    order = await loadOrder(db, id)
    assert.equal(order.invoice_block_reason, null, "vuelve a la cola")
    assert.ok(order.invoice_next_attempt_at)
    assert.equal((await processArcaInvoice(client, options(arca, { orderId: id, manual: true }))).status, "authorized")
    assert.deepEqual(arca.requested[0].receiver, { docType: 96, docNumber: 30111222, vatCondition: 5 })
    assert.ok(arca.requested.every((request) => (request.voucherType ?? 11) === 11), "siempre Factura C")
  } finally {
    await db.close()
  }
})

async function checkoutOrder(
  db: PGlite,
  total: number,
  billing: [kind: string, docType: number, docNumber: number, name: string, vatCondition: number],
  paymentMethod = "mercadopago",
  userId: string | null = null,
) {
  const { rows } = await db.query<{ id: number }>(
    `insert into ordenes (estado, payment_status, financial_status, payment_method_id, total, usuario_id,
       billing_kind, billing_doc_type, billing_doc_number, billing_name, billing_vat_condition)
     values ('pendiente', 'pending', 'pending_payment', $1, $2, $3, $4, $5, $6, $7, $8) returning id`,
    [paymentMethod, total, userId, ...billing],
  )
  const id = Number(rows[0].id)
  await confirmOrder(db, id, paymentMethod === "transferencia" ? "confirmado" : "approved")
  return id
}

test("checkout: lo que pidió el cliente (invitado o registrado, todos los medios) es lo que se factura", async () => {
  const db = await setupInvoicingDb()
  const arca = new FakeArca(POINT)
  try {
    // El perfil dice otra cosa: el cron nunca sustituye lo pedido en el checkout.
    await seedProfiles(db, { nombre: "Perfil Distinto", dni: "28123456" })
    const cuit = ["cuit", 80, CUIT, "Compañía Ñandú S.A.", 1] as const
    for (const method of ["mercadopago", "transferencia", "customer_credit", "mixed"]) {
      const id = await checkoutOrder(db, 1200, [...cuit], method, BUYER)
      assert.equal((await processArcaInvoice(rpcClient(db), options(arca, { orderId: id, manual: true }))).status, "authorized", method)
      const order = await loadOrder(db, id)
      assert.equal(order.invoice_receiver_source, "checkout")
      assert.equal(order.invoice_receiver_name, "Compañía Ñandú S.A.")
    }
    // Invitado, consumidor final desde el tope: DNI del checkout.
    const guest = await checkoutOrder(db, CONSUMER_FINAL_IDENTIFICATION_THRESHOLD * 2, ["consumer_final", 96, 30111222, "Ana Invitada", 5])
    assert.equal((await processArcaInvoice(rpcClient(db), options(arca, { orderId: guest, manual: true }))).status, "authorized")
    assert.equal(arca.requested.length, 5)
    for (const request of arca.requested.slice(0, 4)) {
      assert.deepEqual(request.receiver, { docType: 80, docNumber: CUIT, vatCondition: 1 })
    }
    assert.deepEqual(arca.requested[4].receiver, { docType: 96, docNumber: 30111222, vatCondition: 5 })
    // Responsable Inscripto con CUIT: igualmente Factura C.
    assert.ok(arca.requested.every((request) => (request.voucherType ?? 11) === 11))
  } finally {
    await db.close()
  }
})

test("checkout: los datos se validan e inmovilizan en la base desde la creación del pedido", async () => {
  const db = await setupInvoicingDb()
  try {
    await assert.rejects(checkoutOrder(db, 1000, ["cuit", 80, 20111111113, "X SA", 1]), /RECEIVER_DOC_NUMBER_INVALID/, "CUIT inválido")
    await assert.rejects(checkoutOrder(db, 1000, ["cuit", 80, CUIT, " ", 1]), /RECEIVER_NAME_REQUIRED|ordenes_billing_complete/)
    await assert.rejects(checkoutOrder(db, 1000, ["cuit", 80, CUIT, "X SA", 9]), /RECEIVER_VAT_CONDITION_INVALID/, "exterior: fuera del alcance")
    await assert.rejects(checkoutOrder(db, 1000, ["consumer_final", 80, CUIT, "X SA", 1]), /ordenes_billing_complete/)
    const id = await checkoutOrder(db, 1000, ["cuit", 80, CUIT, "  Compañía Ñandú S.A. ", 6])
    assert.equal((await loadOrder(db, id)).billing_name, "Compañía Ñandú S.A.")
    await assert.rejects(db.query("update ordenes set billing_doc_number=20372812924 where id=$1", [id]), /ORDER_BILLING_IMMUTABLE/)
    await assert.rejects(db.query("update ordenes set billing_kind=null, billing_doc_type=null, billing_doc_number=null, billing_name=null, billing_vat_condition=null where id=$1", [id]), /ORDER_BILLING_IMMUTABLE/)
    // record_arca_invoice_request: sólo la fuente checkout con los mismos datos, y sólo Factura C.
    await db.query("update ordenes set invoice_status='processing', invoice_processing_started_at=now() where id=$1", [id])
    const record = (type: number, args: string) =>
      db.query(`select * from record_arca_invoice_request($1, 3, ${type}, 1, 1000, '20261205', 'homologation', ${args})`, [id])
    await assert.rejects(record(11, "99, 0, null, 5, 'anonymous'"), /INVOICE_RECEIVER_MISMATCH/)
    await assert.rejects(record(11, `80, ${CUIT}, 'Compañía Ñandú S.A.', 1, 'checkout'`), /INVOICE_RECEIVER_MISMATCH/, "otra condición")
    await assert.rejects(record(6, `80, ${CUIT}, 'Compañía Ñandú S.A.', 6, 'checkout'`), /INVALID_INVOICE_REQUEST/, "Factura B")
    await assert.rejects(record(1, `80, ${CUIT}, 'Compañía Ñandú S.A.', 6, 'checkout'`), /INVALID_INVOICE_REQUEST/, "Factura A")
    await record(11, `80, ${CUIT}, 'Compañía Ñandú S.A.', 6, 'checkout'`)
  } finally {
    await db.close()
  }
})

test("datos fiscales inválidos (cargados por fuera de la validación) -> bloqueo fiscal_data_invalid", async () => {
  const db = await setupInvoicingDb()
  const arca = new FakeArca(POINT)
  try {
    await seedProfiles(db, { nombre: "Ana", dni: null })
    const id = await paidOrder(db, 1000)
    await db.query(`insert into order_fiscal_receivers (order_id, doc_type, doc_number, name, vat_condition, reason)
      values ($1, 80, 20111111113, 'X SA', 1, 'carga manual')`, [id])
    const result = await processArcaInvoice(rpcClient(db), options(arca, { orderId: id, manual: true }))
    assert.equal(result.status === "failed" && result.blockReason, "fiscal_data_invalid")
    assert.equal(arca.requests, 0)
  } finally {
    await db.close()
  }
})

test("la base exige que el receptor coincida con su fuente: la app no puede elegir otro", async () => {
  const db = await setupInvoicingDb()
  try {
    await seedProfiles(db, { nombre: "Ana", dni: "30111222" })
    const id = await paidOrder(db, 1000)
    await db.query("update ordenes set invoice_status='processing', invoice_processing_started_at=now() where id=$1", [id])
    const record = (args: string) => db.query(`select * from record_arca_invoice_request($1, 3, 11, 1, 1000, '20261205', 'homologation', ${args})`, [id])
    await assert.rejects(record("96, 40999888, 'Ana', 5, 'buyer_profile'"), /INVOICE_RECEIVER_MISMATCH/, "DNI distinto al del perfil")
    await assert.rejects(record("96, 30111222, 'Otra', 5, 'buyer_profile'"), /INVOICE_RECEIVER_MISMATCH/, "nombre distinto")
    await assert.rejects(record("80, 20111111112, 'X SA', 1, 'admin'"), /INVOICE_RECEIVER_MISMATCH/, "admin sin receptor informado")
    await assert.rejects(record("99, 0, 'Alguien', 5, 'anonymous'"), /INVOICE_RECEIVER_MISMATCH/)
    await assert.rejects(record("99, 0, null, 1, 'anonymous'"), /RECEIVER_CONDITION_REQUIRES_CUIT/)
    await record("96, 30111222, 'Ana', 5, 'buyer_profile'")
    // Con número pedido, el receptor queda fijo (también para Admin).
    await assert.rejects(setReceiver(db, id, 80, CUIT, "X SA", 1), /INVOICE_REQUEST_PENDING_RECONCILIATION/)
    await assert.rejects(db.query("update ordenes set invoice_receiver_doc_number=1 where id=$1", [id]), /INVOICE_RECEIVER_IMMUTABLE/)
  } finally {
    await db.close()
  }
})

test("timeout tras autorizar: concilia con el receptor grabado y adopta; nunca otro CAE", async () => {
  const db = await setupInvoicingDb()
  const arca = new FakeArca(POINT)
  try {
    await seedProfiles(db, { nombre: "Ana", dni: null })
    const id = await paidOrder(db, 1200)
    await setReceiver(db, id, 80, CUIT, "Empresa SA", 1)
    arca.next.push("lost_after_authorize")
    const client = rpcClient(db)
    assert.equal((await processArcaInvoice(client, options(arca, { orderId: id, manual: true }))).status, "failed")
    const result = await processArcaInvoice(client, options(arca, { orderId: id, manual: true }))
    assert.equal(result.status, "authorized")
    assert.equal(result.status === "authorized" && result.invoice.reconciled, true)
    assert.equal(arca.requests, 1, "un solo FECAESolicitar")
    assert.equal(Number((await loadOrder(db, id)).invoice_receiver_doc_number), CUIT)
  } finally {
    await db.close()
  }
})

test("conciliación con otro receptor o sin evidencia del receptor -> bloqueo recuperable, sin adoptar ni pedir CAE", async () => {
  const db = await setupInvoicingDb()
  const arca = new FakeArca(POINT)
  try {
    await seedProfiles(db, { nombre: "Ana", dni: null })
    const client = rpcClient(db)
    for (const voucher of [
      { docType: 80, docNumber: 20222222226, vatCondition: 1 },
      { docType: undefined as unknown as number, docNumber: undefined as unknown as number, vatCondition: 1 },
    ]) {
      const id = await paidOrder(db, 1200)
      await setReceiver(db, id, 80, CUIT, "Empresa SA", 1)
      arca.next.push("down")
      await processArcaInvoice(client, options(arca, { orderId: id, manual: true }))
      const requested = Number((await loadOrder(db, id)).invoice_requested_number)
      arca.vouchers.set(requested, { total: 1200, cae: `AJENO-${requested}`, caeDue: "20261215", date: "20261205", ...voucher })
      const requestsBefore = arca.requests
      const originalConsult = arca.consult.bind(arca)
      if (voucher.docType === undefined) {
        // ARCA no informa el receptor: evidencia insuficiente.
        arca.consult = async (...args) => {
          const found = await originalConsult(...args)
          return found && { ...found, docType: null, docNumber: null }
        }
      }
      const result = await processArcaInvoice(client, options(arca, { orderId: id, manual: true }))
      arca.consult = originalConsult
      assert.equal(result.status === "failed" && result.blockReason, "reconciliation_conflict")
      assert.equal(arca.requests, requestsBefore, "no pide otro CAE")
      const order = await loadOrder(db, id)
      assert.equal(order.invoice_cae, null, "no adopta un comprobante ajeno")
      assert.equal(order.invoice_block_reason, "reconciliation_conflict")
      assert.equal(Number(order.invoice_requested_number), requested, "el número sigue reservado para revisión")
      assert.match(String(order.invoice_error), /documento del receptor/)
    }
  } finally {
    await db.close()
  }
})
