import assert from "node:assert/strict"
import test from "node:test"

import { ADMIN, CUSTOMER, OPERATOR, read, setup, SUPER } from "./db.test-support.ts"
import { defaultPackingConfig } from "../../packing/config.ts"

const MIGRATION = "supabase/migrations/20261222120000_packing_sim_config.sql"

test("migración de embalaje: aditiva, sólo service_role + Admin, con versión y auditoría", async () => {
  const db = await setup()
  // Como en Supabase; la base mínima de pruebas no lo define.
  await db.exec("alter role service_role bypassrls")
  const before = (await db.query<{ n: number }>("select count(*)::int n from pg_class where relnamespace = 'public'::regnamespace and relname like 'correo_sim%'")).rows[0].n
  await db.exec(read(MIGRATION))
  assert.equal((await db.query<{ n: number }>("select count(*)::int n from pg_class where relnamespace = 'public'::regnamespace and relname like 'correo_sim%'")).rows[0].n, before)
  const save = (actor: string, version: number, document: unknown = defaultPackingConfig()) =>
    db.query<{ v: number }>("select public.packing_sim_save_config($1, $2, $3::jsonb) v", [actor, version, JSON.stringify(document)])

  assert.equal((await save(ADMIN, 1)).rows[0].v, 2)
  // P1-01: repetir una importación ya aplicada no crea versiones ni auditoría, aunque la versión enviada sea vieja.
  assert.equal((await save(ADMIN, 1)).rows[0].v, 2)
  const changed = { ...defaultPackingConfig(), boxes: [] }
  await assert.rejects(save(SUPER, 1, changed), /PACKING_VERSION_CONFLICT/)
  assert.equal((await save(SUPER, 2, changed)).rows[0].v, 3)
  for (const actor of [OPERATOR, CUSTOMER]) await assert.rejects(save(actor, 3), /FORBIDDEN/)
  await assert.rejects(save(ADMIN, 3, { ...defaultPackingConfig(), schemaVersion: 1 }), /packing_sim_config_document_check/)
  await assert.rejects(save(ADMIN, 3, { ...defaultPackingConfig(), measurements: null }), /packing_sim_config_document_check/)
  await assert.rejects(save(ADMIN, 3, []), /packing_sim_config_document_check/)
  const audit = (await db.query<{ actor_email: string }>("select actor_email from public.audit_logs where table_name = 'packing_sim_config' order by id")).rows
  assert.deepEqual(audit.map((row) => row.actor_email), ["admin@beyonix.test", "super@beyonix.test"])

  for (const role of ["anon", "authenticated"]) {
    await db.exec(`set role ${role}`)
    await assert.rejects(db.query("select * from public.packing_sim_config"), /permission denied/)
    await assert.rejects(save(ADMIN, 3), /permission denied/)
    await db.exec("reset role")
  }
  await db.exec("set role service_role")
  await assert.rejects(db.query("update public.packing_sim_config set row_version = 9"), /permission denied/)
  assert.equal((await db.query("select * from public.packing_sim_config")).rows.length, 1)
  await db.exec("reset role")

  // Reversión documentada en la migración.
  await db.exec("drop function public.packing_sim_save_config(uuid, integer, jsonb); drop table public.packing_sim_config;")
  await db.exec(read(MIGRATION))
  await db.close()
})
