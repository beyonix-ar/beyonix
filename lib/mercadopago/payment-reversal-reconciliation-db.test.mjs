import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { mock } from 'node:test'
import { createIsolatedPostgres, stopIsolatedPostgres } from '../fixtures/isolated-postgres.mjs'
import { processMercadoPagoPostConfirmationReversal } from './post-confirmation-reversal.ts'
import { runMercadoPagoPaymentReversalReconciliation } from './payment-reversal-reconciliation.ts'

// Reintegros externos y contracargos sobre pagos YA CONFIRMADOS sin webhook
// (Codex): PostgreSQL REAL y aislado con la migración real
// 20261203155000, la compuerta de mantenimiento real (20261126120000), el
// registro idempotente de incidencias real (20261015170000) y la lógica
// TypeScript real del webhook (post-confirmation-reversal.ts) y de la
// conciliación (payment-reversal-reconciliation.ts). Las escrituras de la app
// entran como PostgREST: session_user = authenticator, rol service_role.

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const migration = (name) => read(`../../supabase/migrations/${name}`)
const block = (name, start, end) => {
  const sql = migration(name)
  const from = sql.indexOf(start)
  assert.ok(from >= 0, `${name}: falta ${start}`)
  const to = sql.indexOf(end, from)
  assert.ok(to > from, `${name}: falta el final de ${start}`)
  return sql.slice(from, to + end.length)
}
const GATE = '20261126120000_platform_maintenance_gate.sql'
const INCIDENTS = '20261015170000_mercadopago_refund_closure.sql'
const REVERSALS = '20261203155000_mercadopago_confirmed_payment_reversal_reconciliation.sql'

const DAY = 24 * 60 * 60 * 1000
const ref = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const fp = (n) => `fp-${n}`
const pid = (n) => String(1000 + n)

/** Cliente admin mínimo con los contratos de PostgREST que usan estos caminos (rpc, select/eq/like). */
function pgAdmin(pg) {
  const normalize = (value) => value instanceof Date ? value.toISOString() : value
  const normalizeRow = (row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, normalize(value)]))
  return {
    async rpc(name, args = {}) {
      const keys = Object.keys(args)
      const values = keys.map((key) => args[key] !== null && typeof args[key] === 'object' ? JSON.stringify(args[key]) : args[key])
      try {
        const result = await pg.query(`select * from public.${name}(${keys.map((key, index) => `${key} => $${index + 1}`).join(', ')})`, values)
        if (result.fields.length === 1 && result.fields[0].name === name) {
          return { data: result.rows.length ? normalize(result.rows[0][name]) : null, error: null }
        }
        return { data: result.rows.map(normalizeRow), error: null }
      } catch (error) {
        return { data: null, error: { message: error.message, code: error.code } }
      }
    },
    from(table) {
      const filters = []
      let columns = '*'
      const column = (name) => name.replace(/^(\w+)->>(\w+)$/, "$1->>'$2'")
      const run = async () => {
        try {
          const where = filters.map(([name, op], index) => `${column(name)} ${op} $${index + 1}`).join(' and ')
          const result = await pg.query(`select ${columns} from public.${table}${where ? ` where ${where}` : ''}`, filters.map(([, , value]) => value))
          return { data: result.rows.map(normalizeRow), error: null }
        } catch (error) {
          return { data: null, error: { message: error.message, code: error.code } }
        }
      }
      const builder = {
        select(value) { columns = value; return builder },
        eq(name, value) { filters.push([name, '=', value]); return builder },
        like(name, value) { filters.push([name, 'like', value]); return run() },
        then(resolve, reject) { return run().then(resolve, reject) },
      }
      return builder
    },
  }
}

test('reintegros y contracargos de pagos confirmados se recuperan sin webhook', { timeout: 300000 }, async (t) => {
  const { server, databaseDir } = await createIsolatedPostgres('beyonix-mp-reversal-pg')
  const clients = []
  const connect = async ({ postgrest }) => {
    const pg = server.getPgClient('postgres', '127.0.0.1')
    await pg.connect()
    clients.push(pg)
    await pg.query("set statement_timeout = '20s'")
    if (postgrest) {
      // Igual que PostgREST: sesión authenticator con el rol del JWT.
      await pg.query('set session authorization authenticator')
      await pg.query('set role service_role')
    }
    await pg.query(`select set_config('request.jwt.claims', '{"role":"service_role"}', false)`)
    return pg
  }
  const warn = mock.method(console, 'warn', () => {})
  const error = mock.method(console, 'error', () => {})
  try {
    await server.initialise(); await server.start()
    const db = await connect({ postgrest: false })
    await db.query(`
      create role anon; create role authenticated; create role service_role;
      create role authenticator noinherit; grant service_role to authenticator;
      create schema auth;
      create function auth.role() returns text language sql stable as $$
        select nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role'
      $$;
      create function public.current_user_role() returns text language sql stable as $$ select null::text $$;
      grant usage on schema public, auth to anon, authenticated, service_role;
      grant execute on function auth.role() to anon, authenticated, service_role;
      create table public.ordenes (
        id bigint primary key, created_at timestamptz not null default now(), estado text not null,
        total numeric, external_amount_due numeric, financial_status text, payment_method_id text,
        payment_id text, payment_status text, payment_confirmed_at timestamptz, payment_confirmed_amount numeric,
        paid_at timestamptz, invoice_status text, credit_note_required boolean default false,
        mercadopago_reference uuid, mercadopago_reference_assigned_at timestamptz, mercadopago_checkout_fingerprint text);
      create table public.order_audit_events (id bigint generated always as identity primary key, order_id bigint,
        actor_type text, actor_id uuid, action text, previous_status text, new_status text, metadata jsonb,
        created_at timestamptz default now());
      create table public.mercadopago_order_refunds (id uuid primary key default gen_random_uuid(), order_id bigint,
        payment_id text, status text, mp_refund_id text, amount numeric);
      create table public.order_credit_notes (id uuid primary key default gen_random_uuid(), order_id bigint,
        status text, total_amount numeric);
      create table public.order_audit_incident_resolutions (audit_event_id bigint primary key
        references public.order_audit_events(id), resolution text not null, note text not null,
        resolved_by uuid, resolved_at timestamptz not null default now());
      grant select on public.ordenes, public.order_audit_events, public.mercadopago_order_refunds to service_role;`)
    await db.query([
      block(GATE, 'create table if not exists public.platform_maintenance (', 'on conflict (id) do nothing;'),
      block(GATE, 'create or replace function public.platform_maintenance_gate()', '$$;'),
      block(GATE, 'create or replace function public.platform_maintenance_attach_gate(', '$$;'),
      block(INCIDENTS, 'create unique index if not exists order_audit_events_payment_incident_key_idx', "and metadata ? 'incidentKey';"),
      block(INCIDENTS, 'create or replace function public.record_mercadopago_payment_incident(', '$$;'),
      'grant execute on function public.record_mercadopago_payment_incident(bigint, text, text, jsonb) to service_role;',
    ].join('\n'))
    await db.query(migration(REVERSALS))
    // Mismas tablas con compuerta que en producción (21 de M0 + la del lote).
    await db.query(`select public.platform_maintenance_attach_gate(array['ordenes', 'order_audit_events',
      'mercadopago_order_refunds', 'order_credit_notes', 'mercadopago_payment_reversal_reconciliation'])`)
    // Pausa opcional al auditar (fuerza el entrelazado del webhook con la conciliación).
    await db.query(`
      create function public.test_pause_audit() returns trigger language plpgsql as $$
      begin
        perform pg_sleep(coalesce(nullif(current_setting('test.pause_seconds', true), ''), '0')::float8);
        return new;
      end $$;
      create trigger test_pause_audit before insert on public.order_audit_events
        for each row execute function public.test_pause_audit();`)

    // Pedidos confirmados: n = id; días desde la confirmación.
    // 10, 14 y 15: contracargos a los 200, 400 y 550 días; 16: Mercado Pago deja de responderlo.
    const orders = { 1: 3, 2: 5, 3: 8, 4: 12, 5: 2, 6: 20, 7: 25, 8: 40, 9: 60, 10: 200, 11: 194, 12: 1, 13: 1, 14: 400, 15: 550, 16: 700 }
    const insertConfirmed = (n, days) => db.query(`insert into public.ordenes (id, created_at, estado, total, external_amount_due, financial_status,
          payment_method_id, payment_id, payment_status, payment_confirmed_at, payment_confirmed_amount, paid_at,
          invoice_status, mercadopago_reference, mercadopago_checkout_fingerprint)
        values ($1, now() - make_interval(days => $2 + 1), 'entregado', 1000, 1000, 'payment_confirmed', 'mercadopago',
          $3, 'approved', now() - make_interval(days => $2), 1000, now() - make_interval(days => $2), 'authorized', $4, $5)`,
      [n, days, pid(n), ref(n), fp(n)])
    for (const [n, days] of Object.entries(orders)) await insertConfirmed(Number(n), days)
    // Pedido que NO es de Mercado Pago y pedido sin confirmar: nunca entran a la cola.
    await db.query(`insert into public.ordenes (id, estado, payment_method_id, payment_id, paid_at) values
      (90, 'entregado', 'transferencia', '9090', now()), (91, 'pendiente', 'mercadopago', '9091', null)`)
    // BEYONIX reintegró el pedido 8 (intento propio confirmado).
    await db.query(`insert into public.mercadopago_order_refunds (order_id, payment_id, status, mp_refund_id, amount)
      values (8, $1, 'confirmed', '5008', 1000)`, [pid(8)])
    await db.query(`insert into public.order_credit_notes (order_id, status, total_amount) values (8, 'authorized', 1000)`)

    // Estado de Mercado Pago por pago (mutable entre fases).
    const mp = new Map()
    const base = (n, extra = {}) => ({
      id: Number(pid(n)), status: 'approved', external_reference: `order:${ref(n)}`,
      metadata: { checkout_fingerprint: fp(n) }, date_created: new Date(Date.now() - (orders[n] + 1) * DAY).toISOString(),
      transaction_amount: 1000, currency_id: 'ARS', refunds: [], transaction_amount_refunded: 0, ...extra,
    })
    for (const n of Object.keys(orders)) mp.set(pid(Number(n)), base(Number(n)))
    const calls = new Map()
    const failing = new Set()
    const getPayment = async (paymentId) => {
      calls.set(paymentId, (calls.get(paymentId) ?? 0) + 1)
      if (failing.has(paymentId)) throw new Error('Mercado Pago respondió 503')
      const payment = mp.get(paymentId)
      if (!payment) throw new Error('Mercado Pago respondió 404')
      return structuredClone(payment)
    }

    const app = pgAdmin(await connect({ postgrest: true }))
    const app2 = pgAdmin(await connect({ postgrest: true }))
    const one = async (sql, params = []) => (await db.query(sql, params)).rows[0]
    const order = (id) => one('select estado, financial_status, payment_status, invoice_status from public.ordenes where id = $1', [id])
    const audits = async (id, action) => Number((await one(
      'select count(*) n from public.order_audit_events where order_id = $1 and action = $2', [id, action])).n)
    const queue = (id) => one('select * from public.mercadopago_payment_reversal_reconciliation where order_id = $1', [id])
    const recovery = () => one('select * from public.mercadopago_payment_reversal_recovery_status()')
    const run = (client = app, extra = {}) => runMercadoPagoPaymentReversalReconciliation(client, { getPayment, ...extra })
    const confirmedRow = async (id) => ({ ...(await one(`select id, created_at, estado, total, external_amount_due, financial_status,
      payment_id, payment_status, payment_confirmed_amount, mercadopago_reference, mercadopago_reference_assigned_at,
      mercadopago_checkout_fingerprint from public.ordenes where id = $1`, [id])) })
    const asJson = async (row) => JSON.parse(JSON.stringify(row))

    const near = (date, ms, label) => assert.ok(Math.abs(date - Date.now() - ms) < 60 * 60 * 1000, label)

    await t.test('primera corrida: todo pago confirmado entra a la cola, sin exclusión por antigüedad', async () => {
      const report = await run()
      assert.equal(report.status, 'complete')
      assert.equal(report.examined, 16, 'los 16 pagos confirmados, incluidos los de 200, 400, 550 y 700 días')
      for (const n of [10, 14, 15, 16]) assert.ok((await queue(n)).last_verified_at, `pago antiguo ${n} sin fila previa: verificado`)
      assert.equal(await queue(90), undefined, 'otro medio de pago')
      assert.equal(await queue(91), undefined, 'pago sin confirmar')
      const row = await queue(1)
      assert.ok(row.last_verified_at, 'verificación concluyente registrada')
      near(row.next_attempt_at, DAY, 'pago reciente: próxima verificación en 24 h')
      near((await queue(9)).next_attempt_at, 7 * DAY, 'ventana de reintegros: verificación semanal')
      near((await queue(11)).next_attempt_at, 7 * DAY, '194 días: todavía en la ventana de reintegros')
      for (const n of [10, 14, 15, 16]) near((await queue(n)).next_attempt_at, 30 * DAY, `pago ${n}: residual de contracargos cada 30 días`)
      assert.equal((await run()).examined, 0, 'nada vence antes de su próxima verificación')
    })

    await t.test('webhook perdido durante el mantenimiento: rechazado sin efectos; la conciliación tampoco escribe', async () => {
      await db.query(`update public.platform_maintenance set active = true, release = 'test', started_at = now() where id = 1`)
      mp.set(pid(1), base(1, { status: 'refunded', refunds: [{ id: 5001, amount: 1000, status: 'approved' }], transaction_amount_refunded: 1000 }))
      mp.set(pid(2), base(2, { status: 'charged_back' }))
      mp.set(pid(3), base(3, { refunds: [{ id: 5003, amount: 300, status: 'approved' }], transaction_amount_refunded: 300 }))
      mp.set(pid(8), base(8, { status: 'refunded', refunds: [{ id: 5008, amount: 1000, status: 'approved' }], transaction_amount_refunded: 1000 }))
      mp.set(pid(6), base(6, { status: 'charged_back', external_reference: `order:${ref(99)}` }))
      mp.set(pid(7), base(7, { status: 'refunded', transaction_amount: 1500, refunds: [{ id: 5007, amount: 1500 }], transaction_amount_refunded: 1500 }))
      // Contracargos sin webhook a los 200, 400 y 550 días de la confirmación.
      for (const n of [10, 14, 15]) mp.set(pid(n), base(n, { status: 'charged_back' }))
      // Mercado Pago deja de permitir consultar el pago de 700 días (404).
      mp.delete(pid(16))
      // Pedido legado de hace 900 días con un contracargo: confirmado y SIN fila previa en la cola.
      orders[17] = 900
      await insertConfirmed(17, 900)
      mp.set(pid(17), base(17, { status: 'charged_back' }))
      for (const n of [1, 2, 14]) {
        await assert.rejects(
          processMercadoPagoPostConfirmationReversal(app, await asJson(await confirmedRow(n)), mp.get(pid(n)), { detectedBy: 'mercadopago_webhook' }),
          /PLATFORM_MAINTENANCE/,
        )
      }
      for (const n of [1, 2, 14]) assert.equal((await order(n)).payment_status, 'approved')
      assert.equal(Number((await one('select count(*) n from public.order_audit_events')).n), 0, 'ni auditoría ni incidencia a medias')
      await db.query(`update public.mercadopago_payment_reversal_reconciliation set next_attempt_at = now() where order_id = 4`)
      const report = await run()
      assert.equal(report.status, 'failed', 'la cola también está bajo la compuerta')
      assert.ok((await queue(4)).next_attempt_at <= new Date(), 'sin reclamo: el pago sigue pendiente')
      assert.equal(await queue(17), undefined, 'el pago legado todavía no tiene fila')
    })

    await t.test('fin del mantenimiento: la base reencola todo (también lo antiguo) y la conciliación recupera cada reversión', async () => {
      failing.add(pid(9))
      await db.query(`update public.platform_maintenance set active = false, ended_at = now() where id = 1`)
      const before = await recovery()
      assert.equal(Number(before.confirmed_payments), 17)
      assert.equal(Number(before.pending_verification), 17, 'nada verificado después del fin del mantenimiento, sin importar la antigüedad')
      assert.equal(before.recovery_complete, false)
      for (const n of [10, 14, 15, 16]) assert.ok((await queue(n)).next_attempt_at <= new Date(), `pago antiguo ${n} reencolado al levantar`)
      const report = await run()
      assert.equal(report.examined, 17, 'reencolado inmediato al levantar el mantenimiento, incluido el legado sin fila')
      assert.equal(report.status, 'degraded', 'el pago 9 no pudo verificarse y el 16 ya no se puede consultar')
      assert.deepEqual([report.errors, report.notQueryable, report.unverifiable], [1, 1, 0])

      // Reintegro externo total.
      assert.equal((await order(1)).payment_status, 'refunded')
      assert.equal(await audits(1, 'payment_refunded_by_provider'), 1)
      const total = await one(`select metadata from public.order_audit_events where order_id = 1 and action = 'mp_external_refund_detected'`)
      assert.equal(total.metadata.incidentKey, 'mp_refund:5001')
      assert.equal(total.metadata.partial, false)
      // Contracargo: estado + incidencia única.
      assert.equal((await order(2)).payment_status, 'charged_back')
      assert.equal(await audits(2, 'payment_charged_back'), 1)
      assert.equal(await audits(2, 'mp_chargeback_detected'), 1)
      const chargeback = await one(`select metadata from public.order_audit_events where order_id = 2 and action = 'payment_charged_back'`)
      assert.equal(chargeback.metadata.detectedBy, 'mercadopago_payment_reversal_reconciliation')
      // Contracargos sin webhook a los 200, 400, 550 y 900 días: registrados igual que uno reciente.
      for (const n of [10, 14, 15, 17]) {
        assert.equal((await order(n)).payment_status, 'charged_back', `pedido ${n}`)
        assert.equal(await audits(n, 'payment_charged_back'), 1, `pedido ${n}: una auditoría`)
        assert.equal(await audits(n, 'mp_chargeback_detected'), 1, `pedido ${n}: una incidencia`)
        near((await queue(n)).next_attempt_at, 30 * DAY, `pedido ${n}: sigue en la conciliación residual`)
      }
      // Reintegro parcial: el pago sigue aprobado; alerta por su importe.
      assert.equal((await order(3)).payment_status, 'approved')
      const partial = await one(`select metadata from public.order_audit_events where order_id = 3 and action = 'mp_external_refund_detected'`)
      assert.deepEqual([partial.metadata.amount, partial.metadata.partial], [300, true])
      assert.equal(await audits(3, 'payment_refunded_by_provider'), 0)
      // Reintegro propio: estado registrado, sin alerta de reintegro externo.
      assert.equal((await order(8)).payment_status, 'refunded')
      assert.equal(await audits(8, 'mp_external_refund_detected'), 0)
      // Pago ajeno (otra referencia): sin cambios en el pedido, incidencia visible.
      assert.equal((await order(6)).payment_status, 'approved')
      assert.equal(await audits(6, 'payment_charged_back'), 0)
      const foreign = await one(`select metadata from public.order_audit_events where order_id = 6 and action = 'mp_chargeback_detected'`)
      assert.deepEqual([foreign.metadata.reason, foreign.metadata.evidenceProblem], ['reversal_evidence_mismatch', 'payment_not_for_order'])
      // Importe distinto del confirmado: sin cambios, incidencia visible.
      assert.equal((await order(7)).payment_status, 'approved')
      const mismatch = await one(`select metadata from public.order_audit_events where order_id = 7 and action = 'mp_external_refund_detected'`)
      assert.deepEqual([mismatch.metadata.incidentKey, mismatch.metadata.evidenceProblem], [`mp_reversal_unverified:7:${pid(7)}`, 'amount_mismatch'])
      // Proveedor caído: reintento en 15 minutos, sin cambios.
      const failed = await queue(9)
      assert.ok(failed.next_attempt_at - Date.now() < 16 * 60 * 1000 && failed.next_attempt_at - Date.now() > 14 * 60 * 1000)
      assert.equal(failed.unverifiable_at, null, 'todavía dentro del umbral de alerta')

      // Indicadores disjuntos.
      const status = await recovery()
      assert.deepEqual(
        [status.pending_verification, status.unverifiable, status.not_queryable, status.reversals_detected, status.open_reversal_incidents].map(Number),
        [1, 0, 1, 8, 9],
        'pendiente: 9; no consultable: 16; reversiones: 1, 2, 3, 8, 10, 14, 15, 17; incidencias: 1, 2, 3, 6, 7, 10, 14, 15, 17',
      )
      assert.equal(status.recovery_complete, false)
    })

    await t.test('fallo del proveedor y reintento: alerta pasado el umbral y se resuelve sola al verificar', async () => {
      await db.query(`update public.mercadopago_payment_reversal_reconciliation
        set next_attempt_at = now(), last_verified_at = now() - interval '73 hours' where order_id = 9`)
      const degraded = await run()
      assert.deepEqual([degraded.status, degraded.examined, degraded.unverifiable], ['degraded', 1, 1])
      assert.ok((await queue(9)).unverifiable_at, 'sin verificación concluyente por más de 72 h: alerta')
      assert.deepEqual([Number((await recovery()).unverifiable), Number((await recovery()).pending_verification)], [1, 0], 'no verificable, no pendiente')
      failing.delete(pid(9))
      await db.query(`update public.mercadopago_payment_reversal_reconciliation set next_attempt_at = now() where order_id = 9`)
      const ok = await run()
      assert.equal(ok.status, 'complete')
      assert.equal((await queue(9)).unverifiable_at, null)
      const status = await recovery()
      assert.deepEqual([status.pending_verification, status.unverifiable].map(Number), [0, 0])
      assert.equal(status.recovery_complete, false, 'todo verificado no alcanza: quedan un pago no consultable e incidencias abiertas')
    })

    await t.test('pago que Mercado Pago ya no deja consultar: revisión pendiente verificable, nunca excluido', async () => {
      const row = await queue(16)
      assert.ok(row.not_queryable_at, 'condición registrada')
      assert.deepEqual([row.unverifiable_at, row.last_result], [null, 'not_queryable'])
      near(row.next_attempt_at, 7 * DAY, 'se vuelve a consultar cada 7 días')
      // Aunque pasen más de 72 h sin verificación concluyente, sigue siendo "no consultable" (no se confunde con una caída).
      await db.query(`update public.mercadopago_payment_reversal_reconciliation
        set next_attempt_at = now(), last_verified_at = now() - interval '100 hours' where order_id = 16`)
      const again = await run()
      assert.deepEqual([again.examined, again.notQueryable, again.unverifiable, again.status], [1, 1, 0, 'degraded'])
      const kept = await queue(16)
      assert.equal(kept.not_queryable_at.getTime(), row.not_queryable_at.getTime(), 'conserva el inicio de la condición')
      assert.equal(kept.unverifiable_at, null)
      assert.equal(Number((await recovery()).not_queryable), 1)
      // Mercado Pago vuelve a responder: la condición se resuelve sola.
      mp.set(pid(16), base(16))
      await db.query('update public.mercadopago_payment_reversal_reconciliation set next_attempt_at = now() where order_id = 16')
      const ok = await run()
      assert.deepEqual([ok.status, ok.examined], ['complete', 1])
      const cleared = await queue(16)
      assert.deepEqual([cleared.not_queryable_at, cleared.unverifiable_at], [null, null])
      near(cleared.next_attempt_at, 30 * DAY, 'vuelve a la conciliación residual')
      assert.equal(Number((await recovery()).not_queryable), 0)
    })

    await t.test('sin efectos duplicados: reverificar todo no repite estados, auditorías ni incidencias', async () => {
      const count = async () => Number((await one('select count(*) n from public.order_audit_events')).n)
      const before = await count()
      await db.query('update public.mercadopago_payment_reversal_reconciliation set next_attempt_at = now() where order_id is not null')
      const report = await run()
      assert.equal(report.examined, 17)
      assert.deepEqual([report.reversalsRecorded, report.incidentsRecorded], [0, 0])
      assert.equal(await count(), before)
      // El webhook repetido tampoco duplica (reciente y antiguo).
      for (const n of [2, 15]) {
        const again = await processMercadoPagoPostConfirmationReversal(app, await asJson(await confirmedRow(n)), mp.get(pid(n)), { detectedBy: 'mercadopago_webhook' })
        assert.deepEqual([again.kind, again.statusRecorded, again.incidentsRecorded], ['processed', false, 0])
      }
      assert.equal(await count(), before)
    })

    await t.test('webhook y conciliación concurrentes sobre el mismo pago: un solo registro', async () => {
      mp.set(pid(12), base(12, { status: 'charged_back' }))
      mp.set(pid(13), base(13, { status: 'refunded', refunds: [{ id: 5013, amount: 1000 }], transaction_amount_refunded: 1000 }))
      await db.query('update public.mercadopago_payment_reversal_reconciliation set next_attempt_at = now() where order_id in (12, 13)')
      const webhookPg = await connect({ postgrest: true })
      await webhookPg.query(`select set_config('test.pause_seconds', '0.5', false)`)
      const webhook = pgAdmin(webhookPg)
      const [w12, w13, report] = await Promise.all([
        processMercadoPagoPostConfirmationReversal(webhook, await asJson(await confirmedRow(12)), mp.get(pid(12)), { detectedBy: 'mercadopago_webhook' }),
        processMercadoPagoPostConfirmationReversal(webhook, await asJson(await confirmedRow(13)), mp.get(pid(13)), { detectedBy: 'mercadopago_webhook' }),
        run(app2),
      ])
      assert.equal(report.examined, 2)
      for (const [n, action, incident, result] of [[12, 'payment_charged_back', 'mp_chargeback_detected', w12], [13, 'payment_refunded_by_provider', 'mp_external_refund_detected', w13]]) {
        assert.equal(await audits(n, action), 1, `pedido ${n}: una sola auditoría del cambio de estado`)
        assert.equal(await audits(n, incident), 1, `pedido ${n}: una sola incidencia`)
        assert.equal(result.kind, 'processed')
      }
      assert.equal(report.reversalsRecorded + [w12, w13].filter((r) => r.statusRecorded).length, 2, 'cada estado lo registró exactamente uno')

      // Dos corridas de conciliación a la vez (recientes y antiguos): cada pago se consulta una sola vez.
      await db.query('update public.mercadopago_payment_reversal_reconciliation set next_attempt_at = now() where order_id is not null')
      calls.clear()
      const [a, b] = await Promise.all([run(app, { batchSize: 5 }), run(app2, { batchSize: 5 })])
      assert.equal(a.examined + b.examined, 17)
      assert.equal(calls.size, 17)
      assert.ok([...calls.values()].every((value) => value === 1), 'ningún pago se consultó dos veces')
    })

    await t.test('sin cierre por antigüedad: al pasar la ventana de reintegros sigue en la conciliación residual', async () => {
      await db.query(`update public.ordenes set payment_confirmed_at = now() - interval '196 days', paid_at = now() - interval '196 days' where id = 11`)
      await db.query('update public.mercadopago_payment_reversal_reconciliation set next_attempt_at = now() where order_id = 11')
      const report = await run()
      assert.equal(report.examined, 1)
      near((await queue(11)).next_attempt_at, 30 * DAY, '196 días: residual cada 30 días, nunca cerrado')
      assert.equal((await run()).examined, 0, 'acotado: nada se consulta antes de su próxima verificación')
      // Vencida la verificación residual, el pago de 550 días vuelve a consultarse por su payment_id.
      await db.query('update public.mercadopago_payment_reversal_reconciliation set next_attempt_at = now() - interval \'1 minute\' where order_id = 15')
      calls.clear()
      assert.equal((await run()).examined, 1)
      assert.deepEqual([...calls.keys()], [pid(15)])
      assert.equal(Number((await one(`select count(*) n from public.mercadopago_order_refunds`)).n), 1, 'ningún reintegro nuevo')
      await assert.rejects(
        db.query(`select public.finish_mercadopago_payment_reversal_reconciliation(11, $1, 'x', 'closed', 60, true)`, [pid(11)]),
        /INVALID_RECONCILIATION_OUTCOME/,
        'no existe un resultado que cierre la fila',
      )
    })

    await t.test('indicadores: recuperación completa sólo sin pendientes ni incidencias de reversión abiertas', async () => {
      const open = async () => Number((await one(`select count(*) n from public.order_audit_events e
        where e.action in ('mp_external_refund_detected', 'mp_chargeback_detected')
          and not exists (select 1 from public.order_audit_incident_resolutions r where r.audit_event_id = e.id)`)).n)
      let status = await recovery()
      assert.deepEqual([status.pending_verification, status.unverifiable, status.not_queryable].map(Number), [0, 0, 0])
      assert.equal(Number(status.open_reversal_incidents), await open())
      assert.equal(Number(status.open_reversal_incidents), 11, 'las 9 anteriores + contracargo 12 + reintegro 13')
      assert.equal(status.recovery_complete, false, 'con obligaciones financieras pendientes')
      // La evidencia inválida (pedido 6) es una incidencia abierta: resolver el resto no alcanza.
      const invalid = await one(`select id from public.order_audit_events where order_id = 6 and action = 'mp_chargeback_detected'`)
      await db.query(`insert into public.order_audit_incident_resolutions (audit_event_id, resolution, note)
        select e.id, 'resolved', 'revisado' from public.order_audit_events e
        where e.action in ('mp_external_refund_detected', 'mp_chargeback_detected') and e.id <> $1`, [invalid.id])
      status = await recovery()
      assert.deepEqual([Number(status.open_reversal_incidents), status.recovery_complete], [1, false])
      await db.query(`insert into public.order_audit_incident_resolutions (audit_event_id, resolution, note) values ($1, 'false_positive', 'pago ajeno')`, [invalid.id])
      status = await recovery()
      assert.deepEqual([Number(status.open_reversal_incidents), status.recovery_complete], [0, true], 'sin obligaciones pendientes')
      assert.equal(Number(status.reversals_detected), 10, 'las reversiones detectadas siguen informadas aunque estén resueltas')
      // Un pago confirmado nuevo, todavía sin verificar después del mantenimiento, vuelve a impedirla.
      orders[18] = 1
      await insertConfirmed(18, 1)
      status = await recovery()
      assert.deepEqual([Number(status.pending_verification), status.recovery_complete], [1, false])
      mp.set(pid(18), base(18))
      await run()
      assert.equal((await recovery()).recovery_complete, true)
    })

    await t.test('reglas fiscales, financieras y logísticas intactas; auditoría completa', async () => {
      for (const n of [1, 2, 3, 6, 7, 8, 10, 12, 13, 14, 15, 17]) {
        const row = await order(n)
        assert.deepEqual([row.estado, row.financial_status, row.invoice_status], ['entregado', 'payment_confirmed', 'authorized'], `pedido ${n}`)
      }
      assert.deepEqual(await one('select status, total_amount::int from public.order_credit_notes where order_id = 8'), { status: 'authorized', total_amount: 1000 })
      const event = await one(`select actor_type, previous_status, new_status, metadata from public.order_audit_events
        where order_id = 1 and action = 'payment_refunded_by_provider'`)
      assert.deepEqual([event.actor_type, event.previous_status, event.new_status], ['system', 'payment_confirmed', 'payment_confirmed'])
      assert.deepEqual([event.metadata.paymentStatus, event.metadata.previousPaymentStatus, event.metadata.provider], ['refunded', 'approved', 'mercadopago'])
    })

    await t.test('permisos: sólo service_role; el pedido de otro pago no se marca', async () => {
      await db.query(`select set_config('request.jwt.claims', '{"role":"authenticated"}', false)`)
      await assert.rejects(db.query(`select public.record_mercadopago_payment_reversal(4, $1, 'refunded', '{}')`, [pid(4)]), /FORBIDDEN/)
      await assert.rejects(db.query('select * from public.claim_mercadopago_payment_reversal_reconciliation(10, 600)'), /FORBIDDEN/)
      await assert.rejects(db.query(`select public.finish_mercadopago_payment_reversal_reconciliation(4, $1, 'x', 'retry', 60, true)`, [pid(4)]), /FORBIDDEN/)
      await db.query(`select set_config('request.jwt.claims', '{"role":"service_role"}', false)`)
      assert.equal((await one(`select public.record_mercadopago_payment_reversal(4, '777', 'refunded', '{}') r`)).r, 'payment_mismatch')
      assert.equal((await order(4)).payment_status, 'approved')
      for (const fn of ['record_mercadopago_payment_reversal(bigint,text,text,jsonb)',
        'claim_mercadopago_payment_reversal_reconciliation(integer,integer)',
        'finish_mercadopago_payment_reversal_reconciliation(bigint,text,text,text,integer,boolean)',
        'mercadopago_payment_reversal_recovery_status()']) {
        const grants = await one(`select has_function_privilege('anon', $1, 'EXECUTE') anon,
          has_function_privilege('authenticated', $1, 'EXECUTE') auth, has_function_privilege('service_role', $1, 'EXECUTE') svc`, [`public.${fn}`])
        assert.deepEqual(grants, { anon: false, auth: false, svc: true }, fn)
      }
    })
  } finally {
    warn.mock.restore(); error.mock.restore()
    for (const client of clients) await client.end().catch(() => {})
    await stopIsolatedPostgres(server, databaseDir)
  }
})
