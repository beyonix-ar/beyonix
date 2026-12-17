import assert from "node:assert/strict"
import test from "node:test"

import { arcaCertificateStatus } from "./certificate-status.ts"
import { buildArcaFiscalNotifications, isArcaOperationallyExpected } from "./fiscal-alerts.ts"
import {
  processVoucherEmailQueue,
  voucherEmailContent,
  type VoucherEmailDependencies,
  type VoucherEmailRow,
} from "./voucher-email-delivery.ts"
import { sendEmailWithAttachment, type EmailWithAttachmentPayload } from "../email/send-email-with-attachment.ts"

// Correo de comprobantes autorizados, sender de Resend y alertas fiscales.
// Ningún test envía correos reales: el proveedor y el fetch se inyectan.

const row = (overrides: Partial<VoucherEmailRow> = {}): VoucherEmailRow => ({
  id: "11111111-1111-4111-8111-111111111111",
  voucher_key: "invoice:42",
  order_id: 42,
  voucher_kind: "invoice",
  credit_note_id: null,
  recipient: "ana@example.com",
  attempts: 1,
  ...overrides,
})

const PDF = { ok: true as const, pdf: new Uint8Array([37, 80, 68, 70]), filename: "Factura-00003-00000008.pdf", voucher: { type: 11 as const, point: 3, number: 8 } }

function harness(
  rows: VoucherEmailRow[],
  overrides: Partial<VoucherEmailDependencies> = {},
  gate: { action: string; idempotency_key: string | null } = { action: "send", idempotency_key: "arca-voucher-email:invoice:42:g1" },
) {
  const calls: Array<{ fn: string; args: Record<string, unknown> }> = []
  const sent: EmailWithAttachmentPayload[] = []
  const deps: VoucherEmailDependencies = {
    rpc: async (fn, args) => {
      calls.push({ fn, args })
      if (fn === "claim_arca_voucher_emails") return { data: rows.splice(0, 1), error: null }
      if (fn === "prepare_arca_voucher_email_send") return { data: [gate], error: null }
      if (fn === "reconcile_arca_voucher_emails") return { data: 0, error: null }
      return { data: [], error: null }
    },
    buildPdf: async () => PDF,
    send: async (payload) => {
      sent.push(payload)
      return { ok: true, messageId: "msg-1" }
    },
    siteUrl: "https://beyonix.example",
    ...overrides,
  }
  const finishes = () => calls.filter((call) => call.fn === "finish_arca_voucher_email").map((call) => call.args)
  return { deps, calls, sent, finishes }
}

test("envío correcto: adjunta el PDF autorizado, clave de idempotencia estable y registra 'sent'", async () => {
  const { deps, sent, finishes, calls } = harness([row()])
  const result = await processVoucherEmailQueue(deps)
  assert.deepEqual(result, { enqueued: 0, claimed: 1, sent: 1, retried: 0, failed: 0, review: 0 })
  assert.equal(sent.length, 1)
  assert.equal(sent[0].to, "ana@example.com")
  // La clave la entrega la base junto con la huella del contenido.
  assert.equal(sent[0].idempotencyKey, "arca-voucher-email:invoice:42:g1")
  const prepare = calls.find((call) => call.fn === "prepare_arca_voucher_email_send")
  assert.match(String(prepare?.args.p_payload_sha256), /^[0-9a-f]{64}$/)
  assert.equal(calls[0].fn, "reconcile_arca_voucher_emails", "primero recupera comprobantes sin fila")
  assert.equal(sent[0].attachment.filename, "Factura-00003-00000008.pdf")
  assert.match(sent[0].subject, /Factura C 00003-00000008 · Pedido BX-1042/)
  assert.match(sent[0].html, /BEYONIX/)
  assert.match(sent[0].html, /https:\/\/beyonix\.example\/cuenta\/compras\/42/)
  assert.deepEqual(finishes(), [{ p_id: row().id, p_attempt: 1, p_outcome: "sent", p_error: null, p_message_id: "msg-1", p_uncertain: false }])
  // El correo sólo lee comprobantes: jamás llama a la emisión.
  assert.ok(calls.every((call) => !/arca_invoice|credit_note_request|requestCae/.test(call.fn)))
})

test("errores: ambiguo -> reintento incierto; rechazo confirmado -> 'failed'; conflicto de clave -> revisión", async () => {
  const transient = harness([row()], { send: async () => ({ ok: false, kind: "retry", uncertain: true, error: "El proveedor de correo respondió 503." }) })
  assert.deepEqual(await processVoucherEmailQueue(transient.deps), { enqueued: 0, claimed: 1, sent: 0, retried: 1, failed: 0, review: 0 })
  assert.equal(transient.finishes()[0].p_outcome, "retry")
  assert.equal(transient.finishes()[0].p_uncertain, true)

  const permanent = harness([row()], { send: async () => ({ ok: false, kind: "rejected", uncertain: false, error: "El proveedor de correo respondió 422." }) })
  await processVoucherEmailQueue(permanent.deps)
  assert.equal(permanent.finishes()[0].p_outcome, "failed")
  assert.equal(permanent.finishes()[0].p_uncertain, false)

  const conflict = harness([row()], { send: async () => ({ ok: false, kind: "conflict", uncertain: true, error: "409" }) })
  assert.equal((await processVoucherEmailQueue(conflict.deps)).review, 1)
  assert.equal(conflict.finishes()[0].p_outcome, "review")

  // La base decidió revisión (protección vencida o contenido distinto): no se llama al proveedor.
  const gated = harness([row()], {}, { action: "review", idempotency_key: null })
  assert.equal((await processVoucherEmailQueue(gated.deps)).review, 1)
  assert.equal(gated.sent.length, 0)
  assert.equal(gated.finishes().length, 0, "la base ya cerró la fila")

  const noRecipient = harness([row({ recipient: null })])
  await processVoucherEmailQueue(noRecipient.deps)
  assert.equal(noRecipient.sent.length, 0)
  assert.equal(noRecipient.finishes()[0].p_outcome, "failed")

  const missingPdf = harness([row()], { buildPdf: async () => ({ ok: false, status: 404, error: "La factura no está disponible." }) })
  await processVoucherEmailQueue(missingPdf.deps)
  assert.equal(missingPdf.sent.length, 0)
  assert.equal(missingPdf.finishes()[0].p_outcome, "failed")

  const readError = harness([row()], { buildPdf: async () => { throw new Error("db caída") } })
  await processVoucherEmailQueue(readError.deps)
  assert.equal(readError.finishes()[0].p_outcome, "retry")
})

test("NC: asunto y cuerpo de Nota de Crédito C con el comprobante propio", () => {
  const content = voucherEmailContent(row({ voucher_kind: "credit_note" }), { type: 13, point: 3, number: 2 }, null)
  assert.match(content.subject, /^Nota de Crédito C 00003-00000002/)
  assert.match(content.html, /nota de crédito/i)
  assert.doesNotMatch(content.html, /cuenta\/compras/, "sin URL configurada no hay botón")
})

test("sender: Idempotency-Key, adjunto en base64, clasificación de errores y sin configuración", async () => {
  const env = { RESEND_API_KEY: "re_test", STORE_EMAIL_FROM: "BEYONIX <ventas@example.com>" }
  const payload: EmailWithAttachmentPayload = {
    to: "ana@example.com", subject: "Factura", html: "<p>x</p>",
    attachment: { filename: "f.pdf", content: new Uint8Array([1, 2, 3]) }, idempotencyKey: "arca-voucher-email:invoice:1",
  }
  let captured: RequestInit | null = null
  const ok = await sendEmailWithAttachment(payload, {
    env,
    fetchImpl: async (_url, init) => {
      captured = init
      return new Response(JSON.stringify({ id: "re_1" }), { status: 200 })
    },
  })
  assert.deepEqual(ok, { ok: true, messageId: "re_1" })
  const init = captured as unknown as RequestInit
  assert.equal(new Headers(init.headers).get("Idempotency-Key"), "arca-voucher-email:invoice:1")
  const body = JSON.parse(String(init.body)) as { attachments: Array<{ filename: string; content: string }> }
  assert.deepEqual(body.attachments, [{ filename: "f.pdf", content: Buffer.from([1, 2, 3]).toString("base64") }])

  const status = async (code: number) =>
    sendEmailWithAttachment(payload, { env, fetchImpl: async () => new Response("{}", { status: code }) })
  assert.deepEqual(await status(500), { ok: false, kind: "retry", uncertain: true, error: "El proveedor de correo respondió 500." })
  assert.deepEqual(await status(429), { ok: false, kind: "retry", uncertain: false, error: "El proveedor de correo respondió 429." })
  assert.deepEqual(await status(422), { ok: false, kind: "rejected", uncertain: false, error: "El proveedor de correo respondió 422." })
  const resend409 = async (name: string) => sendEmailWithAttachment(payload, {
    env, fetchImpl: async () => new Response(JSON.stringify({ statusCode: 409, name }), { status: 409 }),
  })
  const concurrent = await resend409("concurrent_idempotent_requests")
  assert.equal(concurrent.ok === false && concurrent.kind, "retry")
  const changed = await resend409("invalid_idempotent_request")
  assert.equal(changed.ok === false && changed.kind, "conflict")
  assert.equal(changed.ok === false && changed.uncertain, true)
  const timeout = await sendEmailWithAttachment(payload, {
    env,
    fetchImpl: async () => { throw Object.assign(new Error("timeout"), { name: "TimeoutError" }) },
  })
  assert.deepEqual(timeout, { ok: false, kind: "retry", uncertain: true, error: "El proveedor de correo no respondió a tiempo." })
  assert.deepEqual(await sendEmailWithAttachment(payload, { env: {}, fetchImpl: async () => { throw new Error("no debe llamarse") } }),
    { ok: false, kind: "rejected", uncertain: false, error: "El correo saliente no está configurado." })
})

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.parse("2026-12-05T12:00:00Z")
const certificate = (daysLeft: number | null) => arcaCertificateStatus({
  certificateType: daysLeft === null ? null : "production",
  certificateExpiresAt: daysLeft === null ? null : new Date(NOW + daysLeft * DAY).toISOString(),
}, NOW)

test("certificado: vigente, próximo a vencer en 30/15/7 días, vencido y error de configuración", () => {
  assert.equal(certificate(45).state, "valid")
  assert.deepEqual([certificate(30).state, certificate(30).threshold], ["expiring", 30])
  assert.deepEqual([certificate(16).threshold, certificate(15).threshold, certificate(8).threshold, certificate(7).threshold],
    [30, 15, 15, 7])
  assert.deepEqual([certificate(1).state, certificate(1).threshold], ["expiring", 7])
  assert.equal(certificate(-1).state, "expired")
  assert.equal(certificate(0).state, "expired")
  assert.equal(certificate(null).state, "config_error")
  assert.equal(certificate(null).label, "Error de configuración")
})

test("alertas fiscales: cada umbral del certificado vuelve a avisar; correos fallidos; sin duplicar tareas por pedido", () => {
  const base = { failedEmails: 0, configuration: { expected: true, valid: true }, pendingObligationOrderIds: [] }
  assert.deepEqual(buildArcaFiscalNotifications({ ...base, certificate: certificate(60) }), [])
  const at30 = buildArcaFiscalNotifications({ ...base, certificate: certificate(29) })
  const at7 = buildArcaFiscalNotifications({ ...base, certificate: certificate(6) })
  assert.equal(at30.length, 1)
  assert.notEqual(at30[0].eventKey, at7[0].eventKey, "un umbral nuevo es una alerta nueva")
  assert.equal(at7[0].priority, "attention")
  const all = buildArcaFiscalNotifications({ ...base, certificate: certificate(-2), failedEmails: 3 })
  assert.deepEqual(all.map((notification) => notification.title), [
    "Certificado ARCA vencido",
    "3 comprobantes sin enviar por correo",
  ])
  assert.ok(all.every((notification) => notification.kind === "action" && notification.type === "invoice"))
  // Sin secretos ni datos de clientes en el texto.
  assert.doesNotMatch(JSON.stringify(all), /BEGIN CERTIFICATE|CUIT \d|@/)
})

test("alertas fiscales: config_error sólo si ARCA se espera operativo; obligaciones sin tope de 500 y sin duplicar", () => {
  const base = { certificate: certificate(null), failedEmails: 0, pendingObligationOrderIds: [] }
  // Apagado a propósito: sin variables, kill switch ni control. Ningún aviso engañoso.
  assert.equal(isArcaOperationallyExpected({}, { autoInvoicingEnabled: false, controlEnabled: false }), false)
  assert.deepEqual(buildArcaFiscalNotifications({ ...base, configuration: { expected: false, valid: false } }), [])
  // Variables cargadas (aunque rotas), kill switch o control activo: se espera ARCA.
  assert.equal(isArcaOperationallyExpected({ ARCA_CERT: "x" }, { autoInvoicingEnabled: false, controlEnabled: false }), true)
  assert.equal(isArcaOperationallyExpected({}, { autoInvoicingEnabled: true, controlEnabled: false }), true)
  assert.equal(isArcaOperationallyExpected({ ARCA_ENV: " " }, { autoInvoicingEnabled: false, controlEnabled: true }), true)
  const configError = buildArcaFiscalNotifications({ ...base, configuration: { expected: true, valid: false } })
  assert.deepEqual(configError.map((notification) => [notification.title, notification.priority]),
    [["Configuración ARCA con errores", "attention"]])
  assert.doesNotMatch(JSON.stringify(configError), /ARCA_CERT|ARCA_PRIVATE_KEY|BEGIN/)

  // 600 obligaciones (más que el tope de 500 pedidos de la campana): las 500 cargadas
  // ya tienen su tarea por pedido; el resto se avisa una sola vez, agregado.
  const ids = Array.from({ length: 600 }, (_, index) => index + 1)
  const covered = new Set(ids.slice(100))
  const valid = { ...base, certificate: certificate(60), configuration: { expected: true, valid: true } }
  const [aggregated, ...rest] = buildArcaFiscalNotifications({ ...valid, pendingObligationOrderIds: [...ids, 1] }, { coveredOrderIds: covered })
  assert.equal(rest.length, 0)
  assert.equal(aggregated.title, "100 ventas con Factura C pendiente", "sin duplicar ids")
  assert.equal(aggregated.actionUrl, "/admin/facturacion")
  assert.deepEqual(buildArcaFiscalNotifications({ ...valid, pendingObligationOrderIds: ids }, { coveredOrderIds: new Set(ids) }), [],
    "todas cubiertas por tareas por pedido")
  const more = buildArcaFiscalNotifications({ ...valid, pendingObligationOrderIds: [...ids, 900] }, { coveredOrderIds: covered })
  assert.notEqual(more[0].eventKey, aggregated.eventKey, "una obligación nueva vuelve a avisar")
})

test("cola: reserva de a una y respeta el presupuesto de tiempo (nunca deja filas reservadas sin procesar)", async () => {
  const rows = [row({ id: "a" }), row({ id: "b" }), row({ id: "c" })]
  const { deps, calls } = harness(rows)
  let clock = 0
  const result = await processVoucherEmailQueue(
    { ...deps, send: async (payload) => { clock += 40_000; return deps.send(payload) } },
    { deadlineMs: 60_000, now: () => clock },
  )
  assert.equal(result.claimed, 2, "la tercera no se reserva: queda en cola para la próxima corrida")
  assert.equal(rows.length, 1)
  assert.ok(calls.filter((call) => call.fn === "claim_arca_voucher_emails").every((call) => call.args.p_limit === 1))
})

test("facturación manual: PDF manual, sin código de pedido ni enlace a la cuenta, y sin tocar buildPdf de pedidos", async () => {
  const manualRow = row({
    voucher_key: "manual_invoice:5b0c2a52-8a1f-4c55-9a52-3a0c4f1e2d11", order_id: null, voucher_kind: "manual_invoice",
    manual_invoice_id: "5b0c2a52-8a1f-4c55-9a52-3a0c4f1e2d11", manual_credit_note_id: null,
  })
  const manualPdfCalls: Array<[string, string | null]> = []
  const { deps, sent, finishes } = harness([manualRow], {
    buildPdf: async () => { throw new Error("no debe generarse un PDF de pedido") },
    buildManualPdf: async (invoiceId, noteId) => { manualPdfCalls.push([invoiceId, noteId]); return PDF },
  })
  assert.equal((await processVoucherEmailQueue(deps)).sent, 1)
  assert.deepEqual(manualPdfCalls, [["5b0c2a52-8a1f-4c55-9a52-3a0c4f1e2d11", null]])
  assert.equal(sent[0].subject, "Factura C 00003-00000008 · BEYONIX")
  assert.ok(!sent[0].html.includes("BX-"))
  assert.ok(!sent[0].html.includes("/cuenta/compras"))
  assert.equal(finishes()[0].p_outcome, "sent")
})

test("facturación manual: la NC usa su propio id y sin constructor manual la fila se reintenta (nunca se pierde)", async () => {
  const noteRow = row({
    voucher_key: "manual_credit_note:8d0c2a52-8a1f-4c55-9a52-3a0c4f1e2d12", order_id: null, voucher_kind: "manual_credit_note",
    manual_invoice_id: "5b0c2a52-8a1f-4c55-9a52-3a0c4f1e2d11", manual_credit_note_id: "8d0c2a52-8a1f-4c55-9a52-3a0c4f1e2d12",
  })
  const calls: Array<string | null> = []
  const withBuilder = harness([{ ...noteRow }], {
    buildManualPdf: async (_invoice, noteId) => { calls.push(noteId); return { ...PDF, voucher: { type: 13, point: 3, number: 2 } } },
  })
  await processVoucherEmailQueue(withBuilder.deps)
  assert.deepEqual(calls, ["8d0c2a52-8a1f-4c55-9a52-3a0c4f1e2d12"])
  assert.match(withBuilder.sent[0].subject, /^Nota de Crédito C 00003-00000002/)

  const withoutBuilder = harness([{ ...noteRow }])
  const result = await processVoucherEmailQueue(withoutBuilder.deps)
  assert.equal(result.retried, 1)
  assert.equal(withoutBuilder.sent.length, 0)
  assert.equal(withoutBuilder.finishes()[0].p_outcome, "retry")
})
