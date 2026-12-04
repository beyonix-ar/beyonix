import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createIsolatedPostgres, stopIsolatedPostgres } from '../fixtures/isolated-postgres.mjs'

// P1 n.º 3 (Codex): el cron de vencimiento y el reemplazo de checkout de
// Mercado Pago cancelaban el pedido y DESPUÉS devolvían saldo y beneficio en
// llamadas separadas. Un fallo intermedio dejaba el pedido cancelado y al
// cliente sin su saldo. PostgreSQL REAL y aislado, con conexiones simultáneas:
// cancelación + restitución en una transacción, verificación, recuperación de
// pedidos ya cancelados e idempotencia (sin movimientos duplicados).

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const migrationsDir = '../../supabase/migrations/'
const fn = (name) => read(`${migrationsDir}20260911130000_harden_customer_credit_rpc_authorization.sql`)
  .match(new RegExp(`CREATE OR REPLACE FUNCTION public\\.${name}\\([\\s\\S]*?AS \\$function\\$[\\s\\S]*?\\$function\\$;`))[0]
// El cluster aislado de Windows nace en WIN1252: se reemplazan sólo caracteres
// de comentarios/textos que no existen ahí. Supabase es UTF-8; la lógica es la misma.
const win1252 = (sql) => sql.replaceAll('→', '->')
const MIGRATION = `${migrationsDir}20261202120000_mercadopago_checkout_cancellation_restitution.sql`

const user = '20000000-0000-4000-8000-000000000001'
const CUTOFF = '2026-12-01T12:00:00Z'
const SUPERSEDABLE = ['pending_checkout', 'preference_created', 'preference_error', 'rejected', 'cancelled']

test('checkout de Mercado Pago: cancelación y restitución atómicas, recuperables e idempotentes', { timeout: 240000 }, async (t) => {
  const { server, databaseDir } = await createIsolatedPostgres('beyonix-mp-restitution-pg')
  const clients = []
  const connect = async () => {
    const client = server.getPgClient('postgres', '127.0.0.1')
    await client.connect()
    clients.push(client)
    await client.query("set statement_timeout = '15s'")
    await client.query(`select set_config('request.jwt.claims', '{"role":"service_role"}', false)`)
    return client
  }
  try {
    await server.initialise(); await server.start()
    const db = await connect()
    await db.query(read('../customer-credit/fixtures/credit-reversal-order-due.sql'))
    await db.query(`
      alter table public.ordenes
        add column invoice_queued_at timestamptz, add column invoice_cae text,
        add column payment_method_id text, add column payment_status text,
        add column cancelled_at timestamptz, add column mercadopago_init_point text,
        add column mercadopago_preference_claim_token uuid, add column mercadopago_preference_claimed_at timestamptz,
        add column mercadopago_preference_expires_at timestamptz,
        add column andreani_creation_status text, add column andreani_envio_id text,
        add column store_benefit_id uuid;
      create table public.customer_store_benefits (
        id uuid primary key default gen_random_uuid(),
        user_id uuid not null references auth.users(id),
        used_order_id bigint references public.ordenes(id) on delete set null,
        status text not null default 'active' check (status in ('active', 'used', 'cancelled')),
        used_at timestamptz);
      alter table public.ordenes add constraint ordenes_store_benefit_fkey
        foreign key (store_benefit_id) references public.customer_store_benefits(id) on delete set null;
      create table public.order_credit_notes (id uuid primary key default gen_random_uuid(), order_id bigint, status text, created_by uuid,
        customer_credit_amount numeric(12,2) not null default 0);
      create table public.order_audit_events (id bigint generated always as identity primary key, order_id bigint,
        actor_type text, actor_id uuid, action text, previous_status text, new_status text, metadata jsonb,
        created_at timestamptz default now());
      -- Fallas inyectadas: simulan una caída de la base en un paso puntual.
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
      create function public.test_fail_benefit() returns trigger language plpgsql as $$
      begin
        if exists (select 1 from public.test_failures where kind = 'benefit' and order_id = old.used_order_id) then
          raise exception 'SIMULATED_BENEFIT_FAILURE';
        end if;
        return new;
      end $$;
      create trigger test_fail_benefit before update on public.customer_store_benefits
        for each row execute function public.test_fail_benefit();`)
    await db.query(fn('get_customer_credit_balance'))
    await db.query(fn('apply_customer_credit_to_order'))
    await db.query(win1252(read(`${migrationsDir}20261014120000_customer_credit_reversal_after_credit_note.sql`)))
    await db.query('insert into auth.users (id) values ($1)', [user])

    const reverseDefinition = async () => (await db.query(
      "select pg_get_functiondef('public.reverse_customer_credit_for_order(bigint,text,uuid)'::regprocedure) d")).rows[0].d
    const reverseBefore = await reverseDefinition()
    await db.query(win1252(read(MIGRATION)))

    await t.test('la migración sólo agrega funciones: las existentes no cambian (compatible con el código publicado)', async () => {
      assert.equal(await reverseDefinition(), reverseBefore)
      const grants = (await db.query(`select has_function_privilege('authenticated',
        'public.cancel_mercadopago_checkout_with_restitution(bigint,text,timestamptz,text,text,jsonb,timestamptz,text[],timestamptz)', 'execute') c,
        has_function_privilege('anon', 'public.recover_mercadopago_checkout_restitutions(integer)', 'execute') r`)).rows[0]
      assert.deepEqual(grants, { c: false, r: false }, 'sólo service_role')
    })

    const a = await connect(); const b = await connect()

    let nextId = 1
    /** Pedido MP pendiente y vencido con $30.000 de saldo aplicado y un beneficio usado. */
    const pendingOrder = async ({ credit = true, benefit = true, overrides = '' } = {}) => {
      const id = nextId++
      await db.query(`insert into public.ordenes (id, usuario_id, total, original_total, external_amount_due, estado, financial_status,
          payment_method_id, payment_status, mercadopago_preference_expires_at, mercadopago_init_point)
        values ($1, $2, 100000, 100000, 100000, 'pendiente', 'pending_payment', 'mercadopago', 'preference_created',
          '2026-11-30T12:00:00Z', 'https://mp.example/checkout')`, [id, user])
      if (credit) {
        await db.query(`insert into public.customer_credit_movements (user_id, movement_type, amount, description, source_type, resulting_balance)
          values ($1, 'credit', 30000, 'Carga', 'admin_adjustment', 30000)`, [user])
        await db.query('select * from public.apply_customer_credit_to_order($1, $2, 30000)', [user, id])
      }
      if (benefit) {
        const benefitId = (await db.query(`insert into public.customer_store_benefits (user_id, used_order_id, status, used_at)
          values ($1, $2, 'used', now()) returning id`, [user, id])).rows[0].id
        await db.query('update public.ordenes set store_benefit_id = $2 where id = $1', [id, benefitId])
      }
      if (overrides) await db.query(`update public.ordenes set ${overrides} where id = $1`, [id])
      return id
    }
    const expire = (client, id) => client.query(
      `select * from public.cancel_mercadopago_checkout_with_restitution($1, 'checkout_expired', now(),
        'Reintegro de saldo por checkout de Mercado Pago vencido', 'mercadopago_checkout_auto_expired',
        '{"reason":"checkout_abandoned"}'::jsonb, $2::timestamptz, null, null)`, [id, CUTOFF]).then((r) => r.rows[0])
    const supersede = (client, id) => client.query(
      `select * from public.cancel_mercadopago_checkout_with_restitution($1, 'checkout_superseded', now(),
        'Reintegro de saldo: la compra se actualizó con nuevos precios o condiciones', 'mercadopago_checkout_superseded',
        '{"reason":"economic_conditions_changed"}'::jsonb, null, $2::text[], now() - interval '5 minutes')`, [id, SUPERSEDABLE]).then((r) => r.rows[0])
    const recover = (client) => client.query('select * from public.recover_mercadopago_checkout_restitutions(20)').then((r) => r.rows)
    const state = async (id) => {
      const order = (await db.query('select estado, financial_status, payment_status, credit_balance_used::numeric c, external_amount_due::numeric due from public.ordenes where id=$1', [id])).rows[0]
      const reversals = (await db.query("select count(*)::int n, coalesce(sum(amount),0)::numeric s from public.customer_credit_movements where order_id=$1 and movement_type='reversal'", [id])).rows[0]
      const benefit = (await db.query('select b.status from public.customer_store_benefits b join public.ordenes o on o.store_benefit_id = b.id where o.id=$1', [id])).rows[0]?.status ?? null
      const audits = (await db.query('select action, metadata from public.order_audit_events where order_id=$1 order by id', [id])).rows
      return { estado: order.estado, financial: order.financial_status, payment: order.payment_status, creditUsed: Number(order.c),
        due: Number(order.due), reversals: reversals.n, restored: Number(reversals.s), benefit, audits }
    }
    const balance = async () => Number((await db.query('select public.get_customer_credit_balance($1) b', [user])).rows[0].b)
    const fail = (kind, id) => db.query('insert into public.test_failures values ($1, $2)', [kind, id])
    const heal = (id) => db.query('delete from public.test_failures where order_id = $1', [id])

    await t.test('cancelación y restitución exitosas en una transacción (vencimiento y reemplazo)', async () => {
      for (const run of [expire, supersede]) {
        const id = await pendingOrder()
        const before = await balance()
        const result = await run(a, id)
        assert.equal(result.cancelled, true)
        assert.equal(Number(result.credit_restored), 30000)
        assert.equal(result.benefit_restored, true)
        const after = await state(id)
        assert.equal(after.estado, 'cancelado')
        assert.equal(after.financial, 'cancelled')
        assert.equal(after.payment, run === expire ? 'checkout_expired' : 'checkout_superseded')
        assert.equal(after.creditUsed, 0)
        assert.equal(after.due, 100000, 'el pendiente vuelve al total (regla existente)')
        assert.deepEqual([after.reversals, after.restored, after.benefit], [1, 30000, 'active'])
        assert.equal(after.audits.length, 1)
        assert.equal(after.audits[0].action, run === expire ? 'mercadopago_checkout_auto_expired' : 'mercadopago_checkout_superseded')
        assert.equal(after.audits[0].metadata.restitution.creditRestored, 30000)
        assert.equal(after.audits[0].metadata.restitution.benefitRestored, true)
        assert.equal(await balance(), before + 30000)
        const checkout = (await db.query('select cancelled_at, mercadopago_init_point, mercadopago_preference_claim_token from public.ordenes where id=$1', [id])).rows[0]
        assert.ok(checkout.cancelled_at)
        assert.equal(checkout.mercadopago_init_point, null, 'el link viejo deja de ofrecerse')
        assert.equal(checkout.mercadopago_preference_claim_token, null)
      }
    })

    await t.test('sin saldo ni beneficio: cancela igual, sin movimientos', async () => {
      const id = await pendingOrder({ credit: false, benefit: false })
      const result = await expire(a, id)
      assert.deepEqual([result.cancelled, Number(result.credit_restored), result.benefit_restored], [true, 0, false])
      assert.equal((await state(id)).reversals, 0)
    })

    await t.test('falla la restitución de saldo después de cancelar: TODO se revierte y el pedido sigue pendiente', async () => {
      const id = await pendingOrder()
      await fail('credit', id)
      await assert.rejects(expire(a, id), /SIMULATED_CREDIT_FAILURE/)
      const after = await state(id)
      assert.deepEqual([after.estado, after.financial, after.creditUsed, after.reversals, after.benefit, after.audits.length],
        ['pendiente', 'pending_payment', 30000, 0, 'used', 0])
    })

    await t.test('falla la restitución del beneficio: tampoco queda cancelado ni con saldo devuelto a medias', async () => {
      const id = await pendingOrder()
      await fail('benefit', id)
      await assert.rejects(supersede(b, id), /SIMULATED_BENEFIT_FAILURE/)
      const after = await state(id)
      assert.deepEqual([after.estado, after.creditUsed, after.reversals, after.benefit, after.audits.length],
        ['pendiente', 30000, 0, 'used', 0])
    })

    await t.test('reintento posterior: cuando la base se recupera, la próxima corrida cancela y restituye una sola vez', async () => {
      const id = await pendingOrder()
      await fail('credit', id)
      await assert.rejects(expire(a, id))
      await heal(id)
      assert.equal((await expire(a, id)).cancelled, true)
      const after = await state(id)
      assert.deepEqual([after.estado, after.reversals, after.restored, after.benefit, after.audits.length], ['cancelado', 1, 30000, 'active', 1])
    })

    await t.test('pérdida de respuesta después de restituir: el reintento no duplica nada', async () => {
      const id = await pendingOrder()
      await expire(a, id) // confirmó, pero el llamador "no recibió" la respuesta
      const again = await expire(b, id)
      assert.deepEqual([again.cancelled, Number(again.credit_restored), again.benefit_restored], [false, 0, false])
      assert.deepEqual(await recover(a), [])
      const after = await state(id)
      assert.deepEqual([after.reversals, after.restored, after.audits.length], [1, 30000, 1])
    })

    await t.test('condiciones del cron y del reemplazo: un pedido no elegible no se toca', async () => {
      const notExpired = await pendingOrder({ overrides: "mercadopago_preference_expires_at = '2026-12-01T13:00:00Z'" })
      const andreani = await pendingOrder({ overrides: "andreani_creation_status = 'claimed'" })
      const shipment = await pendingOrder({ overrides: "andreani_envio_id = 'ENV-1'" })
      const paid = await pendingOrder({ overrides: "financial_status = 'payment_confirmed'" })
      const claimed = await pendingOrder({ overrides: 'mercadopago_preference_claimed_at = now()' })
      const approvedStatus = await pendingOrder({ overrides: "payment_status = 'approved'" })
      for (const id of [notExpired, andreani, shipment, paid]) assert.equal((await expire(a, id)).cancelled, false, `pedido ${id}`)
      for (const id of [andreani, shipment, paid, claimed, approvedStatus]) assert.equal((await supersede(a, id)).cancelled, false, `pedido ${id}`)
      for (const id of [notExpired, andreani, shipment, paid, claimed, approvedStatus]) {
        const after = await state(id)
        assert.deepEqual([after.creditUsed, after.reversals, after.benefit, after.audits.length], [30000, 0, 'used', 0])
      }
      await assert.rejects(db.query(`select * from public.cancel_mercadopago_checkout_with_restitution(1, 'cancelled', now(), 'x', 'mercadopago_checkout_auto_expired')`), /INVALID_CANCELLATION_KIND/)
    })

    await t.test('dos ejecuciones concurrentes (cron + reemplazo / cron + cron): una cancela, un solo reintegro', async () => {
      for (let round = 0; round < 6; round += 1) {
        const id = await pendingOrder()
        const [first, second] = round % 2 === 0 ? [expire, supersede] : [expire, expire]
        const outcomes = await Promise.all([first(a, id), second(b, id)])
        assert.equal(outcomes.filter((row) => row.cancelled).length, 1, `ronda ${round}`)
        const after = await state(id)
        assert.deepEqual([after.reversals, after.restored, after.benefit, after.audits.length], [1, 30000, 'active', 1], `ronda ${round}`)
      }
    })

    await t.test('reinicio entre operaciones (pedido ya cancelado por la versión anterior): recuperación automática', async () => {
      // La versión publicada cancelaba con un UPDATE y el proceso se cortaba antes de restituir.
      const expiredId = await pendingOrder()
      const supersededId = await pendingOrder({ benefit: false })
      const benefitOnly = await pendingOrder({ credit: false })
      await db.query("update public.ordenes set estado='cancelado', financial_status='cancelled', payment_status='checkout_expired' where id in ($1, $2)", [expiredId, benefitOnly])
      await db.query("update public.ordenes set estado='cancelado', financial_status='cancelled', payment_status='checkout_superseded' where id = $1", [supersededId])
      // Otros pedidos cancelados que NO son de estos caminos no se tocan.
      const adminCancelled = await pendingOrder()
      await db.query("update public.ordenes set estado='cancelado', financial_status='cancelled', payment_status='cancelled_by_admin' where id = $1", [adminCancelled])

      const rows = await recover(a)
      assert.deepEqual(rows.map((row) => [Number(row.order_id), row.recovered, Number(row.credit_restored), row.benefit_restored, row.error_code]), [
        [expiredId, true, 30000, true, null],
        [supersededId, true, 30000, false, null],
        [benefitOnly, true, 0, true, null],
      ])
      for (const id of [expiredId, supersededId, benefitOnly]) {
        const after = await state(id)
        assert.equal(after.creditUsed, 0)
        assert.equal(after.audits.at(-1).action, 'mercadopago_checkout_restitution_recovered')
      }
      const superseded = await db.query("select description from public.customer_credit_movements where order_id=$1 and movement_type='reversal'", [supersededId])
      assert.match(superseded.rows[0].description, /nuevos precios/)
      const untouched = await state(adminCancelled)
      assert.deepEqual([untouched.creditUsed, untouched.reversals, untouched.benefit], [30000, 0, 'used'])
      assert.deepEqual(await recover(a), [], 'una segunda corrida no encuentra nada')
      for (const id of [expiredId, supersededId]) assert.equal((await state(id)).reversals, 1)
      await db.query("update public.ordenes set payment_status = 'cancelled_by_admin_done' where id = $1", [adminCancelled])
    })

    await t.test('recuperación con fallo: el pedido fallido queda pendiente y visible, los demás se recuperan', async () => {
      const broken = await pendingOrder()
      const healthy = await pendingOrder()
      await db.query("update public.ordenes set estado='cancelado', financial_status='cancelled', payment_status='checkout_expired' where id in ($1, $2)", [broken, healthy])
      await fail('benefit', broken)
      const rows = await recover(a)
      const byId = Object.fromEntries(rows.map((row) => [Number(row.order_id), row]))
      assert.equal(byId[broken].recovered, false)
      assert.equal(byId[broken].error_code, 'P0001')
      assert.equal(byId[healthy].recovered, true)
      const brokenState = await state(broken)
      assert.deepEqual([brokenState.creditUsed, brokenState.reversals, brokenState.benefit, brokenState.audits.length], [30000, 0, 'used', 0],
        'sin restitución a medias')
      await heal(broken)
      const retry = await recover(a)
      assert.deepEqual(retry.map((row) => [Number(row.order_id), row.recovered]), [[broken, true]])
      assert.equal((await state(broken)).reversals, 1)
    })

    await t.test('dos recuperaciones concurrentes: un solo reintegro, un solo beneficio y una sola auditoría', async () => {
      for (let round = 0; round < 4; round += 1) {
        const id = await pendingOrder()
        await db.query("update public.ordenes set estado='cancelado', financial_status='cancelled', payment_status='checkout_superseded' where id = $1", [id])
        const [first, second] = await Promise.all([recover(a), recover(b)])
        const recovered = [...first, ...second].filter((row) => Number(row.order_id) === id && row.recovered)
        assert.equal(recovered.length, 1, `ronda ${round}`)
        const after = await state(id)
        assert.deepEqual([after.reversals, after.restored, after.benefit, after.audits.length], [1, 30000, 'active', 1], `ronda ${round}`)
      }
    })

    await t.test('ausencia de movimientos duplicados en toda la corrida', async () => {
      const duplicates = (await db.query(`select order_id, count(*)::int n from public.customer_credit_movements
        where movement_type = 'reversal' group by order_id having count(*) > 1`)).rows
      assert.deepEqual(duplicates, [])
      const pending = (await db.query(`select o.id from public.ordenes o where public.mercadopago_checkout_restitution_pending(o)`)).rows
      assert.deepEqual(pending, [], 'ninguna obligación pendiente al final')
    })
  } finally {
    await Promise.allSettled(clients.map((client) => client.end()))
    await stopIsolatedPostgres(server, databaseDir)
  }
})
