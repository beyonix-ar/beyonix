import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { mock } from 'node:test'
import { createIsolatedPostgres, stopIsolatedPostgres } from '../fixtures/isolated-postgres.mjs'
import { verifyMercadoPagoBeforeAdminCancellation } from './admin-cancellation-mercadopago-check.ts'
import { runCancelledMercadoPagoOrderReconciliation } from './mercadopago-cancelled-order-reconciliation.ts'
import { recordApprovedPaymentWithoutConfirmation } from '../mercadopago/unconfirmed-payment-alert.ts'

// P1 n.º 6 (Codex): Admin y Super Admin cancelaban pedidos impagos de Mercado
// Pago sin consultar Mercado Pago, y un pedido cancelado no volvía a
// verificarse. PostgreSQL REAL y aislado con las RPC reales (admin_cancel_order,
// super_admin_cancel_order, cancelación del cron, alerta durable) y la lógica
// TypeScript real de la verificación previa y de la conciliación posterior.

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const migrationsDir = '../../supabase/migrations/'
const migration = (name) => read(`${migrationsDir}${name}`)
const block = (name, start, end) => {
  const sql = migration(name)
  const from = sql.indexOf(start)
  assert.ok(from >= 0, `${name}: falta ${start}`)
  const to = sql.indexOf(end, from)
  assert.ok(to > from, `${name}: falta el final de ${start}`)
  return sql.slice(from, to + end.length)
}
const fn = (name) => migration('20260911130000_harden_customer_credit_rpc_authorization.sql')
  .match(new RegExp(`CREATE OR REPLACE FUNCTION public\\.${name}\\([\\s\\S]*?AS \\$function\\$[\\s\\S]*?\\$function\\$;`))[0]
const win1252 = (sql) => sql.replaceAll('→', '->').replaceAll('—', '-')
const MIGRATION = '20261202150000_mercadopago_admin_cancellation_verification.sql'
const RESIDUAL_MIGRATION = '20261203120000_mercadopago_cancelled_order_reconciliation_residual.sql'
const LOCK_MIGRATION = '20261203130000_order_credit_reversal_lock_order.sql'

const customer = '20000000-0000-4000-8000-000000000001'
const admin = '20000000-0000-4000-8000-000000000011'
const superAdmin = '20000000-0000-4000-8000-000000000010'
const otherAdmin = '20000000-0000-4000-8000-000000000013'
const REASON = 'Pedido cancelado a pedido del cliente'

/** Cliente admin mínimo (rpc + select por igualdad) sobre una conexión real: mismos contratos que PostgREST. */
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
      const builder = {
        select(value) { columns = value; return builder },
        eq(column, value) { filters.push([column, value]); return builder },
        async maybeSingle() {
          try {
            const result = await pg.query(`select ${columns} from public.${table} where ${filters.map(([column], index) => `${column} = $${index + 1}`).join(' and ')}`,
              filters.map(([, value]) => value))
            return { data: result.rows[0] ? normalizeRow(result.rows[0]) : null, error: null }
          } catch (error) {
            return { data: null, error: { message: error.message, code: error.code } }
          }
        },
      }
      return builder
    },
  }
}

test('cancelación administrativa verificada contra Mercado Pago y conciliación posterior', { timeout: 300000 }, async (t) => {
  const { server, databaseDir } = await createIsolatedPostgres('beyonix-mp-admin-cancel-pg')
  const clients = []
  const connect = async () => {
    const pg = server.getPgClient('postgres', '127.0.0.1')
    await pg.connect()
    clients.push(pg)
    await pg.query("set statement_timeout = '15s'")
    await pg.query(`select set_config('request.jwt.claims', '{"role":"service_role"}', false)`)
    return pg
  }
  const warn = mock.method(console, 'warn', () => {})
  const error = mock.method(console, 'error', () => {})
  try {
    await server.initialise(); await server.start()
    const db = await connect()
    await db.query(read('../customer-credit/fixtures/credit-reversal-order-due.sql'))
    await db.query(`
      alter table public.ordenes
        add column created_at timestamptz not null default now(),
        add column paid_at timestamptz, add column payment_confirmed_amount numeric, add column payment_confirmed_at timestamptz,
        add column payment_id text, add column payment_method_id text, add column payment_status text,
        add column invoice_status text, add column invoice_cae text, add column invoice_number integer,
        add column invoice_point integer, add column invoice_queued_at timestamptz,
        add column credit_note_required boolean default false,
        add column cancelled_at timestamptz, add column cancellation_requested_at timestamptz,
        add column cancellation_requested_by uuid, add column refund_pending_at timestamptz,
        add column auto_cancellation_next_attempt_at timestamptz, add column super_admin_stock_retained_at timestamptz,
        add column andreani_handed_over_at timestamptz, add column andreani_creation_status text,
        add column andreani_envio_id text, add column andreani_tracking text, add column andreani_estado text,
        add column tracking_number text, add column shipping_provider text, add column envio_proveedor text,
        add column mercadopago_reference uuid, add column mercadopago_reference_assigned_at timestamptz,
        add column mercadopago_checkout_fingerprint text,
        add column mercadopago_init_point text, add column mercadopago_preference_claim_token uuid,
        add column mercadopago_preference_claimed_at timestamptz, add column mercadopago_preference_expires_at timestamptz,
        add column store_benefit_id uuid;
      create function public.current_user_role() returns text language sql stable as $$
        select nullif(current_setting('test.user_role', true), '')
      $$;
      create table public.profiles (id uuid primary key, rol text not null);
      create table public.orden_items (id bigint generated always as identity primary key, orden_id bigint,
        producto_id bigint, variante_id bigint, conditioned_stock_id uuid, cantidad integer not null);
      create table public.dispatch_batches (id bigint primary key, code text, status text);
      create table public.dispatch_batch_items (batch_id bigint, order_id bigint, removed_at timestamptz);
      create table public.order_cancellation_holds (id bigint generated always as identity primary key, order_id bigint, resolved_at timestamptz);
      create table public.customer_store_benefits (id uuid primary key default gen_random_uuid(), user_id uuid,
        used_order_id bigint, status text not null default 'active', used_at timestamptz);
      create table public.order_credit_notes (id uuid primary key default gen_random_uuid(), order_id bigint, status text,
        created_by uuid, total_amount numeric default 0, customer_credit_amount numeric(12,2) not null default 0);
      create table public.order_audit_events (id bigint generated always as identity primary key, order_id bigint,
        actor_type text, actor_id uuid, action text, previous_status text, new_status text, metadata jsonb,
        created_at timestamptz default now());
      create table public.order_audit_incident_resolutions (audit_event_id bigint primary key, resolution text, note text,
        resolved_by uuid, resolved_at timestamptz default now());`)
    await db.query(fn('get_customer_credit_balance'))
    await db.query(fn('apply_customer_credit_to_order'))
    await db.query(win1252(migration('20261014120000_customer_credit_reversal_after_credit_note.sql')))
    await db.query(win1252([
      block('20260918110000_inventory_refresh_reproducibility.sql', 'create or replace function public.inventory_order_consumes_stock(', '$function$;'),
      block('20261016120000_cancellation_after_picking_manual_refund.sql', 'create or replace function public.order_cancelled_after_picking(', '$$;'),
      block('20261016130000_picked_cancellation_admin_refund_only.sql', 'create or replace function public.order_customer_credit_reversal_on_hold(', '$$;'),
      block('20261106110000_dispatch_records_carrier_filter.sql', 'create or replace function public.order_shipping_carrier(', '$$;'),
      block('20261106110000_dispatch_records_carrier_filter.sql', 'create or replace function public.order_is_local_delivery(', '$$;'),
      block('20260916100000_block_cancellation_during_andreani_creation.sql', 'create or replace function public.admin_cancel_order(', '$$;'),
      block('20261127120000_mercadopago_unconfirmed_payment_incident.sql', 'create unique index if not exists order_audit_events_unconfirmed_payment_key_idx', 'and metadata ? \'incidentKey\';'),
      block('20261127120000_mercadopago_unconfirmed_payment_incident.sql', 'create or replace function public.record_mercadopago_unconfirmed_payment_incident(', '$$;'),
      block('20261127120000_mercadopago_unconfirmed_payment_incident.sql', 'create or replace function public.open_unconfirmed_payment_incidents(', '$$;'),
    ].join('\n')))
    await db.query(win1252(migration('20261202120000_mercadopago_checkout_cancellation_restitution.sql')))
    await db.query(win1252(migration('20261202130000_super_admin_cancel_order_credit_restitution.sql')))
    const signatures = async () => (await db.query(`select p.proname, pg_get_function_identity_arguments(p.oid) args, pg_get_function_result(p.oid) result
      from pg_proc p where p.proname in ('admin_cancel_order', 'super_admin_cancel_order', 'cancel_mercadopago_checkout_with_restitution') order by 1`)).rows
    const before = await signatures()
    await db.query(win1252(migration(MIGRATION)))
    await db.query(win1252(migration(RESIDUAL_MIGRATION)))
    // Cancelación del cliente: definición efectiva (20261023100000 + guardas de
    // 20261104120000) y un punto de pausa en el alta del reclamo (entre la toma
    // de la fila y el reintegro de saldo) para forzar el entrelazado.
    await db.query(`
      alter table public.ordenes add column payment_proof_url text;
      alter table public.dispatch_batches add column display_number bigint;
      create table public.order_claims (id bigint generated always as identity primary key, order_id bigint, user_id uuid,
        claim_type text, status text, failure_type text, started_at timestamptz, description text, resolution text,
        offered_resolutions text[], admin_needs_action boolean, last_customer_message_at timestamptz, affected_items jsonb,
        closed_at timestamptz);
      create table public.order_claim_messages (id bigint generated always as identity primary key, claim_id bigint,
        author_user_id uuid, author_role text, message text);
      create table public.order_packages (id bigint generated always as identity primary key, order_id bigint, status text);
      create table public.order_preparation_scans (id bigint generated always as identity primary key, package_id bigint);
      create function public.test_pause_customer_claim() returns trigger language plpgsql as $$
      begin
        perform pg_sleep(coalesce(nullif(current_setting('test.pause_seconds', true), ''), '0')::float8);
        return new;
      end $$;
      create trigger test_pause_customer_claim before insert on public.order_claims
        for each row execute function public.test_pause_customer_claim();`)
    const CUTOFF = '20261023100000_bundle_handover_cancellation_cutoff.sql'
    const customerCancellation = block(CUTOFF, 'create or replace function public.request_customer_order_cancellation_with_claim(', '$$;')
    for (const [from] of [
      ["if v_order.andreani_creation_status = 'claimed' then", "if v_order.andreani_creation_status = 'claimed' and not public.order_is_local_delivery(v_order) then"],
      ["if v_order.andreani_creation_status = 'reconciliation_required' then", "if v_order.andreani_creation_status = 'reconciliation_required' and not public.order_is_local_delivery(v_order) then"],
    ]) assert.equal(customerCancellation.split(from).length, 2, from)
    await db.query([
      block(CUTOFF, 'create or replace function public.order_dispatch_cutoff_reached(', 'end $$;'),
      customerCancellation
        .replace("if v_order.andreani_creation_status = 'claimed' then", "if v_order.andreani_creation_status = 'claimed' and not public.order_is_local_delivery(v_order) then")
        .replace("if v_order.andreani_creation_status = 'reconciliation_required' then", "if v_order.andreani_creation_status = 'reconciliation_required' and not public.order_is_local_delivery(v_order) then"),
      `revoke all on function public.request_customer_order_cancellation_with_claim(bigint, uuid, text) from public, anon, authenticated;
       grant execute on function public.request_customer_order_cancellation_with_claim(bigint, uuid, text) to service_role;`,
    ].join('\n'))
    // Demás caminos que bloquean la fila y reintegran saldo: definiciones vigentes (sólo se verifica el orden de locks).
    await db.query('set check_function_bodies = off')
    await db.query(win1252([
      block('20261106120000_claim_local_pickups.sql', 'create or replace function public.mutate_admin_order_claim(', '$$;'),
      block('20260926150000_transfer_stock_conflict_rejection_opens_refund.sql', 'create or replace function public.review_manual_transfer_payment(', '$$;'),
      block('20261016130000_picked_cancellation_admin_refund_only.sql', 'create or replace function public.release_cancelled_order_customer_credit(', '$$;'),
    ].join('\n')))
    await db.query('set check_function_bodies = on')
    await db.query(win1252(migration(LOCK_MIGRATION)))
    await db.query('insert into auth.users (id) values ($1)', [customer])
    await db.query(`insert into public.profiles (id, rol) values ($1,'admin'),($2,'super_admin'),($3,'admin'),($4,'cliente')`,
      [admin, superAdmin, otherAdmin, customer])

    await t.test('compatible con el código publicado: mismas firmas; la guarda queda dentro de las tres transiciones; re-ejecución idempotente', async () => {
      assert.deepEqual(await signatures(), before)
      for (const signature of ['admin_cancel_order(bigint,uuid,text,text,text,text)', 'super_admin_cancel_order(bigint,uuid,text,text)']) {
        const definition = (await db.query(`select pg_get_functiondef('public.${signature}'::regprocedure) d`)).rows[0].d
        assert.equal(definition.split('assert_mercadopago_order_cancellation_verified').length, 2, signature)
        assert.ok(definition.indexOf("order-credit-reversal:") < definition.indexOf('for update'), `${signature}: advisory antes de la fila`)
      }
      const cron = (await db.query("select pg_get_functiondef('public.cancel_mercadopago_checkout_with_restitution(bigint,text,timestamptz,text,text,jsonb,timestamptz,text[],timestamptz)'::regprocedure) d")).rows[0].d
      assert.equal(cron.split('order_has_open_mercadopago_payment_evidence(o)').length, 2)
      await db.query(win1252(migration(MIGRATION)))
      await db.query(win1252(migration(RESIDUAL_MIGRATION)))
      assert.deepEqual(await signatures(), before)
      for (const signature of ['record_mercadopago_order_cancellation_check(bigint,uuid,jsonb)', 'assert_mercadopago_order_cancellation_verified(ordenes,uuid)',
        'claim_mercadopago_cancelled_order_reconciliation(integer,integer)', 'finish_mercadopago_cancelled_order_reconciliation(bigint,text,text,integer,boolean)']) {
        const row = (await db.query(`select has_function_privilege('authenticated', 'public.${signature}', 'execute') a`)).rows[0]
        assert.equal(row.a, false, signature)
      }
    })

    let nextId = 1
    const reference = (id) => `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`
    /** Pedido MP pendiente de pago, creado hace 2 horas. `credit` = $30.000 de saldo aplicado. */
    const order = async ({ credit = false, method = 'mercadopago', overrides = '' } = {}) => {
      const id = nextId++
      await db.query(`insert into public.ordenes (id, usuario_id, total, original_total, external_amount_due, estado, financial_status,
          payment_method_id, payment_status, created_at, mercadopago_reference, mercadopago_preference_expires_at, shipping_provider)
        values ($1, $2, 100000, 100000, 100000, 'pendiente', 'pending_payment', $3, 'preference_created', now() - interval '2 hours',
          $4, now() + interval '1 hour', 'andreani')`, [id, customer, method, reference(id)])
      if (credit) {
        await db.query(`insert into public.customer_credit_movements (user_id, movement_type, amount, description, source_type, resulting_balance)
          values ($1, 'credit', 30000, 'Carga', 'admin_adjustment', 30000)`, [customer])
        await db.query('select * from public.apply_customer_credit_to_order($1, $2, 30000)', [customer, id])
      }
      if (overrides) await db.query(`update public.ordenes set ${overrides} where id = $1`, [id])
      return id
    }
    const payment = (id, paymentId, overrides = {}) => ({
      id: paymentId, status: 'approved', external_reference: `order:${reference(id)}`, transaction_amount: 100000, currency_id: 'ARS',
      date_created: new Date(Date.now() - 30 * 60 * 1000).toISOString(), ...overrides,
    })
    const searches = new Map()
    const searchPayments = async (row) => {
      const result = searches.get(Number(row.id)) ?? { complete: true, payments: [] }
      if (result instanceof Error) throw result
      return result
    }
    const verify = (pg, id, actor = admin) => verifyMercadoPagoBeforeAdminCancellation(pgAdmin(pg), id, actor, { searchPayments })
    const reject = (pg, id, actor = admin) => pg.query(
      "select (r).estado from (select public.admin_cancel_order($1, $2, 'admin', 'reject', 'pago_no_recibido', $3) r) s", [id, actor, REASON])
    const force = (pg, id, actor = superAdmin) => pg.query(
      "select (r).estado from (select public.super_admin_cancel_order($1, $2, 'pago_no_recibido', $3) r) s", [id, actor, REASON])
    const state = async (id) => (await db.query(`select estado, financial_status, credit_balance_used::numeric c,
      (select count(*)::int from public.customer_credit_movements m where m.order_id = o.id and m.movement_type = 'reversal') reversals,
      (select count(*)::int from public.open_unconfirmed_payment_incidents(o.id)) alerts
      from public.ordenes o where id = $1`, [id])).rows[0]
    const a = await connect(); const b = await connect()

    await t.test('un consumidor que omite la verificación no puede cancelar (Admin y Super Admin); otros medios y pagados sin cambios', async () => {
      const unpaid = await order()
      await assert.rejects(reject(a, unpaid), /MERCADOPAGO_VERIFICATION_REQUIRED/)
      await assert.rejects(force(a, unpaid), /MERCADOPAGO_VERIFICATION_REQUIRED/)
      assert.equal((await state(unpaid)).estado, 'pendiente')

      const transfer = await order({ method: 'transferencia' })
      assert.equal((await reject(a, transfer)).rows[0].estado, 'cancelado', 'transferencias: regla existente')
      const paid = await order({ overrides: "estado='pagado', financial_status='payment_confirmed', payment_status='approved', paid_at=now(), payment_confirmed_amount=100000" })
      assert.equal((await verify(a, paid)).kind, 'not_required')
      assert.equal((await force(a, paid)).rows[0].estado, 'cancelado', 'pagado: reintegro pendiente, sin verificación previa')
      assert.equal((await state(paid)).financial_status, 'refund_pending')
    })

    await t.test('pedido impago sin pagos en Mercado Pago: Admin rechaza y Super Admin cancela; la constancia se consume una vez', async () => {
      const byAdmin = await order()
      assert.equal((await verify(a, byAdmin)).kind, 'verified')
      assert.equal((await reject(a, byAdmin)).rows[0].estado, 'cancelado')
      const consumed = (await db.query('select count(*)::int n from public.mercadopago_order_cancellation_checks where order_id=$1 and consumed_at is not null', [byAdmin])).rows[0].n
      assert.equal(consumed, 1)

      const bySuper = await order()
      assert.equal((await verify(a, bySuper, superAdmin)).kind, 'verified')
      assert.equal((await force(a, bySuper)).rows[0].estado, 'cancelado')

      const otherActor = await order()
      await verify(a, otherActor, otherAdmin)
      await assert.rejects(reject(a, otherActor), /MERCADOPAGO_VERIFICATION_REQUIRED/, 'la constancia es de quien verificó')
      const expired = await order()
      await verify(a, expired)
      await db.query("update public.mercadopago_order_cancellation_checks set checked_at = now() - interval '3 minutes' where order_id = $1", [expired])
      await assert.rejects(reject(a, expired), /MERCADOPAGO_VERIFICATION_REQUIRED/, 'vence a los 2 minutos')
    })

    await t.test('pago aprobado en Mercado Pago: no cancela, alerta durable y la RPC rechaza aun con una constancia forjada', async () => {
      const id = await order()
      searches.set(id, { complete: true, payments: [payment(id, 7001)] })
      const result = await verify(a, id)
      assert.deepEqual(result, { kind: 'approved_payment', alertsRecorded: 1 })
      assert.equal((await verify(b, id)).alertsRecorded, 0, 'idempotente')
      assert.equal((await state(id)).alerts, 1)
      await db.query('select public.record_mercadopago_order_cancellation_check($1, $2)', [id, superAdmin])
      await assert.rejects(force(a, id), /MERCADOPAGO_PAYMENT_EVIDENCE_PRESENT/)
      assert.equal((await state(id)).estado, 'pendiente')
    })

    await t.test('pago pendiente, búsqueda incompleta o proveedor caído: no cancela ni deja constancia', async () => {
      for (const [result, expected] of [
        [{ complete: true, payments: [payment(0, 7101, { status: 'pending' })] }, 'payment_in_process'],
        [{ complete: false, reason: 'invalid_response', payments: [] }, 'unverified'],
        [{ complete: false, reason: 'outside_search_horizon', payments: [] }, 'unverified'],
        [new Error('ECONNRESET'), 'unverified'],
      ]) {
        const id = await order()
        if (!(result instanceof Error) && result.payments[0]) result.payments[0] = payment(id, 7100 + id, { status: 'pending' })
        searches.set(id, result)
        assert.equal((await verify(a, id)).kind, expected)
        assert.equal((await db.query('select count(*)::int n from public.mercadopago_order_cancellation_checks where order_id=$1', [id])).rows[0].n, 0)
        await assert.rejects(reject(a, id), /MERCADOPAGO_VERIFICATION_REQUIRED/)
      }
    })

    await t.test('evidencia local contradictoria: autorización/mediación o un pago en curso posterior a la verificación bloquean', async () => {
      const authorized = await order({ overrides: "payment_status = 'authorized'" })
      await verify(a, authorized)
      await assert.rejects(reject(a, authorized), /MERCADOPAGO_PAYMENT_EVIDENCE_PRESENT/)

      const pendingAfter = await order()
      await verify(a, pendingAfter)
      await db.query("update public.ordenes set payment_status = 'pending' where id = $1", [pendingAfter]) // webhook en medio
      await assert.rejects(reject(a, pendingAfter), /MERCADOPAGO_PAYMENT_EVIDENCE_PRESENT/)

      // Estado local 'pending' viejo, pero Mercado Pago confirma que no hay pagos en curso: se puede cancelar.
      const stale = await order({ overrides: "payment_status = 'pending'" })
      await verify(a, stale)
      assert.equal((await reject(a, stale)).rows[0].estado, 'cancelado')
    })

    await t.test('alerta registrada concurrentemente con la cancelación: la fila del pedido serializa y nunca se pierde', async () => {
      const recordAlert = (pg, id, paymentId) => pg.query(`select public.record_mercadopago_unconfirmed_payment_incident($1, $2,
        jsonb_build_object('paymentId', $3::text, 'reason', 'approved_payment_without_confirmation'))`, [id, `mp_approved_unconfirmed:${id}:${paymentId}`, paymentId])

      // La alerta gana: la cancelación espera la fila y la ve.
      const alertFirst = await order()
      await verify(a, alertFirst)
      await b.query('begin')
      await recordAlert(b, alertFirst, '7201')
      const cancelling = reject(a, alertFirst)
      await new Promise((resolve) => setTimeout(resolve, 200))
      await b.query('commit')
      await assert.rejects(cancelling, /MERCADOPAGO_PAYMENT_EVIDENCE_PRESENT/)
      assert.equal((await state(alertFirst)).estado, 'pendiente')

      // La cancelación gana: la alerta espera, ve el pedido cancelado y queda registrada (visible y conciliable).
      const cancelFirst = await order()
      await verify(a, cancelFirst)
      await a.query('begin')
      await reject(a, cancelFirst)
      const alerting = recordAlert(b, cancelFirst, '7202')
      await new Promise((resolve) => setTimeout(resolve, 200))
      await a.query('commit')
      assert.equal((await alerting).rows[0].record_mercadopago_unconfirmed_payment_incident, 'recorded')
      assert.deepEqual(await state(cancelFirst).then((s) => [s.estado, s.alerts]), ['cancelado', 1])
    })

    await t.test('carrera residual del P1 n.º 2: la baja del cron/reemplazo no cancela con una alerta abierta', async () => {
      const id = await order({ credit: true, overrides: "mercadopago_preference_expires_at = now() - interval '1 hour'" })
      await db.query(`select public.record_mercadopago_unconfirmed_payment_incident($1, $2, '{"paymentId":"7301"}'::jsonb)`, [id, `mp_approved_unconfirmed:${id}:7301`])
      const expire = () => a.query(`select * from public.cancel_mercadopago_checkout_with_restitution($1, 'checkout_expired', now(),
        'Reintegro', 'mercadopago_checkout_auto_expired', '{}'::jsonb, now(), null, null)`, [id]).then((r) => r.rows[0])
      assert.equal((await expire()).cancelled, false)
      assert.deepEqual(await state(id).then((s) => [s.estado, Number(s.c), s.reversals]), ['pendiente', 30000, 0])
      // Resuelta la alerta (falso positivo), el cron vuelve a poder cancelar y restituye el saldo.
      await db.query("insert into public.order_audit_incident_resolutions (audit_event_id, resolution, note) select id, 'false_positive', 'Revisado' from public.order_audit_events where order_id = $1", [id])
      assert.equal((await expire()).cancelled, true)
      assert.deepEqual(await state(id).then((s) => [s.estado, Number(s.c), s.reversals]), ['cancelado', 0, 1])
    })

    await t.test('restituciones de saldo conservadas en las cancelaciones administrativas verificadas', async () => {
      const byAdmin = await order({ credit: true })
      await verify(a, byAdmin)
      await reject(a, byAdmin)
      const bySuper = await order({ credit: true })
      await verify(a, bySuper, superAdmin)
      await force(a, bySuper)
      for (const id of [byAdmin, bySuper]) {
        assert.deepEqual(await state(id).then((s) => [s.estado, Number(s.c), s.reversals]), ['cancelado', 0, 1])
      }
    })

    await t.test('cancelaciones concurrentes de Admin y Super Admin, cada uno verificado: una sola cancelación y un solo reintegro', async () => {
      for (let round = 0; round < 4; round += 1) {
        const id = await order({ credit: true })
        await verify(a, id)
        await verify(b, id, superAdmin)
        const outcomes = await Promise.allSettled([reject(a, id), force(b, id)])
        assert.equal(outcomes.filter((o) => o.status === 'fulfilled').length, 1, `ronda ${round}`)
        assert.match(String(outcomes.find((o) => o.status === 'rejected').reason), /ORDER_ALREADY_CANCELLED/)
        assert.equal((await state(id)).reversals, 1)
      }
    })

    // Conciliación posterior: sólo los pedidos de cada escenario quedan en la cola.
    const isolate = async (...ids) => {
      await db.query(`insert into public.mercadopago_cancelled_order_reconciliation (order_id, next_attempt_at)
        select id, now() + interval '1 day' from public.ordenes where estado = 'cancelado' and not (id = any($1::bigint[]))
        on conflict (order_id) do update set next_attempt_at = excluded.next_attempt_at
        where mercadopago_cancelled_order_reconciliation.next_attempt_at is not null`, [ids])
    }
    const reconcile = (pg = a, options = {}) => runCancelledMercadoPagoOrderReconciliation(pgAdmin(pg), { searchPayments, timeBudgetMs: 60_000, ...options })
    const progress = async (id) => (await db.query(`select attempts, last_result, reconciled_at is not null reconciled,
      unverifiable_at is not null unverifiable, next_attempt_at from public.mercadopago_cancelled_order_reconciliation where order_id = $1`, [id])).rows[0]
    const due = (id) => db.query("update public.mercadopago_cancelled_order_reconciliation set next_attempt_at = now() - interval '1 second' where order_id = $1", [id])
    const cancelAdmin = async (id) => { await verify(a, id); await reject(a, id) }

    await t.test('aprobación después de cancelar y webhook ausente: la conciliación registra la alerta una sola vez, sin reactivar ni reintegrar', async () => {
      const id = await order({ credit: true })
      await cancelAdmin(id)
      await isolate(id)
      searches.set(id, { complete: true, payments: [payment(id, 7401)] })
      const report = await reconcile()
      assert.deepEqual([report.examined, report.approvedPaymentAlerts, report.status], [1, 1, 'complete'])
      const after = await state(id)
      assert.deepEqual([after.estado, after.financial_status, after.alerts, after.reversals], ['cancelado', 'cancelled', 1, 1])
      const metadata = (await db.query("select metadata from public.order_audit_events where order_id=$1 and action='mp_approved_payment_unconfirmed'", [id])).rows[0].metadata
      assert.deepEqual([metadata.detectedBy, metadata.reason], ['mercadopago_cancelled_order_reconciliation', 'order_cancelled_before_confirmation'])
      assert.equal((await progress(id)).reconciled, false, 'dentro de la ventana de pago sigue en verificación')
      await due(id)
      assert.equal((await reconcile()).approvedPaymentAlerts, 0, 'idempotente: la segunda corrida no duplica')
      assert.equal((await db.query("select count(*)::int n from public.order_audit_events where order_id=$1 and action='mp_approved_payment_unconfirmed'", [id])).rows[0].n, 1)
    })

    const DAY = 24 * 60 * 60 * 1000
    const later = (days) => () => new Date(Date.now() + days * DAY)
    /** Cancelado hace `days` días; la preferencia venció al cancelarse (salvo override). */
    const cancelledOrder = (days, preferenceExpiresAt = `now() - make_interval(days => ${days})`) => order({ overrides: `estado='cancelado',
      financial_status='cancelled', created_at=now() - make_interval(days => ${days}) - interval '2 hours',
      cancelled_at=now() - make_interval(days => ${days}), mercadopago_preference_expires_at=${preferenceExpiresAt}` })
    const nextIn = async (id) => {
      const row = await progress(id)
      return row.next_attempt_at ? (new Date(row.next_attempt_at).getTime() - Date.now()) / DAY : null
    }
    const alertCount = async (id) => (await db.query(
      "select count(*)::int n from public.order_audit_events where order_id=$1 and action='mp_approved_payment_unconfirmed'", [id])).rows[0].n
    const adminVisible = async () => {
      const viewer = await connect()
      await viewer.query("select set_config('test.user_role', 'admin', false)")
      await viewer.query('set role authenticated')
      const ids = (await viewer.query('select order_id from public.mercadopago_cancelled_order_reconciliation where unverifiable_at is not null')).rows
        .map((row) => Number(row.order_id))
      await viewer.query("select set_config('test.user_role', 'cliente', false)")
      const customerRows = (await viewer.query('select count(*)::int n from public.mercadopago_cancelled_order_reconciliation')).rows[0].n
      await viewer.query('reset role')
      assert.equal(customerRows, 0, 'un cliente no ve la conciliación')
      return ids
    }

    await t.test('cancelados hace 7, 30 y 40 días: todos entran a la cola y ninguno se cierra por antigüedad (residual semanal)', async () => {
      const ids = [await cancelledOrder(7), await cancelledOrder(30), await cancelledOrder(40)]
      await isolate(...ids)
      const report = await reconcile()
      assert.deepEqual([report.examined, report.reconciled, report.unverifiable, report.status], [3, 0, 0, 'complete'])
      for (const id of ids) {
        const row = await progress(id)
        assert.deepEqual([row.reconciled, row.unverifiable, row.last_result], [false, false, 'residual'], `pedido ${id}`)
        assert.ok(Math.abs((await nextIn(id)) - 7) < 0.01, 'próxima verificación residual en 7 días')
      }
    })

    await t.test('preferencia todavía vigente: la ventana de aprobación sigue abierta (backoff, nunca residual)', async () => {
      const id = await cancelledOrder(0, "now() + interval '1 hour'")
      await isolate(id)
      await reconcile()
      assert.deepEqual(await progress(id).then((p) => [p.last_result, p.reconciled]), ['waiting:payment_window', false])
      assert.ok((await nextIn(id)) < 0.02, 'backoff de 15 minutos')
      await due(id)
      await reconcile(a, { now: later(3) })
      assert.equal((await progress(id)).last_result, 'waiting:payment_window', 'vencimiento + 3 días de acreditación')
      await due(id)
      await reconcile(a, { now: later(3.1) })
      assert.equal((await progress(id)).last_result, 'residual')
      const unknown = await cancelledOrder(10, 'null')
      await isolate(unknown)
      await reconcile()
      assert.equal((await progress(unknown)).last_result, 'waiting:payment_window', 'sin vencimiento conocido: 30 días + margen')
    })

    await t.test('excepción del proveedor: antes de 72 h reintenta; después de 30 días alerta visible, sigue reintentando y se recupera', async () => {
      const recent = await cancelledOrder(1)
      const old = await cancelledOrder(31)
      await isolate(recent, old)
      searches.set(recent, new Error('Mercado Pago no responde'))
      searches.set(old, new Error('Mercado Pago no responde'))
      const report = await reconcile()
      assert.deepEqual([report.errors, report.unverifiable, report.status], [2, 1, 'degraded'])
      assert.deepEqual(await progress(recent).then((p) => [p.unverifiable, p.last_result]), [false, 'error'])
      const failed = await progress(old)
      assert.deepEqual([failed.unverifiable, failed.reconciled, failed.last_result], [true, false, 'unverifiable:error'])
      assert.ok((await nextIn(old)) < 0.02, 'sigue en la cola con reintento corto')
      assert.ok((await adminVisible()).includes(old), 'Admin lo ve en la campana')
      searches.delete(old)
      await due(old)
      await reconcile()
      assert.deepEqual(await progress(old).then((p) => [p.unverifiable, p.last_result]), [false, 'residual'], 'verificado: la alerta se resuelve sola')
      assert.ok(!(await adminVisible()).includes(old))
      searches.delete(recent)
    })

    await t.test('aprobación tardía sin webhook en la etapa residual: alerta durable una sola vez, sin reactivar', async () => {
      const id = await cancelledOrder(20)
      await isolate(id)
      await reconcile()
      assert.equal((await progress(id)).last_result, 'residual')
      searches.set(id, { complete: true, payments: [payment(id, 7701)] })
      await due(id)
      assert.equal((await reconcile(a, { now: later(7) })).approvedPaymentAlerts, 1)
      assert.deepEqual(await state(id).then((s) => [s.estado, s.alerts]), ['cancelado', 1])
      assert.deepEqual(await progress(id).then((p) => [p.reconciled, p.last_result]), [false, 'residual'], 'sigue en verificación residual')
      await due(id)
      assert.equal((await reconcile(a, { now: later(14) })).approvedPaymentAlerts, 0)
      assert.equal(await alertCount(id), 1, 'sin alertas duplicadas')
    })

    await t.test('búsqueda incompleta durante la conciliación residual: degradada, alerta visible y nunca cierra', async () => {
      const id = await cancelledOrder(20)
      await isolate(id)
      await reconcile()
      searches.set(id, { complete: false, reason: 'timeout', payments: [] })
      await due(id)
      const report = await reconcile()
      assert.deepEqual([report.incompletePaymentSearches, report.status], [1, 'degraded'])
      const row = await progress(id)
      assert.deepEqual([row.reconciled, row.unverifiable, row.last_result], [false, true, 'unverifiable:incomplete:timeout'])
      assert.ok((await nextIn(id)) < 0.3, 'reintento con backoff, no semanal')
      searches.delete(id)
      await due(id)
      await reconcile()
      assert.deepEqual(await progress(id).then((p) => [p.unverifiable, p.last_result]), [false, 'residual'])
    })

    await t.test('horizonte de búsqueda: cierre sólo en la última verificación posible; fuera del horizonte, alerta permanente', async () => {
      const midway = await cancelledOrder(300)
      const lastCheck = await cancelledOrder(354)
      const outside = await cancelledOrder(400)
      await isolate(midway, lastCheck, outside)
      searches.set(outside, { complete: false, reason: 'outside_search_horizon', payments: [] })
      const report = await reconcile()
      assert.deepEqual([report.reconciled, report.unverifiable, report.incompletePaymentSearches], [1, 1, 0])
      assert.equal((await progress(midway)).last_result, 'residual')
      assert.deepEqual(await progress(lastCheck).then((p) => [p.reconciled, p.next_attempt_at]), [true, null])
      const final = await progress(outside)
      assert.deepEqual([final.unverifiable, final.reconciled, final.next_attempt_at, final.last_result],
        [true, false, null, 'unverifiable:incomplete:outside_search_horizon'])
      assert.ok((await adminVisible()).includes(outside))
      assert.equal((await reconcile()).examined, 0, 'cerrados: no se vuelven a reclamar')
      searches.delete(outside)
    })

    await t.test('concurrencia cron + webhook sobre el mismo aprobado tardío: una sola alerta', async () => {
      for (let round = 0; round < 4; round += 1) {
        const id = await cancelledOrder(10)
        await isolate(id)
        const late = payment(id, 7800 + round)
        searches.set(id, { complete: true, payments: [late] })
        const row = (await db.query(`select id, created_at, estado, total, external_amount_due, financial_status, payment_status, payment_id,
          payment_confirmed_at, mercadopago_reference, mercadopago_reference_assigned_at, mercadopago_checkout_fingerprint
          from public.ordenes where id = $1`, [id])).rows[0]
        const order = { ...row, id: Number(row.id), total: Number(row.total), external_amount_due: Number(row.external_amount_due),
          created_at: row.created_at.toISOString() }
        const [cron, webhook] = await Promise.all([
          reconcile(a),
          recordApprovedPaymentWithoutConfirmation(pgAdmin(b), order, late, { reason: 'order_cancelled_before_confirmation' }),
        ])
        assert.equal(cron.errors, 0)
        assert.equal(cron.approvedPaymentAlerts + (webhook === 'recorded' ? 1 : 0), 1, `ronda ${round}`)
        assert.equal(await alertCount(id), 1)
        assert.equal((await state(id)).estado, 'cancelado')
      }
    })

    await t.test('la migración reabre lo cerrado por la política anterior; lo que está fuera del horizonte sigue cerrado', async () => {
      const closedAt7 = await cancelledOrder(9)
      const gaveUp = await cancelledOrder(31)
      const beyond = await cancelledOrder(400)
      await db.query(`insert into public.mercadopago_cancelled_order_reconciliation (order_id, attempts, last_result, reconciled_at, unverifiable_at, next_attempt_at)
        values ($1, 3, 'reconciled', now(), null, null), ($2, 9, 'unverifiable:incomplete:timeout', null, now(), null),
          ($3, 1, 'unverifiable:outside_search_horizon', null, now(), null)
        on conflict (order_id) do update set attempts = excluded.attempts, last_result = excluded.last_result,
          reconciled_at = excluded.reconciled_at, unverifiable_at = excluded.unverifiable_at, next_attempt_at = null`, [closedAt7, gaveUp, beyond])
      await db.query(win1252(migration(RESIDUAL_MIGRATION)))
      assert.deepEqual(await progress(closedAt7).then((p) => [p.reconciled, p.unverifiable, p.next_attempt_at !== null]), [false, false, true])
      assert.deepEqual(await progress(gaveUp).then((p) => [p.reconciled, p.unverifiable, p.next_attempt_at !== null]), [false, true, true],
        'reabierto y todavía visible hasta verificarse')
      assert.deepEqual(await progress(beyond).then((p) => [p.unverifiable, p.next_attempt_at]), [true, null])
      await isolate(closedAt7, gaveUp)
      await reconcile()
      assert.deepEqual(await progress(gaveUp).then((p) => [p.unverifiable, p.last_result]), [false, 'residual'])
      assert.equal((await progress(closedAt7)).last_result, 'residual')
    })

    await t.test('conciliaciones concurrentes y progreso persistente: cada pedido una vez, sin alertas duplicadas', async () => {
      const ids = []
      for (let index = 0; index < 6; index += 1) {
        ids.push(await order({ overrides: `estado='cancelado', financial_status='cancelled', cancelled_at=now() - interval '1 day'` }))
      }
      await isolate(...ids)
      ids.forEach((id, index) => searches.set(id, { complete: true, payments: [payment(id, 7600 + index)] }))
      const [first, second] = await Promise.all([reconcile(a, { batchSize: 2 }), reconcile(b, { batchSize: 2 })])
      assert.equal(first.examined + second.examined, 6)
      assert.equal(first.approvedPaymentAlerts + second.approvedPaymentAlerts, 6)
      for (const id of ids) assert.equal((await progress(id)).attempts, 1)
      const duplicates = (await db.query(`select metadata->>'incidentKey' k, count(*)::int n from public.order_audit_events
        where action = 'mp_approved_payment_unconfirmed' group by 1 having count(*) > 1`)).rows
      assert.deepEqual(duplicates, [])
      const doubleReversals = (await db.query(`select order_id from public.customer_credit_movements where movement_type = 'reversal'
        group by order_id having count(*) > 1`)).rows
      assert.deepEqual(doubleReversals, [])
    })
    // Orden de locks: lock de restitución ('order-credit-reversal:<id>') y después la fila del pedido.
    const settle = (promise) => promise.then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }))
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
    const customerCancel = async (pg, id, pauseSeconds = 0) => {
      await pg.query("select set_config('test.pause_seconds', $1, false)", [String(pauseSeconds)])
      try {
        return (await pg.query("select public.request_customer_order_cancellation_with_claim($1, $2, 'Me arrepentí de la compra') ->> 'estado' estado",
          [id, customer])).rows[0].estado
      } finally {
        await pg.query("select set_config('test.pause_seconds', '0', false)")
      }
    }
    const cronExpire = (pg, id) => pg.query(`select * from public.cancel_mercadopago_checkout_with_restitution($1, 'checkout_expired', now(),
      'Reintegro', 'mercadopago_checkout_auto_expired', '{}'::jsonb, now(), null, null)`, [id]).then((r) => r.rows[0].cancelled)
    const supersede = (pg, id) => pg.query(`select * from public.cancel_mercadopago_checkout_with_restitution($1, 'checkout_superseded', now(),
      'Reintegro', 'mercadopago_checkout_superseded', '{}'::jsonb, null, array['preference_created'], now())`, [id]).then((r) => r.rows[0].cancelled)
    // La verificación contra Mercado Pago es una request previa (constancia válida 2 minutos).
    const adminReject = (pg, id) => reject(pg, id)
    const superForce = (pg, id) => force(pg, id)
    const webhook = async (pg, id) => {
      const updated = await pg.query("update public.ordenes set payment_status = 'approved', payment_id = '7901' where id = $1 and estado <> 'cancelado'", [id])
      await pg.query(`select public.record_mercadopago_unconfirmed_payment_incident($1, $2, '{"paymentId":"7901"}'::jsonb)`, [id, `mp_approved_unconfirmed:${id}:7901`])
      return updated.rowCount
    }
    const expiredOrder = () => order({ credit: true, overrides: "mercadopago_preference_expires_at = now() - interval '1 hour'" })
    const deadlocks = (...outcomes) => outcomes.filter((o) => !o.ok && o.error.code === '40P01').map((o) => o.error.message)
    const claims = async (id) => (await db.query('select count(*)::int n from public.order_claims where order_id = $1', [id])).rows[0].n
    const pairs = [
      ['Admin', adminReject, /ORDER_ALREADY_CANCELLED/, (id) => verify(b, id)],
      ['Super Admin', superForce, /ORDER_ALREADY_CANCELLED/, (id) => verify(b, id, superAdmin)],
      ['cron', cronExpire, null],
      ['reemplazo de checkout', supersede, null],
      ['otro pedido de cancelación del cliente', (pg, id) => customerCancel(pg, id), /ORDER_ALREADY_CANCELLED/],
    ]

    for (const [name, other, rejection, prepare] of pairs) {
      await t.test(`cliente contra ${name}: el cliente empieza primero y el otro llega en medio de la cancelación, sin deadlock`, async () => {
        const id = await expiredOrder()
        if (prepare) await prepare(id)
        const customerSide = settle(customerCancel(a, id, 1.5))
        await wait(300)
        const otherSide = settle(other(b, id))
        const [first, second] = await Promise.all([customerSide, otherSide])
        assert.deepEqual(deadlocks(first, second), [])
        assert.equal(first.ok, true, String(first.error?.message))
        assert.equal(first.value, 'cancelado')
        if (rejection) assert.match(String(second.error?.message), rejection)
        else assert.deepEqual([second.ok, second.value], [true, false], 'la baja automática no toca un pedido ya cancelado')
        assert.deepEqual(await state(id).then((s) => [s.estado, Number(s.c), s.reversals]), ['cancelado', 0, 1])
        assert.equal(await claims(id), 1)
      })
    }

    await t.test('carreras libres cliente contra Admin, Super Admin, cron, reemplazo y cliente: nunca deadlock ni reintegro duplicado', async () => {
      for (const [name, other, , prepare] of pairs) {
        for (let round = 0; round < 5; round += 1) {
          const id = await expiredOrder()
          if (prepare) await prepare(id)
          const [first, second] = await Promise.all([settle(customerCancel(a, id)), settle(other(b, id))])
          assert.deepEqual(deadlocks(first, second), [], `${name} ronda ${round}`)
          const current = await state(id)
          assert.deepEqual([current.estado, Number(current.c), current.reversals], ['cancelado', 0, 1], `${name} ronda ${round}`)
          assert.ok(first.ok || (second.ok && second.value !== false), `${name} ronda ${round}: alguien canceló`)
        }
      }
    })

    await t.test('cancelación del cliente concurrente con el webhook: sin deadlock; el aprobado tardío queda como alerta y no reactiva', async () => {
      const id = await expiredOrder()
      const customerSide = settle(customerCancel(a, id, 1.5))
      await wait(300)
      const hook = await settle(webhook(b, id))
      const cancelled = await customerSide
      assert.deepEqual(deadlocks(cancelled, hook), [])
      assert.equal(cancelled.ok, true, String(cancelled.error?.message))
      assert.deepEqual([hook.ok, hook.value], [true, 0], 'el UPDATE condicional del webhook ve el pedido cancelado')
      assert.deepEqual(await state(id).then((s) => [s.estado, s.reversals, s.alerts]), ['cancelado', 1, 1])
    })

    await t.test('el lock de restitución precede a la fila en el cliente y en los demás caminos que reintegran saldo; migración idempotente', async () => {
      const definitions = async () => (await db.query(`select p.oid::regprocedure::text s, pg_get_functiondef(p.oid) d from pg_proc p
        where p.proname in ('request_customer_order_cancellation_with_claim', 'mutate_admin_order_claim', 'review_manual_transfer_payment',
          'release_cancelled_order_customer_credit') order by 1`)).rows
      const before = await definitions()
      assert.equal(before.length, 4)
      await db.query(win1252(migration(LOCK_MIGRATION)))
      assert.deepEqual(await definitions(), before, 're-ejecución sin cambios')
      for (const { s, d } of before) assert.ok(d.split("order-credit-reversal:").length >= 2, `${s}: lock agregado`)
      for (const signature of ['request_customer_order_cancellation_with_claim(bigint,uuid,text)', 'admin_cancel_order(bigint,uuid,text,text,text,text)',
        'super_admin_cancel_order(bigint,uuid,text,text)', 'reverse_customer_credit_for_order(bigint,text,uuid)',
        'mutate_admin_order_claim(bigint,uuid,timestamptz,jsonb)', 'review_manual_transfer_payment(bigint,uuid,text,text,text)',
        'release_cancelled_order_customer_credit(bigint,uuid)']) {
        const definition = (await db.query(`select pg_get_functiondef('public.${signature}'::regprocedure) d`)).rows[0].d
        const lock = definition.indexOf("order-credit-reversal:")
        assert.ok(lock > 0 && lock < definition.indexOf('for update'), signature)
      }
    })

    await t.test('restricciones y permisos de la cancelación del cliente conservados', async () => {
      const row = (await db.query(`select has_function_privilege('authenticated', 'public.request_customer_order_cancellation_with_claim(bigint,uuid,text)', 'execute') a,
        has_function_privilege('anon', 'public.request_customer_order_cancellation_with_claim(bigint,uuid,text)', 'execute') n`)).rows[0]
      assert.deepEqual([row.a, row.n], [false, false])
      const foreign = await expiredOrder()
      await assert.rejects(a.query("select public.request_customer_order_cancellation_with_claim($1, $2, 'Me arrepentí de la compra')", [foreign, admin]), /ORDER_NOT_FOUND/)
      await assert.rejects(a.query("select public.request_customer_order_cancellation_with_claim($1, $2, 'no')", [foreign, customer]), /INVALID_CANCELLATION_REQUEST/)
      const andreani = await order({ credit: true, overrides: "andreani_creation_status = 'claimed'" })
      await assert.rejects(customerCancel(a, andreani), /ANDREANI_CREATION_IN_PROGRESS/)
      const handed = await order({ credit: true, overrides: 'andreani_handed_over_at = now()' })
      await assert.rejects(customerCancel(a, handed), /ORDER_ALREADY_DISPATCHED/)
      for (const id of [foreign, andreani, handed]) {
        assert.deepEqual(await state(id).then((s) => [s.estado, Number(s.c), s.reversals]), ['pendiente', 30000, 0])
      }
      assert.equal(await customerCancel(a, foreign), 'cancelado')
      await assert.rejects(customerCancel(a, foreign), /ORDER_ALREADY_CANCELLED/)
      assert.deepEqual(await state(foreign).then((s) => [s.estado, s.reversals]), ['cancelado', 1])
      const audit = (await db.query("select count(*)::int n from public.order_audit_events where order_id = $1 and action = 'cancellation_requested' and actor_type = 'customer'", [foreign])).rows[0].n
      assert.equal(audit, 1)
    })
  } finally {
    warn.mock.restore(); error.mock.restore()
    await Promise.allSettled(clients.map((pg) => pg.end()))
    await stopIsolatedPostgres(server, databaseDir)
  }
})
