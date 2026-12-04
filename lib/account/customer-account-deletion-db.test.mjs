import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { mock } from 'node:test'
import { createIsolatedPostgres, stopIsolatedPostgres } from '../fixtures/isolated-postgres.mjs'
import { resolveCreditTopupIncident, reviewCreditTopupIncident } from '../admin/financial-incidents-server.ts'
import { getMercadoPagoPaymentSearchHorizonStart } from '../mercadopago/customer-credit-topups.ts'
import { ACCOUNT_CREDIT_BALANCE_MESSAGE, ACCOUNT_FINANCIAL_HOLD_MESSAGE, deleteCustomerAccount } from './customer-account-deletion.ts'

// Baja de cuenta con obligaciones financieras (20261203150000) en PostgreSQL
// REAL y aislado: ningún camino de borrado elimina una incidencia abierta, la
// baja rechazada no cambia nada, la permitida es atómica y conserva pedidos e
// historial. FK de cuenta iguales a producción (profiles, pedidos, saldo).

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
const fn = (name) => migration('20260911130000_harden_customer_credit_rpc_authorization.sql')
  .match(new RegExp(`CREATE OR REPLACE FUNCTION public\\.${name}\\([\\s\\S]*?AS \\$function\\$[\\s\\S]*?\\$function\\$;`))[0]
const win1252 = (sql) => sql.replaceAll('→', '->').replaceAll('—', '-')
const MIGRATION = '20261203150000_account_deletion_financial_obligation_guard.sql'

const admin = '40000000-0000-4000-8000-000000000001'
const NOTE = 'Revisé el pago en Mercado Pago y coincide con la incidencia.'

/** Cliente service_role mínimo (rpc) sobre una conexión real: mismo contrato que PostgREST. */
function pgAdmin(pg) {
  const normalize = (value) => value instanceof Date ? value.toISOString() : value
  return {
    async rpc(name, args = {}) {
      const keys = Object.keys(args)
      const values = keys.map((key) => args[key] !== null && typeof args[key] === 'object' ? JSON.stringify(args[key]) : args[key])
      try {
        const result = await pg.query(`select * from public.${name}(${keys.map((key, index) => `${key} => $${index + 1}`).join(', ')})`, values)
        return { data: result.rows.length ? normalize(result.rows[0][name] ?? result.rows[0]) : null, error: null }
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
          const result = await pg.query(`select ${columns} from public.${table} where ${filters.map(([column], index) => `${column} = $${index + 1}`).join(' and ')}`,
            filters.map(([, value]) => value))
          return { data: result.rows[0] ?? null, error: null }
        },
      }
      return builder
    },
  }
}

test('baja de cuenta: obligaciones financieras, atomicidad, concurrencia, borrado directo y permisos', { timeout: 240000 }, async (t) => {
  const { server, databaseDir } = await createIsolatedPostgres('beyonix-account-deletion-pg')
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
      create function public.current_user_role() returns text language sql stable as $$
        select nullif(current_setting('test.user_role', true), '')
      $$;
      -- FK de cuenta como en producción.
      create table public.profiles (id uuid primary key references auth.users(id) on delete cascade,
        rol text not null, email text, nombre text, dni text, username text);
      alter table public.ordenes drop constraint ordenes_usuario_id_fkey;
      alter table public.ordenes add constraint ordenes_usuario_id_fkey
        foreign key (usuario_id) references public.profiles(id) on delete set null;
      alter table public.customer_credit_movements drop constraint customer_credit_movements_user_id_fkey;
      alter table public.customer_credit_movements add constraint customer_credit_movements_user_id_fkey
        foreign key (user_id) references auth.users(id) on delete cascade;`)
    await db.query(fn('get_customer_credit_balance'))
    await db.query(fn('create_customer_credit_movement'))
    await db.query(win1252(block('20260906140000_backfill_customer_credit_topups_mercadopago.sql',
      'create table if not exists public.customer_credit_topups (', 'on public.customer_credit_topups to postgres, service_role;')))
    await db.query(win1252(block('20260911160000_reverse_customer_credit_topup_on_mp_reversal.sql',
      'alter table public.customer_credit_topups\n  drop constraint', 'add column if not exists reversal_shortfall_amount numeric(12, 2);')))
    await db.query(win1252(migration('20261202140000_customer_credit_topup_mercadopago_reconciliation.sql')))
    await db.query(win1252(migration('20261202160000_customer_credit_topup_reconciliation_verified_alerts.sql')))
    await db.query(win1252(block('20261202150000_mercadopago_admin_cancellation_verification.sql',
      'create table if not exists public.mercadopago_cancelled_order_reconciliation (',
      'grant all on public.mercadopago_cancelled_order_reconciliation to service_role;')))
    await db.query(win1252(migration('20261203140000_financial_incident_admin_resolution.sql')))
    await db.query(win1252(migration(MIGRATION)))
    await db.query("insert into auth.users (id) values ($1); insert into public.profiles (id, rol, email) values ($1, 'admin', 'admin@beyonix.test')"
      .replaceAll('$1', `'${admin}'`))

    const a = await connect(); const b = await connect()
    let sequence = 0
    /** Cliente con un pedido y, opcionalmente, una carga de saldo de Mercado Pago (vieja y conciliada por defecto). */
    const customer = async ({ topup = true, ageDays = 60, reconciled = true, status = 'acreditado', method = 'mercadopago' } = {}) => {
      const user = `50000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}`
      await db.query('insert into auth.users (id) values ($1)', [user])
      await db.query("insert into public.profiles (id, rol, email, nombre) values ($1, 'cliente', $2, 'Cliente Ñandú')", [user, `c${sequence}@beyonix.test`])
      await db.query('insert into public.ordenes (id, usuario_id, total) values ($1, $2, 1000)', [7000 + sequence, user])
      if (!topup) return { user, order: 7000 + sequence }
      const row = (await db.query(`insert into public.customer_credit_topups (user_id, amount, gross_amount, surcharge_percent,
          surcharge_amount, status, payment_method, created_at, mercadopago_payment_id, mercadopago_reconciled_at)
        values ($1, 10000, 10500, 5, 500, $2, $3, now() - $4::interval, $5, $6) returning id`,
        [user, status, method, `${ageDays} days`, `900${sequence}`, reconciled ? new Date() : null])).rows[0]
      await db.query("update public.customer_credit_topups set external_reference = 'credit-topup:' || id where id = $1", [row.id])
      return { user, order: 7000 + sequence, topup: row.id }
    }
    const incident = async (target, reason = 'approved_payment_not_credited', client = db) => {
      const paymentId = `${1000 + sequence}`
      const recorded = (await client.query('select public.record_customer_credit_topup_payment_incident($1, $2, $3, $4, $5::jsonb) r',
        [target.topup, reason, reason === 'verification_pending' ? null : paymentId, reason === 'verification_pending' ? null : 'approved',
          JSON.stringify({ amount: 10500, currency: 'ARS' })])).rows[0].r
      return recorded
    }
    const incidentId = async (target) => Number((await db.query('select id from public.customer_credit_topup_payment_incidents where topup_id = $1', [target.topup])).rows[0].id)
    /** Estado completo de la cuenta: nada debe cambiar en una baja rechazada. */
    const snapshot = async (target) => (await db.query(`select
        (select count(*)::int from auth.users where id = $1) users,
        (select count(*)::int from public.profiles where id = $1) profiles,
        (select count(*)::int from public.ordenes where id = $2 and usuario_id = $1) linked_orders,
        (select count(*)::int from public.ordenes where id = $2) orders,
        (select count(*)::int from public.customer_credit_topups where user_id = $1) topups,
        (select count(*)::int from public.customer_credit_topup_payment_incidents where user_id = $1) incidents,
        (select count(*)::int from public.customer_credit_movements where user_id = $1) movements`, [target.user, target.order])).rows[0]
    const kept = { users: 1, profiles: 1, linked_orders: 1, orders: 1 }
    const rpcError = async (promise) => { try { await promise; return null } catch (cause) { return cause.message } }

    /** Movimiento de saldo del cliente (crédito o consumo). */
    const movement = async (user, type, amount, client = db, expiresAt = null) => (await client.query(`insert into public.customer_credit_movements
        (user_id, movement_type, amount, description, source_type, created_by, expires_at)
      values ($1, $2, $3, 'Movimiento de prueba', 'admin_adjustment', $4, $5) returning id`, [user, type, amount, admin, expiresAt])).rows[0].id

    await t.test('horizonte de la base = getMercadoPagoPaymentSearchHorizonStart (el mismo que usa la conciliación)', async () => {
      const now = new Date()
      const sqlStart = (await db.query(`select ((($1::timestamptz at time zone 'UTC') - interval '12 months' + interval '7 days')
        at time zone 'UTC') s`, [now])).rows[0].s
      assert.equal(sqlStart.getTime(), getMercadoPagoPaymentSearchHorizonStart(now).getTime())
    })

    await t.test('incidencia abierta: baja rechazada con mensaje claro y la cuenta queda intacta', async () => {
      const target = await customer()
      assert.equal(await incident(target), 'recorded')
      const before = await snapshot(target)
      const result = await deleteCustomerAccount(pgAdmin(a), target.user)
      assert.deepEqual(result, { ok: false, status: 409, error: ACCOUNT_FINANCIAL_HOLD_MESSAGE })
      assert.doesNotMatch(result.error, /incidencia|payment|topup|\d{3,}/i, 'sin datos financieros internos')
      assert.deepEqual(await snapshot(target), before)
      assert.deepEqual({ ...before, topups: 1, incidents: 1 }, { ...kept, topups: 1, incidents: 1, movements: 0 })
    })

    await t.test('incidencia revisada pero no resuelta: sigue bloqueando la baja', async () => {
      const target = await customer()
      await incident(target)
      const id = await incidentId(target)
      assert.equal((await reviewCreditTopupIncident(pgAdmin(a), id, admin, NOTE)).ok, true)
      const before = await snapshot(target)
      assert.equal((await deleteCustomerAccount(pgAdmin(a), target.user)).status, 409)
      assert.deepEqual(await snapshot(target), before)
      // Una verificación pendiente revisada tampoco se pierde: sigue sin resolver.
      const verification = await customer()
      await incident(verification, 'verification_pending')
      await reviewCreditTopupIncident(pgAdmin(a), await incidentId(verification), admin, NOTE)
      assert.equal((await deleteCustomerAccount(pgAdmin(a), verification.user)).status, 409)
      assert.equal((await snapshot(verification)).incidents, 1)
    })

    await t.test('incidencia resuelta con evidencia: baja permitida, pedidos e historial inmutable conservados', async () => {
      const target = await customer()
      await incident(target)
      const id = await incidentId(target)
      await reviewCreditTopupIncident(pgAdmin(a), id, admin, NOTE)
      const manualCredit = (await db.query(`insert into public.customer_credit_movements
          (user_id, movement_type, amount, description, source_type, created_by)
        values ($1, 'credit', 10500, 'Acreditación manual del pago', 'admin_adjustment', $2) returning id`, [target.user, admin])).rows[0].id
      const resolved = await resolveCreditTopupIncident(pgAdmin(a), { incidentId: id, actorId: admin, note: NOTE, method: 'credited_manually', movementId: manualCredit })
      assert.equal(resolved.ok, true)
      const events = async () => (await db.query(`select action from public.financial_incident_events
        where incident_kind = 'credit_topup_payment' and incident_ref = $1 order by id`, [String(id)])).rows.map((row) => row.action)
      assert.deepEqual(await events(), ['reviewed', 'resolved'])

      // El crédito manual dejó saldo a favor: la baja espera a que se use.
      assert.deepEqual(await deleteCustomerAccount(pgAdmin(a), target.user), { ok: false, status: 409, error: ACCOUNT_CREDIT_BALANCE_MESSAGE })
      await movement(target.user, 'debit', 10500)
      assert.deepEqual(await deleteCustomerAccount(pgAdmin(a), target.user), { ok: true })
      const after = await snapshot(target)
      assert.deepEqual([after.users, after.profiles, after.linked_orders], [0, 0, 0], 'cuenta y perfil eliminados')
      assert.equal(after.orders, 1, 'el pedido se conserva sin cliente')
      assert.deepEqual(await events(), ['reviewed', 'resolved'], 'el historial financiero inmutable se conserva')
    })

    await t.test('sin obligaciones (con o sin cargas viejas conciliadas): baja normal', async () => {
      for (const target of [await customer({ topup: false }), await customer()]) {
        assert.deepEqual(await deleteCustomerAccount(pgAdmin(a), target.user), { ok: true })
        const after = await snapshot(target)
        assert.deepEqual([after.users, after.profiles, after.linked_orders, after.orders], [0, 0, 0, 1])
      }
    })

    await t.test('conciliación pendiente: bloquea a los 2, 35, 40 y 300 días; conciliada o fuera del horizonte, no', async () => {
      for (const options of [
        { status: 'en_revision', method: 'transfer', reconciled: false },
        { status: 'pendiente_pago', ageDays: 2, reconciled: false },
        { status: 'cancelado', ageDays: 35, reconciled: false },
        { status: 'cancelado', ageDays: 40, reconciled: false },
        { status: 'acreditado', ageDays: 300, reconciled: false },
        { status: 'rechazado', ageDays: 300, reconciled: false },
      ]) {
        const target = await customer(options)
        assert.deepEqual(await deleteCustomerAccount(pgAdmin(a), target.user),
          { ok: false, status: 409, error: ACCOUNT_FINANCIAL_HOLD_MESSAGE }, JSON.stringify(options))
        assert.deepEqual(await snapshot(target), { ...kept, topups: 1, incidents: 0, movements: 0 })
      }
      // Conciliación cerrada (financieramente conciliada) a los 40 y 300 días: baja normal.
      for (const ageDays of [40, 300]) {
        assert.deepEqual(await deleteCustomerAccount(pgAdmin(a), (await customer({ status: 'cancelado', ageDays })).user), { ok: true })
      }
      // Fuera del horizonte de búsqueda nada puede detectar un pago: una conciliación trabada no bloquea para siempre.
      assert.deepEqual(await deleteCustomerAccount(pgAdmin(a), (await customer({ status: 'cancelado', ageDays: 400, reconciled: false })).user), { ok: true })
    })

    await t.test('aprobación tardía después de pedir la baja: la carga sigue existiendo y la detección no se pierde', async () => {
      // Día 300, conciliación residual pendiente: el cliente pide la baja y se rechaza.
      const target = await customer({ status: 'cancelado', ageDays: 300, reconciled: false })
      assert.equal((await deleteCustomerAccount(pgAdmin(a), target.user)).status, 409)
      // La conciliación residual encuentra la aprobación tardía: acredita (saldo) o registra la incidencia.
      await movement(target.user, 'credit', 10000)
      await db.query("update public.customer_credit_topups set status = 'acreditado' where id = $1", [target.topup])
      assert.equal(await incident(target, 'additional_approved_payment'), 'recorded')
      await db.query('select public.finish_customer_credit_topup_reconciliation($1, $2, true, 3600, true)', [target.topup, 'reconciled:acreditado'])
      // Conciliada, pero con la incidencia abierta y el saldo acreditado: sigue sin poder borrarse nada.
      assert.equal((await deleteCustomerAccount(pgAdmin(a), target.user)).error, ACCOUNT_FINANCIAL_HOLD_MESSAGE)
      assert.match(String(await rpcError(db.query('delete from auth.users where id = $1', [target.user]))), /ACCOUNT_HAS_PENDING_FINANCIAL_OBLIGATIONS/)
      assert.deepEqual(await snapshot(target), { ...kept, topups: 1, incidents: 1, movements: 1 })
    })

    await t.test('saldo disponible positivo: la baja se rechaza (el saldo no se pierde); vencido o consumido, no', async () => {
      const target = await customer({ topup: false })
      await movement(target.user, 'credit', 2500)
      assert.deepEqual(await deleteCustomerAccount(pgAdmin(a), target.user), { ok: false, status: 409, error: ACCOUNT_CREDIT_BALANCE_MESSAGE })
      assert.match(String(await rpcError(db.query('delete from auth.users where id = $1', [target.user]))), /ACCOUNT_HAS_PENDING_FINANCIAL_OBLIGATIONS/)
      assert.deepEqual(await snapshot(target), { ...kept, topups: 0, incidents: 0, movements: 1 })
      await movement(target.user, 'debit', 2500)
      assert.deepEqual(await deleteCustomerAccount(pgAdmin(a), target.user), { ok: true })

      const expired = await customer({ topup: false })
      await movement(expired.user, 'credit', 2500, db, new Date(Date.now() - 24 * 60 * 60 * 1000))
      assert.deepEqual(await deleteCustomerAccount(pgAdmin(a), expired.user), { ok: true }, 'saldo vencido: no hay dinero disponible')

      // Concurrencia: un crédito en curso hace esperar a la baja, que decide con el saldo confirmado.
      const raced = await customer({ topup: false })
      await b.query('begin')
      await movement(raced.user, 'credit', 1000, b)
      const deletion = deleteCustomerAccount(pgAdmin(a), raced.user)
      await new Promise((resolve) => setTimeout(resolve, 300))
      await b.query('commit')
      assert.deepEqual(await deletion, { ok: false, status: 409, error: ACCOUNT_CREDIT_BALANCE_MESSAGE })
      // Baja primero: un crédito posterior espera y falla (no queda saldo huérfano).
      const first = await customer({ topup: false })
      await a.query('begin')
      assert.equal((await pgAdmin(a).rpc('delete_customer_account', { p_user_id: first.user })).data, 'deleted')
      const late = rpcError(movement(first.user, 'credit', 1000, b))
      await new Promise((resolve) => setTimeout(resolve, 300))
      await a.query('commit')
      assert.match(String(await late), /foreign key/)
    })

    await t.test('concurrencia: una incidencia registrada durante la baja la bloquea (nunca se borra)', async () => {
      // El registro toma la carga FOR SHARE y queda sin confirmar; la baja espera y decide después.
      const target = await customer()
      await b.query('begin')
      assert.equal(await incident(target, 'additional_approved_payment', b), 'recorded')
      const deletion = deleteCustomerAccount(pgAdmin(a), target.user)
      await new Promise((resolve) => setTimeout(resolve, 300))
      const waiting = (await db.query(`select count(*)::int n from pg_stat_activity
        where wait_event_type = 'Lock' and query like '%delete_customer_account%'`)).rows[0].n
      assert.equal(waiting, 1, 'la baja espera al registro de la incidencia')
      await b.query('commit')
      assert.equal((await deletion).status, 409)
      assert.deepEqual(await snapshot(target), { ...kept, topups: 1, incidents: 1, movements: 0 })

      // Borrado directo (Admin API / SQL) en carrera: el trigger de auth.users también espera y rechaza.
      const direct = await customer()
      await b.query('begin')
      await incident(direct, 'additional_approved_payment', b)
      const raw = rpcError(a.query('delete from auth.users where id = $1', [direct.user]))
      await new Promise((resolve) => setTimeout(resolve, 300))
      await b.query('commit')
      assert.match(String(await raw), /ACCOUNT_HAS_PENDING_FINANCIAL_OBLIGATIONS/)
      assert.deepEqual(await snapshot(direct), { ...kept, topups: 1, incidents: 1, movements: 0 })

      // Baja primero: el registro posterior espera y, borrada la carga (ya conciliada), no inserta nada huérfano.
      const first = await customer()
      await a.query('begin')
      assert.equal((await pgAdmin(a).rpc('delete_customer_account', { p_user_id: first.user })).data, 'deleted')
      const late = incident(first, 'additional_approved_payment', b)
      await new Promise((resolve) => setTimeout(resolve, 300))
      await a.query('commit')
      assert.equal(await late, 'topup_not_found')
    })

    await t.test('borrado directo en la base: usuario, carga o incidencia abierta no se eliminan por ningún camino', async () => {
      const target = await customer()
      await incident(target)
      const id = await incidentId(target)
      const before = await snapshot(target)
      for (const sql of [
        ['delete from auth.users where id = $1', [target.user], /ACCOUNT_HAS_PENDING_FINANCIAL_OBLIGATIONS/],
        ['delete from public.customer_credit_topups where id = $1', [target.topup], /FINANCIAL_INCIDENT_OPEN_UNDELETABLE/],
        ['delete from public.customer_credit_topup_payment_incidents where id = $1', [id], /FINANCIAL_INCIDENT_OPEN_UNDELETABLE/],
        ['truncate public.customer_credit_topup_payment_incidents cascade', [], /FINANCIAL_INCIDENT_OPEN_UNDELETABLE/],
        ['truncate public.customer_credit_topups cascade', [], /FINANCIAL_INCIDENT_OPEN_UNDELETABLE/],
      ]) {
        assert.match(String(await rpcError(db.query(sql[0], sql[1]))), sql[2], sql[0])
      }
      // También como service_role (rol de la API).
      await a.query('set role service_role')
      assert.match(String(await rpcError(a.query('delete from public.customer_credit_topup_payment_incidents where id = $1', [id]))),
        /FINANCIAL_INCIDENT_OPEN_UNDELETABLE/)
      await a.query('reset role')
      assert.deepEqual(await snapshot(target), before)
      // El perfil solo no se borra desde la ruta: ya no existe un paso que lo elimine aparte.
      assert.doesNotMatch(read('../../app/api/account/delete/route.ts'), /from\("profiles"\)|deleteUser\(/)
    })

    await t.test('fallo al eliminar el usuario: la transacción vuelve atrás (perfil y pedidos vinculados)', async () => {
      const target = await customer({ topup: false })
      await db.query(`create function pg_temp_fail() returns trigger language plpgsql as $$
        begin raise exception 'AUTH_DELETE_FAILED'; end $$`)
      await db.query('create trigger zz_test_fail before delete on auth.users for each row execute function pg_temp_fail()')
      try {
        const result = await deleteCustomerAccount(pgAdmin(a), target.user)
        assert.deepEqual([result.ok, result.status], [false, 500])
        assert.doesNotMatch(result.error, /AUTH_DELETE_FAILED/, 'sin detalles técnicos al cliente')
        assert.deepEqual(await snapshot(target), { ...kept, topups: 0, incidents: 0, movements: 0 })
      } finally {
        await db.query('drop trigger zz_test_fail on auth.users; drop function pg_temp_fail()')
      }
      // Rechazo del trigger financiero en carrera (error de la base): mismo mensaje claro.
      const raced = await deleteCustomerAccount({ rpc: async () => ({ data: null, error: { message: 'ACCOUNT_HAS_PENDING_FINANCIAL_OBLIGATIONS', code: 'P0001' } }) }, target.user)
      assert.deepEqual(raced, { ok: false, status: 409, error: ACCOUNT_FINANCIAL_HOLD_MESSAGE })
    })

    await t.test('permisos: sólo service_role ejecuta la baja; cuentas internas se rechazan', async () => {
      const viewer = await connect()
      for (const role of ['anon', 'authenticated']) {
        const privileges = (await db.query(`select
          has_function_privilege($1, 'public.delete_customer_account(uuid)', 'execute') del,
          has_function_privilege($1, 'public.customer_account_financial_hold(uuid)', 'execute') hold,
          has_function_privilege($1, 'public.guard_auth_user_delete_financial_hold()', 'execute') guard`, [role])).rows[0]
        assert.deepEqual(privileges, { del: false, hold: false, guard: false }, role)
      }
      const target = await customer({ topup: false })
      await viewer.query('set role authenticated')
      await viewer.query(`select set_config('request.jwt.claims', $1, false)`, [JSON.stringify({ role: 'authenticated', sub: target.user })])
      assert.match(String(await rpcError(viewer.query('select public.delete_customer_account($1)', [target.user]))), /permission denied/)
      await viewer.query('reset role')
      // Privilegio otorgado por error a un rol no service_role: la función igual lo rechaza.
      assert.match(String(await rpcError(viewer.query('select public.delete_customer_account($1)', [target.user]))), /FORBIDDEN/)
      assert.deepEqual(await snapshot(target), { ...kept, topups: 0, incidents: 0, movements: 0 })

      assert.equal((await deleteCustomerAccount(pgAdmin(a), admin)).status, 403)
      assert.equal((await db.query('select count(*)::int n from auth.users where id = $1', [admin])).rows[0].n, 1)
      assert.equal((await deleteCustomerAccount(pgAdmin(a), '50000000-0000-4000-8000-999999999999')).status, 404)

      // Migración re-ejecutable.
      await db.query(win1252(migration(MIGRATION)))
    })
  } finally {
    warn.mock.restore(); error.mock.restore()
    await Promise.allSettled(clients.map((pg) => pg.end()))
    await stopIsolatedPostgres(server, databaseDir)
  }
})
