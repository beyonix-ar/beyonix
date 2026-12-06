import assert from "node:assert/strict"
import test from "node:test"
import type { PGlite } from "@electric-sql/pglite"

import { processArcaInvoice } from "./invoice-automation.ts"
import {
  conflictEvidenceFromArca,
  evaluateInvoiceConflict,
  resolveInvoiceConflict,
  type ConflictOrder,
} from "./invoice-conflict-resolution.ts"
import {
  FakeArca,
  confirmOrder,
  insertOrder,
  loadOrder,
  rpcClient,
  setupInvoicingDb,
} from "./fixtures/arca-invoicing-db.ts"
import type { AuthorizedVoucher } from "./wsfe.ts"

// Recuperación administrativa de reconciliation_conflict: sólo con evidencia
// que el servidor consulta en ARCA, motivo, bloqueo de fila y auditoría. El
// receptor tiene que venir EXPLÍCITO (DocTipo y DocNro, también 99/0): un
// campo ausente nunca se interpreta como consumidor final anónimo. Ante
// incertidumbre se conserva el bloqueo, el número reservado y la obligación.

const POINT = 3
const ADMIN = "00000000-0000-4000-8000-0000000000aa"
const OTHER_ADMIN = "00000000-0000-4000-8000-0000000000ab"
const BUYER = "00000000-0000-4000-8000-0000000000bb"
const CUIT = 20111111112
const OTHER_CUIT = 20222222226
const REASON = "Cotejado en Mis Comprobantes de ARCA"
const now = () => new Date("2026-12-05T15:00:00-03:00")
const options = (arca: FakeArca, orderId: number) => ({ gateway: arca, pointOfSale: POINT, now, orderId, manual: true })

type VoucherPatch = Partial<Pick<AuthorizedVoucher, "docType" | "docNumber" | "receiverVatCondition">>

async function setup() {
  const db = await setupInvoicingDb()
  await db.query("insert into profiles (id, rol) values ($1, 'admin'), ($2, 'super_admin')", [ADMIN, OTHER_ADMIN])
  await db.query("insert into profiles (id, nombre, rol) values ($1, 'Ana', 'cliente')", [BUYER])
  return db
}

/** ARCA informa el comprobante con el receptor alterado (campos ausentes = null, como parseConsultedVoucher). */
function patchReceiver(arca: FakeArca, patch: VoucherPatch | null) {
  const original = FakeArca.prototype.consult.bind(arca)
  arca.consult = patch === null ? original : async (...args) => {
    const found = await original(...args)
    return found && { ...found, ...patch }
  }
}

/**
 * Venta bloqueada por conciliación: el número reservado lo tiene ARCA con
 * `voucher`. `autoPatch` altera lo que ve el worker; `adminPatch` lo que ve
 * Admin después (null = ARCA informa el receptor completo).
 */
async function conflictedOrder(
  db: PGlite,
  arca: FakeArca,
  voucher: { total: number; docType?: number; docNumber?: number; vatCondition?: number },
  { autoPatch = null, adminPatch = autoPatch, cuit = false }:
    { autoPatch?: VoucherPatch | null; adminPatch?: VoucherPatch | null; cuit?: boolean } = {},
) {
  let id: number
  if (cuit) {
    const { rows } = await db.query<{ id: number }>(
      `insert into ordenes (estado, payment_status, financial_status, payment_method_id, total, usuario_id,
         billing_kind, billing_doc_type, billing_doc_number, billing_name, billing_vat_condition)
       values ('pendiente', 'pending', 'pending_payment', 'mercadopago', 1200, $1, 'cuit', 80, $2, 'Compañía Ñandú S.A.', 1)
       returning id`, [BUYER, CUIT])
    id = Number(rows[0].id)
  } else {
    id = await insertOrder(db, { total: 1200, usuario_id: BUYER })
  }
  await confirmOrder(db, id)
  arca.next.push("down")
  await processArcaInvoice(rpcClient(db), options(arca, id))
  const requested = Number((await loadOrder(db, id)).invoice_requested_number)
  arca.vouchers.set(requested, { cae: `CAE-${requested}`, caeDue: "20261215", date: "20261205", ...voucher })
  patchReceiver(arca, autoPatch)
  const result = await processArcaInvoice(rpcClient(db), options(arca, id))
  assert.equal(result.status === "failed" && result.blockReason, "reconciliation_conflict")
  patchReceiver(arca, adminPatch)
  return { id, requested }
}

const deps = (db: PGlite, arca: FakeArca) => ({ gateway: arca, rpc: rpcClient(db).rpc })
const asConflictOrder = async (db: PGlite, id: number) => (await loadOrder(db, id)) as unknown as ConflictOrder
const snapshot = async (db: PGlite, id: number) => {
  const order = await loadOrder(db, id)
  return [order.invoice_status, order.invoice_block_reason, Number(order.invoice_requested_number), order.invoice_cae, order.invoice_number]
}
const conflictAudits = async (db: PGlite, id: number) =>
  (await db.query("select 1 from order_audit_events where order_id=$1 and action like 'arca_invoice_conflict_%'", [id])).rows.length

const MISSING_RECEIVER: Array<[string, VoucherPatch]> = [
  ["receptor ausente", { docType: null, docNumber: null, receiverVatCondition: null }],
  ["tipo de documento ausente", { docType: null }],
  ["número de documento ausente", { docNumber: null }],
]

test("receptor ausente, tipo o número ausente -> ni adopta ni libera; se conservan bloqueo, número y obligación", async () => {
  for (const [label, patch] of MISSING_RECEIVER) {
    const db = await setup()
    const arca = new FakeArca(POINT)
    try {
      // Mismos datos duros que la venta: si se tomara la ausencia como 99/0 se adoptaría.
      const { id, requested } = await conflictedOrder(db, arca, { total: 1200 }, { autoPatch: patch })
      const before = await snapshot(db, id)
      const requestsBefore = arca.requests
      const order = await asConflictOrder(db, id)
      for (const action of ["adopt", "release"] as const) {
        const result = await resolveInvoiceConflict(deps(db, arca), order, { actorId: ADMIN, action, reason: REASON, expectedNumber: requested })
        assert.equal(result.ok, false, `${label}: ${action} rechazado`)
        assert.equal(result.ok === false && result.code, "INVOICE_CONFLICT_EVIDENCE_INSUFFICIENT", `${label}: ${action}`)
        assert.ok(result.evaluation && !result.evaluation.canAdopt && !result.evaluation.canRelease, `${label}: sin acción habilitada`)
      }
      assert.deepEqual(await snapshot(db, id), before, `${label}: bloqueo, número reservado y obligación intactos`)
      assert.equal((await loadOrder(db, id)).invoice_block_reason, "reconciliation_conflict")
      assert.equal(arca.requests, requestsBefore, `${label}: nunca se pide otro CAE`)
      assert.equal(await conflictAudits(db, id), 0)
      // El worker tampoco lo adopta ni pide número nuevo.
      assert.equal((await processArcaInvoice(rpcClient(db), options(arca, id))).status === "authorized", false)
      assert.deepEqual(await snapshot(db, id), before)
    } finally {
      await db.close()
    }
  }
})

test("PostgreSQL rechaza adoptar o liberar con el receptor ausente aunque la aplicación lo intentara", async () => {
  const db = await setup()
  const arca = new FakeArca(POINT)
  try {
    const { id, requested } = await conflictedOrder(db, arca, { total: 1200 }, { autoPatch: MISSING_RECEIVER[0][1] })
    const before = await snapshot(db, id)
    const complete = conflictEvidenceFromArca("homologation", requested, {
      pointOfSale: POINT, voucherType: 11, voucherNumber: requested, voucherDate: "20261205", total: 1200,
      cae: `CAE-${requested}`, caeDueDate: "20261215", result: "A", docType: 99, docNumber: 0, receiverVatCondition: 5,
      currency: "PES", currencyRate: 1,
    })
    const rpc = rpcClient(db).rpc
    for (const [label, evidence] of [
      ["sin receptor", { ...complete, docType: null, docNumber: null, vatCondition: null }],
      ["sin tipo", { ...complete, docType: null }],
      ["sin número", { ...complete, docNumber: null }],
    ] as const) {
      for (const action of ["adopt", "release"]) {
        const { error } = await rpc("resolve_arca_invoice_conflict", {
          p_order_id: id, p_actor_id: ADMIN, p_action: action, p_reason: REASON, p_expected_number: requested, p_evidence: evidence,
        })
        assert.match(String(error?.message), /INVOICE_CONFLICT_EVIDENCE_INSUFFICIENT/, `${label}: ${action}`)
      }
    }
    assert.deepEqual(await snapshot(db, id), before)
    assert.equal(await conflictAudits(db, id), 0)
  } finally {
    await db.close()
  }
})

/** Evidencia completa y coincidente para un consumidor final anónimo (99/0 explícito). */
const completeEvidence = (requested: number) => conflictEvidenceFromArca("homologation", requested, {
  pointOfSale: POINT, voucherType: 11, voucherNumber: requested, voucherDate: "20261205", total: 1200,
  cae: `CAE-${requested}`, caeDueDate: "20261215", result: "A", docType: 99, docNumber: 0, receiverVatCondition: 5,
  currency: "PES", currencyRate: 1,
})

const MANDATORY_FIELDS = [
  "found", "lastAuthorized", "environment", "point", "type", "number",
  "date", "total", "currency", "cae", "caeDue", "result", "docType", "docNumber",
] as const

test("PostgreSQL: NULL nunca supera una validación; cada dato obligatorio ausente bloquea adoptar y liberar", async () => {
  const db = await setup()
  const arca = new FakeArca(POINT)
  try {
    const { id, requested } = await conflictedOrder(db, arca, { total: 1200 }, { autoPatch: MISSING_RECEIVER[0][1] })
    const before = await snapshot(db, id)
    const rpc = rpcClient(db).rpc
    const call = (action: string, evidence: object) => rpc("resolve_arca_invoice_conflict", {
      p_order_id: id, p_actor_id: ADMIN, p_action: action, p_reason: REASON, p_expected_number: requested, p_evidence: evidence,
    })
    for (const field of MANDATORY_FIELDS) {
      // null explícito y clave ausente: ambas formas de "no informado".
      const asNull = { ...completeEvidence(requested), [field]: null }
      const withoutKey: Record<string, unknown> = { ...completeEvidence(requested) }
      delete withoutKey[field]
      for (const evidence of [asNull, withoutKey]) {
        for (const action of ["adopt", "release"]) {
          const { error } = await call(action, evidence)
          assert.match(String(error?.message), /INVOICE_CONFLICT_EVIDENCE_(INSUFFICIENT|REQUIRED)/, `${field} ausente: ${action} rechazado`)
        }
      }
    }
    // Moneda vacía o sólo espacios: también ausente.
    for (const currency of ["", "   "]) {
      for (const action of ["adopt", "release"]) {
        const { error } = await call(action, { ...completeEvidence(requested), currency })
        assert.match(String(error?.message), /INVOICE_CONFLICT_EVIDENCE_INSUFFICIENT/, `moneda "${currency}": ${action}`)
      }
    }
    assert.deepEqual(await snapshot(db, id), before, "bloqueo, número reservado y obligación intactos")
    assert.equal(await conflictAudits(db, id), 0)

    // Evidencia completa y coincidente: no libera (es de esta venta) y sí adopta.
    assert.match(String((await call("release", completeEvidence(requested))).error?.message), /INVOICE_CONFLICT_EVIDENCE_INSUFFICIENT/)
    assert.equal((await call("adopt", completeEvidence(requested))).error, null)
    const adopted = await loadOrder(db, id)
    assert.deepEqual([adopted.invoice_status, adopted.invoice_cae, adopted.invoice_block_reason], ["authorized", `CAE-${requested}`, null])
    assert.equal(await conflictAudits(db, id), 1)
  } finally {
    await db.close()
  }
})

test("PostgreSQL: discrepancias reales (moneda, cotización, importe, fecha, receptor) -> no adopta y sí libera", async () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ["moneda", { currency: "DOL" }],
    ["cotización", { currencyRate: 1350 }],
    ["importe", { total: 999 }],
    ["fecha", { date: "20261204" }],
    ["receptor", { docType: 80, docNumber: OTHER_CUIT }],
  ]
  for (const [label, patch] of cases) {
    const db = await setup()
    const arca = new FakeArca(POINT)
    try {
      const { id, requested } = await conflictedOrder(db, arca, { total: 1200 }, { autoPatch: MISSING_RECEIVER[0][1] })
      const rpc = rpcClient(db).rpc
      const call = (action: string) => rpc("resolve_arca_invoice_conflict", {
        p_order_id: id, p_actor_id: ADMIN, p_action: action, p_reason: REASON, p_expected_number: requested,
        p_evidence: { ...completeEvidence(requested), ...patch },
      })
      assert.match(String((await call("adopt")).error?.message), /INVOICE_CONFLICT_EVIDENCE_INSUFFICIENT/, `${label}: no adopta`)
      assert.equal((await loadOrder(db, id)).invoice_cae, null)
      assert.equal((await call("release")).error, null, `${label}: libera`)
      const released = await loadOrder(db, id)
      assert.deepEqual([released.invoice_requested_number, released.invoice_block_reason, released.invoice_cae], [null, null, null])
      // Misma decisión en TypeScript.
      const evaluation = evaluateInvoiceConflict({
        id, invoice_block_reason: "reconciliation_conflict", invoice_arca_environment: "homologation",
        invoice_requested_point: POINT, invoice_requested_type: 11, invoice_requested_number: requested,
        invoice_requested_total: 1200, invoice_requested_date: "20261205",
      }, { ...completeEvidence(requested), ...patch } as ReturnType<typeof completeEvidence>)
      assert.deepEqual([evaluation.canAdopt, evaluation.canRelease], [false, true], `${label}: paridad TS`)
    } finally {
      await db.close()
    }
  }
})

test("consumidor final anónimo con 99/0 EXPLÍCITO en ARCA -> adopta el CAE, auditado, sin pedir otro", async () => {
  const db = await setup()
  const arca = new FakeArca(POINT)
  try {
    // El worker no vio el receptor; Admin consulta después y ARCA informa 99/0.
    const { id, requested } = await conflictedOrder(db, arca, { total: 1200 },
      { autoPatch: MISSING_RECEIVER[0][1], adminPatch: null })
    const before = arca.requests
    const order = await asConflictOrder(db, id)
    const release = await resolveInvoiceConflict(deps(db, arca), order, { actorId: ADMIN, action: "release", reason: REASON, expectedNumber: requested })
    assert.equal(release.ok, false, "no se libera un número que es de esta venta")
    const result = await resolveInvoiceConflict(deps(db, arca), order, { actorId: ADMIN, action: "adopt", reason: REASON, expectedNumber: requested })
    assert.equal(result.ok, true)
    const after = await loadOrder(db, id)
    assert.deepEqual([after.invoice_status, after.invoice_cae, Number(after.invoice_number), after.invoice_block_reason],
      ["authorized", `CAE-${requested}`, requested, null])
    assert.equal(arca.requests, before, "nunca se pide otro CAE")
    const audit = await db.query<{ metadata: { reason: string; evidence: { cae: string; docType: number; docNumber: number } } }>(
      "select metadata from order_audit_events where order_id=$1 and action='arca_invoice_conflict_adopted'", [id])
    assert.equal(audit.rows[0].metadata.reason, REASON)
    assert.deepEqual([audit.rows[0].metadata.evidence.docType, audit.rows[0].metadata.evidence.docNumber], [99, 0])
  } finally {
    await db.close()
  }
})

test("receptor coincidente con la captura del checkout (CUIT) -> adopta; receptor diferente -> no adopta y sí libera", async () => {
  const db = await setup()
  const arca = new FakeArca(POINT)
  try {
    const { id, requested } = await conflictedOrder(db, arca, { total: 1200, docType: 80, docNumber: CUIT, vatCondition: 1 },
      { cuit: true, autoPatch: MISSING_RECEIVER[0][1], adminPatch: null })
    const result = await resolveInvoiceConflict(deps(db, arca), await asConflictOrder(db, id),
      { actorId: ADMIN, action: "adopt", reason: REASON, expectedNumber: requested })
    assert.equal(result.ok, true)
    const adopted = await loadOrder(db, id)
    assert.deepEqual([adopted.invoice_cae, Number(adopted.invoice_receiver_doc_type), Number(adopted.invoice_receiver_doc_number)],
      [`CAE-${requested}`, 80, CUIT])

    // Mismo importe y fecha, pero ARCA informa OTRO documento: es otro comprobante.
    const other = await conflictedOrder(db, arca, { total: 1200, docType: 80, docNumber: OTHER_CUIT, vatCondition: 1 }, { cuit: true })
    const order = await asConflictOrder(db, other.id)
    const adopt = await resolveInvoiceConflict(deps(db, arca), order, { actorId: ADMIN, action: "adopt", reason: REASON, expectedNumber: other.requested })
    assert.equal(adopt.ok === false && adopt.code, "INVOICE_CONFLICT_EVIDENCE_INSUFFICIENT", "nunca se adopta un comprobante ajeno")
    assert.ok(adopt.evaluation?.findings.includes("documento del receptor"))
    assert.equal((await loadOrder(db, other.id)).invoice_cae, null)
    const release = await resolveInvoiceConflict(deps(db, arca), order, { actorId: ADMIN, action: "release", reason: REASON, expectedNumber: other.requested })
    assert.equal(release.ok, true, "documento distinto informado explícitamente: evidencia para liberar")
    assert.equal((await loadOrder(db, other.id)).invoice_requested_number, null)
  } finally {
    await db.close()
  }
})

test("liberar: el número lo tiene OTRO comprobante (importe/receptor distintos) -> reserva liberada y la venta pide un número nuevo", async () => {
  const db = await setup()
  const arca = new FakeArca(POINT)
  try {
    const { id, requested } = await conflictedOrder(db, arca, { total: 999, docType: 80, docNumber: OTHER_CUIT, vatCondition: 1 })
    const order = await asConflictOrder(db, id)
    const adopt = await resolveInvoiceConflict(deps(db, arca), order, { actorId: ADMIN, action: "adopt", reason: REASON, expectedNumber: requested })
    assert.equal(adopt.ok, false, "nunca se adopta un comprobante ajeno")
    assert.equal(adopt.ok === false && adopt.code, "INVOICE_CONFLICT_EVIDENCE_INSUFFICIENT")
    assert.ok(adopt.evaluation?.findings.includes("importe"))
    const release = await resolveInvoiceConflict(deps(db, arca), order, { actorId: ADMIN, action: "release", reason: REASON, expectedNumber: requested })
    assert.equal(release.ok, true)
    let after = await loadOrder(db, id)
    assert.deepEqual([after.invoice_requested_number, after.invoice_block_reason, after.invoice_cae, after.invoice_receiver_doc_type],
      [null, null, null, null])
    // Emisión siguiente: número nuevo, una sola Factura C para la venta.
    assert.equal((await processArcaInvoice(rpcClient(db), options(arca, id))).status, "authorized")
    after = await loadOrder(db, id)
    assert.equal(Number(after.invoice_number), requested + 1)
    assert.ok(arca.requested.every((request) => (request.voucherType ?? 11) === 11))
  } finally {
    await db.close()
  }
})

test("seguridad: motivo, rol, número esperado y concurrencia entre administradores; la base rechaza evidencia forjada", async () => {
  const db = await setup()
  const arca = new FakeArca(POINT)
  try {
    const { id, requested } = await conflictedOrder(db, arca, { total: 999 })
    const order = await asConflictOrder(db, id)
    const attempt = (actorId: string, reason: string, expectedNumber = requested) =>
      resolveInvoiceConflict(deps(db, arca), order, { actorId, action: "release", reason, expectedNumber })
    assert.equal(((await attempt(ADMIN, "corto")) as { code?: string }).code, "INVOICE_CONFLICT_REASON_REQUIRED")
    assert.equal(((await attempt(BUYER, REASON)) as { code?: string }).code, "INVOICE_CONFLICT_ACTOR_FORBIDDEN")
    assert.equal(((await attempt(ADMIN, REASON, requested + 5)) as { code?: string }).code, "INVOICE_CONFLICT_STALE")

    // Evidencia forjada (como si ARCA confirmara los datos de la venta): la base la contrasta con lo pedido.
    const forged = conflictEvidenceFromArca("homologation", requested, {
      pointOfSale: POINT, voucherType: 11, voucherNumber: requested, voucherDate: "20261205", total: 1200,
      cae: "FALSO", caeDueDate: "20261215", result: "A", docType: 80, docNumber: OTHER_CUIT, receiverVatCondition: 1,
      currency: "PES", currencyRate: 1,
    })
    const rpc = rpcClient(db).rpc
    const forgedAdopt = await rpc("resolve_arca_invoice_conflict", {
      p_order_id: id, p_actor_id: ADMIN, p_action: "adopt", p_reason: REASON, p_expected_number: requested, p_evidence: forged,
    })
    assert.match(String(forgedAdopt.error?.message), /INVOICE_CONFLICT_EVIDENCE_INSUFFICIENT/, "receptor distinto")
    const noEvidence = await rpc("resolve_arca_invoice_conflict", {
      p_order_id: id, p_actor_id: ADMIN, p_action: "release", p_reason: REASON, p_expected_number: requested,
      p_evidence: { ...forged, docType: null, docNumber: null, vatCondition: null },
    })
    assert.match(String(noEvidence.error?.message), /INVOICE_CONFLICT_EVIDENCE_INSUFFICIENT/, "sin diferencias no se libera")
    const otherEnvironment = await rpc("resolve_arca_invoice_conflict", {
      p_order_id: id, p_actor_id: ADMIN, p_action: "release", p_reason: REASON, p_expected_number: requested,
      p_evidence: { ...forged, environment: "production", total: 999 },
    })
    assert.match(String(otherEnvironment.error?.message), /INVOICE_CONFLICT_EVIDENCE_INSUFFICIENT/, "evidencia de otro ambiente")

    // Dos Admin a la vez: uno resuelve, el otro encuentra el conflicto ya resuelto.
    const results = await Promise.all([attempt(ADMIN, REASON), attempt(OTHER_ADMIN, REASON)])
    assert.equal(results.filter((result) => result.ok).length, 1)
    const loser = results.find((result) => !result.ok) as { code?: string }
    assert.match(String(loser.code), /INVOICE_CONFLICT_(NOT_FOUND|STALE)/)
    assert.equal(await conflictAudits(db, id), 1)
  } finally {
    await db.close()
  }
})

test("incertidumbre: otro ambiente, ARCA sin el comprobante o sin receptor, respuesta inconsistente -> se conserva el bloqueo", () => {
  const order: ConflictOrder = {
    id: 1, invoice_block_reason: "reconciliation_conflict", invoice_arca_environment: "production",
    invoice_requested_point: 3, invoice_requested_type: 11, invoice_requested_number: 8,
    invoice_requested_total: 1200, invoice_requested_date: "20261205",
  }
  const voucher = {
    pointOfSale: 3, voucherType: 11, voucherNumber: 8, voucherDate: "20261205", total: 1200, cae: "CAE", caeDueDate: "20261215",
    result: "A", docType: 99, docNumber: 0, receiverVatCondition: 5, currency: "PES", currencyRate: 1,
  }
  const blocked = (evaluation: ReturnType<typeof evaluateInvoiceConflict>) => !evaluation.canAdopt && !evaluation.canRelease
  assert.ok(blocked(evaluateInvoiceConflict(order, conflictEvidenceFromArca("homologation", 8, voucher))), "otro ambiente")
  assert.ok(blocked(evaluateInvoiceConflict(order, conflictEvidenceFromArca("production", 9, null))), "ARCA no lo devuelve")
  assert.ok(blocked(evaluateInvoiceConflict(order, conflictEvidenceFromArca("production", 9, { ...voucher, voucherNumber: 9 }))), "otro número")
  assert.ok(blocked(evaluateInvoiceConflict(order, conflictEvidenceFromArca("production", 9, { ...voucher, receiverVatCondition: 1 }))),
    "misma venta pero otra condición IVA: contradictorio")
  for (const [label, patch] of MISSING_RECEIVER) {
    assert.ok(blocked(evaluateInvoiceConflict(order, conflictEvidenceFromArca("production", 9, { ...voucher, ...patch }))),
      `${label}: ni adoptar ni liberar`)
  }
  // Paridad con PostgreSQL: un dato obligatorio ausente no es diferencia ni coincidencia.
  const evidence = conflictEvidenceFromArca("production", 9, voucher)
  for (const field of ["date", "total", "currency", "cae", "caeDue", "result"] as const) {
    assert.ok(blocked(evaluateInvoiceConflict(order, { ...evidence, [field]: null })), `${field} ausente: ni adoptar ni liberar`)
  }
  assert.ok(blocked(evaluateInvoiceConflict(order, { ...evidence, currency: "  " })), "moneda en blanco")
  assert.equal(evaluateInvoiceConflict(order, conflictEvidenceFromArca("production", 7, null)).canRelease, true, "nunca autorizado")
  assert.equal(evaluateInvoiceConflict(order, conflictEvidenceFromArca("production", 9, voucher)).canAdopt, true, "99/0 explícito")
  assert.equal(evaluateInvoiceConflict({ ...order, invoice_receiver_doc_type: 80, invoice_receiver_doc_number: CUIT, invoice_receiver_vat_condition: 1 },
    conflictEvidenceFromArca("production", 9, voucher)).canAdopt, false, "99/0 no coincide con un receptor CUIT capturado")
  assert.ok(blocked(evaluateInvoiceConflict({ ...order, invoice_block_reason: "fiscal_data_required" },
    conflictEvidenceFromArca("production", 9, voucher))), "sin conflicto no hay acción")
})
