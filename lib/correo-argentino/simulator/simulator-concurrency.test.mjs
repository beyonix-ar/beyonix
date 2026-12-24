import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createIsolatedPostgres, stopIsolatedPostgres } from '../../fixtures/isolated-postgres.mjs'

// Simulador de Correo Argentino con dos backends PostgreSQL reales: dos Admin
// editando el mismo borrador, creando versiones de la misma familia o
// cambiando la configuración al mismo tiempo. Exactamente uno gana; el otro
// recibe un conflicto explícito y nada se pisa en silencio.

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const MIGRATION = '../../../supabase/migrations/20261221120000_correo_argentino_tariff_simulator.sql'
const ACTIVATION_MIGRATION = '../../../supabase/migrations/20261224120000_correo_sim_activate_tariff.sql'
const ADMIN = '10000000-0000-4000-8000-000000000001'
const OTHER_ADMIN = '10000000-0000-4000-8000-000000000002'

const FIXTURE = `
  create role anon; create role authenticated; create role service_role;
  create schema auth;
  create table auth.users (id uuid primary key);
  create function auth.role() returns text language sql stable as $$
    select coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), 'service_role') $$;
  create table public.profiles (id uuid primary key, rol text not null, email text);
  create table public.audit_logs (id bigserial primary key, table_name text not null,
    action text not null check (action in ('INSERT', 'UPDATE', 'DELETE')), record_id text,
    actor_user_id uuid, actor_email text, before_data jsonb, after_data jsonb,
    created_at timestamptz not null default now());
`

// Documento mínimo válido (importes ficticios, sólo para la prueba).
const rate = (id, base) => ({
  id, zoneCode: 'Z1', service: 'paqar_clasico', deliveryMode: 'home', minWeightG: 0, maxWeightG: 5000,
  minVolumeCm3: null, maxVolumeCm3: null, baseCents: base, extraPerKgCents: 0, extraFromWeightG: null,
  fixedSurchargeCents: 0, percentSurchargeBp: 0, additionalCostCents: 0, minDays: 2, maxDays: 5, active: true, notes: null,
})
const documentWith = (base) => ({
  schemaVersion: 1,
  origin: { code: 'ros-17', label: 'Rosario 17', postalCode: '2000', provinceCode: 'S' },
  zones: [{ code: 'Z1', name: 'Zona 1', description: null }],
  geoRules: [{ id: 'g1', kind: 'province', effect: 'include', zoneCode: 'Z1', provinceCode: 'C', locality: null, postalCode: null, postalFrom: null, postalTo: null, originCode: null, notes: null }],
  rates: [rate('r1', base)],
  packaging: {
    volumetricDivisor: 5000, billableWeightMethod: 'max_real_volumetric', extraPackaging: 'never', extraPackagingWeightG: 0,
    extraLengthCm: 0, extraWidthCm: 0, extraHeightCm: 0, volumetricAdjustmentBp: 10000, roundingMethod: 'none', roundingStepG: 1,
    minBillableWeightG: 0, maxWeightG: 50000, maxSideCm: 200, maxSidesSumCm: 300, serviceLimits: {}, boxSelection: 'none', boxes: [],
  },
  insurance: { mode: 'none', percentBp: 0, minCents: 0, maxCents: null },
  multiParcelPolicy: 'unsupported',
})
const METADATA = JSON.stringify({ name: 'Tarifa concurrente', validFrom: '2026-12-01', validUntil: null, source: null, verifiedOn: null, notes: null })

test('simulador Correo Argentino: escrituras concurrentes reales', { timeout: 180000 }, async (t) => {
  const { server, databaseDir } = await createIsolatedPostgres('beyonix-correo-sim-pg')
  const clients = []
  const connect = async () => {
    const client = server.getPgClient('postgres', '127.0.0.1')
    await client.connect()
    clients.push(client)
    await client.query("set statement_timeout = '10s'")
    return client
  }
  try {
    await server.initialise(); await server.start()
    const db = await connect()
    await db.query(FIXTURE)
    await db.query(read(MIGRATION))
    await db.query(read(ACTIVATION_MIGRATION))
    await db.query(`insert into profiles values ('${ADMIN}', 'admin', null), ('${OTHER_ADMIN}', 'super_admin', null)`)
    const [a, b] = [await connect(), await connect()]

    const created = (await db.query(
      'select to_jsonb(correo_sim_create_tariff_version($1, $2, null, $3::jsonb, $4::jsonb, $5)) as r',
      [ADMIN, 'new', METADATA, JSON.stringify(documentWith(100000)), 'concurrency-create-1'],
    )).rows[0].r

    await t.test('dos Admin guardan el mismo borrador con la misma versión: gana uno', async () => {
      const update = (client, actor, base) => client.query(
        'select (correo_sim_update_tariff_draft($1, $2, 1, $3::jsonb, $4::jsonb)).row_version',
        [actor, created.id, METADATA, JSON.stringify(documentWith(base))],
      )
      const results = await Promise.allSettled([update(a, ADMIN, 111111), update(b, OTHER_ADMIN, 222222)])
      const fulfilled = results.filter((result) => result.status === 'fulfilled')
      const rejected = results.filter((result) => result.status === 'rejected')
      assert.equal(fulfilled.length, 1)
      assert.equal(rejected.length, 1)
      assert.match(String(rejected[0].reason?.message), /CORREO_SIM_VERSION_CONFLICT/)
      const { rows } = await db.query('select row_version, document from correo_sim_tariff_versions where id = $1', [created.id])
      assert.equal(rows[0].row_version, 2)
      assert.ok([111111, 222222].includes(rows[0].document.rates[0].baseCents))
      const audits = await db.query("select count(*)::int as n from audit_logs where table_name = 'correo_sim_tariff_versions' and action = 'UPDATE'")
      assert.equal(audits.rows[0].n, 1)
    })

    await t.test('versiones simultáneas de la misma familia reciben números distintos', async () => {
      const current = (await db.query('select row_version from correo_sim_tariff_versions where id = $1', [created.id])).rows[0]
      await db.query('select correo_sim_set_tariff_status($1, $2, $3, $4)', [ADMIN, created.id, current.row_version, 'published'])
      const version = (client, actor, key) => client.query(
        'select (correo_sim_create_tariff_version($1, $2, $3, $4::jsonb, null, $5)).version_number as n',
        [actor, 'new_version', created.id, METADATA, key],
      )
      const results = await Promise.all([version(a, ADMIN, 'concurrency-version-a'), version(b, OTHER_ADMIN, 'concurrency-version-b')])
      assert.deepEqual(results.map((result) => result.rows[0].n).sort(), [2, 3])
    })

    await t.test('doble envío con la misma clave crea una sola versión', async () => {
      const submit = (client) => client.query(
        'select (correo_sim_create_tariff_version($1, $2, $3, $4::jsonb, null, $5)).id',
        [ADMIN, 'duplicate', created.id, METADATA, 'concurrency-double-submit'],
      )
      const [first, second] = await Promise.all([submit(a), submit(b)])
      assert.equal(first.rows[0].id, second.rows[0].id)
      const { rows } = await db.query("select count(*)::int as n from correo_sim_tariff_versions where creation_idempotency_key = 'concurrency-double-submit'")
      assert.equal(rows[0].n, 1)
    })

    await t.test('configuración concurrente: gana uno, el otro ve conflicto', async () => {
      const update = (client, actor, mode) => client.query('select correo_sim_update_settings($1, 1, $2, null)', [actor, mode])
      const results = await Promise.allSettled([update(a, ADMIN, 'simulation'), update(b, OTHER_ADMIN, 'disabled')])
      assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1)
      assert.match(String(results.find((result) => result.status === 'rejected')?.reason?.message), /CORREO_SIM_VERSION_CONFLICT/)
      const { rows } = await db.query('select row_version from correo_sim_settings')
      assert.equal(rows[0].row_version, 2)
    })

    // Generar y activar: publicar, elegir como vigente y activar en una transacción.
    const settingsRow = async () => (await db.query('select mode, active_tariff_version_id as active, row_version as v from correo_sim_settings')).rows[0]
    const newDraft = async (key) => (await db.query(
      'select to_jsonb(correo_sim_create_tariff_version($1, $2, null, $3::jsonb, $4::jsonb, $5)) as r', [ADMIN, 'new', METADATA, JSON.stringify(documentWith(100000)), key],
    )).rows[0].r
    const activate = (client, actor, tariff, settingsVersion) => client.query('select (correo_sim_activate_tariff($1, $2, $3, $4)).row_version as v', [actor, tariff.id, tariff.row_version, settingsVersion])

    await t.test('activación en doble clic: las dos responden igual y se escribe una sola vez', async () => {
      const draft = await newDraft('activation-double')
      const before = await settingsRow()
      const [first, second] = await Promise.all([activate(a, ADMIN, draft, before.v), activate(b, ADMIN, draft, before.v)])
      assert.equal(first.rows[0].v, second.rows[0].v)
      assert.deepEqual(await settingsRow(), { mode: 'simulation', active: draft.id, v: before.v + 1 })
    })

    await t.test('dos Admin activan tarifarios distintos: gana uno y el otro borrador queda intacto', async () => {
      const [one, two] = [await newDraft('activation-one'), await newDraft('activation-two')]
      const before = await settingsRow()
      const results = await Promise.allSettled([activate(a, ADMIN, one, before.v), activate(b, OTHER_ADMIN, two, before.v)])
      assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1)
      assert.match(String(results.find((result) => result.status === 'rejected')?.reason?.message), /CORREO_SIM_VERSION_CONFLICT/)
      const [winner, loser] = results[0].status === 'fulfilled' ? [one, two] : [two, one]
      const after = await settingsRow()
      assert.deepEqual(after, { mode: 'simulation', active: winner.id, v: before.v + 1 })
      const { rows } = await db.query('select status, row_version from correo_sim_tariff_versions where id = $1', [loser.id])
      assert.deepEqual(rows[0], { status: 'draft', row_version: loser.row_version })
    })

    await t.test('activar mientras otro publica el mismo borrador: nunca queda a medias', async () => {
      const draft = await newDraft('activation-vs-publish')
      const before = await settingsRow()
      const publish = b.query('select correo_sim_set_tariff_status($1, $2, $3, $4)', [OTHER_ADMIN, draft.id, draft.row_version, 'published'])
      const [activated] = await Promise.allSettled([activate(a, ADMIN, draft, before.v), publish])
      const after = await settingsRow()
      const { rows } = await db.query('select status from correo_sim_tariff_versions where id = $1', [draft.id])
      assert.equal(rows[0].status, 'published')
      if (activated.status === 'fulfilled') assert.equal(after.active, draft.id)
      else assert.deepEqual(after, before, 'si pierde, sigue vigente el anterior')
    })

    await t.test('si falla en el medio, la publicación se deshace y sigue el vigente anterior', async () => {
      const draft = await newDraft('activation-failure')
      const before = await settingsRow()
      await db.query(`create function fail_settings() returns trigger language plpgsql as $f$ begin raise exception 'FALLA_INTERMEDIA'; end $f$;
        create trigger fail_settings before update on correo_sim_settings for each row execute function fail_settings()`)
      try { await assert.rejects(activate(a, ADMIN, draft, before.v), /FALLA_INTERMEDIA/) } finally { await db.query('drop trigger fail_settings on correo_sim_settings; drop function fail_settings()') }
      assert.deepEqual(await settingsRow(), before)
      assert.equal((await db.query('select status from correo_sim_tariff_versions where id = $1', [draft.id])).rows[0].status, 'draft')
      assert.equal((await activate(a, ADMIN, draft, before.v)).rows[0].v, before.v + 1, 'se puede reintentar')
    })

    await t.test('observaciones equivalentes concurrentes (H-04): una se guarda, la otra recibe la advertencia', async () => {
      const settings = (await db.query('select row_version, mode from correo_sim_settings')).rows[0]
      if (settings.mode !== 'simulation') await db.query('select correo_sim_update_settings($1, $2, $3, null)', [ADMIN, settings.row_version, 'simulation'])
      const today = (await db.query('select current_date::text as d')).rows[0].d
      const payload = {
        status: 'quoted', service: 'paqar_clasico', deliveryMode: 'home', zone: { code: 'Z1', name: 'Zona 1' }, rateRuleId: 'r1',
        declaredValueCents: 5900000, subtotalCents: 5900000,
        parcel: { realWeightG: 1800, volumetricWeightG: 2880, billableWeightG: 2880, volumeCm3: 14400, dims: [30, 30, 16] },
        price: { carrierCostCents: 1250000, logisticCostCents: 1250000, bonusCents: 0, customerAmountCents: 1250000 },
        input: { simulationMode: 'manual', originCode: 'ros-17', quoteDate: today, engineVersion: 2, destination: { provinceCode: 'C', postalCode: '1193', locality: 'CABA' } },
      }
      const simulation = (await db.query(
        'select correo_sim_record_simulation($1, $2, $3, null, $4::jsonb, null) as r',
        [ADMIN, 'concurrency-sim-obs', created.id, JSON.stringify(payload)],
      )).rows[0].r.simulation
      const observation = (extra = {}) => JSON.stringify({ observedAmountCents: 1178500, observedOn: today, source: 'Cotizador MiCorreo', ...extra })
      const record = (client, key, extra) => client.query(
        'select to_jsonb(correo_sim_record_observation($1, $2, $3, $4::jsonb)) as r', [ADMIN, key, simulation.id, observation(extra)],
      )
      const blocked = async (promise) => {
        // La segunda transacción espera el candado (no terminó) mientras la primera sigue abierta.
        const outcome = await Promise.race([promise.then(() => 'done', () => 'done'), new Promise((resolve) => setTimeout(() => resolve('waiting'), 300))])
        assert.equal(outcome, 'waiting')
      }

      // Claves distintas, cotización equivalente, transacciones solapadas.
      await a.query('begin')
      const first = (await record(a, 'concurrency-obs-a')).rows[0].r
      const second = record(b, 'concurrency-obs-b')
      await blocked(second)
      await a.query('commit')
      await assert.rejects(second, /CORREO_SIM_OBSERVATION_POSSIBLE_DUPLICATE/)

      // Misma clave, transacciones solapadas: un solo registro, la segunda lo reutiliza.
      await a.query('begin')
      const retryA = (await record(a, 'concurrency-obs-same', { observedOn: today, source: 'Reintento' })).rows[0].r
      const retryB = record(b, 'concurrency-obs-same', { observedOn: today, source: 'Reintento' })
      await blocked(retryB)
      await a.query('commit')
      assert.equal((await retryB).rows[0].r.id, retryA.id)

      // Dos repeticiones confirmadas simultáneas: ambas se guardan y apuntan a la original.
      const repeats = await Promise.all([record(a, 'concurrency-rep-a', { confirmRepeat: true }), record(b, 'concurrency-rep-b', { confirmRepeat: true })])
      assert.deepEqual(repeats.map((result) => result.rows[0].r.repeat_of_observation_id), [first.id, first.id])

      const { rows } = await db.query('select count(*)::int as n from correo_sim_observations where simulation_id = $1', [simulation.id])
      assert.equal(rows[0].n, 4)
    })
  } finally {
    for (const client of clients) await client.end().catch(() => {})
    await stopIsolatedPostgres(server, databaseDir)
  }
})
