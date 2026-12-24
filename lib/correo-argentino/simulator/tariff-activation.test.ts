import assert from "node:assert/strict"
import test from "node:test"

import { ADMIN, createTariff, CUSTOMER, OPERATOR, publishedTariff, setMode, setStatus, setup, SUPER, type Row } from "./db.test-support.ts"
import { createEmptyTariffDocument } from "./validation.ts"

// «Generar y activar en simulador» sobre la migración real: publicar, elegir
// como vigente y activar ocurren juntos o no ocurre nada.

type Database = Awaited<ReturnType<typeof setup>>
const activate = async (db: Database, id: unknown, tariffVersion: unknown, settingsVersion: unknown, actor = ADMIN) =>
  (await db.query<{ r: Row }>("select to_jsonb(public.correo_sim_activate_tariff($1, $2, $3, $4)) as r", [actor, id, tariffVersion, settingsVersion])).rows[0].r
const state = async (db: Database) => (await db.query<Row>(`select s.mode, s.active_tariff_version_id as active, s.row_version as version,
  (select jsonb_object_agg(id, status) from public.correo_sim_tariff_versions) as statuses, (select count(*)::int from public.audit_logs) as audits from public.correo_sim_settings s`)).rows[0]

test("publica, elige como vigente y activa en una sola operación auditada", async () => {
  const db = await setup()
  const draft = await createTariff(db)
  const before = await state(db)
  const settings = await activate(db, draft.id, 1, 1, SUPER)
  assert.deepEqual([settings.mode, settings.active_tariff_version_id, settings.row_version], ["simulation", draft.id, 2])
  const after = await state(db)
  assert.deepEqual(after.statuses, { [String(draft.id)]: "published" })
  assert.equal(Number(after.audits) - Number(before.audits), 2, "tarifa y configuración")
})

test("repetir no publica, no cambia versiones ni suma auditoría", async () => {
  const db = await setup()
  const draft = await createTariff(db)
  await activate(db, draft.id, 1, 1)
  const before = await state(db)
  const again = await activate(db, draft.id, 1, 1)
  assert.equal(again.row_version, 2)
  assert.deepEqual(await state(db), before)
})

test("una versión ya publicada se elige sin modificarla", async () => {
  const db = await setup()
  const published = await publishedTariff(db)
  const settings = await activate(db, published.id, published.row_version, 1)
  assert.equal(settings.active_tariff_version_id, published.id)
  const { rows } = await db.query<Row>("select row_version from public.correo_sim_tariff_versions where id = $1", [published.id])
  assert.equal(rows[0].row_version, published.row_version)
})

test("cualquier fallo intermedio conserva la vigente anterior y deja el borrador intacto", async () => {
  const db = await setup()
  const current = await publishedTariff(db)
  await setMode(db, "disabled", 1, current.id as string)
  const draft = await createTariff(db)
  const empty = await createTariff(db, "new", null, createEmptyTariffDocument())
  const archived = await createTariff(db)
  await setStatus(db, archived.id as string, 1, "archived")
  const before = await state(db)
  const rejects = async (run: Promise<unknown>, pattern: RegExp) => { await assert.rejects(run, pattern); assert.deepEqual(await state(db), before) }

  await rejects(activate(db, draft.id, 1, 1), /CORREO_SIM_VERSION_CONFLICT/)
  await rejects(activate(db, draft.id, 9, 2), /CORREO_SIM_VERSION_CONFLICT/)
  await rejects(activate(db, draft.id, null, 2), /CORREO_SIM_VERSION_CONFLICT/)
  await rejects(activate(db, empty.id, 1, 2), /correo_sim_tariff_versions_document_check/)
  await rejects(activate(db, archived.id, 2, 2), /CORREO_SIM_INVALID_TRANSITION/)
  await rejects(activate(db, "10000000-0000-4000-8000-00000000ffff", 1, 2), /CORREO_SIM_TARIFF_NOT_FOUND/)
  for (const actor of [CUSTOMER, OPERATOR]) await rejects(activate(db, draft.id, 1, 2, actor), /FORBIDDEN/)

  // Falla DESPUÉS de publicar, al escribir la configuración: se deshace todo.
  await db.exec(`create function public.fail_settings() returns trigger language plpgsql as $$ begin raise exception 'FALLA_SIMULADA'; end $$;
    create trigger fail_settings before update on public.correo_sim_settings for each row execute function public.fail_settings()`)
  await rejects(activate(db, draft.id, 1, 2), /FALLA_SIMULADA/)
  await db.exec("drop trigger fail_settings on public.correo_sim_settings")
  assert.equal((await activate(db, draft.id, 1, 2)).active_tariff_version_id, draft.id, "el mismo borrador se puede reintentar")
})

test("sólo service_role puede ejecutarla", async () => {
  const db = await setup()
  const { rows } = await db.query<{ role: string; ok: boolean }>(`select role, has_function_privilege(role, 'public.correo_sim_activate_tariff(uuid, uuid, integer, integer)', 'execute') as ok
    from unnest(array['anon', 'authenticated', 'service_role']) as role`)
  assert.deepEqual(rows.map((row) => row.ok), [false, false, true])
})
