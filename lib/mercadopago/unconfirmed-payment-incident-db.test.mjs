import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createIsolatedPostgres, stopIsolatedPostgres } from '../fixtures/isolated-postgres.mjs'

// Alerta "Pago aprobado pendiente de confirmación" (20261127120000) contra
// PostgreSQL REAL con conexiones simultáneas: crons en paralelo, el webhook
// confirmando al mismo tiempo, permisos y que la RPC nunca toque el pedido.

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  .replaceAll('→', '->').replaceAll('↔', '<->')

const ADMIN = '00000000-0000-4000-8000-000000000001'
const OPERATOR = '00000000-0000-4000-8000-000000000002'
const SUPER = '00000000-0000-4000-8000-000000000003'

test('alerta de pago aprobado sin confirmar: idempotente, concurrente y sin efectos', { timeout: 180000 }, async (t) => {
  const { server, databaseDir } = await createIsolatedPostgres('beyonix-unconfirmed-payment-pg')
  const clients = []
  const connect = async (role = 'service_role') => {
    const client = server.getPgClient('postgres', '127.0.0.1')
    await client.connect()
    clients.push(client)
    await client.query("set statement_timeout = '15s'")
    await client.query(`select set_config('request.jwt.claims', $1, false)`, [JSON.stringify({ role })])
    return client
  }
  try {
    await server.initialise(); await server.start()
    const db = await connect()
    await db.query(`
      do $$ begin
        if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon; end if;
        if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated; end if;
        if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role; end if;
      end $$;
      create schema if not exists auth;
      create or replace function auth.role() returns text language sql stable as $$
        select coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'role', '') $$;
      create table public.ordenes (id bigint primary key, estado text not null, financial_status text,
        payment_status text, payment_id text, payment_confirmed_at timestamptz, total numeric(12,2),
        invoice_status text, credit_note_required boolean, andreani_envio_id text);
      create table public.order_claims (id bigint generated always as identity primary key, order_id bigint not null, status text);
      create table public.profiles (id uuid primary key, rol text);
      create table public.order_credit_notes (
        id uuid primary key default gen_random_uuid(), order_id bigint not null, status text not null,
        destination text not null, total_amount numeric(12,2) not null, external_amount numeric(12,2),
        management_status text not null default 'reembolso_pendiente', settlement_status text not null default 'pendiente',
        settlement_date date, settlement_reference text, authorized_at timestamptz, created_at timestamptz default now(),
        updated_at timestamptz default now());
      create table public.mercadopago_order_refunds (
        id uuid primary key default gen_random_uuid(), order_id bigint not null, payment_id text not null default '1',
        amount numeric(12,2) not null, is_partial boolean not null default false, status text not null default 'processing',
        mp_refund_id text, completed_at timestamptz, reconciliation_locked_at timestamptz, updated_at timestamptz not null default now());
      create table public.order_audit_events (id bigint generated always as identity primary key, order_id bigint not null,
        actor_type text not null, actor_id uuid, action text not null, previous_status text, new_status text, metadata jsonb,
        created_at timestamptz not null default now());`)
    await db.query(`insert into public.profiles values ('${ADMIN}', 'admin'), ('${OPERATOR}', 'operador'), ('${SUPER}', 'super_admin')`)
    await db.query(read('../../supabase/migrations/20261015110000_order_audit_incident_resolutions.sql'))
    await db.query(read('../../supabase/migrations/20261015120000_settle_credit_notes_after_mp_refund.sql'))
    await db.query(read('../../supabase/migrations/20261015150000_order_test_archive.sql'))
    await db.query(read('../../supabase/migrations/20261015170000_mercadopago_refund_closure.sql'))
    await db.query(read('../../supabase/migrations/20261127120000_mercadopago_unconfirmed_payment_incident.sql'))

    const a = await connect(); const b = await connect(); const c = await connect()
    let nextOrder = 1000
    const pendingOrder = async () => {
      const id = nextOrder++
      await db.query("insert into public.ordenes (id, estado, financial_status, payment_status, total) values ($1, 'pendiente', 'pending_payment', 'pending', 1500)", [id])
      return id
    }
    const record = (client, id, paymentId = '190000001234') => client.query(
      'select public.record_mercadopago_unconfirmed_payment_incident($1, $2, $3::jsonb) as status',
      [id, `mp_approved_unconfirmed:${id}:${paymentId}`, JSON.stringify({ paymentId, amount: 1500, paymentMatch: 'valid' })],
    ).then((result) => result.rows[0].status)
    const alerts = async (id) => Number((await db.query(
      "select count(*) n from public.order_audit_events where order_id = $1 and action = 'mp_approved_payment_unconfirmed'", [id])).rows[0].n)
    const orderRow = async (id) => (await db.query('select * from public.ordenes where id = $1', [id])).rows[0]

    await t.test('pedido pendiente: registra una vez y nunca modifica el pedido', async () => {
      const id = await pendingOrder()
      const before = await orderRow(id)
      assert.equal(await record(db, id), 'recorded')
      assert.equal(await record(db, id), 'duplicate')
      assert.equal(await alerts(id), 1)
      assert.deepEqual(await orderRow(id), before)
      const event = (await db.query("select * from public.order_audit_events where order_id = $1", [id])).rows[0]
      assert.equal(event.actor_type, 'system')
      assert.equal(event.previous_status, 'pending_payment')
      assert.equal(event.new_status, 'pending_payment')
      assert.equal(event.metadata.incidentKey, `mp_approved_unconfirmed:${id}:190000001234`)
    })

    await t.test('crons concurrentes (3 conexiones x 4 llamadas): exactamente una alerta', async () => {
      for (let round = 0; round < 5; round += 1) {
        const id = await pendingOrder()
        const results = await Promise.all([a, b, c, a, b, c, a, b, c, a, b, c].map((client) => record(client, id)))
        assert.equal(results.filter((status) => status === 'recorded').length, 1)
        assert.equal(results.filter((status) => status === 'duplicate').length, 11)
        assert.equal(await alerts(id), 1)
      }
    })

    await t.test('otro pago aprobado del mismo pedido: su propia alerta (no se pierde un doble cobro)', async () => {
      const id = await pendingOrder()
      assert.equal(await record(db, id, '190000001234'), 'recorded')
      assert.equal(await record(db, id, '190000005678'), 'recorded')
      assert.equal(await alerts(id), 2)
    })

    await t.test('confirmado con ESE pago o inexistente: sin alerta; confirmado con otro pago o cancelado: alerta', async () => {
      const samepayment = await pendingOrder()
      await db.query(`update public.ordenes set estado = 'pagado', financial_status = 'payment_confirmed',
        payment_status = 'approved', payment_id = '190000001234', payment_confirmed_at = now() where id = $1`, [samepayment])
      assert.equal(await record(db, samepayment), 'already_confirmed')
      assert.equal(await alerts(samepayment), 0)

      const otherPayment = await pendingOrder()
      await db.query(`update public.ordenes set estado = 'pagado', financial_status = 'payment_confirmed',
        payment_status = 'approved', payment_id = '190000009999', payment_confirmed_at = now() where id = $1`, [otherPayment])
      const before = await orderRow(otherPayment)
      assert.equal(await record(db, otherPayment), 'recorded', 'posible doble cobro: nunca se pierde')
      assert.deepEqual(await orderRow(otherPayment), before, 'y el pedido no cambia')

      const cancelled = await pendingOrder()
      await db.query("update public.ordenes set estado = 'cancelado', financial_status = 'cancelled' where id = $1", [cancelled])
      assert.equal(await record(db, cancelled), 'recorded', 'dinero aprobado sobre un pedido cancelado')
      assert.equal(await record(db, 999999), 'order_not_found')
    })

    await t.test('el webhook confirma con OTRO pago mientras el cron registra: espera y la alerta queda registrada', async () => {
      for (let round = 0; round < 3; round += 1) {
        const id = await pendingOrder()
        await a.query('begin')
        await a.query(`update public.ordenes set estado = 'pagado', financial_status = 'payment_confirmed',
          payment_status = 'approved', payment_id = '190000005678', payment_confirmed_at = now() where id = $1`, [id])
        const pending = record(b, id, '190000001234')
        let settled = false
        pending.finally(() => { settled = true })
        await new Promise((resolve) => setTimeout(resolve, 150))
        assert.equal(settled, false, 'la RPC espera al webhook en curso')
        await a.query('commit')
        assert.equal(await pending, 'recorded')
        assert.equal(await alerts(id), 1)
      }
    })

    await t.test('el webhook confirma mientras el cron registra: espera y no deja una alerta obsoleta', async () => {
      for (let round = 0; round < 5; round += 1) {
        const id = await pendingOrder()
        await a.query('begin')
        await a.query(`update public.ordenes set estado = 'pagado', financial_status = 'payment_confirmed',
          payment_status = 'approved', payment_id = '190000001234', payment_confirmed_at = now() where id = $1`, [id])
        const pending = record(b, id)
        let settled = false
        pending.finally(() => { settled = true })
        await new Promise((resolve) => setTimeout(resolve, 150))
        assert.equal(settled, false, 'la RPC espera al webhook en curso')
        await a.query('commit')
        assert.equal(await pending, 'already_confirmed')
        assert.equal(await alerts(id), 0)
      }
    })

    await t.test('el webhook confirma después de la alerta: confirma normalmente y la alerta queda en el historial', async () => {
      const id = await pendingOrder()
      assert.equal(await record(db, id), 'recorded')
      await db.query(`update public.ordenes set estado = 'pagado', financial_status = 'payment_confirmed',
        payment_status = 'approved', payment_id = '190000001234', payment_confirmed_at = now() where id = $1`, [id])
      const row = await orderRow(id)
      assert.equal(row.financial_status, 'payment_confirmed')
      assert.equal(await alerts(id), 1, 'el evento original se conserva; el cierre es derivado')
    })

    await t.test('permisos: sólo service_role registra; sólo admin/super_admin resuelven', async () => {
      const id = await pendingOrder()
      const anon = await connect('anon')
      await assert.rejects(record(anon, id), /FORBIDDEN/)
      await assert.rejects(db.query('select public.record_mercadopago_unconfirmed_payment_incident($1, $2, $3::jsonb)', [id, 'k', '{}']), /PAYMENT_ID_REQUIRED/)
      await assert.rejects(db.query("select public.record_mercadopago_unconfirmed_payment_incident($1, ' ', '{\"paymentId\":\"1\"}'::jsonb)", [id]), /INCIDENT_KEY_REQUIRED/)

      assert.equal(await record(db, id), 'recorded')
      const eventId = (await db.query("select id from public.order_audit_events where order_id = $1 and action = 'mp_approved_payment_unconfirmed'", [id])).rows[0].id
      await assert.rejects(db.query("select public.resolve_order_audit_incident($1, 'resolved', 'Revisado', $2)", [eventId, OPERATOR]), /INCIDENT_RESOLUTION_FORBIDDEN/)
      await assert.rejects(anon.query("select public.resolve_order_audit_incident($1, 'resolved', 'Revisado', $2)", [eventId, ADMIN]), /FORBIDDEN/)
      const first = (await db.query("select public.resolve_order_audit_incident($1, 'false_positive', 'Pago de prueba propio', $2) as r", [eventId, ADMIN])).rows[0].r
      const second = (await db.query("select public.resolve_order_audit_incident($1, 'resolved', 'Otro motivo', $2) as r", [eventId, ADMIN])).rows[0].r
      assert.equal(first.already_resolved, false)
      assert.equal(second.already_resolved, true)
      assert.equal(second.resolution, 'false_positive', 'nunca pisa la resolución registrada')
    })

    await t.test('los incidentes existentes no cambian: reintegro/contracargo siguen igual y no aceptan la acción nueva', async () => {
      const id = await pendingOrder()
      const chargeback = (client) => client.query(
        "select public.record_mercadopago_payment_incident($1, 'mp_chargeback_detected', $2, '{}'::jsonb) as recorded", [id, `mp_chargeback:${id}`])
      const results = await Promise.all([chargeback(a), chargeback(b), chargeback(c)])
      assert.equal(results.filter((result) => result.rows[0].recorded).length, 1)
      await assert.rejects(
        db.query("select public.record_mercadopago_payment_incident($1, 'mp_approved_payment_unconfirmed', 'x', '{}'::jsonb)", [id]),
        /NOT_A_PAYMENT_INCIDENT/,
      )
    })

    const openIds = async (orderId = null) => (await db.query(
      'select audit_event_id, order_id from public.open_unconfirmed_payment_incidents($1)', [orderId])).rows
    const eventIdOf = async (id, paymentId) => (await db.query(
      "select id from public.order_audit_events where order_id = $1 and action = 'mp_approved_payment_unconfirmed' and metadata->>'paymentId' = $2",
      [id, paymentId])).rows[0].id
    const resolve = (eventId) => db.query("select public.resolve_order_audit_incident($1, 'resolved', 'Revisado en Mercado Pago', $2)", [eventId, ADMIN])
    const deliver = (id, paymentId) => db.query(`update public.ordenes set estado = 'entregado', financial_status = 'payment_confirmed',
      payment_status = 'approved', payment_id = $2, payment_confirmed_at = now() where id = $1`, [id, paymentId])
    const archive = (client, id, actor = SUPER) => client.query("select public.archive_order_admin($1, $2, 'Pedido cerrado sin pendientes', false) as r", [id, actor])
    const blockers = async (id) => (await db.query('select public.order_archive_blockers($1) as b', [id])).rows[0].b

    await t.test('alerta abierta: sin resolución y sin confirmarse con ese mismo pago (definición única)', async () => {
      const open = await pendingOrder()
      await record(db, open, '190000000001')
      const resolved = await pendingOrder()
      await record(db, resolved, '190000000002')
      await resolve(await eventIdOf(resolved, '190000000002'))
      const settled = await pendingOrder()
      await record(db, settled, '190000000003')
      await deliver(settled, '190000000003')
      const otherPayment = await pendingOrder()
      await record(db, otherPayment, '190000000004')
      await deliver(otherPayment, '190000009999')
      const several = await pendingOrder()
      await record(db, several, '190000000005')
      await record(db, several, '190000000006')
      await resolve(await eventIdOf(several, '190000000005'))

      assert.equal((await openIds(open)).length, 1)
      assert.equal((await openIds(resolved)).length, 0, 'resuelta')
      assert.equal((await openIds(settled)).length, 0, 'confirmado con el mismo pago')
      assert.equal((await openIds(otherPayment)).length, 1, 'confirmado con otro pago: sigue abierta')
      assert.deepEqual((await openIds(several)).map((row) => Number(row.audit_event_id)), [Number(await eventIdOf(several, '190000000006'))])
      const all = (await openIds()).map((row) => Number(row.order_id))
      for (const id of [open, otherPayment, several]) assert.ok(all.includes(id))
      for (const id of [resolved, settled]) assert.ok(!all.includes(id))
    })

    await t.test('alertas antiguas: siguen abiertas con más de 100 eventos posteriores y con más de 100 alertas abiertas', async () => {
      const old = await pendingOrder()
      await record(db, old, '190000000100')
      await db.query(`update public.order_audit_events set created_at = now() - interval '200 days'
        where order_id = $1 and action = 'mp_approved_payment_unconfirmed'`, [old])
      await db.query(`insert into public.order_audit_events (order_id, actor_type, action, metadata)
        select $1, 'system', 'status_changed', '{}'::jsonb from generate_series(1, 150)`, [old])
      const many = []
      for (let index = 0; index < 120; index += 1) {
        const id = await pendingOrder()
        await record(db, id, String(190000100000 + index))
        many.push(id)
      }
      const all = (await openIds()).map((row) => Number(row.order_id))
      assert.ok(all.includes(old), 'la antigua sigue visible')
      for (const id of many) assert.ok(all.includes(id))
      assert.ok(all.length >= 121)
      await resolve(await eventIdOf(old, '190000000100'))
      assert.ok(!(await openIds()).map((row) => Number(row.order_id)).includes(old), 'resuelta sale de la lista')
    })

    await t.test('permisos de la definición: sólo service_role (y las funciones del archivo) la ejecutan', async () => {
      const anon = await connect('anon')
      await anon.query('set role anon')
      await assert.rejects(anon.query('select * from public.open_unconfirmed_payment_incidents(null)'), /permission denied/)
      await anon.query('reset role')
      const authenticated = await connect('authenticated')
      await authenticated.query('set role authenticated')
      await assert.rejects(authenticated.query('select * from public.open_unconfirmed_payment_incidents(null)'), /permission denied/)
      await assert.rejects(authenticated.query('select * from public.mercadopago_expiration_scan_cursor'), /permission denied/)
      await authenticated.query('reset role')
    })

    await t.test('archivo: una alerta abierta lo bloquea; resuelta o confirmada con el mismo pago, no', async () => {
      const open = await pendingOrder()
      await record(db, open, '190000000201')
      await deliver(open, '190000009999')
      assert.deepEqual(await blockers(open), ['open_payment_incident'])
      await assert.rejects(archive(db, open), /ORDER_ARCHIVE_BLOCKED:open_payment_incident/)
      assert.equal((await orderRow(open)).archived_at, null)

      await resolve(await eventIdOf(open, '190000000201'))
      assert.deepEqual(await blockers(open), [])
      assert.ok((await archive(db, open)).rows[0].r.archived_at, 'resuelta: se archiva')

      const settled = await pendingOrder()
      await record(db, settled, '190000000202')
      await deliver(settled, '190000000202')
      assert.ok((await archive(db, settled)).rows[0].r.archived_at, 'confirmada con el mismo pago: se archiva')

      const several = await pendingOrder()
      await record(db, several, '190000000203')
      await record(db, several, '190000000204')
      await deliver(several, '190000000203')
      await assert.rejects(archive(db, several), /open_payment_incident/, 'el otro pago sigue abierto')
      await resolve(await eventIdOf(several, '190000000204'))
      assert.ok((await archive(db, several)).rows[0].r.archived_at)
    })

    await t.test('archivo: roles y bloqueos históricos sin cambios', async () => {
      const id = await pendingOrder()
      await db.query("update public.ordenes set estado = 'entregado', financial_status = 'payment_confirmed' where id = $1", [id])
      await assert.rejects(archive(db, id, ADMIN), /ORDER_ARCHIVE_FORBIDDEN/)
      await assert.rejects(archive(db, id, OPERATOR), /ORDER_ARCHIVE_FORBIDDEN/)
      const anon = await connect('anon')
      await assert.rejects(archive(anon, id), /FORBIDDEN/)

      const active = await pendingOrder()
      assert.deepEqual(await blockers(active), ['active_order'])
      const chargeback = await pendingOrder()
      await db.query("update public.ordenes set estado = 'entregado', financial_status = 'payment_confirmed' where id = $1", [chargeback])
      await db.query("select public.record_mercadopago_payment_incident($1, 'mp_chargeback_detected', $2, '{}'::jsonb)", [chargeback, `mp_chargeback:${chargeback}`])
      assert.deepEqual(await blockers(chargeback), ['open_payment_incident'])
      const claim = await pendingOrder()
      await db.query("update public.ordenes set estado = 'entregado', financial_status = 'payment_confirmed' where id = $1", [claim])
      await db.query("insert into public.order_claims (order_id, status) values ($1, 'abierto')", [claim])
      assert.deepEqual(await blockers(claim), ['open_claim'])
      const both = await pendingOrder()
      await db.query("select public.record_mercadopago_payment_incident($1, 'mp_chargeback_detected', $2, '{}'::jsonb)", [both, `mp_chargeback:${both}`])
      await record(db, both, '190000000301')
      assert.deepEqual(await blockers(both), ['active_order', 'open_payment_incident'], 'un solo código aunque haya dos incidentes')
    })

    await t.test('carrera: la alerta en curso bloquea el archivo que llega después', async () => {
      for (let round = 0; round < 3; round += 1) {
        const id = await pendingOrder()
        await deliver(id, '190000009999')
        await a.query('begin')
        assert.equal(await record(a, id, '190000000401'), 'recorded')
        const archiving = archive(b, id)
        let settled = false
        archiving.then(() => { settled = true }, () => { settled = true })
        await new Promise((resolve) => setTimeout(resolve, 150))
        assert.equal(settled, false, 'el archivo espera la fila del pedido')
        await a.query('commit')
        await assert.rejects(archiving, /ORDER_ARCHIVE_BLOCKED:open_payment_incident/)
        assert.equal((await orderRow(id)).archived_at, null)
      }
    })

    await t.test('carrera: un archivo en curso no pierde la alerta que llega después (queda abierta y visible)', async () => {
      const id = await pendingOrder()
      await deliver(id, '190000009999')
      await b.query('begin')
      await archive(b, id)
      const recording = record(a, id, '190000000501')
      let settled = false
      recording.finally(() => { settled = true })
      await new Promise((resolve) => setTimeout(resolve, 150))
      assert.equal(settled, false, 'la alerta espera al archivo')
      await b.query('commit')
      assert.equal(await recording, 'recorded')
      assert.ok((await orderRow(id)).archived_at, 'archivado antes de existir la alerta')
      assert.equal((await openIds(id)).length, 1, 'la alerta queda abierta para revisar')
    })

    await t.test('concurrencia mixta (alerta, archivo, resolución, confirmación): sin deadlocks ni estados imposibles', async () => {
      for (let round = 0; round < 8; round += 1) {
        const id = await pendingOrder()
        await deliver(id, '190000009999')
        await record(db, id, '190000000600')
        const firstEvent = await eventIdOf(id, '190000000600')
        const results = await Promise.allSettled([
          record(a, id, '190000000601'),
          archive(b, id),
          c.query("select public.resolve_order_audit_incident($1, 'resolved', 'Revisado', $2)", [firstEvent, ADMIN]),
          record(a, id, '190000000601'),
        ])
        for (const result of results) {
          if (result.status === 'rejected') {
            assert.doesNotMatch(String(result.reason?.message), /deadlock/i)
            assert.match(String(result.reason?.message), /ORDER_ARCHIVE_BLOCKED/)
          }
        }
        assert.equal(await alerts(id), 2, 'una alerta por pago, nunca duplicadas')
        const row = await orderRow(id)
        if (row.archived_at) {
          // Sólo pudo archivarse sin ninguna alerta abierta EN ESE MOMENTO: la
          // primera ya estaba resuelta y la segunda se insertó después.
          const archivedEvent = (await db.query(
            "select id from public.order_audit_events where order_id = $1 and action = 'order_archived'", [id])).rows[0].id
          const resolution = await db.query('select 1 from public.order_audit_incident_resolutions where audit_event_id = $1', [firstEvent])
          assert.equal(resolution.rowCount, 1)
          assert.ok(Number(await eventIdOf(id, '190000000601')) > Number(archivedEvent))
          assert.equal((await openIds(id)).length, 1, 'la alerta posterior queda abierta y visible')
        } else {
          assert.equal(results[1].status, 'rejected')
          assert.deepEqual(await blockers(id), ['open_payment_incident'])
        }
      }
    })
  } finally {
    for (const client of clients) await client.end().catch(() => {})
    await stopIsolatedPostgres(server, databaseDir)
  }
})
