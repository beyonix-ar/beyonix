import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createIsolatedPostgres, stopIsolatedPostgres } from '../fixtures/isolated-postgres.mjs'

// P1 n.º 4 (Codex): super_admin_cancel_order cancelaba sin restituir el saldo a
// favor aplicado. PostgreSQL REAL y aislado, con conexiones simultáneas:
// cancelación + restitución en una transacción, verificación, reglas fiscales y
// de pickeo conservadas, permisos e idempotencia (sin reintegros duplicados).

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const migrationsDir = '../../supabase/migrations/'
const migration = (name) => read(`${migrationsDir}${name}`)
/** Bloque de una migración real, desde `start` hasta el primer `end` posterior (inclusive). */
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
// El cluster aislado de Windows nace en WIN1252: se reemplazan sólo caracteres
// de comentarios que no existen ahí. Supabase es UTF-8; la lógica es la misma.
const win1252 = (sql) => sql.replaceAll('→', '->').replaceAll('—', '-')
const MIGRATION = '20261202130000_super_admin_cancel_order_credit_restitution.sql'

const customer = '20000000-0000-4000-8000-000000000001'
const superAdmin = '20000000-0000-4000-8000-000000000010'
const admin = '20000000-0000-4000-8000-000000000011'
const client = '20000000-0000-4000-8000-000000000012'
const REASON = 'Cancelación excepcional pedida por el cliente'

test('Super Admin: cancelación forzada y restitución de saldo atómicas, verificadas e idempotentes', { timeout: 240000 }, async (t) => {
  const { server, databaseDir } = await createIsolatedPostgres('beyonix-super-admin-cancel-pg')
  const clients = []
  const connect = async () => {
    const pg = server.getPgClient('postgres', '127.0.0.1')
    await pg.connect()
    clients.push(pg)
    await pg.query("set statement_timeout = '15s'")
    await pg.query(`select set_config('request.jwt.claims', '{"role":"service_role"}', false)`)
    return pg
  }
  try {
    await server.initialise(); await server.start()
    const db = await connect()
    await db.query(read('../customer-credit/fixtures/credit-reversal-order-due.sql'))
    // Columnas y tablas reales que lee la cancelación forzada (y el checkout MP).
    await db.query(`
      alter table public.ordenes
        add column paid_at timestamptz, add column payment_confirmed_amount numeric,
        add column payment_method_id text, add column payment_status text,
        add column invoice_status text, add column invoice_cae text, add column invoice_number integer,
        add column invoice_point integer, add column invoice_queued_at timestamptz,
        add column credit_note_required boolean default false,
        add column cancelled_at timestamptz, add column cancellation_requested_at timestamptz,
        add column cancellation_requested_by uuid, add column refund_pending_at timestamptz,
        add column auto_cancellation_next_attempt_at timestamptz, add column super_admin_stock_retained_at timestamptz,
        add column andreani_handed_over_at timestamptz, add column andreani_creation_status text,
        add column andreani_envio_id text, add column andreani_tracking text,
        add column shipping_provider text, add column envio_proveedor text,
        add column mercadopago_init_point text, add column mercadopago_preference_claim_token uuid,
        add column mercadopago_preference_claimed_at timestamptz, add column mercadopago_preference_expires_at timestamptz,
        add column store_benefit_id uuid;
      create table public.profiles (id uuid primary key, rol text not null);
      create table public.orden_items (id bigint generated always as identity primary key, orden_id bigint,
        producto_id bigint, variante_id bigint, conditioned_stock_id uuid, cantidad integer not null);
      create table public.dispatch_batches (id bigint primary key, code text, status text);
      create table public.dispatch_batch_items (batch_id bigint, order_id bigint, removed_at timestamptz);
      create table public.order_cancellation_holds (id bigint generated always as identity primary key,
        order_id bigint, resolved_at timestamptz);
      create table public.customer_store_benefits (
        id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id),
        used_order_id bigint references public.ordenes(id) on delete set null,
        status text not null default 'active', used_at timestamptz);
      create table public.order_credit_notes (id uuid primary key default gen_random_uuid(), order_id bigint, status text,
        created_by uuid, total_amount numeric default 0, customer_credit_amount numeric(12,2) not null default 0);
      create table public.order_audit_events (id bigint generated always as identity primary key, order_id bigint,
        actor_type text, actor_id uuid, action text, previous_status text, new_status text, metadata jsonb,
        created_at timestamptz default now());
      -- Fallas inyectadas: caída de la base al registrar el reintegro, o un
      -- reintegro que "no impacta" en el pedido (verificación).
      create table public.test_failures (kind text, order_id bigint);
      create function public.test_fail_credit() returns trigger language plpgsql as $$
      begin
        if exists (select 1 from public.test_failures where kind = 'credit' and order_id = new.order_id) then
          raise exception 'SIMULATED_CREDIT_FAILURE';
        end if;
        return new;
      end $$;
      create trigger test_fail_credit before insert on public.customer_credit_movements
        for each row execute function public.test_fail_credit();
      create function public.test_keep_credit() returns trigger language plpgsql as $$
      begin
        if exists (select 1 from public.test_failures where kind = 'keep_credit' and order_id = new.id) then
          new.credit_balance_used := old.credit_balance_used;
        end if;
        return new;
      end $$;
      create trigger test_keep_credit before update on public.ordenes
        for each row execute function public.test_keep_credit();`)
    await db.query(fn('get_customer_credit_balance'))
    await db.query(fn('apply_customer_credit_to_order'))
    await db.query(win1252(migration('20261014120000_customer_credit_reversal_after_credit_note.sql')))
    // Definiciones vigentes de las reglas que la cancelación debe conservar.
    await db.query(win1252([
      block('20260918110000_inventory_refresh_reproducibility.sql',
        'create or replace function public.inventory_order_consumes_stock(', '$function$;'),
      block('20261016120000_cancellation_after_picking_manual_refund.sql',
        'create or replace function public.order_cancelled_after_picking(', '$$;'),
      block('20261016130000_picked_cancellation_admin_refund_only.sql',
        'create or replace function public.order_customer_credit_reversal_on_hold(', '$$;'),
      block('20261015180000_fiscal_obligation_guards.sql',
        'create or replace function public.guard_order_credit_requires_credit_note()',
        'execute function public.guard_order_credit_requires_credit_note();'),
      block('20261106110000_dispatch_records_carrier_filter.sql',
        'create or replace function public.order_shipping_carrier(', '$$;'),
      block('20261106110000_dispatch_records_carrier_filter.sql',
        'create or replace function public.order_is_local_delivery(', '$$;'),
      block('20261023110000_super_admin_cancellation_financial_circuit.sql',
        'create or replace function public.order_has_admin_direct_cancellation(', '$$;'),
    ].join('\n')))
    // Versión publicada (20261017110000 + ajuste 20261104120000), para compararla.
    const published = block('20261017110000_super_admin_force_cancellation.sql',
      'create or replace function public.super_admin_cancel_order(', 'end $$;')
      .replace('v_dispatched := v_order.andreani_handed_over_at is not null',
        'v_dispatched := (v_order.andreani_handed_over_at is not null and not public.order_is_local_delivery(v_order))')
    await db.query(win1252(published))
    await db.query(win1252(migration('20261202120000_mercadopago_checkout_cancellation_restitution.sql')))
    const signature = async () => (await db.query(`select pg_get_function_identity_arguments(p.oid) args,
        pg_get_function_result(p.oid) result from pg_proc p where p.proname = 'super_admin_cancel_order'`)).rows
    const signatureBefore = await signature()
    await db.query(win1252(migration(MIGRATION)))
    await db.query(`insert into auth.users (id) values ($1)`, [customer])
    await db.query(`insert into public.profiles (id, rol) values ($1,'super_admin'),($2,'admin'),($3,'cliente'),($4,'cliente')`,
      [superAdmin, admin, client, customer])

    await t.test('compatible con el código publicado: misma firma, mismo retorno y sólo service_role', async () => {
      assert.deepEqual(await signature(), signatureBefore)
      assert.deepEqual(signatureBefore, [{ args: 'p_order_id bigint, p_actor_id uuid, p_reason_code text, p_reason_text text', result: 'ordenes' }])
      const grants = (await db.query(`select
        has_function_privilege('authenticated', 'public.super_admin_cancel_order(bigint,uuid,text,text)', 'execute') a,
        has_function_privilege('anon', 'public.super_admin_cancel_order(bigint,uuid,text,text)', 'execute') b`)).rows[0]
      assert.deepEqual(grants, { a: false, b: false })
      const definition = (await db.query("select pg_get_functiondef('public.super_admin_cancel_order(bigint,uuid,text,text)'::regprocedure) d")).rows[0].d
      assert.match(definition, /v_dispatched := \(v_order\.andreani_handed_over_at is not null and not public\.order_is_local_delivery\(v_order\)\)/,
        'conserva el ajuste de envío BEYONIX (20261104120000)')
    })

    const a = await connect(); const b = await connect()
    let nextId = 1
    /** Pedido con $30.000 de saldo aplicado (de $100.000). `paid` = pago confirmado con obligación fiscal. */
    const order = async ({ credit = true, paid = false, benefit = false, overrides = '' } = {}) => {
      const id = nextId++
      await db.query(`insert into public.ordenes (id, usuario_id, total, original_total, external_amount_due, estado, financial_status,
          payment_method_id, payment_status, mercadopago_preference_expires_at, shipping_provider)
        values ($1, $2, 100000, 100000, 100000, 'pendiente', 'pending_payment', 'mercadopago', 'preference_created',
          '2026-11-30T12:00:00Z', 'andreani')`, [id, customer])
      await db.query('insert into public.orden_items (orden_id, producto_id, cantidad) values ($1, 1, 2)', [id])
      if (credit) {
        await db.query(`insert into public.customer_credit_movements (user_id, movement_type, amount, description, source_type, resulting_balance)
          values ($1, 'credit', 30000, 'Carga', 'admin_adjustment', 30000)`, [customer])
        await db.query('select * from public.apply_customer_credit_to_order($1, $2, 30000)', [customer, id])
      }
      if (benefit) {
        const benefitId = (await db.query(`insert into public.customer_store_benefits (user_id, used_order_id, status, used_at)
          values ($1, $2, 'used', now()) returning id`, [customer, id])).rows[0].id
        await db.query('update public.ordenes set store_benefit_id = $2 where id = $1', [id, benefitId])
      }
      if (paid) {
        await db.query(`update public.ordenes set estado = 'pagado', financial_status = 'payment_confirmed', payment_status = 'approved',
          paid_at = now(), payment_confirmed_amount = 70000, invoice_queued_at = now() where id = $1`, [id])
      }
      if (overrides) await db.query(`update public.ordenes set ${overrides} where id = $1`, [id])
      return id
    }
    const cancel = (pg, id, actor = superAdmin) => pg.query(
      'select (r).* from (select public.super_admin_cancel_order($1, $2, $3, $4) r) s',
      [id, actor, 'error_administrativo', REASON]).then((r) => r.rows[0])
    const state = async (id) => {
      const row = (await db.query(`select estado, financial_status, credit_balance_used::numeric c, external_amount_due::numeric due,
          refund_pending_at is not null refund_pending, super_admin_stock_retained_at is not null retained from public.ordenes where id=$1`, [id])).rows[0]
      const reversals = (await db.query(`select count(*)::int n, coalesce(sum(amount),0)::numeric s from public.customer_credit_movements
          where order_id=$1 and movement_type='reversal'`, [id])).rows[0]
      const audits = (await db.query('select action, actor_id, metadata from public.order_audit_events where order_id=$1 order by id', [id])).rows
      const force = audits.filter((audit) => audit.action === 'order_force_cancelled_by_super_admin')
      return { estado: row.estado, financial: row.financial_status, creditUsed: Number(row.c), due: Number(row.due),
        refundPending: row.refund_pending, retained: row.retained, reversals: reversals.n, restored: Number(reversals.s),
        audits, force, restitution: force[0]?.metadata.financial }
    }
    const balance = async () => Number((await db.query('select public.get_customer_credit_balance($1) b', [customer])).rows[0].b)
    const fail = (kind, id) => db.query('insert into public.test_failures values ($1, $2)', [kind, id])
    const heal = (id) => db.query('delete from public.test_failures where order_id = $1', [id])

    await t.test('permisos: sólo Super Admin vía service_role; Admin y Cliente no cancelan ni tocan el saldo', async () => {
      const id = await order()
      await assert.rejects(cancel(a, id, admin), /SUPER_ADMIN_REQUIRED/)
      await assert.rejects(cancel(a, id, client), /SUPER_ADMIN_REQUIRED/)
      const authenticated = await connect()
      await authenticated.query(`select set_config('request.jwt.claims', '{"role":"authenticated","sub":"${client}"}', false)`)
      await assert.rejects(cancel(authenticated, id), /FORBIDDEN/)
      await authenticated.query('reset role')
      await assert.rejects(a.query('select public.super_admin_cancel_order($1, $2, $3, $4)', [id, superAdmin, 'error_administrativo', 'corto']),
        /CANCELLATION_REASON_REQUIRED/)
      const after = await state(id)
      assert.deepEqual([after.estado, after.creditUsed, after.reversals, after.audits.length], ['pendiente', 30000, 0, 0])
    })

    await t.test('con saldo aplicado y sin obligación fiscal: cancela y restituye en la misma transacción', async () => {
      const id = await order()
      const before = await balance()
      const returned = await cancel(a, id)
      assert.equal(returned.estado, 'cancelado')
      assert.equal(Number(returned.credit_balance_used), 0, 'la fila devuelta ya refleja la restitución')
      const after = await state(id)
      assert.deepEqual([after.estado, after.financial, after.creditUsed, after.due, after.reversals, after.restored],
        ['cancelado', 'cancelled', 0, 100000, 1, 30000])
      assert.equal(await balance(), before + 30000)
      assert.equal(after.force.length, 1)
      assert.equal(after.force[0].actor_id, superAdmin)
      assert.equal(after.restitution.creditRestitution, 'restored')
      assert.equal(Number(after.restitution.creditRestored), 30000)
      assert.ok(after.restitution.creditMovementId)
      assert.equal(Number(after.restitution.creditBalanceUsed), 30000)
      const movement = (await db.query(`select created_by, description from public.customer_credit_movements
        where order_id=$1 and movement_type='reversal'`, [id])).rows[0]
      assert.equal(movement.created_by, superAdmin)
      assert.match(movement.description, /cancelación de pedido/)
    })

    await t.test('sin saldo aplicado: cancela sin movimientos', async () => {
      const id = await order({ credit: false })
      await cancel(a, id)
      const after = await state(id)
      assert.deepEqual([after.estado, after.reversals, after.restitution.creditRestitution], ['cancelado', 0, 'not_required'])
    })

    await t.test('con beneficio de tienda: restituye el saldo y conserva la regla existente del beneficio', async () => {
      const id = await order({ benefit: true })
      await cancel(a, id)
      const after = await state(id)
      assert.deepEqual([after.creditUsed, after.reversals, after.restored], [0, 1, 30000])
      const benefit = (await db.query('select b.status, b.used_order_id from public.customer_store_benefits b join public.ordenes o on o.store_benefit_id=b.id where o.id=$1', [id])).rows[0]
      assert.deepEqual([benefit.status, Number(benefit.used_order_id)], ['used', id], 'igual que admin_cancel_order')
    })

    await t.test('reglas fiscales: con pago confirmado el saldo se difiere a la NC C y el atajo sigue bloqueado', async () => {
      const id = await order({ paid: true })
      const before = await balance()
      await cancel(a, id)
      const after = await state(id)
      assert.deepEqual([after.estado, after.financial, after.refundPending, after.creditUsed, after.reversals],
        ['cancelado', 'refund_pending', true, 30000, 0])
      assert.equal(after.restitution.creditRestitution, 'deferred')
      assert.ok(after.audits.some((audit) => audit.action === 'customer_credit_reversal_deferred'))
      assert.equal(await balance(), before)
      await assert.rejects(db.query(`insert into public.customer_credit_movements (user_id, movement_type, amount, description, source_type, order_id)
        values ($1, 'reversal', 30000, 'atajo', 'reversal', $2)`, [customer, id]), /CREDIT_NOTE_REQUIRED_BEFORE_REFUND/)
      assert.equal(await db.query('select public.order_has_admin_direct_cancellation($1) c', [id]).then((r) => r.rows[0].c), true,
        'el circuito de NC sin reclamo sigue reconociendo la cancelación')
    })

    await t.test('reglas de pickeo y despacho: retención física difiere el saldo; despachado conserva stock', async () => {
      const picked = await order()
      await db.query('insert into public.order_cancellation_holds (order_id) values ($1)', [picked])
      await cancel(a, picked)
      const pickedState = await state(picked)
      assert.deepEqual([pickedState.estado, pickedState.creditUsed, pickedState.reversals, pickedState.restitution.creditRestitution],
        ['cancelado', 30000, 0, 'deferred'])
      assert.ok(pickedState.force[0].metadata.stock.physicalHoldId)

      const shipped = await order({ paid: true, overrides: "estado='enviado', andreani_handed_over_at=now(), andreani_envio_id='ENV-1'" })
      await cancel(a, shipped)
      const shippedState = await state(shipped)
      assert.deepEqual([shippedState.retained, shippedState.creditUsed, shippedState.reversals, shippedState.restitution.creditRestitution],
        [true, 30000, 0, 'deferred'])
      assert.equal(shippedState.force[0].metadata.stock.resolution, 'return_pending')
    })

    await t.test('fallo de restitución: TODO se revierte (el pedido no queda cancelado ni auditado)', async () => {
      const id = await order()
      await fail('credit', id)
      await assert.rejects(cancel(a, id), /SIMULATED_CREDIT_FAILURE/)
      const after = await state(id)
      assert.deepEqual([after.estado, after.financial, after.creditUsed, after.reversals, after.audits.length],
        ['pendiente', 'pending_payment', 30000, 0, 0])
      const flags = (await db.query('select cancelled_at, cancellation_requested_by, auto_cancellation_next_attempt_at from public.ordenes where id=$1', [id])).rows[0]
      assert.deepEqual(flags, { cancelled_at: null, cancellation_requested_by: null, auto_cancellation_next_attempt_at: null })

      // Reintento posterior, con la base recuperada: cancela y restituye una sola vez.
      await heal(id)
      await cancel(b, id)
      const retried = await state(id)
      assert.deepEqual([retried.estado, retried.creditUsed, retried.reversals, retried.restored, retried.force.length],
        ['cancelado', 0, 1, 30000, 1])
    })

    await t.test('restitución no verificada: si el saldo no impacta en el pedido, aborta y no deja el reintegro suelto', async () => {
      const id = await order()
      await fail('keep_credit', id)
      await assert.rejects(cancel(a, id), /CREDIT_RESTITUTION_NOT_VERIFIED/)
      const after = await state(id)
      assert.deepEqual([after.estado, after.creditUsed, after.reversals, after.audits.length], ['pendiente', 30000, 0, 0])
      await heal(id)
      await cancel(a, id)
      assert.deepEqual(await state(id).then((s) => [s.estado, s.creditUsed, s.reversals]), ['cancelado', 0, 1])
    })

    await t.test('respuesta perdida: repetir la cancelación no reintegra de nuevo', async () => {
      const id = await order()
      await cancel(a, id)
      const before = await balance()
      await assert.rejects(cancel(b, id), /ORDER_ALREADY_CANCELLED/)
      const after = await state(id)
      assert.deepEqual([after.reversals, after.restored, after.force.length], [1, 30000, 1])
      assert.equal(await balance(), before)
    })

    await t.test('cancelaciones concurrentes de Super Admin: una cancela, un solo reintegro y una sola auditoría', async () => {
      for (let round = 0; round < 6; round += 1) {
        const id = await order()
        const outcomes = await Promise.allSettled([cancel(a, id), cancel(b, id)])
        assert.equal(outcomes.filter((o) => o.status === 'fulfilled').length, 1, `ronda ${round}`)
        assert.match(String(outcomes.find((o) => o.status === 'rejected').reason), /ORDER_ALREADY_CANCELLED/)
        const after = await state(id)
        assert.deepEqual([after.reversals, after.restored, after.force.length], [1, 30000, 1], `ronda ${round}`)
      }
    })

    await t.test('Super Admin concurrente con el vencimiento de checkout (P1 n.º 3): sin deadlock ni reintegro doble', async () => {
      for (let round = 0; round < 6; round += 1) {
        const id = await order()
        const expire = (pg) => pg.query(`select * from public.cancel_mercadopago_checkout_with_restitution($1, 'checkout_expired', now(),
            'Reintegro de saldo por checkout de Mercado Pago vencido', 'mercadopago_checkout_auto_expired',
            '{}'::jsonb, '2026-12-01T12:00:00Z'::timestamptz, null, null)`, [id]).then((r) => r.rows[0])
        const [superAdminResult, cronResult] = await Promise.allSettled(round % 2 === 0 ? [cancel(a, id), expire(b)] : [cancel(b, id), expire(a)])
        const superAdminWon = superAdminResult.status === 'fulfilled'
        assert.equal(cronResult.status, 'fulfilled', String(cronResult.reason))
        assert.equal(superAdminWon, !cronResult.value.cancelled, `ronda ${round}: exactamente una cancelación`)
        if (!superAdminWon) assert.match(String(superAdminResult.reason), /ORDER_ALREADY_CANCELLED/)
        const after = await state(id)
        assert.deepEqual([after.estado, after.creditUsed, after.reversals, after.restored], ['cancelado', 0, 1, 30000], `ronda ${round}`)
      }
    })

    await t.test('ausencia de reintegros duplicados en toda la corrida', async () => {
      const duplicates = (await db.query(`select order_id, count(*)::int n from public.customer_credit_movements
        where movement_type = 'reversal' group by order_id having count(*) > 1`)).rows
      assert.deepEqual(duplicates, [])
      const stranded = (await db.query(`select id from public.ordenes where estado = 'cancelado' and credit_balance_used > 0
        and not public.order_customer_credit_reversal_on_hold(id)`)).rows
      assert.deepEqual(stranded, [], 'ningún pedido cancelado queda con saldo retenido sin una regla que lo difiera')
    })
  } finally {
    await Promise.allSettled(clients.map((pg) => pg.end()))
    await stopIsolatedPostgres(server, databaseDir)
  }
})
