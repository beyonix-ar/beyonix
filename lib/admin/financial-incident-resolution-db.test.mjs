import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { mock } from 'node:test'
import { createIsolatedPostgres, stopIsolatedPostgres } from '../fixtures/isolated-postgres.mjs'
import { resolveCreditTopupIncident, reviewCreditTopupIncident, reviewCancelledOrderReconciliation } from './financial-incidents-server.ts'

// Gestión administrativa de incidencias financieras (20261203140000) con
// PostgreSQL REAL y aislado: revisión con motivo, resolución sólo con evidencia
// verificable, permisos, concurrencia, historial inmutable y la misma regla de
// "alerta abierta" que usa la campana. Mercado Pago simulado.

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
const MIGRATION = '20261203140000_financial_incident_admin_resolution.sql'

const admin = '40000000-0000-4000-8000-000000000001'
const superAdmin = '40000000-0000-4000-8000-000000000002'
const operator = '40000000-0000-4000-8000-000000000003'
const NOTE = 'Revisé el pago en Mercado Pago y coincide con la incidencia.'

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

test('incidencias financieras: revisión, resolución con evidencia, permisos, concurrencia e historial', { timeout: 240000 }, async (t) => {
  const { server, databaseDir } = await createIsolatedPostgres('beyonix-financial-incidents-pg')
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
      create table public.profiles (id uuid primary key, rol text not null, email text, nombre text, dni text, username text);`)
    await db.query(fn('get_customer_credit_balance'))
    await db.query(fn('create_customer_credit_movement'))
    await db.query(win1252(block('20260906140000_backfill_customer_credit_topups_mercadopago.sql',
      'create table if not exists public.customer_credit_topups (', 'on public.customer_credit_topups to postgres, service_role;')))
    await db.query(win1252(block('20260911160000_reverse_customer_credit_topup_on_mp_reversal.sql',
      'alter table public.customer_credit_topups\n  drop constraint', 'add column if not exists reversal_shortfall_amount numeric(12, 2);')))
    await db.query(win1252(block('20260911160000_reverse_customer_credit_topup_on_mp_reversal.sql',
      'CREATE OR REPLACE FUNCTION public.credit_customer_credit_topup_from_mercadopago', '$function$;')))
    await db.query(win1252(migration('20261202140000_customer_credit_topup_mercadopago_reconciliation.sql')))
    await db.query(win1252(migration('20261202160000_customer_credit_topup_reconciliation_verified_alerts.sql')))
    // Conciliación de pedidos cancelados: tabla real (20261202150000) y su versión residual (20261203120000).
    await db.query(win1252(block('20261202150000_mercadopago_admin_cancellation_verification.sql',
      'create table if not exists public.mercadopago_cancelled_order_reconciliation (',
      'grant all on public.mercadopago_cancelled_order_reconciliation to service_role;')))
    await db.query('set check_function_bodies = off')
    await db.query(win1252(migration('20261203120000_mercadopago_cancelled_order_reconciliation_residual.sql')))
    await db.query('set check_function_bodies = on')
    await db.query(win1252(migration(MIGRATION)))
    await db.query(`insert into public.profiles (id, rol, email) values ($1, 'admin', 'admin@beyonix.test'),
      ($2, 'super_admin', 'super@beyonix.test'), ($3, 'operador', 'operador@beyonix.test')`, [admin, superAdmin, operator])

    const a = await connect(); const b = await connect()
    let sequence = 0
    /** Carga MP de $10.000 (cobrada $10.500) acreditada con el pago 900, de un cliente propio. */
    const topup = async () => {
      const user = `50000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}`
      await db.query('insert into auth.users (id) values ($1)', [user])
      await db.query("insert into public.profiles (id, rol, email, nombre) values ($1, 'cliente', $2, 'Cliente Ñandú')", [user, `c${sequence}@beyonix.test`])
      const row = (await db.query(`insert into public.customer_credit_topups (user_id, amount, gross_amount, surcharge_percent,
          surcharge_amount, status, payment_method, created_at, mercadopago_payment_id)
        values ($1, 10000, 10500, 5, 500, 'acreditado', 'mercadopago', now() - interval '2 days', $2) returning id`, [user, `900${sequence}`])).rows[0]
      await db.query("update public.customer_credit_topups set external_reference = 'credit-topup:' || id where id = $1", [row.id])
      return { id: row.id, user }
    }
    const incident = async (target, reason, paymentId = String(1000 + sequence)) => {
      const recorded = (await db.query('select public.record_customer_credit_topup_payment_incident($1, $2, $3, $4, $5::jsonb) r',
        [target.id, reason, reason === 'verification_pending' ? null : paymentId, reason === 'verification_pending' ? null : 'approved',
          JSON.stringify(reason === 'verification_pending' ? { lastResult: 'incomplete:timeout' } : { amount: 10500, currency: 'ARS', code: 'X' })])).rows[0].r
      assert.equal(recorded, 'recorded')
      return Number((await db.query('select id from public.customer_credit_topup_payment_incidents where topup_id = $1 and reason = $2', [target.id, reason])).rows[0].id)
    }
    const credit = async (user, amount = 10500, overrides = {}) => (await db.query(`insert into public.customer_credit_movements
        (user_id, movement_type, amount, description, source_type, created_by, related_movement_id)
      values ($1, $2, $3, 'Acreditación manual del pago adicional', $4, $5, $6) returning id`,
      [user, overrides.type ?? 'credit', amount, overrides.source ?? 'admin_adjustment', admin, overrides.related ?? null])).rows[0].id
    /** Anulación administrativa de un crédito, idéntica a POST /api/admin/customer-credit { action: 'reverse' }. */
    const annul = async (movementId, actor = admin, client = a, type = 'debit') => {
      const original = (await db.query('select user_id, amount from public.customer_credit_movements where id = $1', [movementId])).rows[0]
      return pgAdmin(client).rpc('create_customer_credit_movement', {
        p_user_id: original.user_id, p_movement_type: type, p_amount: Number(original.amount),
        p_description: `Anulación del crédito ${movementId}`, p_source_type: 'reversal', p_source_id: movementId,
        p_order_id: null, p_claim_id: null, p_credit_note_id: null, p_created_by: actor, p_related_movement_id: movementId,
        p_expires_at: null, p_metadata: { reversed_by: actor, original_movement_type: 'credit' },
        p_source_key: `customer-credit:${movementId}:admin-reversal`,
      })
    }
    const row = async (id) => (await db.query(`select reviewed_at is not null reviewed, resolved_at is not null resolved, resolution,
      evidence_movement_id, resolution_evidence from public.customer_credit_topup_payment_incidents where id = $1`, [id])).rows[0]
    const events = async (kind, ref) => (await db.query(`select action, outcome, note, actor_id, actor_role, evidence
      from public.financial_incident_events where incident_kind = $1 and incident_ref = $2 order by id`, [kind, String(ref)])).rows
    /** Misma regla que la consulta de la campana (lib/admin/admin-notifications.ts). */
    const bellOpen = async (id) => (await db.query(`select count(*)::int n from public.customer_credit_topup_payment_incidents
      where id = $1 and resolved_at is null and (reviewed_at is null or reason <> 'verification_pending')`, [id])).rows[0].n === 1
    const rpcError = async (promise) => { try { await promise; return null } catch (cause) { return cause.message } }
    const mpPayment = (target, id, overrides = {}) => ({
      id: Number(id), status: 'refunded', external_reference: `credit-topup:${target.id}`, transaction_amount: 10500,
      transaction_amount_refunded: 10500, currency_id: 'ARS', live_mode: true, ...overrides,
    })

    await t.test('visibilidad: Admin y Super Admin leen incidencias, conciliación e historial; operador, cliente y anónimo no', async () => {
      const target = await topup()
      await incident(target, 'additional_approved_payment')
      await db.query("insert into public.ordenes (id, usuario_id, total) values (9001, $1, 1000)", [target.user])
      await db.query("insert into public.mercadopago_cancelled_order_reconciliation (order_id, unverifiable_at) values (9001, now())")
      await reviewCancelledOrderReconciliation(pgAdmin(a), 9001, admin, NOTE)
      const viewer = await connect()
      await viewer.query('set role authenticated')
      const counts = async () => (await viewer.query(`select
        (select count(*)::int from public.customer_credit_topup_payment_incidents) incidents,
        (select count(*)::int from public.mercadopago_cancelled_order_reconciliation) reconciliation,
        (select count(*)::int from public.financial_incident_events) events`)).rows[0]
      for (const role of ['admin', 'super_admin']) {
        await viewer.query("select set_config('test.user_role', $1, false)", [role])
        const visible = await counts()
        assert.ok(visible.incidents >= 1 && visible.reconciliation >= 1 && visible.events >= 1, role)
      }
      for (const role of ['operador', 'cliente', '']) {
        await viewer.query("select set_config('test.user_role', $1, false)", [role])
        assert.deepEqual(await counts(), { incidents: 0, reconciliation: 0, events: 0 }, role || 'anónimo')
      }
      await viewer.query('reset role')
    })

    await t.test('revisión válida: deja constancia; la verificación revisada sale de la campana y la obligación revisada no', async () => {
      const target = await topup()
      const verification = await incident(target, 'verification_pending')
      const obligation = await incident(target, 'approved_payment_not_credited')
      for (const id of [verification, obligation]) {
        const result = await reviewCreditTopupIncident(pgAdmin(a), id, admin, `  ${NOTE}  `)
        assert.equal(result.ok, true)
        assert.deepEqual(await row(id).then((r) => [r.reviewed, r.resolved]), [true, false])
        assert.deepEqual((await events('credit_topup_payment', id)).map((e) => [e.action, e.actor_id, e.actor_role, e.note]),
          [['reviewed', admin, 'admin', NOTE]])
      }
      assert.equal(await bellOpen(verification), false, 'verificación revisada: deja de alertar')
      assert.equal(await bellOpen(obligation), true, 'obligación revisada: sigue en la campana hasta resolverse con evidencia')
      const again = await reviewCreditTopupIncident(pgAdmin(b), obligation, superAdmin, NOTE)
      assert.deepEqual([again.ok, again.status], [false, 409])
      assert.equal((await events('credit_topup_payment', obligation)).length, 1)
      // La conciliación automática sigue cerrando una verificación revisada.
      await db.query('select public.finish_customer_credit_topup_reconciliation($1, $2, false, 3600, true)', [target.id, 'residual:acreditado'])
      assert.equal((await row(verification)).resolution, 'auto_reconciled')
    })

    await t.test('motivo obligatorio: vacío o corto no escribe nada', async () => {
      const id = await incident(await topup(), 'additional_approved_payment')
      for (const note of ['', '   ', 'corto', null]) {
        assert.match(await rpcError(a.query('select public.review_customer_credit_topup_incident($1, $2, $3)', [id, admin, note])), /FINANCIAL_INCIDENT_NOTE_REQUIRED/)
        assert.match(await rpcError(a.query("select public.resolve_customer_credit_topup_incident($1, $2, $3, 'refunded_in_mercadopago', '{}'::jsonb)", [id, admin, note])), /FINANCIAL_INCIDENT_NOTE_REQUIRED/)
      }
      assert.deepEqual(await row(id).then((r) => [r.reviewed, r.resolved]), [false, false])
      assert.deepEqual(await events('credit_topup_payment', id), [])
    })

    await t.test('obligación sin evidencia válida: nunca se cierra (ni con un cierre directo por SQL)', async () => {
      const target = await topup()
      const id = await incident(target, 'additional_approved_payment')
      const other = await topup()
      const resolve = (method, evidence) => rpcError(a.query('select public.resolve_customer_credit_topup_incident($1, $2, $3, $4, $5::jsonb)',
        [id, admin, NOTE, method, JSON.stringify(evidence)]))
      const incidentPayment = (await db.query('select payment_id from public.customer_credit_topup_payment_incidents where id = $1', [id])).rows[0].payment_id
      const mp = { source: 'mercadopago_api', paymentId: incidentPayment, externalReference: `credit-topup:${target.id}`, verifiedAt: new Date().toISOString() }
      // Anulación real de /api/admin/customer-credit: débito con origen 'reversal' vinculado al crédito.
      const reversed = await credit(target.user)
      assert.equal((await annul(reversed)).error, null)
      const expired = await credit(target.user)
      await db.query('alter table public.customer_credit_movements disable trigger guard_credit_topup_incident_evidence_movement')
      await db.query("update public.customer_credit_movements set expires_at = now() + interval '30 days' where id = $1", [expired])
      await db.query('alter table public.customer_credit_movements enable trigger guard_credit_topup_incident_evidence_movement')
      const cases = [
        ['credited_manually', {}, /FINANCIAL_EVIDENCE_REQUIRED/],
        ['credited_manually', { movementId: 'no-es-un-uuid' }, /FINANCIAL_EVIDENCE_REQUIRED/],
        ['credited_manually', { movementId: await credit(other.user) }, /FINANCIAL_EVIDENCE_INVALID/],
        ['credited_manually', { movementId: await credit(target.user, 9000) }, /FINANCIAL_EVIDENCE_INVALID/],
        ['credited_manually', { movementId: await credit(target.user, 10500, { type: 'debit' }) }, /FINANCIAL_EVIDENCE_INVALID/],
        ['credited_manually', { movementId: await credit(target.user, 10500, { source: 'order' }) }, /FINANCIAL_EVIDENCE_INVALID/],
        ['credited_manually', { movementId: reversed }, /FINANCIAL_EVIDENCE_INVALID/],
        ['credited_manually', { movementId: expired }, /FINANCIAL_EVIDENCE_INVALID/],
        ['refunded_in_mercadopago', {}, /FINANCIAL_EVIDENCE_REQUIRED/],
        ['refunded_in_mercadopago', { ...mp, source: 'navegador', status: 'refunded' }, /FINANCIAL_EVIDENCE_REQUIRED/],
        ['refunded_in_mercadopago', { ...mp, paymentId: '777', status: 'refunded' }, /FINANCIAL_EVIDENCE_REQUIRED/],
        ['refunded_in_mercadopago', { ...mp, externalReference: `credit-topup:${other.id}`, status: 'refunded' }, /FINANCIAL_EVIDENCE_REQUIRED/],
        ['refunded_in_mercadopago', { ...mp, status: 'refunded', verifiedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString() }, /FINANCIAL_EVIDENCE_STALE/],
        ['refunded_in_mercadopago', { ...mp, status: 'approved', transactionAmount: 10500, refundedAmount: 500 }, /FINANCIAL_EVIDENCE_INVALID/],
        ['test_payment_no_funds', { ...mp, status: 'approved', liveMode: true }, /FINANCIAL_EVIDENCE_INVALID/],
        ['resolved', { ...mp, status: 'refunded' }, /FINANCIAL_RESOLUTION_METHOD_INVALID/],
        ['false_positive', {}, /FINANCIAL_RESOLUTION_METHOD_INVALID/],
      ]
      for (const [method, evidence, expected] of cases) {
        assert.match(String(await resolve(method, evidence)), expected, `${method} ${JSON.stringify(evidence)}`)
      }
      assert.equal(await bellOpen(id), true)
      assert.deepEqual(await events('credit_topup_payment', id), [])
      // Un cierre administrativo directo (sin evidencia) lo rechaza la base.
      assert.match(String(await rpcError(db.query(`update public.customer_credit_topup_payment_incidents
        set resolved_at = now(), resolution = 'resolved', resolution_note = 'cerrado a mano' where id = $1`, [id]))), /obligation_evidence_check/)
      // Una verificación no es obligación: sólo admite revisión.
      const verification = await incident(await topup(), 'verification_pending')
      assert.match(String(await rpcError(a.query("select public.resolve_customer_credit_topup_incident($1, $2, $3, 'refunded_in_mercadopago', '{}'::jsonb)",
        [verification, admin, NOTE]))), /FINANCIAL_INCIDENT_NOT_AN_OBLIGATION/)
    })

    await t.test('resolución con evidencia: movimiento de saldo real (una sola vez) y reintegro verificado en Mercado Pago', async () => {
      const target = await topup()
      const first = await incident(target, 'additional_approved_payment', '3001')
      const second = await incident(target, 'approved_payment_not_credited', '3002')
      const movement = await credit(target.user)
      const resolved = await resolveCreditTopupIncident(pgAdmin(a), { incidentId: first, actorId: superAdmin, note: NOTE, method: 'credited_manually', movementId: movement })
      assert.equal(resolved.ok, true)
      const closed = await row(first)
      assert.deepEqual([closed.resolved, closed.resolution, closed.evidence_movement_id], [true, 'credited_manually', movement])
      assert.equal(Number(closed.resolution_evidence.movementAmount), 10500)
      const reused = await resolveCreditTopupIncident(pgAdmin(a), { incidentId: second, actorId: admin, note: NOTE, method: 'credited_manually', movementId: movement })
      assert.deepEqual([reused.ok, reused.status], [false, 409], 'un movimiento respalda una sola incidencia')

      let lookups = 0
      const notRefunded = await resolveCreditTopupIncident(pgAdmin(a), { incidentId: second, actorId: admin, note: NOTE, method: 'refunded_in_mercadopago' },
        async (paymentId) => { lookups += 1; return mpPayment(target, paymentId, { status: 'approved', transaction_amount_refunded: 0 }) })
      assert.deepEqual([notRefunded.ok, notRefunded.status], [false, 409])
      const providerDown = await resolveCreditTopupIncident(pgAdmin(a), { incidentId: second, actorId: admin, note: NOTE, method: 'refunded_in_mercadopago' },
        async () => { lookups += 1; throw new Error('timeout') })
      assert.deepEqual([providerDown.ok, providerDown.status], [false, 502])
      const otherTopup = await resolveCreditTopupIncident(pgAdmin(a), { incidentId: second, actorId: admin, note: NOTE, method: 'refunded_in_mercadopago' },
        async (paymentId) => mpPayment({ id: '00000000-0000-4000-8000-000000000000' }, paymentId))
      assert.deepEqual([otherTopup.ok, otherTopup.status], [false, 409], 'el pago tiene que ser de esta carga')
      assert.equal((await row(second)).resolved, false)
      const refunded = await resolveCreditTopupIncident(pgAdmin(a), { incidentId: second, actorId: admin, note: NOTE, method: 'refunded_in_mercadopago' },
        async (paymentId) => mpPayment(target, paymentId))
      assert.equal(refunded.ok, true)
      const evidence = (await row(second)).resolution_evidence
      assert.deepEqual([evidence.source, evidence.paymentId, evidence.status, evidence.method], ['mercadopago_api', '3002', 'refunded', 'refunded_in_mercadopago'])
      assert.equal(lookups, 2)
      assert.deepEqual((await events('credit_topup_payment', second)).map((e) => [e.action, e.outcome, e.actor_id]),
        [['resolved', 'refunded_in_mercadopago', admin]])
      // Nada de esto mueve dinero: el saldo del cliente es sólo el crédito manual previo.
      assert.equal(Number((await db.query('select coalesce(sum(amount), 0) s from public.customer_credit_movements where user_id = $1', [target.user])).rows[0].s), 10500)
    })

    await t.test('sin permisos: operador y cliente rechazados en la base; authenticated no puede ejecutar ni escribir', async () => {
      const target = await topup()
      const id = await incident(target, 'additional_approved_payment')
      for (const actor of [operator, target.user, '40000000-0000-4000-8000-000000000099']) {
        assert.match(String(await rpcError(a.query('select public.review_customer_credit_topup_incident($1, $2, $3)', [id, actor, NOTE]))), /FINANCIAL_INCIDENT_FORBIDDEN/)
      }
      const viewer = await connect()
      await viewer.query(`select set_config('request.jwt.claims', '{"role":"authenticated"}', false)`)
      await viewer.query("select set_config('test.user_role', 'admin', false)")
      await viewer.query('set role authenticated')
      for (const sql of [
        `select public.review_customer_credit_topup_incident(${id}, '${admin}', '${NOTE}')`,
        `select public.resolve_customer_credit_topup_incident(${id}, '${admin}', '${NOTE}', 'credited_manually', '{}'::jsonb)`,
        `select public.review_cancelled_order_reconciliation(9001, '${admin}', '${NOTE}')`,
        `update public.customer_credit_topup_payment_incidents set reviewed_at = now() where id = ${id}`,
        `insert into public.financial_incident_events (incident_kind, incident_ref, action, note, actor_id, actor_role)
          values ('credit_topup_payment', '${id}', 'reviewed', '${NOTE}', '${admin}', 'admin')`,
      ]) {
        assert.match(String(await rpcError(viewer.query(sql))), /permission denied/, sql)
      }
      await viewer.query('reset role')
      assert.deepEqual(await row(id).then((r) => [r.reviewed, r.resolved]), [false, false])
    })

    await t.test('resoluciones y revisiones concurrentes: una sola gana; un movimiento no respalda dos incidencias', async () => {
      for (let round = 0; round < 4; round += 1) {
        const target = await topup()
        const id = await incident(target, 'additional_approved_payment', `40${round}1`)
        const other = await incident(target, 'approved_payment_not_credited', `40${round}2`)
        const movement = await credit(target.user)
        const reviews = await Promise.all([
          reviewCreditTopupIncident(pgAdmin(a), id, admin, NOTE), reviewCreditTopupIncident(pgAdmin(b), id, superAdmin, NOTE)])
        assert.equal(reviews.filter((r) => r.ok).length, 1, `revisión ronda ${round}`)
        const results = await Promise.all([
          resolveCreditTopupIncident(pgAdmin(a), { incidentId: id, actorId: admin, note: NOTE, method: 'credited_manually', movementId: movement }),
          resolveCreditTopupIncident(pgAdmin(b), { incidentId: other, actorId: superAdmin, note: NOTE, method: 'credited_manually', movementId: movement }),
        ])
        assert.equal(results.filter((r) => r.ok).length, 1, `movimiento ronda ${round}`)
        const loser = results.find((r) => !r.ok)
        assert.equal(loser.status, 409)
        const same = await Promise.all([
          resolveCreditTopupIncident(pgAdmin(a), { incidentId: results[0].ok ? other : id, actorId: admin, note: NOTE, method: 'refunded_in_mercadopago' },
            async (paymentId) => mpPayment(target, paymentId)),
          resolveCreditTopupIncident(pgAdmin(b), { incidentId: results[0].ok ? other : id, actorId: superAdmin, note: NOTE, method: 'refunded_in_mercadopago' },
            async (paymentId) => mpPayment(target, paymentId)),
        ])
        assert.equal(same.filter((r) => r.ok).length, 1, `misma incidencia ronda ${round}`)
        const resolvedEvents = (await db.query(`select incident_ref, count(*)::int n from public.financial_incident_events
          where action = 'resolved' and incident_ref = any($1::text[]) group by 1`, [[String(id), String(other)]])).rows
        assert.deepEqual(resolvedEvents.map((r) => r.n), [1, 1])
      }
    })

    await t.test('pedido cancelado no verificable: revisión con motivo, sale de la campana y vuelve con un episodio nuevo', async () => {
      const target = await topup()
      await db.query('insert into public.ordenes (id, usuario_id, total) values (9002, $1, 1000), (9003, $1, 1000)', [target.user])
      await db.query(`insert into public.mercadopago_cancelled_order_reconciliation (order_id, unverifiable_at, last_result)
        values (9002, now() - interval '1 day', 'unverifiable:incomplete:outside_search_horizon'), (9003, null, 'residual')`)
      const pending = async (id) => (await db.query('select review_pending from public.mercadopago_cancelled_order_reconciliation where order_id = $1', [id])).rows[0].review_pending
      assert.equal(await pending(9002), true)
      assert.equal((await reviewCancelledOrderReconciliation(pgAdmin(a), 9002, admin, 'corto')).ok, false)
      const [first, second] = await Promise.all([
        reviewCancelledOrderReconciliation(pgAdmin(a), 9002, admin, NOTE), reviewCancelledOrderReconciliation(pgAdmin(b), 9002, superAdmin, NOTE)])
      assert.equal([first, second].filter((r) => r.ok).length, 1)
      assert.equal([first, second].find((r) => !r.ok).status, 409)
      assert.equal(await pending(9002), false)
      assert.deepEqual((await events('cancelled_order_reconciliation', 9002)).map((e) => [e.action, e.note]), [['reviewed', NOTE]])
      // Verificado y luego otra vez no verificable: requiere una revisión nueva.
      await db.query('update public.mercadopago_cancelled_order_reconciliation set unverifiable_at = null where order_id = 9002')
      assert.equal(await pending(9002), false)
      await db.query('update public.mercadopago_cancelled_order_reconciliation set unverifiable_at = now() where order_id = 9002')
      assert.equal(await pending(9002), true)
      const notPending = await reviewCancelledOrderReconciliation(pgAdmin(a), 9003, admin, NOTE)
      assert.deepEqual([notPending.ok, notPending.status], [false, 409])
    })

    await t.test('evidencia anulada: la anulación reabre la incidencia en la misma transacción, con auditoría y sin duplicados', async () => {
      const target = await topup()
      const id = await incident(target, 'approved_payment_not_credited', '5001')
      await reviewCreditTopupIncident(pgAdmin(a), id, admin, NOTE)
      const evidence = await credit(target.user)
      assert.equal((await resolveCreditTopupIncident(pgAdmin(a), { incidentId: id, actorId: admin, note: NOTE, method: 'credited_manually', movementId: evidence })).ok, true)
      assert.equal(await bellOpen(id), false, 'resuelta: fuera de la campana')

      const first = await annul(evidence, superAdmin)
      assert.equal(first.error, null)
      const state = (await db.query(`select resolved_at, resolution, resolution_evidence, evidence_movement_id, reopened_at, reviewed_at
        from public.customer_credit_topup_payment_incidents where id = $1`, [id])).rows[0]
      assert.deepEqual([state.resolved_at, state.resolution, state.resolution_evidence, state.evidence_movement_id], [null, null, null, null])
      assert.ok(state.reopened_at && state.reviewed_at, 'reabierta (conserva la revisión previa)')
      assert.equal(await bellOpen(id), true, 'vuelve a la campana')
      const history = await events('credit_topup_payment', id)
      assert.deepEqual(history.map((e) => [e.action, e.outcome, e.actor_id, e.actor_role]),
        [['reviewed', null, admin, 'admin'], ['resolved', 'credited_manually', admin, 'admin'], ['reopened', 'credited_manually', superAdmin, 'super_admin']])
      assert.equal(history[2].evidence.annulledMovementId, evidence)
      assert.equal(history[2].evidence.annulmentMovementId, first.data.movement_id)
      assert.equal(history[2].evidence.previousEvidence.movementId, evidence, 'la evidencia anterior queda en el historial')

      // Repetir la anulación (idempotente por source_key): ni débito ni evento nuevos.
      const again = await annul(evidence, superAdmin, b)
      assert.equal(again.data.movement_id, first.data.movement_id)
      const debits = (await db.query("select count(*)::int n from public.customer_credit_movements where related_movement_id = $1", [evidence])).rows[0].n
      assert.equal(debits, 1)
      assert.equal((await events('credit_topup_payment', id)).length, 3)
      // El crédito anulado ya no sirve como evidencia; uno nuevo sí, y vuelve a cerrarla.
      assert.deepEqual((await resolveCreditTopupIncident(pgAdmin(a), { incidentId: id, actorId: admin, note: NOTE, method: 'credited_manually', movementId: evidence })).status, 409)
      const replacement = await credit(target.user)
      assert.equal((await resolveCreditTopupIncident(pgAdmin(a), { incidentId: id, actorId: admin, note: NOTE, method: 'credited_manually', movementId: replacement })).ok, true)
      assert.equal(await bellOpen(id), false)
    })

    await t.test('evidencia: anulación de un crédito sin incidencia, vencimiento vinculado, operador sin permisos y fallo atómico', async () => {
      // Crédito no asociado a incidencias: anulación normal, sin eventos.
      const target = await topup()
      const free = await credit(target.user)
      const before = (await db.query('select count(*)::int n from public.financial_incident_events')).rows[0].n
      assert.equal((await annul(free)).error, null)
      assert.equal((await db.query('select count(*)::int n from public.financial_incident_events')).rows[0].n, before)

      // Vencimiento vinculado también es una anulación efectiva.
      const id = await incident(target, 'additional_approved_payment', '5101')
      const evidence = await credit(target.user)
      assert.equal((await resolveCreditTopupIncident(pgAdmin(a), { incidentId: id, actorId: admin, note: NOTE, method: 'credited_manually', movementId: evidence })).ok, true)
      // Sin operador Admin/Super Admin identificable: la anulación se rechaza y nada cambia.
      for (const actor of [operator, null]) {
        const rejected = await annul(evidence, actor)
        assert.match(String(rejected.error?.message), /FINANCIAL_EVIDENCE_ANNULMENT_FORBIDDEN/, String(actor))
      }
      assert.equal((await row(id)).resolved, true)
      assert.equal((await db.query('select count(*)::int n from public.customer_credit_movements where related_movement_id = $1', [evidence])).rows[0].n, 0, 'sin débito huérfano')
      // Fallo durante la reapertura (historial no escribible): la anulación vuelve atrás entera.
      await db.query("alter table public.financial_incident_events add constraint zz_test_fail check (action <> 'reopened') not valid")
      try {
        assert.match(String((await annul(evidence)).error?.message), /zz_test_fail/)
        assert.equal((await row(id)).resolved, true)
        assert.equal((await db.query('select count(*)::int n from public.customer_credit_movements where related_movement_id = $1', [evidence])).rows[0].n, 0)
      } finally {
        await db.query('alter table public.financial_incident_events drop constraint zz_test_fail')
      }
      assert.equal((await annul(evidence, admin, a, 'expiration')).error, null)
      assert.deepEqual([(await row(id)).resolved, await bellOpen(id)], [false, true])
      assert.deepEqual((await events('credit_topup_payment', id)).map((e) => e.action), ['resolved', 'reopened'])

      // El crédito que respalda una resolución no se edita ni se borra (ni service_role ni el dueño).
      const kept = await credit(target.user)
      const other = await incident(target, 'approved_payment_not_credited', '5102')
      assert.equal((await resolveCreditTopupIncident(pgAdmin(a), { incidentId: other, actorId: admin, note: NOTE, method: 'credited_manually', movementId: kept })).ok, true)
      for (const sql of [
        'update public.customer_credit_movements set amount = 1 where id = $1',
        "update public.customer_credit_movements set expires_at = now() + interval '1 day' where id = $1",
        "update public.customer_credit_movements set movement_type = 'debit' where id = $1",
        'delete from public.customer_credit_movements where id = $1',
      ]) {
        assert.match(String(await rpcError(db.query(sql, [kept]))), /FINANCIAL_EVIDENCE_MOVEMENT_IMMUTABLE/, sql)
      }
      // Re-vincular un débito existente al crédito de evidencia también la reabre.
      const loose = (await db.query(`insert into public.customer_credit_movements (user_id, movement_type, amount, description, source_type, created_by)
        values ($1, 'debit', 1, 'Consumo', 'order', $2) returning id`, [target.user, admin])).rows[0].id
      await db.query('update public.customer_credit_movements set related_movement_id = $1 where id = $2', [kept, loose])
      assert.equal((await row(other)).resolved, false)
    })

    await t.test('resolución y anulación concurrentes: nunca queda resuelta con evidencia anulada', async () => {
      for (let round = 0; round < 6; round += 1) {
        const target = await topup()
        const id = await incident(target, 'additional_approved_payment', `52${round}`)
        const evidence = await credit(target.user)
        // Orden forzado: anulación primero (round % 3 = 0), resolución primero (= 1); libre (= 2).
        if (round % 3 === 1) {
          await a.query('begin')
          assert.equal((await resolveCreditTopupIncident(pgAdmin(a), { incidentId: id, actorId: admin, note: NOTE, method: 'credited_manually', movementId: evidence })).ok, true)
          const annulment = annul(evidence, superAdmin, b)
          await new Promise((resolve) => setTimeout(resolve, 200))
          const waiting = (await db.query(`select count(*)::int n from pg_stat_activity
            where wait_event_type = 'Lock' and query like '%create_customer_credit_movement%'`)).rows[0].n
          assert.equal(waiting, 1, 'la anulación espera a la resolución en curso')
          await a.query('commit')
          assert.equal((await annulment).error, null)
        } else if (round % 3 === 0) {
          await b.query('begin')
          assert.equal((await annul(evidence, superAdmin, b)).error, null)
          const resolution = resolveCreditTopupIncident(pgAdmin(a), { incidentId: id, actorId: admin, note: NOTE, method: 'credited_manually', movementId: evidence })
          await new Promise((resolve) => setTimeout(resolve, 200))
          await b.query('commit')
          assert.equal((await resolution).ok, false, `ronda ${round}: la resolución ve la anulación confirmada`)
        } else {
          await Promise.all([
            resolveCreditTopupIncident(pgAdmin(a), { incidentId: id, actorId: admin, note: NOTE, method: 'credited_manually', movementId: evidence }),
            annul(evidence, superAdmin, b),
          ])
        }
        const state = (await db.query(`select (resolved_at is not null) resolved from public.customer_credit_topup_payment_incidents where id = $1`, [id])).rows[0]
        const annulled = (await db.query("select count(*)::int n from public.customer_credit_movements where related_movement_id = $1 and movement_type in ('debit','expiration')", [evidence])).rows[0].n
        assert.equal(annulled, 1, `ronda ${round}: una sola anulación`)
        assert.equal(state.resolved, false, `ronda ${round}: nunca resuelta con evidencia anulada`)
        assert.equal(await bellOpen(id), true)
        const history = (await events('credit_topup_payment', id)).map((e) => e.action)
        assert.ok(history.length === 0 || JSON.stringify(history) === JSON.stringify(['resolved', 'reopened']), `ronda ${round}: ${history}`)
      }
    })

    await t.test('historial inmutable: ni service_role ni el dueño modifican, borran o vacían los eventos', async () => {
      const before = (await db.query('select count(*)::int n from public.financial_incident_events')).rows[0].n
      assert.ok(before > 0)
      assert.match(String(await rpcError(a.query("update public.financial_incident_events set note = 'cambiado por service role'"))), /permission denied|IMMUTABLE/)
      assert.match(String(await rpcError(a.query('delete from public.financial_incident_events'))), /permission denied|IMMUTABLE/)
      assert.match(String(await rpcError(db.query("update public.financial_incident_events set note = 'cambiado por el dueño'"))), /FINANCIAL_INCIDENT_HISTORY_IMMUTABLE/)
      assert.match(String(await rpcError(db.query('delete from public.financial_incident_events'))), /FINANCIAL_INCIDENT_HISTORY_IMMUTABLE/)
      assert.match(String(await rpcError(db.query('truncate public.financial_incident_events'))), /FINANCIAL_INCIDENT_HISTORY_IMMUTABLE/)
      const serviceRole = await connect()
      await serviceRole.query('set role service_role')
      assert.match(String(await rpcError(serviceRole.query("update public.financial_incident_events set note = 'cambiado por service role'"))), /permission denied/)
      assert.match(String(await rpcError(serviceRole.query('delete from public.financial_incident_events'))), /permission denied/)
      await serviceRole.query('reset role')
      assert.equal((await db.query('select count(*)::int n from public.financial_incident_events')).rows[0].n, before)
      const signatures = ['review_customer_credit_topup_incident(bigint,uuid,text)', 'resolve_customer_credit_topup_incident(bigint,uuid,text,text,jsonb)',
        'review_cancelled_order_reconciliation(bigint,uuid,text)']
      for (const signature of signatures) {
        const privileges = (await db.query(`select has_function_privilege('authenticated', 'public.${signature}', 'execute') a,
          has_function_privilege('anon', 'public.${signature}', 'execute') n`)).rows[0]
        assert.deepEqual(privileges, { a: false, n: false }, signature)
      }
      await db.query(win1252(migration(MIGRATION)))
      assert.equal((await db.query('select count(*)::int n from public.financial_incident_events')).rows[0].n, before, 'migración re-ejecutable sin perder historial')
    })
  } finally {
    warn.mock.restore(); error.mock.restore()
    await Promise.allSettled(clients.map((pg) => pg.end()))
    await stopIsolatedPostgres(server, databaseDir)
  }
})
