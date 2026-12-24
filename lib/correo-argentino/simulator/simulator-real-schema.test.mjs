// CA-03 — Migración del simulador sobre el esquema histórico REAL (baseline de producción versionado).
//
// Ejecutar:  npm run test:correo-sim:real-schema
//
// Qué hace, de forma reproducible y sin tocar nada existente:
//   1. Busca binarios PostgreSQL locales (≥ 17), en este orden:
//        a) BEYONIX_PG_BIN (mismo contrato que supabase/baselines/verify-production-schema.mjs),
//        b) `postgres` en el PATH,
//        c) el PostgreSQL embebido que ya trae el proyecto (@embedded-postgres, devDependency).
//      Si no hay ninguno, la prueba se OMITE con el diagnóstico (una omisión no es una aprobación).
//   2. Crea un cluster NUEVO con initdb en un directorio temporal propio (loopback, puerto libre,
//      trust sólo local). No acepta URL de conexión: no puede apuntar a una base existente ni remota.
//      Verifica que el servidor conectado es ese cluster (data_directory, 127.0.0.1, sin otras bases).
//   3. Restaura el baseline schema-only (SHA-256 verificado), aplica EN ORDEN, como rol `postgres`
//      (no superusuario, como en Supabase), todas las migraciones posteriores al baseline; la del
//      simulador exactamente una vez. Reaplicarla debe fallar sin efectos parciales.
//   4. Inventario y flujos reales vía rol de API (authenticator → service_role).
//   5. Detiene el cluster y borra SOLO su directorio temporal (BEYONIX_CA03_KEEP=1 lo conserva).
// Datos 100 % sintéticos. Sin servicios permanentes, sin configuración global, sin red externa.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import test from 'node:test'
import pg from 'pg'

import { deviationBasisPoints } from './calibration.ts'
import { defaultPackingConfig } from '../../packing/config.ts'
import { testDocument } from './fixtures.test-support.ts'
import { CORREO_SIM_MAX_AMOUNT_CENTS as MAX } from './types.ts'

const ROOT = process.cwd()
const SIM_MIGRATION = '20261221120000_correo_argentino_tariff_simulator.sql'
const BASELINE = join(ROOT, 'supabase', 'baselines', 'production-schema-2026-09-21.json')
const TEMP_PREFIX = 'beyonix-ca03-'
const ADMIN = '10000000-0000-4000-8000-000000000001'
const SUPER = '10000000-0000-4000-8000-000000000002'
const OPERATOR = '10000000-0000-4000-8000-000000000003'
const CUSTOMER = '10000000-0000-4000-8000-000000000004'
const TODAY = new Date().toISOString().slice(0, 10)
const METADATA = { name: 'PAQ.AR Rosario — prueba', validFrom: '2026-12-01', validUntil: null, source: 'Cotizador MiCorreo', verifiedOn: '2026-12-21', notes: null }
let counter = 0
const key = (prefix) => `${prefix}-${String(++counter).padStart(8, '0')}`
const quote = (value) => `"${value.replaceAll('"', '""')}"`
const literal = (value) => `'${value.replaceAll("'", "''")}'`
const exeName = (name) => name + (process.platform === 'win32' ? '.exe' : '')

/** Binarios PostgreSQL locales ≥ 17, o el motivo por el que no hay. */
async function findPostgres() {
  const tried = []
  const probe = (label, bin) => {
    const command = bin ? join(bin, exeName('postgres')) : 'postgres'
    if (bin && !existsSync(command)) { tried.push(`${label}: no existe ${command}`); return null }
    const result = spawnSync(command, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 20000 })
    if (result.error || result.status !== 0) { tried.push(`${label}: ${result.error?.message ?? result.stderr}`); return null }
    const major = Number(/(\d+)(?:\.\d+)?/.exec(result.stdout)?.[1])
    if (!(major >= 17)) { tried.push(`${label}: ${result.stdout.trim()} (se necesita ≥ 17)`); return null }
    return { label, bin, version: result.stdout.trim() }
  }
  if (process.env.BEYONIX_PG_BIN) {
    const found = probe('BEYONIX_PG_BIN', process.env.BEYONIX_PG_BIN)
    if (found) return found
  } else tried.push('BEYONIX_PG_BIN: sin definir')
  const fromPath = probe('PATH', '')
  if (fromPath) return fromPath
  // Mismo nombre de paquete que usa embedded-postgres (windows-x64, darwin-arm64, linux-x64, ...).
  const embeddedPlatform = `${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`
  try {
    // El paquete exporta las rutas absolutas de sus binarios.
    const binaries = await import(`@embedded-postgres/${embeddedPlatform}`)
    const embedded = dirname(binaries.postgres)
    const found = probe('@embedded-postgres (devDependency del proyecto)', embedded)
    if (found) return found
  } catch (error) {
    tried.push(`@embedded-postgres/${embeddedPlatform}: ${error.message}`)
  }
  return { missing: tried }
}

const freePort = () => new Promise((resolve, reject) => {
  const socket = createServer()
  socket.once('error', reject)
  socket.listen(0, '127.0.0.1', () => {
    const { port } = socket.address()
    socket.close(() => resolve(port))
  })
})

const postgres = await findPostgres()

test('CA-03: migración del simulador sobre el esquema histórico real (cluster local efímero)', { timeout: 30 * 60_000 }, async (t) => {
  if (postgres.missing) {
    t.skip(`OMITIDA (no aprobada): no hay PostgreSQL ≥ 17 local. Probado: ${postgres.missing.join(' | ')}. ` +
      'Instalá dependencias (npm ci trae @embedded-postgres) o definí BEYONIX_PG_BIN con el bin de PostgreSQL 17.')
    return
  }
  const run = (name, args) => {
    const result = spawnSync(postgres.bin ? join(postgres.bin, exeName(name)) : name, args, {
      encoding: 'utf8', windowsHide: true, timeout: 180000, ...(name === 'pg_ctl' ? { stdio: 'ignore' } : {}),
    })
    if (result.error) throw result.error
    assert.equal(result.status, 0, `${name}: ${result.stderr || result.stdout}`)
    return result.stdout
  }

  const metadata = JSON.parse(readFileSync(BASELINE, 'utf8'))
  const snapshot = readFileSync(join(dirname(BASELINE), metadata.schemaFile), 'utf8')
  assert.equal(createHash('sha256').update(snapshot).digest('hex'), metadata.sha256, 'baseline íntegro (SHA-256)')

  const cluster = realpathSync(mkdtempSync(join(tmpdir(), TEMP_PREFIX)))
  assert.deepEqual(readdirSync(cluster), [], 'directorio temporal recién creado y vacío')
  const dataDir = join(cluster, 'data')
  const port = await freePort()
  const clients = []
  let started = false
  const connect = async (user = 'baseline_owner') => {
    const client = new pg.Client({ host: '127.0.0.1', port, user, database: 'postgres' })
    await client.connect()
    clients.push(client)
    await client.query("set statement_timeout = '60s'")
    return client
  }
  const report = []
  const log = (line) => { report.push(line); t.diagnostic(line) }

  t.after(async () => {
    // Primero las conexiones: detener el servidor con clientes abiertos genera errores tardíos.
    for (const client of clients) await client.end().catch(() => undefined)
    // Limpieza: sólo el cluster y el directorio que creó esta prueba.
    if (started) {
      try { run('pg_ctl', ['-D', dataDir, '-m', 'fast', '-w', 'stop']) } catch { /* ya detenido */ }
    }
    writeFileSync(join(cluster, 'ca03-report.md'), report.join('\n'))
    const safe = dirname(cluster) === realpathSync(tmpdir()) && cluster.split(sep).at(-1).startsWith(TEMP_PREFIX)
    if (process.env.BEYONIX_CA03_KEEP === '1' || !safe) {
      t.diagnostic(`Evidencia conservada en ${cluster}`)
    } else {
      rmSync(cluster, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    }
  })

  run('initdb', ['-D', dataDir, '-U', 'baseline_owner', '-A', 'trust', '--encoding=UTF8', '--locale=C'])
  run('pg_ctl', ['-D', dataDir, '-l', join(cluster, 'postgres.log'), '-o', `-h 127.0.0.1 -p ${port} -c timezone=UTC -c listen_addresses=127.0.0.1`, '-w', 'start'])
  started = true
  const db = await connect()

  // --- Identidad: el servidor conectado es el cluster recién creado ------------------------
  const identity = (await db.query("select host(inet_server_addr()) addr, current_setting('data_directory') dir, version() v, (select count(*)::int from pg_database where datname not in ('postgres','template0','template1')) extra_dbs")).rows[0]
  log(`Servidor: ${identity.v} — binarios: ${postgres.version} [${postgres.label}]`)
  log(`Escucha 127.0.0.1:${port}; data_directory: ${identity.dir}`)
  assert.equal(identity.addr, '127.0.0.1')
  assert.equal(realpathSync(identity.dir), realpathSync(dataDir), 'data_directory es el del cluster efímero')
  assert.equal(identity.extra_dbs, 0)

  // --- Baseline (mismo procedimiento que verify-production-schema.mjs) ----------------------
  await db.query('drop schema public')
  const roleOptions = [['rolsuper', 'SUPERUSER'], ['rolinherit', 'INHERIT'], ['rolcreaterole', 'CREATEROLE'], ['rolcreatedb', 'CREATEDB'], ['rolcanlogin', 'LOGIN'], ['rolreplication', 'REPLICATION'], ['rolbypassrls', 'BYPASSRLS']]
  for (const role of metadata.roles) await db.query(`create role ${quote(role.rolname)} ${roleOptions.map(([field, sql]) => (role[field] ? '' : 'NO') + sql).join(' ')}`)
  for (const m of metadata.memberships) await db.query(`grant ${quote(m.role)} to ${quote(m.member)} with admin ${m.admin_option}, inherit ${m.inherit_option}, set ${m.set_option}`)
  const sql = snapshot.replace(/^\\(?:un)?restrict .*\r?\n/gm, '')
  const split = sql.indexOf('\nCREATE TYPE ')
  await db.query(sql.slice(0, split))
  await db.query('grant usage on schema public to public')
  const available = new Set((await db.query('select name from pg_available_extensions')).rows.map((row) => row.name))
  for (const ext of metadata.extensions.filter((e) => e.nspname === 'extensions')) {
    assert.ok(available.has(ext.extname), `extensión ${ext.extname} disponible en estos binarios`)
    await db.query(`create extension ${quote(ext.extname)} with schema ${quote(ext.nspname)} version ${literal(ext.extversion)}`)
  }
  await db.query(sql.slice(split))
  await db.query('alter database postgres owner to postgres')
  // Objeto de plataforma presente en todo proyecto Supabase y no incluido en el dump.
  await db.query('create publication supabase_realtime')
  await db.query('alter publication supabase_realtime owner to postgres')
  const tables = (await db.query("select count(*)::int n from pg_tables where schemaname in ('public','auth','storage')")).rows[0].n
  log(`Baseline restaurado: ${tables} tablas; stub de plataforma: publication supabase_realtime`)

  // --- Migraciones posteriores al baseline, en orden, como postgres --------------------------
  const applied = new Set(metadata.migrations)
  const files = readdirSync(join(ROOT, 'supabase', 'migrations')).filter((f) => f.endsWith('.sql')).sort()
  const lastBaseline = [...applied].sort().at(-1)
  const pending = files.filter((f) => f.slice(0, 14) > lastBaseline)
  assert.deepEqual(files.filter((f) => f.slice(0, 14) <= lastBaseline && !applied.has(f.slice(0, 14))), [], 'toda migración anterior al baseline está incluida en él')
  assert.equal(pending.filter((f) => f === SIM_MIGRATION).length, 1)
  log(`Migraciones posteriores al baseline (${lastBaseline}): ${pending.length}; última: ${pending.at(-1)}`)
  const migrator = await connect('postgres')
  await migrator.query('set search_path = "$user", public, extensions')
  const migrationFailures = []
  for (const file of pending) {
    try {
      await migrator.query(readFileSync(join(ROOT, 'supabase', 'migrations', file), 'utf8'))
    } catch (error) {
      await migrator.query('rollback').catch(() => undefined)
      migrationFailures.push(`${file}: ${error.message}`)
    }
  }

  await t.test(`las ${pending.length} migraciones posteriores al baseline se aplican como postgres sin errores`, () => {
    assert.deepEqual(migrationFailures, [])
  })

  await t.test('reaplicar la migración del simulador falla de forma atómica (sin efectos parciales)', async () => {
    const fingerprint = async () => (await db.query("select md5(string_agg(proname || prosrc, '|' order by proname)) f from pg_proc where proname ~ 'correo_sim'")).rows[0].f
    const before = await fingerprint()
    await assert.rejects(migrator.query(readFileSync(join(ROOT, 'supabase', 'migrations', SIM_MIGRATION), 'utf8')), /already exists/)
    await migrator.query('rollback').catch(() => undefined)
    assert.equal(await fingerprint(), before)
  })

  // --- Inventario ----------------------------------------------------------------------------
  const functions = (await db.query(`
    select p.proname, p.prosecdef secdef, coalesce(array_to_string(p.proconfig, ','), '') config,
      exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0 and a.privilege_type = 'EXECUTE') public_exec,
      has_function_privilege('anon', p.oid, 'execute') anon, has_function_privilege('authenticated', p.oid, 'execute') authn,
      has_function_privilege('service_role', p.oid, 'execute') service
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname ~ 'correo_sim' order by p.proname`)).rows
  log(`Funciones del simulador: ${functions.length}`)

  await t.test('funciones: ninguna ejecutable por PUBLIC/anon/authenticated; SECURITY DEFINER con search_path; RPC sólo service_role', () => {
    assert.deepEqual(functions.filter((f) => f.public_exec || f.anon || f.authn).map((f) => f.proname), [])
    assert.deepEqual(functions.filter((f) => f.secdef && !/search_path=/.test(f.config)).map((f) => f.proname), [])
    for (const name of ['correo_sim_update_settings', 'correo_sim_create_tariff_version', 'correo_sim_update_tariff_draft', 'correo_sim_set_tariff_status', 'correo_sim_activate_tariff', 'correo_sim_record_simulation', 'correo_sim_record_observation', 'correo_sim_query_observations']) {
      assert.ok(functions.find((f) => f.proname === name)?.service, name)
    }
    // Helper interno de la clave de escenario: ni siquiera service_role.
    assert.equal(functions.find((f) => f.proname === 'correo_sim_scenario_key')?.service, false)
  })

  await t.test('tablas: RLS activa, sin políticas ni privilegios para anon/authenticated', async () => {
    const rows = (await db.query(`
      select c.relname, c.relrowsecurity rls,
        (select count(*)::int from pg_policies p where p.schemaname = 'public' and p.tablename = c.relname) policies,
        has_table_privilege('anon', c.oid, 'select,insert,update,delete') anon,
        has_table_privilege('authenticated', c.oid, 'select,insert,update,delete') authn
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r' and c.relname like 'correo_sim%' order by 1`)).rows
    assert.deepEqual(rows.map((row) => row.relname), ['correo_sim_observations', 'correo_sim_settings', 'correo_sim_simulations', 'correo_sim_tariff_versions'])
    for (const row of rows) {
      assert.equal(row.rls, true, row.relname)
      assert.equal(row.policies, 0, row.relname)
      assert.equal(row.anon, false, row.relname)
      assert.equal(row.authn, false, row.relname)
    }
  })

  await t.test('dependencias externas reales: profiles.rol, audit_logs y auth.users con las columnas usadas', async () => {
    const cols = (await db.query("select table_schema||'.'||table_name||'.'||column_name c from information_schema.columns where (table_schema,table_name) in (('public','profiles'),('public','audit_logs'),('auth','users'))")).rows.map((r) => r.c)
    for (const c of ['public.profiles.id', 'public.profiles.rol', 'public.audit_logs.table_name', 'public.audit_logs.action', 'public.audit_logs.record_id', 'public.audit_logs.actor_user_id', 'public.audit_logs.before_data', 'public.audit_logs.after_data', 'auth.users.id']) assert.ok(cols.includes(c), c)
  })

  // --- Datos sintéticos y rol de API ----------------------------------------------------------
  await db.query('set search_path = "$user", public, extensions')
  await db.query("set request.jwt.claim.role = 'service_role'")
  for (const [id, email, rol] of [[ADMIN, 'sim-admin@example.invalid', 'admin'], [SUPER, 'sim-super@example.invalid', 'super_admin'], [OPERATOR, 'sim-op@example.invalid', 'operador'], [CUSTOMER, 'sim-cliente@example.invalid', 'cliente']]) {
    await db.query('insert into auth.users(id, email, raw_user_meta_data) values ($1, $2, $3)', [id, email, { nombre: 'Prueba técnica Ñandú' }])
    await db.query('update public.profiles set rol = $2 where id = $1', [id, rol])
  }
  // Igual que PostgREST: authenticator → set role service_role + claims.
  const api = async () => {
    const client = await connect('authenticator')
    await client.query('set role service_role')
    await client.query(`set request.jwt.claims = '{"role":"service_role"}'`)
    await client.query("set request.jwt.claim.role = 'service_role'")
    return client
  }
  const svc = await api()
  const createTariff = async (client, actor = ADMIN) => (await client.query(
    'select to_jsonb(public.correo_sim_create_tariff_version($1, $2, $3, $4::jsonb, $5::jsonb, $6)) as r',
    [actor, 'new', null, JSON.stringify(METADATA), JSON.stringify(testDocument()), key('tariff')],
  )).rows[0].r
  const setStatus = async (client, id, rowVersion, status) => (await client.query('select to_jsonb(public.correo_sim_set_tariff_status($1, $2, $3, $4)) as r', [ADMIN, id, rowVersion, status])).rows[0].r
  const setMode = async (client, mode, rowVersion) => (await client.query('select to_jsonb(public.correo_sim_update_settings($1, $2, $3, null)) as r', [ADMIN, rowVersion, mode])).rows[0].r
  const payload = (overrides = {}) => ({
    status: 'quoted', service: 'paqar_clasico', deliveryMode: 'home', zone: { code: 'Z2', name: 'Zona 2' }, rateRuleId: 'r2',
    declaredValueCents: 5_900_000, subtotalCents: 5_900_000,
    parcel: { realWeightG: 1800, volumetricWeightG: 2880, billableWeightG: 2880, volumeCm3: 14400 },
    price: { carrierCostCents: 1_250_000, logisticCostCents: 1_250_000, bonusCents: 0, customerAmountCents: 1_250_000 },
    input: { simulationMode: 'manual', originCode: 'ros-17', quoteDate: TODAY, engineVersion: 2, destination: { provinceCode: 'C', postalCode: '1193', locality: 'CABA' } },
    ...overrides,
  })
  let tariffId = ''
  const record = (client, simulation, observation = null, idem = key('sim'), rerunOf = null) => client.query(
    'select public.correo_sim_record_simulation($1, $2, $3, $4, $5::jsonb, $6::jsonb) as r',
    [ADMIN, idem, tariffId, rerunOf, JSON.stringify(simulation), observation === null ? null : JSON.stringify(observation)],
  ).then((result) => result.rows[0].r)
  const observe = (client, simulationId, observation, idem = key('obs')) => client.query(
    'select to_jsonb(public.correo_sim_record_observation($1, $2, $3, $4::jsonb)) as r', [ADMIN, idem, simulationId, JSON.stringify(observation)],
  ).then((result) => result.rows[0].r)
  const queryObservations = (client, filters, cursor = null, limit = 200) => client.query(
    'select public.correo_sim_query_observations($1::jsonb, $2, $3::jsonb) as r', [JSON.stringify(filters), limit, cursor === null ? null : JSON.stringify(cursor)],
  ).then((result) => result.rows[0].r)
  const counts = async () => (await db.query('select (select count(*)::int from correo_sim_simulations) s, (select count(*)::int from correo_sim_observations) o, (select count(*)::int from audit_logs) a')).rows[0]
  // Cada observación sintética con fuente distinta (no son duplicados accidentales).
  const obs = (amount, observedOn = '2026-12-01', extra = {}) => ({ observedAmountCents: amount, observedOn, source: `Sintético ${key('src')}`, ...extra })

  await t.test('anon y authenticated no pueden ejecutar RPC ni leer tablas', async () => {
    for (const role of ['anon', 'authenticated']) {
      const client = await connect('authenticator')
      await client.query(`set role ${role}`)
      await assert.rejects(client.query("select public.correo_sim_query_observations('{}'::jsonb, 10, null)"), /permission denied/)
      await assert.rejects(client.query("select public.correo_sim_update_settings($1, 1, 'simulation', null)", [ADMIN]), /permission denied/)
      await assert.rejects(client.query('select * from public.correo_sim_tariff_versions'), /permission denied/)
    }
  })

  await t.test('flujo real: tarifa → publicación (exige MiCorreo) → modo simulación; MANUAL/API bloqueados; auditoría', async () => {
    await assert.rejects(createTariff(svc, OPERATOR), /FORBIDDEN/)
    await assert.rejects(createTariff(svc, CUSTOMER), /FORBIDDEN/)
    const draft = await createTariff(svc)
    const published = await setStatus(svc, draft.id, draft.row_version, 'published')
    assert.equal(published.status, 'published')
    tariffId = published.id
    const settings = await setMode(svc, 'simulation', 1)
    assert.equal(settings.mode, 'simulation')
    await assert.rejects(setMode(svc, 'manual', settings.row_version), /CORREO_SIM/)
    await assert.rejects(setMode(svc, 'api', settings.row_version), /CORREO_SIM/)
    assert.ok((await db.query("select count(*)::int n from audit_logs where table_name like 'correo_sim%'")).rows[0].n >= 3)
  })

  await t.test('idempotencia: misma clave y contenido = replay; mismo contenido con otra clave no duplica observaciones sin confirmar', async () => {
    const idem = key('idem')
    const first = await record(svc, payload(), null, idem)
    const second = await record(svc, payload(), null, idem)
    assert.equal(second.simulation.id, first.simulation.id)
    assert.equal(second.replayed, true)
    await assert.rejects(record(svc, payload({ declaredValueCents: 1 }), null, idem), /IDEMPOTENCY_PAYLOAD_MISMATCH/)
  })

  await t.test('rollback: si audit_logs falla no queda simulación, observación ni auditoría parcial', async () => {
    await db.query(`create function public.lab_fail_audit() returns trigger language plpgsql as $$ begin
      if new.table_name like 'correo_sim%' then raise exception 'LAB_AUDIT_FAILURE'; end if; return new; end $$`)
    await db.query('create trigger lab_fail_audit before insert on public.audit_logs for each row execute function public.lab_fail_audit()')
    try {
      const before = await counts()
      await assert.rejects(record(svc, payload(), obs(1_178_500)), /LAB_AUDIT_FAILURE/)
      await assert.rejects(setMode(svc, 'disabled', 2), /LAB_AUDIT_FAILURE/)
      await assert.rejects(createTariff(svc), /LAB_AUDIT_FAILURE/)
      assert.deepEqual(await counts(), before)
    } finally {
      await db.query('drop trigger lab_fail_audit on public.audit_logs; drop function public.lab_fail_audit()')
    }
  })

  await t.test('CA-06: desvío bigint igual a TypeScript en extremos; inválidos rechazados sin efectos', async () => {
    for (const [carrier, observed] of [[MAX, 1], [1, MAX], [1, 1], [MAX, MAX], [30_000_000, 100], [1_250_000, 1_178_500], [1, 3], [3, 2]]) {
      const saved = await record(svc, payload({ price: { carrierCostCents: carrier, logisticCostCents: carrier, bonusCents: 0, customerAmountCents: carrier } }), obs(observed))
      assert.equal(Number(saved.observation.deviation_bp), deviationBasisPoints(carrier - observed, observed), `${carrier}/${observed}`)
    }
    const before = await counts()
    await assert.rejects(record(svc, payload(), obs(0)), /CORREO_SIM_INVALID_OBSERVATION/)
    await assert.rejects(record(svc, payload({ price: { carrierCostCents: MAX + 1, logisticCostCents: MAX + 1, bonusCents: 0, customerAmountCents: MAX + 1 } })), /violates|CORREO_SIM/)
    assert.deepEqual(await counts(), before)
  })

  await t.test('H-04: clave de escenario, duplicado accidental (409), repetición confirmada y cotización nueva legítima', async () => {
    const scenario = payload({ input: { ...payload().input, destination: { provinceCode: 'M', postalCode: '5500', locality: 'Mendoza' } } })
    const first = await record(svc, scenario, { observedAmountCents: 1_333_300, observedOn: '2026-12-15', source: 'Cotizador MiCorreo' })
    assert.match(first.observation.scenario_key, /^[0-9a-f]{32}$/)
    assert.equal(first.observation.repeat_of_observation_id, null)
    const before = await counts()
    // B) Mismo escenario, fecha, importe y fuente (sin distinguir mayúsculas) con otra clave → advertencia, nada se guarda.
    await assert.rejects(record(svc, scenario, { observedAmountCents: 1_333_300, observedOn: '2026-12-15', source: 'cotizador micorreo' }), /CORREO_SIM_OBSERVATION_POSSIBLE_DUPLICATE/)
    await assert.rejects(observe(svc, first.simulation.id, { observedAmountCents: 1_333_300, observedOn: '2026-12-15', source: 'Cotizador MiCorreo' }), /POSSIBLE_DUPLICATE/)
    assert.deepEqual(await counts(), before)
    // Repetición confirmada → enlazada al original.
    const repeat = await observe(svc, first.simulation.id, { observedAmountCents: 1_333_300, observedOn: '2026-12-15', source: 'Cotizador MiCorreo', confirmRepeat: true })
    assert.equal(repeat.repeat_of_observation_id, first.observation.id)
    // C) Cotización nueva legítima: otra fecha / mismo importe con otro paquete → se permite.
    await observe(svc, first.simulation.id, { observedAmountCents: 1_333_300, observedOn: '2026-12-16', source: 'Cotizador MiCorreo' })
    await record(svc, { ...scenario, parcel: { ...scenario.parcel, realWeightG: 2500 } }, { observedAmountCents: 1_333_300, observedOn: '2026-12-15', source: 'Cotizador MiCorreo' })
    const result = await queryObservations(svc, { postalCode: '5500' })
    assert.deepEqual(result.repetitions, { total: 4, originals: 3, confirmedRepeats: 1, possibleDuplicates: 0, scenarios: 2 })
    assert.equal(result.weighted.scenarioCount, 2)
  })

  await t.test('H-03: filtros y cursores inválidos se rechazan con código propio antes de cualquier cast', async () => {
    for (const filters of [{ tariffVersionId: 'no-uuid' }, { from: '2026-02-30' }, { from: '2026-12-10', to: '2026-12-01' }, { provinceCode: "C'; drop table x; --" }, { desconocido: 1 }]) {
      await assert.rejects(queryObservations(svc, filters), /CORREO_SIM_INVALID_FILTERS|CORREO_SIM_INVALID_DATE/, JSON.stringify(filters))
    }
    for (const cursor of [{ observedOn: '2026-13-01', createdAt: '2026-12-01T00:00:00Z', id: ADMIN }, { observedOn: '2026-12-01', createdAt: 'ayer', id: ADMIN }, { observedOn: '2026-12-01', createdAt: '2026-12-01T00:00:00Z', id: 'x' }]) {
      await assert.rejects(queryObservations(svc, {}, cursor), /CORREO_SIM_INVALID_CURSOR/, JSON.stringify(cursor))
    }
  })

  await t.test('CA-04: 1.005 registros por la RPC; coincidencias después de la fila 1.000; paginación sin duplicados; métricas sobre todo el conjunto', async () => {
    for (let i = 0; i < 1000; i++) await record(svc, payload(), obs(1_000_000 + i, '2026-12-10'))
    const far = payload({ input: { ...payload().input, destination: { provinceCode: 'Z', postalCode: '9400', locality: 'Ñuñoa Viejá' } } })
    for (let i = 0; i < 5; i++) await record(svc, far, obs(1_200_000 + i, '2021-01-01'))
    const all = async (filters) => {
      let page = await queryObservations(svc, filters)
      const first = page
      const ids = page.rows.map((r) => r.id)
      while (page.nextCursor) { page = await queryObservations(svc, filters, page.nextCursor); ids.push(...page.rows.map((r) => r.id)) }
      return { ids, total: first.total, metrics: first.metrics, repetitions: first.repetitions }
    }
    const everything = await all({})
    const expected = (await db.query('select count(*)::int n, round(avg(abs(difference_cents)))::bigint mae from correo_sim_observations')).rows[0]
    assert.equal(everything.total, expected.n)
    assert.equal(new Set(everything.ids).size, expected.n)
    assert.equal(everything.metrics.count, expected.n)
    assert.equal(everything.metrics.meanAbsoluteErrorCents, Number(expected.mae))
    assert.equal(everything.repetitions.total, expected.n)
    for (const filters of [{ postalCode: '9400' }, { locality: 'nunoa vieja' }, { provinceCode: 'Z' }, { to: '2021-12-31' }]) {
      const result = await all(filters)
      assert.equal(result.total, 5, JSON.stringify(filters))
      assert.equal(result.ids.length, 5)
    }
  })

  await t.test('CA-02: comparación enlazada con kind/fecha/engine_version; la original no cambia', async () => {
    const original = (await record(svc, payload())).simulation
    const frozen = JSON.stringify((await db.query('select to_jsonb(s) j from correo_sim_simulations s where id = $1', [original.id])).rows[0].j)
    await assert.rejects(record(svc, payload(), null, key('cmp'), original.id), /CORREO_SIM_COMPARISON_MISMATCH/)
    const comparison = (await record(svc, payload({ comparison: { originalSimulationId: original.id, comparisonDate: TODAY } }), null, key('cmp'), original.id)).simulation
    assert.equal(comparison.kind, 'comparison')
    assert.equal(comparison.rerun_of_simulation_id, original.id)
    assert.equal(comparison.engine_version, 2)
    assert.equal(JSON.stringify((await db.query('select to_jsonb(s) j from correo_sim_simulations s where id = $1', [original.id])).rows[0].j), frozen)
  })

  await t.test('historial inmutable (UPDATE/DELETE rechazados también para service_role y el dueño)', async () => {
    await assert.rejects(svc.query("update correo_sim_simulations set zone_code = 'X'"), /permission denied|CORREO_SIM/)
    await assert.rejects(svc.query('delete from correo_sim_observations'), /permission denied|CORREO_SIM/)
    await assert.rejects(db.query("update correo_sim_simulations set zone_code = 'X'"), /CORREO_SIM/)
    await assert.rejects(db.query('delete from correo_sim_observations'), /CORREO_SIM/)
  })

  await t.test('concurrencia: misma clave en paralelo → una sola fila; duplicado accidental en paralelo → uno solo; confirmaciones simultáneas enlazadas al original', async () => {
    const [a, b] = [await api(), await api()]
    const idem = key('race')
    const before = await counts()
    const race = obs(1_100_000)
    const [x, y] = await Promise.all([record(a, payload(), race, idem), record(b, payload(), race, idem)])
    assert.equal(x.simulation.id, y.simulation.id)
    assert.deepEqual([x.replayed, y.replayed].sort(), [false, true])
    const after = await counts()
    assert.equal(after.s - before.s, 1)
    assert.equal(after.o - before.o, 1)

    const sim = (await record(svc, payload({ input: { ...payload().input, destination: { provinceCode: 'S', postalCode: '2000', locality: 'Rosario' } } }))).simulation
    const same = { observedAmountCents: 1_234_000, observedOn: '2026-12-01', source: 'Carrera' }
    const settled = await Promise.allSettled([observe(a, sim.id, same), observe(b, sim.id, same)])
    assert.equal(settled.filter((r) => r.status === 'fulfilled').length, 1)
    assert.match(String(settled.find((r) => r.status === 'rejected').reason?.message), /POSSIBLE_DUPLICATE/)
    const original = settled.find((r) => r.status === 'fulfilled').value
    const confirmed = await Promise.all([observe(a, sim.id, { ...same, confirmRepeat: true }), observe(b, sim.id, { ...same, confirmRepeat: true })])
    assert.deepEqual(confirmed.map((row) => row.repeat_of_observation_id), [original.id, original.id])
  })

  await t.test('embalaje: tabla vacía tras migrar, guardado con versión, reintento idempotente y dos administradores a la vez', async () => {
    const [a, b] = [await api(), await api()]
    const save = (client, actor, version, document) => client.query('select public.packing_sim_save_config($1, $2, $3::jsonb) v', [actor, version, JSON.stringify(document)]).then((result) => result.rows[0].v)
    const row = async () => (await a.query('select document, row_version from public.packing_sim_config')).rows
    assert.deepEqual(await row(), [{ document: {}, row_version: 1 }])
    const first = defaultPackingConfig()
    assert.equal(await save(a, ADMIN, 1, first), 2)
    assert.equal(await save(a, ADMIN, 1, first), 2, 'reintento')
    const [mine, theirs] = [{ ...first, boxes: first.boxes.slice(1) }, { ...first, boxes: first.boxes.slice(2) }]
    const settled = await Promise.allSettled([save(a, ADMIN, 2, mine), save(b, SUPER, 2, theirs)])
    assert.equal(settled.filter((result) => result.status === 'fulfilled').length, 1)
    assert.match(String(settled.find((result) => result.status === 'rejected').reason?.message), /PACKING_VERSION_CONFLICT/)
    assert.equal((await row())[0].row_version, 3)
    await assert.rejects(save(a, OPERATOR, 3, first), /FORBIDDEN/)
    await assert.rejects(save(a, ADMIN, 3, { ...first, schemaVersion: 1 }), /document_check/)
    assert.equal((await db.query("select count(*)::int n from public.audit_logs where table_name = 'packing_sim_config'")).rows[0].n, 2)
  })

  await t.test('aislamiento: ninguna función del simulador referencia tablas comerciales', async () => {
    const commercial = /\b(ordenes|order_items|productos|producto_variantes|carritos?|payments?|mercado_pago|stock_movements|customer_balance|arca_|shipments|despachos|order_claims)\b/
    const bodies = (await db.query("select proname, prosrc from pg_proc where proname ~ 'correo_sim'")).rows
    assert.deepEqual(bodies.filter((r) => commercial.test(r.prosrc)).map((r) => r.proname), [])
  })
})
