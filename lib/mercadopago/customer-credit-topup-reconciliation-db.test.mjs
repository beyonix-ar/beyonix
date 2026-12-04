import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { mock } from 'node:test'
import { createIsolatedPostgres, stopIsolatedPostgres } from '../fixtures/isolated-postgres.mjs'
import {
  creditApprovedCustomerCreditTopupPayment,
  findMercadoPagoPaymentsForTopup,
  processCustomerCreditTopupPayment,
} from './customer-credit-topups.ts'
import { runCustomerCreditTopupReconciliation } from './customer-credit-topup-reconciliation.ts'

// P1 n.º 5 (Codex): el cron cancelaba a ciegas las cargas de saldo pendientes
// sin consultar Mercado Pago, y un segundo pago aprobado sobre una carga ya
// acreditada se perdía. PostgreSQL REAL y aislado (migraciones reales) con la
// lógica TypeScript real del cron y del webhook; Mercado Pago simulado.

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
// El cluster aislado de Windows nace en WIN1252 (Supabase es UTF-8; misma lógica).
const win1252 = (sql) => sql.replaceAll('→', '->').replaceAll('—', '-')
const MIGRATION = '20261202140000_customer_credit_topup_mercadopago_reconciliation.sql'
const VERIFIED_ALERTS_MIGRATION = '20261202160000_customer_credit_topup_reconciliation_verified_alerts.sql'
const DAY = 24 * 60 * 60 * 1000

const HOUR = 60 * 60 * 1000

/** Cliente admin mínimo (rpc + select) sobre una conexión real: mismos contratos que PostgREST. */
function pgAdmin(pg) {
  const normalize = (value) => value instanceof Date ? value.toISOString() : value
  const normalizeRow = (row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, normalize(value)]))
  return {
    async rpc(name, args = {}) {
      const keys = Object.keys(args)
      const values = keys.map((key) => {
        const value = args[key]
        return value !== null && typeof value === 'object' ? JSON.stringify(value) : value
      })
      try {
        const result = await pg.query(
          `select * from public.${name}(${keys.map((key, index) => `${key} => $${index + 1}`).join(', ')})`, values)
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
            const result = await pg.query(
              `select ${columns} from public.${table} where ${filters.map(([column], index) => `${column} = $${index + 1}`).join(' and ')}`,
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

test('cargas de saldo: conciliación con Mercado Pago persistente, idempotente y sin vencimiento ciego', { timeout: 240000 }, async (t) => {
  const previousToken = process.env.MERCADOPAGO_ACCESS_TOKEN
  process.env.MERCADOPAGO_ACCESS_TOKEN = 'TEST-isolated-token'
  const { server, databaseDir } = await createIsolatedPostgres('beyonix-topup-reconcile-pg')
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
      -- Falla inyectada: caída de la base al registrar el movimiento de saldo.
      create table public.test_failures (topup_id text);
      create function public.test_fail_credit() returns trigger language plpgsql as $$
      begin
        if exists (select 1 from public.test_failures where topup_id = new.source_id) then
          raise exception 'SIMULATED_CREDIT_FAILURE';
        end if;
        return new;
      end $$;
      create trigger test_fail_credit before insert on public.customer_credit_movements
        for each row execute function public.test_fail_credit();`)
    await db.query(fn('get_customer_credit_balance'))
    await db.query(fn('create_customer_credit_movement'))
    await db.query(win1252(block('20260906140000_backfill_customer_credit_topups_mercadopago.sql',
      'create table if not exists public.customer_credit_topups (', 'on public.customer_credit_topups to postgres, service_role;')))
    await db.query(win1252(block('20260911160000_reverse_customer_credit_topup_on_mp_reversal.sql',
      'alter table public.customer_credit_topups\n  drop constraint', 'add column if not exists reversal_shortfall_amount numeric(12, 2);')))
    await db.query(win1252(block('20260911160000_reverse_customer_credit_topup_on_mp_reversal.sql',
      'CREATE OR REPLACE FUNCTION public.credit_customer_credit_topup_from_mercadopago', '$function$;')))
    const creditBefore = (await db.query(
      "select pg_get_functiondef('public.credit_customer_credit_topup_from_mercadopago(uuid,text,text,numeric)'::regprocedure) d")).rows[0].d
    await db.query(win1252(migration(MIGRATION)))
    await db.query(win1252(migration(VERIFIED_ALERTS_MIGRATION)))

    await t.test('compatible con el código publicado: la RPC de acreditación no cambia y todo es sólo service_role', async () => {
      assert.equal((await db.query(
        "select pg_get_functiondef('public.credit_customer_credit_topup_from_mercadopago(uuid,text,text,numeric)'::regprocedure) d")).rows[0].d, creditBefore)
      for (const signature of [
        'record_customer_credit_topup_payment_incident(uuid,text,text,text,jsonb)',
        'claim_customer_credit_topup_reconciliation(integer,integer,integer)',
        'expire_customer_credit_topup_checkout(uuid)',
        'finish_customer_credit_topup_reconciliation(uuid,text,boolean,integer,boolean)',
      ]) {
        const row = (await db.query(`select has_function_privilege('authenticated', 'public.${signature}', 'execute') a,
          has_function_privilege('anon', 'public.${signature}', 'execute') b`)).rows[0]
        assert.deepEqual(row, { a: false, b: false }, signature)
      }
    })

    let userSequence = 0
    /** Carga MP de $10.000 (bruto $10.500) de un cliente propio, creada hace `ageHours`. */
    const topup = async ({ ageHours = 2, status = 'pendiente_pago', paymentId = null } = {}) => {
      const user = `30000000-0000-4000-8000-${String(++userSequence).padStart(12, '0')}`
      await db.query('insert into auth.users (id) values ($1)', [user])
      const row = (await db.query(`insert into public.customer_credit_topups (user_id, amount, gross_amount, surcharge_percent,
          surcharge_amount, status, payment_method, created_at, mercadopago_payment_id)
        values ($1, 10000, 10500, 5, 500, $2, 'mercadopago', now() - make_interval(secs => $3::numeric * 3600), $4) returning id`,
        [user, status, ageHours, paymentId])).rows[0]
      await db.query("update public.customer_credit_topups set external_reference = 'credit-topup:' || id where id = $1", [row.id])
      return { id: row.id, user, reference: `credit-topup:${row.id}` }
    }
    const payment = (target, id, overrides = {}) => ({
      id, status: 'approved', external_reference: target.reference, transaction_amount: 10500, currency_id: 'ARS',
      transaction_amount_refunded: 0, date_created: new Date(Date.now() - HOUR).toISOString(), live_mode: false,
      metadata: { topup_id: target.id, user_id: target.user }, ...overrides,
    })
    /** Mercado Pago simulado: resultado de búsqueda por referencia (por defecto, completa y vacía). */
    const searches = new Map()
    const searchCalls = []
    const searchPayments = async (row) => {
      searchCalls.push(row.external_reference)
      return searches.get(row.external_reference) ?? { complete: true, payments: [] }
    }
    const a = await connect(); const b = await connect()
    const run = (pg = a, options = {}) => runCustomerCreditTopupReconciliation(pgAdmin(pg), { searchPayments, timeBudgetMs: 60_000, ...options })
    const state = async (target) => {
      const row = (await db.query(`select status, mercadopago_status, mercadopago_payment_id, mercadopago_reconciled_at is not null reconciled,
          mercadopago_reconcile_next_at, mercadopago_reconcile_last_result last from public.customer_credit_topups where id = $1`, [target.id])).rows[0]
      const movements = (await db.query(`select count(*)::int n, coalesce(sum(amount), 0)::numeric s from public.customer_credit_movements
          where source_id = $1`, [target.id])).rows[0]
      const incidents = (await db.query(`select reason, payment_id, occurrences, resolved_at is not null resolved, resolution
          from public.customer_credit_topup_payment_incidents where topup_id = $1 order by id`, [target.id])).rows
      return { ...row, movements: movements.n, credited: Number(movements.s), incidents }
    }
    /** Fuerza la próxima verificación (simula el paso del tiempo del backoff). */
    const due = (target) => db.query('update public.customer_credit_topups set mercadopago_reconcile_next_at = now() - interval \'1 second\' where id = $1', [target.id])
    const isolate = async (...targets) => {
      // Cada escenario procesa sólo sus cargas: las demás quedan fuera de la cola.
      await db.query(`update public.customer_credit_topups set mercadopago_reconcile_next_at = now() + interval '1 day'
        where mercadopago_reconciled_at is null and not (id = any($1::uuid[]))`, [targets.map((target) => target.id)])
    }

    await t.test('carga vencida sin pagos: se cancela sólo con búsqueda completa y sigue en verificación pasadas 24 h', async () => {
      const recent = await topup({ ageHours: 0.5 })
      const expired = await topup({ ageHours: 2 })
      const old = await topup({ ageHours: 30 })
      await isolate(recent, expired, old)
      const report = await run()
      assert.equal(report.status, 'complete')
      assert.equal(report.examined, 2, 'la carga de 30 minutos todavía no se toca')
      assert.equal((await state(recent)).status, 'pendiente_pago')
      const expiredState = await state(expired)
      assert.deepEqual([expiredState.status, expiredState.mercadopago_status, expiredState.reconciled, expiredState.movements],
        ['cancelado', 'checkout_expired', false, 0], 'cancelada, pero sigue en verificación (un pago tardío todavía se recupera)')
      assert.ok(expiredState.mercadopago_reconcile_next_at > new Date(), 'próximo intento persistido')
      const oldState = await state(old)
      assert.deepEqual([oldState.status, oldState.reconciled, oldState.last], ['cancelado', false, 'waiting:cancelado'],
        'una búsqueda vacía a las 30 h ya no cierra la conciliación')
      assert.ok(oldState.mercadopago_reconcile_next_at > new Date(), 'próxima verificación programada')
    })

    await t.test('pago aprobado sin webhook: la conciliación acredita una sola vez y valida importe, moneda y titular', async () => {
      const target = await topup()
      await isolate(target)
      searches.set(target.reference, { complete: true, payments: [payment(target, 5001)] })
      const report = await run()
      assert.equal(report.credited, 1)
      const after = await state(target)
      assert.deepEqual([after.status, after.mercadopago_payment_id, after.movements, after.credited], ['acreditado', '5001', 1, 10000])
      await due(target)
      await run()
      assert.equal((await state(target)).movements, 1, 'repetir no acredita de nuevo')
    })

    await t.test('aprobación posterior a la cancelación (cancelada a ciegas por la versión anterior): se recupera', async () => {
      const target = await topup({ ageHours: 40, status: 'cancelado' })
      await isolate(target)
      searches.set(target.reference, { complete: true, payments: [payment(target, 5002)] })
      await run()
      const after = await state(target)
      assert.deepEqual([after.status, after.movements, after.credited, after.reconciled, after.last], ['acreditado', 1, 10000, false, 'waiting:acreditado'])
    })

    await t.test('búsqueda incompleta o malformada: no cancela, corrida degradada y se reintenta', async () => {
      const target = await topup()
      await isolate(target)
      searches.set(target.reference, { complete: false, reason: 'invalid_response', payments: [] })
      const report = await run()
      assert.deepEqual([report.status, report.incompletePaymentSearches, report.expired], ['degraded', 1, 0])
      const after = await state(target)
      assert.deepEqual([after.status, after.reconciled, after.last], ['pendiente_pago', false, 'incomplete:invalid_response'])
      // Un aprobado leído antes de la interrupción sigue acreditando (evidencia positiva).
      await due(target)
      searches.set(target.reference, { complete: false, reason: 'timeout', payments: [payment(target, 5003)] })
      await run()
      assert.deepEqual(await state(target).then((s) => [s.status, s.movements, s.reconciled]), ['acreditado', 1, false])
    })

    await t.test('P1 residual: fila malformada junto a un aprobado válido (búsqueda REAL): acredita una vez y nunca cancela', async () => {
      const target = await topup({ ageHours: 3 })
      const other = await topup({ ageHours: 3 })
      await isolate(target, other)
      let rows = []
      const fetchMock = mock.method(globalThis, 'fetch', async () => Response.json({ results: rows, paging: { total: rows.length, offset: 0 } }))
      try {
        const realRun = () => run(a, { searchPayments: findMercadoPagoPaymentsForTopup })
        // Sólo filas inválidas o rechazadas + una inválida: incompleta, nunca se cancela.
        rows = [{ id: 6100, status: 'rejected', external_reference: target.reference }, { id: 6101 }]
        await isolate(target)
        let report = await realRun()
        assert.deepEqual([report.status, report.incompletePaymentSearches, report.expired, report.credited], ['degraded', 1, 0, 0])
        assert.deepEqual(await state(target).then((s) => [s.status, s.movements, s.last]), ['pendiente_pago', 0, 'incomplete:invalid_response'])
        // Fila sin id + aprobado válido: la evidencia se conserva y acredita.
        await due(target)
        rows = [{ status: 'approved', external_reference: target.reference }, payment(target, 6102)]
        report = await realRun()
        assert.deepEqual([report.credited, report.expired, report.incompletePaymentSearches], [1, 0, 1])
        let after = await state(target)
        assert.deepEqual([after.status, after.mercadopago_payment_id, after.movements, after.credited, after.reconciled],
          ['acreditado', '6102', 1, 10000, false], 'acreditada, pero sin conciliar (búsqueda incompleta)')
        // Repetir (aprobado válido + fila sin status) no acredita de nuevo.
        await due(target)
        rows = [payment(target, 6102), { id: 6103, status: '', external_reference: target.reference }]
        await realRun()
        after = await state(target)
        assert.deepEqual([after.movements, after.credited, after.reconciled], [1, 10000, false])
        // Aprobado de OTRA carga junto a una fila inválida: no se asocia ni acredita.
        await due(other)
        await isolate(other)
        rows = [{ id: 6104 }, payment(target, 6105)] // aprobado de la carga `target`, ajeno a `other`
        report = await realRun()
        assert.deepEqual([report.credited, report.expired], [0, 0])
        assert.deepEqual(await state(other).then((s) => [s.status, s.movements]), ['pendiente_pago', 0])
      } finally {
        fetchMock.mock.restore()
      }
    })

    await t.test('cierre prematuro: búsquedas vacías a las 24/48 h no cierran; residual semanal; cierre sólo al final del horizonte', async () => {
      const nextInDays = (row) => (new Date(row.mercadopago_reconcile_next_at).getTime() - Date.now()) / DAY
      const fresh = await topup({ ageHours: 20 / 60 })
      const day1 = await topup({ ageHours: 24.5 })
      const day2 = await topup({ ageHours: 48 })
      const lateApproval = await topup({ ageHours: 24 * 40, status: 'cancelado' })
      const residualIncomplete = await topup({ ageHours: 24 * 60, status: 'cancelado' })
      const beforeLastCheck = await topup({ ageHours: 24 * 345, status: 'cancelado' })
      const lastCheck = await topup({ ageHours: 24 * 355, status: 'cancelado' })
      const all = [fresh, day1, day2, lateApproval, residualIncomplete, beforeLastCheck, lastCheck]
      await isolate(...all)
      searches.set(residualIncomplete.reference, { complete: false, reason: 'timeout', payments: [] })
      const report = await run()
      assert.equal(report.examined, 6, 'la carga con preferencia vigente (20 min) no se consulta')
      assert.equal(report.reconciled, 1)
      assert.deepEqual(await state(fresh).then((s) => [s.status, s.reconciled, s.last]), ['pendiente_pago', false, null])

      for (const target of [day1, day2]) {
        const row = await state(target)
        assert.deepEqual([row.status, row.reconciled, row.last], ['cancelado', false, 'waiting:cancelado'])
        assert.ok(nextInDays(row) <= 0.25, 'dentro de la ventana de aprobación: backoff normal')
        assert.deepEqual(row.incidents, [], 'verificada: sin alerta')
      }
      const residual = await state(lateApproval)
      assert.deepEqual([residual.reconciled, residual.last], [false, 'residual:cancelado'])
      assert.ok(nextInDays(residual) > 6.9 && nextInDays(residual) < 7.1, 'residual: una verificación por semana')
      const incomplete = await state(residualIncomplete)
      assert.deepEqual([incomplete.reconciled, incomplete.last], [false, 'incomplete:timeout'])
      assert.ok(nextInDays(incomplete) < 1, 'búsqueda incompleta: reintento con backoff, no semanal')
      assert.deepEqual(incomplete.incidents.map((i) => [i.reason, i.resolved]), [['verification_pending', false]], 'visible para Admin')
      assert.deepEqual(await state(beforeLastCheck).then((s) => [s.reconciled, s.last]), [false, 'residual:cancelado'])
      const closed = await state(lastCheck)
      assert.deepEqual([closed.reconciled, closed.last, closed.mercadopago_reconcile_next_at], [true, 'reconciled:cancelado', null],
        'última verificación posible dentro del horizonte de búsqueda: recién ahí se cierra')

      // Aprobación tardía sin webhook, a los 40 días de una carga ya cancelada: se acredita una sola vez.
      searches.set(lateApproval.reference, { complete: true, payments: [payment(lateApproval, 9701)] })
      searches.set(residualIncomplete.reference, { complete: true, payments: [] })
      await isolate(lateApproval, residualIncomplete)
      await due(lateApproval)
      await due(residualIncomplete)
      const recovery = await run()
      assert.deepEqual([recovery.credited, recovery.examined], [1, 2])
      let recovered = await state(lateApproval)
      assert.deepEqual([recovered.status, recovered.mercadopago_payment_id, recovered.movements, recovered.credited, recovered.reconciled, recovered.last],
        ['acreditado', '9701', 1, 10000, false, 'residual:acreditado'])
      const resolvedIncomplete = await state(residualIncomplete)
      assert.deepEqual([resolvedIncomplete.last, resolvedIncomplete.incidents.map((i) => i.resolved)], ['residual:cancelado', [true]],
        'recuperación posterior: la alerta se cierra al verificar')
      // Repetir (cron + webhook tardío) no duplica la acreditación.
      await due(lateApproval)
      await run()
      assert.deepEqual(await processCustomerCreditTopupPayment(payment(lateApproval, 9701), pgAdmin(b)).then((r) => r.duplicated), true)
      recovered = await state(lateApproval)
      assert.deepEqual([recovered.movements, recovered.credited], [1, 10000])

      // La carga conciliada ya no se reclama, pero un webhook tardío igual la acredita (sin cron).
      await due(lastCheck)
      await isolate(lastCheck)
      assert.equal((await run()).examined, 0, 'conciliada: fuera de la cola')
      const webhook = await processCustomerCreditTopupPayment(payment(lastCheck, 9702), pgAdmin(b))
      assert.equal(webhook.credited, true)
      assert.deepEqual(await state(lastCheck).then((s) => [s.status, s.movements]), ['acreditado', 1])
    })

    await t.test('pago pendiente: la carga queda protegida (nunca se cancela con dinero en curso)', async () => {
      const target = await topup({ ageHours: 30 })
      await isolate(target)
      searches.set(target.reference, { complete: true, payments: [payment(target, 5004, { status: 'pending' })] })
      const report = await run()
      assert.equal(report.protectedTopups, 1)
      assert.deepEqual(await state(target).then((s) => [s.status, s.reconciled, s.last]), ['pendiente_pago', false, 'protected:payment_in_process'])
    })

    await t.test('fuera del horizonte de búsqueda: no se cancela y queda una alerta visible', async () => {
      const target = await topup({ ageHours: 24 * 400 })
      await isolate(target)
      searches.set(target.reference, { complete: false, reason: 'outside_search_horizon', payments: [] })
      const report = await run()
      assert.deepEqual([report.unverifiableTopups, report.incompletePaymentSearches, report.status], [1, 0, 'complete'])
      const after = await state(target)
      assert.equal(after.status, 'pendiente_pago')
      assert.deepEqual(after.incidents.map((i) => [i.reason, i.resolved]), [['verification_pending', false]])
    })

    await t.test('segundo pago aprobado con otro payment_id: incidencia durable, sin acreditar dos veces (cron y webhook)', async () => {
      const target = await topup({ ageHours: 3 })
      await isolate(target)
      searches.set(target.reference, { complete: true, payments: [payment(target, 6002), payment(target, 6001, { date_created: new Date(Date.now() - 2 * HOUR).toISOString() })] })
      const report = await run()
      assert.deepEqual([report.credited, report.incidentsRecorded], [1, 1])
      let after = await state(target)
      assert.deepEqual([after.status, after.mercadopago_payment_id, after.movements], ['acreditado', '6001', 1], 'acredita el primero')
      assert.deepEqual(after.incidents.map((i) => [i.reason, i.payment_id, i.resolved]), [['additional_approved_payment', '6002', false]])

      // El webhook del segundo pago: antes respondía 500 para siempre; ahora 200 con incidencia (misma fila, sin duplicar).
      const webhook = await processCustomerCreditTopupPayment(payment(target, 6002), pgAdmin(b))
      assert.deepEqual(webhook, { credited: false, incident: 'additional_approved_payment', paymentStatus: 'approved' })
      const webhookFirst = await processCustomerCreditTopupPayment(payment(target, 6001), pgAdmin(b))
      assert.equal(webhookFirst.duplicated, true)
      after = await state(target)
      assert.equal(after.movements, 1)
      assert.deepEqual(after.incidents.map((i) => [i.payment_id, i.occurrences]), [['6002', 2]])
    })

    await t.test('pago aprobado inválido (importe, moneda, titular): no acredita y queda registrado', async () => {
      const amount = await topup({ ageHours: 3 })
      const currency = await topup({ ageHours: 3 })
      const owner = await topup({ ageHours: 3 })
      await isolate(amount, currency, owner)
      searches.set(amount.reference, { complete: true, payments: [payment(amount, 7001, { transaction_amount: 1 })] })
      searches.set(currency.reference, { complete: true, payments: [payment(currency, 7002, { currency_id: 'USD' })] })
      searches.set(owner.reference, { complete: true, payments: [payment(owner, 7003, { metadata: { topup_id: owner.id, user_id: amount.user } })] })
      await run()
      for (const [target, code] of [[amount, 'PAYMENT_AMOUNT_MISMATCH'], [currency, 'CURRENCY_MISMATCH'], [owner, 'METADATA_OWNER_MISMATCH']]) {
        const after = await state(target)
        assert.deepEqual([after.status, after.movements], ['pendiente_pago', 0], code)
        assert.deepEqual(after.incidents.map((i) => i.reason), ['approved_payment_not_credited'], code)
        const detail = (await db.query('select detail from public.customer_credit_topup_payment_incidents where topup_id=$1', [target.id])).rows[0].detail
        assert.equal(detail.code, code)
      }
    })

    await t.test('fallo de acreditación y recuperación posterior: no cancela, reintenta y acredita una vez', async () => {
      const target = await topup()
      await isolate(target)
      searches.set(target.reference, { complete: true, payments: [payment(target, 8001)] })
      await db.query('insert into public.test_failures values ($1)', [target.id])
      const report = await run()
      assert.deepEqual([report.status, report.errors, report.credited], ['degraded', 1, 0])
      let after = await state(target)
      assert.deepEqual([after.status, after.movements, after.last], ['pendiente_pago', 0, 'error'])
      await db.query('delete from public.test_failures where topup_id = $1', [target.id])
      await due(target)
      await run()
      after = await state(target)
      assert.deepEqual([after.status, after.movements, after.credited], ['acreditado', 1, 10000])
    })

    await t.test('cola persistente: una carga protegida no frena a las demás y las antiguas no se abandonan', async () => {
      const targets = []
      for (let index = 0; index < 5; index += 1) targets.push(await topup({ ageHours: 30 + index }))
      await isolate(...targets)
      searches.set(targets[4].reference, { complete: true, payments: [payment(targets[4], 8101, { status: 'in_process' })] })
      const first = await run(a, { batchSize: 2, maxTopups: 2 })
      assert.deepEqual([first.examined, first.status], [2, 'partial'])
      const second = await run(a, { batchSize: 2, maxTopups: 2 })
      const third = await run(a, { batchSize: 2, maxTopups: 2 })
      assert.equal(first.examined + second.examined + third.examined, 5, 'cada carga se verificó una vez, sin repetir')
      assert.equal(third.status, 'complete')
      const states = await Promise.all(targets.map((target) => state(target).then((s) => [s.reconciled, s.last])))
      assert.deepEqual(states, [...Array(4).fill([false, 'waiting:cancelado']), [false, 'protected:payment_in_process']],
        'todas siguen en verificación dentro de la ventana de aprobación; la protegida, protegida')
    })

    await t.test('ejecuciones concurrentes (dos crons + webhook): ninguna carga se acredita dos veces', async () => {
      const targets = []
      for (let index = 0; index < 8; index += 1) targets.push(await topup({ ageHours: 2 }))
      await isolate(...targets)
      targets.forEach((target, index) => searches.set(target.reference, { complete: true, payments: [payment(target, 9000 + index)] }))
      const webhook = await connect()
      const [first, second] = await Promise.all([
        run(a, { batchSize: 3 }),
        run(b, { batchSize: 3 }),
        (async () => {
          // Webhooks entrantes en paralelo con ambos crons (una conexión, en serie).
          for (const [index, target] of targets.slice(0, 4).entries()) {
            await creditApprovedCustomerCreditTopupPayment(pgAdmin(webhook), { id: target.id, user_id: target.user }, payment(target, 9000 + index))
          }
        })(),
      ])
      assert.equal(first.examined + second.examined, 8, 'el lease reparte las cargas sin solaparlas')
      for (const target of targets) {
        const after = await state(target)
        assert.deepEqual([after.status, after.movements, after.credited], ['acreditado', 1, 10000])
      }
    })

    await t.test('alerta de verificación: aparece tras 72 h sin verificar y se cierra sola al verificar', async () => {
      const target = await topup({ ageHours: 80 })
      await isolate(target)
      searches.set(target.reference, { complete: true, payments: [payment(target, 9501, { status: 'pending' })] })
      await run()
      await due(target)
      await run()
      let after = await state(target)
      assert.deepEqual(after.incidents.map((i) => [i.reason, i.occurrences, i.resolved]), [['verification_pending', 2, false]])
      searches.set(target.reference, { complete: true, payments: [payment(target, 9501, { status: 'rejected' })] })
      await due(target)
      await run()
      after = await state(target)
      assert.deepEqual([after.status, after.reconciled, after.last], ['cancelado', false, 'waiting:cancelado'],
        'verificada, pero la conciliación sigue abierta dentro de la ventana de aprobación')
      assert.deepEqual(after.incidents.map((i) => [i.resolved, i.resolution]), [[true, 'auto_reconciled']])
      // Una verificación posterior correcta no reabre ni duplica la alerta.
      await due(target)
      await run()
      after = await state(target)
      assert.deepEqual(after.incidents.map((i) => [i.occurrences, i.resolved]), [[2, true]])
    })

    await t.test('visibilidad: Admin y Super Admin leen las incidencias; cliente y anónimo no', async () => {
      const open = (await db.query('select count(*)::int n from public.customer_credit_topup_payment_incidents where resolved_at is null')).rows[0].n
      assert.ok(open >= 3)
      const viewer = await connect()
      await viewer.query('set role authenticated')
      for (const [role, expected] of [['admin', open], ['super_admin', open], ['cliente', 0]]) {
        await viewer.query("select set_config('test.user_role', $1, false)", [role])
        const visible = (await viewer.query('select count(*)::int n from public.customer_credit_topup_payment_incidents where resolved_at is null')).rows[0].n
        assert.equal(visible, expected, role)
      }
      await assert.rejects(viewer.query("update public.customer_credit_topup_payment_incidents set resolved_at = now()"), /permission denied/)
      await assert.rejects(viewer.query("select public.claim_customer_credit_topup_reconciliation(1, 60, 0)"), /permission denied/)
      await viewer.query('reset role')
      await viewer.query("select set_config('request.jwt.claims', '{\"role\":\"authenticated\"}', false)")
      await assert.rejects(viewer.query("select public.expire_customer_credit_topup_checkout(gen_random_uuid())"), /FORBIDDEN/)
    })

    await t.test('ausencia de acreditaciones duplicadas en toda la corrida', async () => {
      const duplicates = (await db.query(`select source_id, count(*)::int n from public.customer_credit_movements
        where movement_type = 'credit' group by source_id having count(*) > 1`)).rows
      assert.deepEqual(duplicates, [])
      const credited = (await db.query(`select count(*)::int n from public.customer_credit_topups t
        where t.status = 'acreditado' and not exists (select 1 from public.customer_credit_movements m where m.id = t.credited_movement_id)`)).rows[0].n
      assert.equal(credited, 0, 'toda carga acreditada tiene su movimiento')
    })
  } finally {
    warn.mock.restore(); error.mock.restore()
    if (previousToken === undefined) delete process.env.MERCADOPAGO_ACCESS_TOKEN
    else process.env.MERCADOPAGO_ACCESS_TOKEN = previousToken
    await Promise.allSettled(clients.map((pg) => pg.end()))
    await stopIsolatedPostgres(server, databaseDir)
  }
})

test('búsqueda de pagos de una carga: paginada, validada y con protección por horizonte', async () => {
  const previousToken = process.env.MERCADOPAGO_ACCESS_TOKEN
  process.env.MERCADOPAGO_ACCESS_TOKEN = 'TEST-isolated-token'
  const reference = 'credit-topup:7d1f0c2a-3b4e-4f5a-8b6c-9d0e1f2a3b4c'
  let respond = () => Response.json({ results: [], paging: { total: 0 } })
  const fetchMock = mock.method(globalThis, 'fetch', async (input) => {
    const url = new URL(String(input))
    assert.equal(url.searchParams.get('external_reference'), reference)
    return respond()
  })
  try {
    const now = new Date('2026-12-02T12:00:00Z')
    const recent = { external_reference: reference, created_at: '2026-11-30T12:00:00Z' }
    assert.deepEqual(await findMercadoPagoPaymentsForTopup(recent, now), { complete: true, payments: [] })
    respond = () => Response.json({ paging: { total: 1 } })
    assert.deepEqual(await findMercadoPagoPaymentsForTopup(recent, now), { complete: false, reason: 'invalid_response', payments: [] })
    respond = () => Response.json({ results: [{ id: 1, status: 'approved', external_reference: ' credit-topup:x' }], paging: { total: 1 } })
    assert.equal((await findMercadoPagoPaymentsForTopup(recent, now)).complete, false, 'referencia no verificable')
    const approved = { id: 77, status: 'approved', external_reference: reference }
    for (const results of [[{ status: 'approved' }, approved], [{ id: 76 }, approved], [approved, null], [approved, { id: 'x', status: 'approved' }]]) {
      respond = () => Response.json({ results, paging: { total: results.length } })
      assert.deepEqual(await findMercadoPagoPaymentsForTopup(recent, now),
        { complete: false, reason: 'invalid_response', payments: [approved] }, `fila inválida no descarta el aprobado: ${JSON.stringify(results)}`)
    }
    respond = () => new Response('error', { status: 502 })
    assert.equal((await findMercadoPagoPaymentsForTopup(recent, now)).reason, 'provider_error')
    respond = () => Response.json({ results: [], paging: { total: 0 } })
    assert.deepEqual(await findMercadoPagoPaymentsForTopup({ external_reference: reference, created_at: '2025-11-01T00:00:00Z' }, now),
      { complete: false, reason: 'outside_search_horizon', payments: [] })
  } finally {
    fetchMock.mock.restore()
    if (previousToken === undefined) delete process.env.MERCADOPAGO_ACCESS_TOKEN
    else process.env.MERCADOPAGO_ACCESS_TOKEN = previousToken
  }
})
