import assert from "node:assert/strict"
import test from "node:test"

import {
  applyAutoActivation,
  applyInvoiceObligation,
  confirmOrder,
  insertOrder,
  setupInvoicingDb,
} from "./fixtures/arca-invoicing-db.ts"

// Panel de obligaciones fiscales (20261205122000) y cola de correos de
// comprobantes (20261205123000) contra las migraciones reales.

type Db = Awaited<ReturnType<typeof setupInvoicingDb>>
const ADMIN = "00000000-0000-4000-8000-0000000000aa"
const BUYER = "00000000-0000-4000-8000-0000000000bb"

async function setup() {
  const db = await setupInvoicingDb()
  await applyAutoActivation(db)
  await applyInvoiceObligation(db)
  await db.query("insert into profiles (id, rol) values ($1, 'admin')", [ADMIN])
  await db.query("insert into profiles (id, nombre, email, rol) values ($1, 'Ana', 'Ana@Example.com', 'cliente')", [BUYER])
  return db
}

/** Misma escritura que admin_cancel_order (cancel con pago). */
async function adminCancel(db: Db, id: number) {
  await db.query(`update ordenes set estado='cancelado', financial_status='refund_pending',
    cancelled_at=now(), cancellation_requested_at=now() where id=$1`, [id])
}

async function obligations(db: Db) {
  return (await db.query<Record<string, unknown>>("select * from admin_pending_fiscal_obligations()")).rows
}

async function authorize(db: Db, id: number, environment: "production" | "homologation") {
  await db.query(`update ordenes set invoice_status='authorized', invoice_cae='CAE-'||id, invoice_number=id,
    invoice_point=3, invoice_cae_due='2026-12-15', invoice_created_at=now(), invoice_arca_environment=$2 where id=$1`, [id, environment])
}

test("obligaciones: ventas canceladas o en reintegro sin Factura C siguen visibles con su estado comercial", async () => {
  const db = await setup()
  try {
    const active = await insertOrder(db, { usuario_id: BUYER })
    await confirmOrder(db, active)
    const cancelled = await insertOrder(db, { usuario_id: BUYER })
    await confirmOrder(db, cancelled)
    await adminCancel(db, cancelled)
    const blocked = await insertOrder(db, { usuario_id: BUYER })
    await confirmOrder(db, blocked)
    await db.query("update ordenes set invoice_status='processing' where id=$1", [blocked])
    await db.query("select * from block_arca_invoice_attempt($1, 'fiscal_data_required', 'Faltan datos fiscales.')", [blocked])
    const invoiced = await insertOrder(db, { usuario_id: BUYER })
    await confirmOrder(db, invoiced)
    await authorize(db, invoiced, "homologation")
    const unpaid = await insertOrder(db, { usuario_id: BUYER })

    const rows = await obligations(db)
    const byId = new Map(rows.map((row) => [Number(row.id), row]))
    assert.equal(byId.get(active)?.commercial_state, "activa")
    assert.equal(byId.get(cancelled)?.commercial_state, "cancelada", "la cancelación no oculta la obligación")
    assert.equal(byId.get(cancelled)?.invoice_status, "pending")
    assert.equal(byId.get(blocked)?.invoice_block_reason, "fiscal_data_required")
    assert.equal(byId.has(invoiced), false)
    assert.equal(byId.has(unpaid), false)

    // Contador = listado (misma función para ambos).
    const count = (await db.query<{ n: number }>("select count(*)::int as n from admin_pending_fiscal_obligations()")).rows[0].n
    assert.equal(count, rows.length)

    await db.query("select set_config('request.jwt.claim.role','authenticated',false)")
    await assert.rejects(obligations(db), /FORBIDDEN/)
  } finally {
    await db.close()
  }
})

test("correo: se encola una vez al autorizar en PRODUCCIÓN; homologación no; email normalizado", async () => {
  const db = await setup()
  try {
    const production = await insertOrder(db, { usuario_id: BUYER })
    await confirmOrder(db, production)
    await authorize(db, production, "production")
    // Repetir la escritura del CAE no duplica.
    await db.query("update ordenes set invoice_cae='CAE-'||id where id=$1", [production])
    const homologation = await insertOrder(db, { usuario_id: BUYER })
    await confirmOrder(db, homologation)
    await authorize(db, homologation, "homologation")
    const noEmail = await insertOrder(db)
    await confirmOrder(db, noEmail)
    await authorize(db, noEmail, "production")

    const { rows } = await db.query<Record<string, unknown>>("select * from arca_voucher_emails order by order_id")
    assert.equal(rows.length, 2)
    assert.deepEqual(
      rows.map((row) => [Number(row.order_id), row.voucher_key, row.status, row.recipient]),
      [
        [production, `invoice:${production}`, "pending", "ana@example.com"],
        [noEmail, `invoice:${noEmail}`, "skipped", null],
      ],
    )
  } finally {
    await db.close()
  }
})

test("correo: un error al encolar nunca impide guardar el CAE", async () => {
  const db = await setup()
  try {
    const id = await insertOrder(db, { usuario_id: BUYER })
    await confirmOrder(db, id)
    await db.query("alter table arca_voucher_emails rename to arca_voucher_emails_broken")
    await authorize(db, id, "production")
    const order = (await db.query<{ invoice_cae: string }>("select invoice_cae from ordenes where id=$1", [id])).rows[0]
    assert.equal(order.invoice_cae, `CAE-${id}`)
  } finally {
    await db.close()
  }
})

test("correo: claim con lease, finish con el intento del claim, backoff y tope de intentos; Admin reintenta", async () => {
  const db = await setup()
  try {
    const id = await insertOrder(db, { usuario_id: BUYER })
    await confirmOrder(db, id)
    await authorize(db, id, "production")
    const claim = async () => (await db.query<Record<string, unknown>>("select * from claim_arca_voucher_emails(10, 60)")).rows
    const finish = (rowId: unknown, attempt: number, outcome: string) =>
      db.query("select * from finish_arca_voucher_email($1, $2, $3, 'HTTP 422', null, false)", [rowId, attempt, outcome])

    const [first] = await claim()
    assert.equal(first.status, "sending")
    assert.equal(first.attempts, 1)
    assert.equal((await claim()).length, 0, "con lease vigente nadie más la toma")

    await finish(first.id, 1, "retry")
    let row = (await db.query<Record<string, unknown>>("select * from arca_voucher_emails where id=$1", [first.id])).rows[0]
    assert.equal(row.status, "pending")
    assert.ok(new Date(String(row.next_attempt_at)).getTime() > Date.now() + 4 * 60_000, "backoff de al menos 5 minutos")

    // Un worker rezagado con un intento viejo no pisa el estado.
    await db.query("update arca_voucher_emails set next_attempt_at=now() - interval '1 second' where id=$1", [first.id])
    const [second] = await claim()
    await finish(first.id, 1, "failed")
    row = (await db.query<Record<string, unknown>>("select * from arca_voucher_emails where id=$1", [first.id])).rows[0]
    assert.equal(row.status, "sending")
    await finish(second.id, 2, "sent")

    // Tope: al sexto intento fallido queda 'failed'.
    const other = await insertOrder(db, { usuario_id: BUYER })
    await confirmOrder(db, other)
    await authorize(db, other, "production")
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      await db.query("update arca_voucher_emails set next_attempt_at=now() - interval '1 second' where order_id=$1 and status='pending'", [other])
      const claimed = (await claim()).find((item) => Number(item.order_id) === other)
      assert.ok(claimed, `intento ${attempt}`)
      await finish(claimed.id, attempt, "retry")
    }
    row = (await db.query<Record<string, unknown>>("select * from arca_voucher_emails where order_id=$1", [other])).rows[0]
    assert.equal(row.status, "failed")
    assert.equal(row.next_attempt_at, null)

    assert.equal(row.delivery_uncertain, false, "sólo rechazos confirmados: fallido, no revisión")
    await assert.rejects(db.query("select * from retry_arca_voucher_email($1, $2, null, null)", [row.id, BUYER]), /EMAIL_RETRY_ACTOR_FORBIDDEN/)
    await assert.rejects(db.query("select * from retry_arca_voucher_email($1, $2, 'no-es-email', null)", [row.id, ADMIN]), /EMAIL_RECIPIENT_INVALID/)
    await db.query("select * from retry_arca_voucher_email($1, $2, 'Nuevo@Example.com', null)", [row.id, ADMIN])
    row = (await db.query<Record<string, unknown>>("select * from arca_voucher_emails where order_id=$1", [other])).rows[0]
    assert.deepEqual([row.status, row.attempts, row.recipient, row.idempotency_generation], ["pending", 0, "nuevo@example.com", 2],
      "reintento manual: generación (clave) nueva")
    await assert.rejects(db.query("select * from retry_arca_voucher_email($1, $2, null, null)", [second.id, ADMIN]), /EMAIL_ALREADY_SENT/)
  } finally {
    await db.close()
  }
})

const SHA_A = "a".repeat(64)
const SHA_B = "b".repeat(64)

async function emailRow(db: Db, id: unknown) {
  return (await db.query<Record<string, unknown>>("select * from arca_voucher_emails where id=$1", [id])).rows[0]
}

async function prepare(db: Db, id: unknown, attempt: number, sha: string) {
  return (await db.query<{ action: string; idempotency_key: string | null }>(
    "select * from prepare_arca_voucher_email_send($1, $2, $3)", [id, attempt, sha])).rows[0]
}

test("idempotencia: el contenido se fija por generación; nunca la misma clave con otro contenido", async () => {
  const db = await setup()
  try {
    const id = await insertOrder(db, { usuario_id: BUYER })
    await confirmOrder(db, id)
    await authorize(db, id, "production")
    const claim = async () => (await db.query<Record<string, unknown>>("select * from claim_arca_voucher_emails(1, 60)")).rows[0]
    const finish = (rowId: unknown, attempt: number, outcome: string, uncertain: boolean) =>
      db.query("select * from finish_arca_voucher_email($1, $2, $3, 'x', null, $4)", [rowId, attempt, outcome, uncertain])
    const due = () => db.query("update arca_voucher_emails set next_attempt_at=now() - interval '1 second' where status='pending'")

    let row = await claim()
    assert.deepEqual(await prepare(db, row.id, 1, SHA_A), { action: "send", idempotency_key: `arca-voucher-email:invoice:${id}:g1` })
    assert.equal((await prepare(db, row.id, 0, SHA_A)).action, "stale", "intento viejo")
    // Rechazo confirmado: otro contenido abre una generación nueva (clave nueva).
    await finish(row.id, 1, "retry", false)
    await due()
    row = await claim()
    assert.deepEqual(await prepare(db, row.id, 2, SHA_B), { action: "send", idempotency_key: `arca-voucher-email:invoice:${id}:g2` })
    // Respuesta ambigua: mismo contenido -> misma clave; otro contenido -> revisión.
    await finish(row.id, 2, "retry", true)
    await due()
    row = await claim()
    assert.equal((await prepare(db, row.id, 3, SHA_B)).idempotency_key, `arca-voucher-email:invoice:${id}:g2`)
    await finish(row.id, 3, "retry", false)
    assert.equal((await emailRow(db, row.id)).delivery_uncertain, true, "la incertidumbre no se borra")
    await due()
    row = await claim()
    assert.equal((await prepare(db, row.id, 4, SHA_A)).action, "review")
    const reviewed = await emailRow(db, row.id)
    assert.deepEqual([reviewed.status, reviewed.review_reason], ["review", "payload_changed"])
    assert.equal(await claim(), undefined, "una fila en revisión no se reenvía sola")
  } finally {
    await db.close()
  }
})

test("idempotencia: vencida la protección (23 h) o agotados los reintentos tras un envío incierto -> revisión; Admin resuelve", async () => {
  const db = await setup()
  try {
    const ids = []
    for (let index = 0; index < 3; index += 1) {
      const id = await insertOrder(db, { usuario_id: BUYER })
      await confirmOrder(db, id)
      await authorize(db, id, "production")
      ids.push(id)
    }
    const byOrder = async (orderId: number) =>
      (await db.query<Record<string, unknown>>("select * from arca_voucher_emails where order_id=$1", [orderId])).rows[0]
    const claimOrder = async (orderId: number) => {
      await db.query("update arca_voucher_emails set next_attempt_at=now() + interval '1 hour' where order_id<>$1 and status='pending'", [orderId])
    await db.query("update arca_voucher_emails set next_attempt_at=now() - interval '1 second' where order_id=$1 and status='pending'", [orderId])
      return (await db.query<Record<string, unknown>>("select * from claim_arca_voucher_emails(50, 60)")).rows.find((row) => Number(row.order_id) === orderId)
    }
    const finish = (rowId: unknown, attempt: number, uncertain: boolean) =>
      db.query("select * from finish_arca_voucher_email($1, $2, 'retry', 'timeout', null, $3)", [rowId, attempt, uncertain])

    // a) Timeout y la protección vence antes del próximo intento: el claim la pasa a revisión.
    let row = await claimOrder(ids[0])
    await prepare(db, row?.id, 1, SHA_A)
    await finish(row?.id, 1, true)
    await db.query("update arca_voucher_emails set first_send_at=now() - interval '23 hours 1 minute' where order_id=$1", [ids[0]])
    assert.equal(await claimOrder(ids[0]), undefined)
    assert.deepEqual([(await byOrder(ids[0])).status, (await byOrder(ids[0])).review_reason], ["review", "idempotency_window_expired"])

    // b) Seis intentos con alguno incierto: revisión, no "fallido".
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      row = await claimOrder(ids[1])
      await prepare(db, row?.id, attempt, SHA_A)
      await finish(row?.id, attempt, attempt === 2)
    }
    assert.deepEqual([(await byOrder(ids[1])).status, (await byOrder(ids[1])).review_reason], ["review", "retries_exhausted_uncertain"])

    // c) 409 por contenido distinto informado por el proveedor.
    row = await claimOrder(ids[2])
    await prepare(db, row?.id, 1, SHA_A)
    await db.query("select * from finish_arca_voucher_email($1, 1, 'review', '409', null, true)", [row?.id])
    assert.deepEqual([(await byOrder(ids[2])).status, (await byOrder(ids[2])).review_reason], ["review", "provider_conflict"])

    // Admin: reenviar exige motivo y abre una clave nueva; o marcar como enviado (auditado).
    const reviewA = await byOrder(ids[0])
    await assert.rejects(db.query("select * from retry_arca_voucher_email($1, $2, null, ' ')", [reviewA.id, ADMIN]), /EMAIL_RETRY_REASON_REQUIRED/)
    await db.query("select * from retry_arca_voucher_email($1, $2, null, 'El cliente confirmó que no lo recibió')", [reviewA.id, ADMIN])
    const retried = await byOrder(ids[0])
    assert.deepEqual([retried.status, retried.idempotency_generation, retried.delivery_uncertain, retried.payload_sha256],
      ["pending", 2, false, null])
    const reviewB = await byOrder(ids[1])
    await assert.rejects(db.query("select * from resolve_arca_voucher_email_as_sent($1, $2, '')", [reviewB.id, ADMIN]), /EMAIL_RESOLUTION_REASON_REQUIRED/)
    await assert.rejects(db.query("select * from resolve_arca_voucher_email_as_sent($1, $2, 'ok')", [reviewB.id, BUYER]), /EMAIL_RETRY_ACTOR_FORBIDDEN/)
    await db.query("select * from resolve_arca_voucher_email_as_sent($1, $2, 'Entregado según el panel de Resend')", [reviewB.id, ADMIN])
    assert.equal((await byOrder(ids[1])).status, "sent")
    await assert.rejects(db.query("select * from resolve_arca_voucher_email_as_sent($1, $2, 'otra vez')", [reviewB.id, ADMIN]), /EMAIL_NOT_IN_REVIEW/)
    const audit = await db.query("select action from order_audit_events where action in ('arca_voucher_email_retry', 'arca_voucher_email_resolved_sent')")
    assert.equal(audit.rows.length, 2)
  } finally {
    await db.close()
  }
})

test("reconciliación: comprobante autorizado sin fila de correo se encola una vez; sin históricos ni homologación", async () => {
  const db = await setup()
  try {
    await db.query("update arca_voucher_email_settings set queue_since = now() - interval '30 days'")
    const lost = await insertOrder(db, { usuario_id: BUYER })
    await confirmOrder(db, lost)
    // El encolado falla (tabla no disponible) y el CAE se guarda igual.
    await db.query("alter table arca_voucher_emails rename to arca_voucher_emails_broken")
    await authorize(db, lost, "production")
    await db.query("alter table arca_voucher_emails_broken rename to arca_voucher_emails")
    const old = await insertOrder(db, { usuario_id: BUYER })
    await confirmOrder(db, old)
    await db.query("alter table arca_voucher_emails rename to arca_voucher_emails_broken")
    await authorize(db, old, "production")
    await db.query("alter table arca_voucher_emails_broken rename to arca_voucher_emails")
    await db.query("update ordenes set invoice_created_at = now() - interval '8 days' where id=$1", [old])
    const homologation = await insertOrder(db, { usuario_id: BUYER })
    await confirmOrder(db, homologation)
    await authorize(db, homologation, "homologation")
    const note = await db.query<{ id: string }>(
      "insert into order_credit_notes (order_id, status, arca_environment, authorized_at) values ($1, 'authorized', 'production', now()) returning id", [lost])

    const reconcile = async () => (await db.query<{ n: number }>("select reconcile_arca_voucher_emails(200) as n")).rows[0].n
    assert.equal(await reconcile(), 2, "la factura perdida y la NC sin fila")
    assert.equal(await reconcile(), 0, "idempotente")
    const keys = (await db.query<{ voucher_key: string }>("select voucher_key from arca_voucher_emails order by voucher_key")).rows.map((row) => row.voucher_key)
    assert.deepEqual(keys, [`credit_note:${note.rows[0].id}`, `invoice:${lost}`])

    // Antes del corte de la migración: nunca.
    await db.query("delete from arca_voucher_emails")
    await db.query("update arca_voucher_email_settings set queue_since = now() + interval '1 minute'")
    assert.equal(await reconcile(), 0)

    await db.query("select set_config('request.jwt.claim.role','authenticated',false)")
    await assert.rejects(reconcile(), /FORBIDDEN/)
  } finally {
    await db.close()
  }
})

test("sin envíos masivos: una fila pendiente de más de 7 días se marca 'skipped'; Admin puede enviarla a mano", async () => {
  const db = await setup()
  try {
    const id = await insertOrder(db, { usuario_id: BUYER })
    await confirmOrder(db, id)
    await authorize(db, id, "production")
    await db.query("update arca_voucher_emails set created_at = now() - interval '8 days'")
    assert.equal((await db.query("select * from claim_arca_voucher_emails(10, 60)")).rows.length, 0)
    const row = (await db.query<Record<string, unknown>>("select * from arca_voucher_emails")).rows[0]
    assert.equal(row.status, "skipped")
    await db.query("select * from retry_arca_voucher_email($1, $2, null, null)", [row.id, ADMIN])
    assert.equal((await db.query("select * from claim_arca_voucher_emails(10, 60)")).rows.length, 1, "pedido por Admin: se envía")
  } finally {
    await db.close()
  }
})
