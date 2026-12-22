import assert from "node:assert/strict"
import test from "node:test"

import { ADMIN, CUSTOMER, createTariff, key, METADATA, MIGRATION, OPERATOR, publishedTariff, read, setMode, setStatus, setup, simulationPayload, SUPER, TODAY, type Row } from "./db.test-support.ts"
import { testDocument } from "./fixtures.test-support.ts"
import { createEmptyTariffDocument } from "./validation.ts"

// Migración real del simulador sobre PGlite: permisos, modos bloqueados,
// versiones inmutables, idempotencia y auditoría atómica.

test("sin acceso público: anon y authenticated no leen tablas ni ejecutan RPC", async () => {
  const db = await setup()
  for (const role of ["anon", "authenticated"]) {
    for (const table of ["correo_sim_settings", "correo_sim_tariff_versions", "correo_sim_simulations", "correo_sim_observations"]) {
      const { rows } = await db.query<{ ok: boolean }>(`select has_table_privilege('${role}', 'public.${table}', 'select') or has_table_privilege('${role}', 'public.${table}', 'insert') as ok`)
      assert.equal(rows[0].ok, false, `${role} ${table}`)
    }
    const { rows } = await db.query<{ ok: boolean }>(`select has_function_privilege('${role}', 'public.correo_sim_update_settings(uuid, integer, text, uuid)', 'execute') as ok`)
    assert.equal(rows[0].ok, false)
  }
  const service = await db.query<{ ok: boolean }>("select has_table_privilege('service_role', 'public.correo_sim_tariff_versions', 'insert') as ok")
  assert.equal(service.rows[0].ok, false)
  const rls = await db.query<{ n: number }>("select count(*)::int as n from pg_class where relname like 'correo_sim_%' and relkind = 'r' and relrowsecurity")
  assert.equal(rls.rows[0].n, 4)
})

test("autorización: cliente, operador y sesión no service_role son rechazados", async () => {
  const db = await setup()
  for (const actor of [CUSTOMER, OPERATOR, "10000000-0000-4000-8000-00000000ffff"]) {
    await assert.rejects(setMode(db, "simulation", 1, null, actor), /FORBIDDEN/)
    await assert.rejects(createTariff(db, "new", null, testDocument(), actor), /FORBIDDEN/)
  }
  await db.query("select set_config('request.jwt.claim.role', 'authenticated', false)")
  await assert.rejects(setMode(db, "simulation", 1), /FORBIDDEN/)
  await db.query("select set_config('request.jwt.claim.role', '', false)")
  const ok = await setMode(db, "simulation", 1, null, SUPER)
  assert.equal(ok.mode, "simulation")
})

test("modos MANUAL y API bloqueados por RPC y por restricción", async () => {
  const db = await setup()
  const initial = await db.query<{ mode: string; row_version: number }>("select mode, row_version from correo_sim_settings")
  assert.deepEqual(initial.rows[0], { mode: "disabled", row_version: 1 })
  for (const mode of ["manual", "api", "MANUAL", "", "simulation;drop"]) {
    await assert.rejects(setMode(db, mode, 1), /CORREO_SIM_MODE_LOCKED/)
  }
  await assert.rejects(db.query("update correo_sim_settings set mode = 'api', row_version = 2"), /correo_sim_settings_mode_check/)
  await assert.rejects(setMode(db, "simulation", 7), /CORREO_SIM_VERSION_CONFLICT/)
})

test("tarifa: borrador editable con versión, publicación estricta e inmutable", async () => {
  const db = await setup()
  const draft = await createTariff(db, "new", null, createEmptyTariffDocument())
  assert.equal(draft.status, "draft")
  assert.equal(draft.version_number, 1)
  // Publicar un documento incompleto (sin tarifas) lo rechaza la base.
  await assert.rejects(setStatus(db, draft.id as string, 1, "published"), /correo_sim_tariff_versions_document_check/)

  const updated = (await db.query<{ r: Row }>("select to_jsonb(public.correo_sim_update_tariff_draft($1, $2, $3, $4::jsonb, $5::jsonb)) as r",
    [ADMIN, draft.id, 1, JSON.stringify({ ...METADATA, name: "Tarifa Ñandú" }), JSON.stringify(testDocument())])).rows[0].r
  assert.equal(updated.row_version, 2)
  assert.equal(updated.name, "Tarifa Ñandú")
  await assert.rejects(
    db.query("select public.correo_sim_update_tariff_draft($1, $2, $3, $4::jsonb, $5::jsonb)", [ADMIN, draft.id, 1, JSON.stringify(METADATA), JSON.stringify(testDocument())]),
    /CORREO_SIM_VERSION_CONFLICT/,
  )
  const negative = testDocument()
  negative.rates[0].baseCents = -5
  await assert.rejects(
    db.query("select public.correo_sim_update_tariff_draft($1, $2, $3, $4::jsonb, $5::jsonb)", [ADMIN, draft.id, 2, JSON.stringify(METADATA), JSON.stringify(negative)]),
    /correo_sim_tariff_versions_document_check/,
  )
  const published = await setStatus(db, draft.id as string, 2, "published")
  assert.equal(published.status, "published")
  assert.ok(published.published_at)
  await assert.rejects(
    db.query("select public.correo_sim_update_tariff_draft($1, $2, $3, $4::jsonb, $5::jsonb)", [ADMIN, draft.id, 3, JSON.stringify(METADATA), JSON.stringify(testDocument())]),
    /CORREO_SIM_TARIFF_NOT_DRAFT/,
  )
  await assert.rejects(db.query("update correo_sim_tariff_versions set name = 'x', row_version = row_version + 1"), /CORREO_SIM_TARIFF_IMMUTABLE/)
  await assert.rejects(db.query("update correo_sim_tariff_versions set document = document || '{\"x\":1}', row_version = row_version + 1"), /CORREO_SIM_TARIFF_IMMUTABLE/)
  await assert.rejects(db.query("delete from correo_sim_tariff_versions"), /CORREO_SIM_TARIFF_DELETE_FORBIDDEN/)
  await assert.rejects(setStatus(db, draft.id as string, 3, "draft"), /CORREO_SIM_INVALID_TRANSITION/)
})

test("nuevas versiones, duplicado y restauración copian el documento desde la base", async () => {
  const db = await setup()
  const v1 = await publishedTariff(db)
  const v2 = await createTariff(db, "new_version", v1.id as string, { forged: true })
  assert.equal(v2.family_id, v1.family_id)
  assert.equal(v2.version_number, 2)
  assert.equal(v2.based_on_version_id, v1.id)
  assert.deepEqual(v2.document, v1.document) // ignora el documento enviado
  const copy = await createTariff(db, "duplicate", v1.id as string)
  assert.notEqual(copy.family_id, v1.family_id)
  assert.equal(copy.version_number, 1)
  await assert.rejects(createTariff(db, "restore", v2.id as string), /CORREO_SIM_RESTORE_REQUIRES_PUBLISHED/)
  const restored = await createTariff(db, "restore", v1.id as string)
  assert.equal(restored.version_number, 3)
  assert.equal(restored.restored_from_version_id, v1.id)
  const original = await db.query<{ row_version: number; status: string }>("select row_version, status from correo_sim_tariff_versions where id = $1", [v1.id])
  assert.deepEqual(original.rows[0], { row_version: 2, status: "published" })
  await assert.rejects(createTariff(db, "bogus"), /CORREO_SIM_INVALID_KIND/)
})

test("idempotencia de creación: reintento devuelve la misma fila; otro contenido se rechaza", async () => {
  const db = await setup()
  const idempotencyKey = key("same")
  const first = await createTariff(db, "new", null, testDocument(), ADMIN, idempotencyKey)
  const replay = await createTariff(db, "new", null, testDocument(), ADMIN, idempotencyKey)
  assert.equal(replay.id, first.id)
  const other = testDocument()
  other.rates[0].baseCents = 1
  await assert.rejects(createTariff(db, "new", null, other, ADMIN, idempotencyKey), /IDEMPOTENCY_PAYLOAD_MISMATCH/)
  const count = await db.query<{ n: number }>("select count(*)::int as n from correo_sim_tariff_versions")
  assert.equal(count.rows[0].n, 1)
})

test("tarifa activa: debe estar publicada y no puede archivarse", async () => {
  const db = await setup()
  const draft = await createTariff(db)
  await assert.rejects(setMode(db, "simulation", 1, draft.id as string), /CORREO_SIM_ACTIVE_TARIFF_NOT_PUBLISHED/)
  const published = await setStatus(db, draft.id as string, 1, "published")
  const settings = await setMode(db, "simulation", 1, published.id as string)
  assert.equal(settings.active_tariff_version_id, published.id)
  await assert.rejects(setStatus(db, published.id as string, 2, "archived"), /CORREO_SIM_TARIFF_ACTIVE/)
})

test("simulaciones: requieren modo simulación y tarifa publicada; historial inmutable; observación calculada en la base", async () => {
  const db = await setup()
  const tariff = await publishedTariff(db)
  const record = (payload: Row, observation: Row | null = null, idempotencyKey = key("sim"), rerunOf: string | null = null) =>
    db.query<{ r: { simulation: Row; observation: Row | null; replayed: boolean } }>(
      "select public.correo_sim_record_simulation($1, $2, $3, $4, $5::jsonb, $6::jsonb) as r",
      [ADMIN, idempotencyKey, tariff.id, rerunOf, JSON.stringify(payload), observation ? JSON.stringify(observation) : null],
    )
  await assert.rejects(record(simulationPayload()), /CORREO_SIM_DISABLED/)
  await setMode(db, "simulation", 1)

  const draft = await createTariff(db)
  await assert.rejects(
    db.query("select public.correo_sim_record_simulation($1, $2, $3, null, $4::jsonb, null)", [ADMIN, key("sim"), draft.id, JSON.stringify(simulationPayload())]),
    /CORREO_SIM_TARIFF_NOT_PUBLISHED/,
  )
  await assert.rejects(record(simulationPayload({ status: "insufficient_configuration" })), /CORREO_SIM_ONLY_QUOTED/)
  await assert.rejects(
    record(simulationPayload({ price: { carrierCostCents: 1_000_000, logisticCostCents: 1_000_000, bonusCents: 0, customerAmountCents: 900_000 } })),
    /correo_sim_simulations_amounts_check/,
  )
  await assert.rejects(
    record(simulationPayload({ price: { carrierCostCents: 0, logisticCostCents: 0, bonusCents: 0, customerAmountCents: 0 } })),
    /correo_sim_simulations_amounts_check/,
  )

  const idempotencyKey = key("sim")
  const observation = { observedAmountCents: 1_178_500, observedOn: "2026-12-21", source: "Cotizador MiCorreo", notes: "Sin retiro en origen", observedMinDays: 2, observedMaxDays: 5 }
  const saved = (await record(simulationPayload(), observation, idempotencyKey)).rows[0].r
  assert.equal(saved.replayed, false)
  assert.equal(saved.simulation.carrier_cost_cents, 1_250_000)
  assert.equal(saved.observation?.difference_cents, 71_500)
  assert.equal(saved.observation?.deviation_bp, 607)
  assert.equal(saved.observation?.absorbed_cents, 0)
  const replay = (await record(simulationPayload(), observation, idempotencyKey)).rows[0].r
  assert.equal(replay.replayed, true)
  assert.equal(replay.simulation.id, saved.simulation.id)

  await assert.rejects(db.query("update correo_sim_simulations set customer_amount_cents = 1"), /CORREO_SIM_HISTORY_IMMUTABLE/)
  await assert.rejects(db.query("delete from correo_sim_observations"), /CORREO_SIM_HISTORY_IMMUTABLE/)

  const under = (await db.query<{ r: Row }>("select to_jsonb(public.correo_sim_record_observation($1, $2, $3, $4::jsonb)) as r",
    [ADMIN, key("obs"), saved.simulation.id, JSON.stringify({ ...observation, observedAmountCents: 1_400_000 })])).rows[0].r
  assert.equal(under.difference_cents, -150_000)
  assert.equal(under.deviation_bp, -1071)
  await assert.rejects(
    db.query("select public.correo_sim_record_observation($1, $2, $3, $4::jsonb)", [ADMIN, key("obs"), saved.simulation.id, JSON.stringify({ ...observation, observedAmountCents: 0 })]),
    /CORREO_SIM_INVALID_OBSERVATION/,
  )
  await assert.rejects(
    db.query("select public.correo_sim_record_observation($1, $2, $3, $4::jsonb)", [ADMIN, key("obs"), saved.simulation.id, JSON.stringify({ ...observation, observedOn: "2030-01-01" })]),
    /CORREO_SIM_INVALID_OBSERVATION_DATE/,
  )

  // Una comparación exige el vínculo con la original Y su detalle; una original no lo admite.
  await assert.rejects(record(simulationPayload(), null, key("sim"), saved.simulation.id as string), /CORREO_SIM_COMPARISON_MISMATCH/)
  await assert.rejects(record(simulationPayload({ comparison: { comparisonDate: TODAY } })), /CORREO_SIM_COMPARISON_MISMATCH/)
  const rerun = (await record(simulationPayload({ comparison: { comparisonDate: TODAY } }), null, key("sim"), saved.simulation.id as string)).rows[0].r
  assert.equal(rerun.simulation.rerun_of_simulation_id, saved.simulation.id)
  assert.equal(rerun.simulation.kind, "comparison")
  assert.equal(saved.simulation.kind, "original")
  const original = await db.query<{ n: number }>("select count(*)::int as n from correo_sim_simulations where id = $1 and carrier_cost_cents = 1250000", [saved.simulation.id])
  assert.equal(original.rows[0].n, 1)
})

test("auditoría en la misma transacción: si falla, no se persiste el cambio", async () => {
  const db = await setup()
  const auditCount = async () => (await db.query<{ n: number }>("select count(*)::int as n from audit_logs")).rows[0].n
  await setMode(db, "simulation", 1)
  assert.equal(await auditCount(), 1)
  const audit = await db.query<{ before_data: Row; after_data: Row; actor_email: string }>("select before_data, after_data, actor_email from audit_logs")
  assert.equal(audit.rows[0].before_data.mode, "disabled")
  assert.equal(audit.rows[0].after_data.mode, "simulation")
  assert.equal(audit.rows[0].actor_email, "admin@beyonix.test")

  await db.exec(`
    create function public.fail_audit() returns trigger language plpgsql as $$ begin raise exception 'AUDIT_DOWN'; end $$;
    create trigger fail_audit before insert on public.audit_logs for each row execute function public.fail_audit();
  `)
  await assert.rejects(setMode(db, "disabled", 2), /AUDIT_DOWN/)
  await assert.rejects(createTariff(db), /AUDIT_DOWN/)
  const settings = await db.query<{ mode: string; row_version: number }>("select mode, row_version from correo_sim_settings")
  assert.deepEqual(settings.rows[0], { mode: "simulation", row_version: 2 })
  const tariffs = await db.query<{ n: number }>("select count(*)::int as n from correo_sim_tariff_versions")
  assert.equal(tariffs.rows[0].n, 0)
})

test("la migración es aditiva: no toca objetos existentes del proyecto", () => {
  const sql = read(MIGRATION)
  const statements = sql.match(/^\s*(create|alter|drop|insert|update|delete|grant|revoke|comment)\b[^;]*/gim) ?? []
  for (const statement of statements) {
    if (/^\s*(insert into public\.audit_logs|revoke|grant)/i.test(statement)) continue
    assert.match(statement, /correo_sim_|guard_correo_sim_/i, statement.slice(0, 80))
  }
  assert.doesNotMatch(sql, /\b(drop|truncate)\b/i)
  assert.doesNotMatch(sql, /alter table public\.(ordenes|orden_items|productos|correo_argentino)/i)
})
