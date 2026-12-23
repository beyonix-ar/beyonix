import assert from "node:assert/strict"
import test from "node:test"
import { PGlite } from "@electric-sql/pglite"

import { ADMIN, CUSTOMER, FIXTURE, OPERATOR, read, SUPER } from "../../correo-argentino/simulator/db.test-support.ts"
import { DEFAULT_ANNOUNCEMENT_BAR } from "../../announcements/announcement-bar.ts"
import { DEFAULT_CARRIER_RULES } from "./modalities.ts"

const MIGRATION = "supabase/migrations/20261223120000_storefront_logistics_config.sql"
// Lo mínimo que la migración necesita además del fixture; el esquema versionado
// completo se prueba aparte, contra PostgreSQL 17 real.
const SITE = `
create table public.site_settings (key text primary key, value jsonb not null, updated_by uuid, updated_at timestamptz not null default now());
create table public.ordenes (
  id bigint primary key, andreani_creation_status text, andreani_creation_claim_token uuid, andreani_creation_claimed_at timestamptz, andreani_creation_environment text, andreani_creation_attempts integer,
  andreani_envio_id text, estado text, shipping_provider text, envio_proveedor text, financial_status text, shipping_type text, paid_at timestamptz, payment_confirmed_amount numeric, payment_status text,
  invoice_status text, invoice_cae text, invoice_number bigint, invoice_point integer
);
create function public.sweep_stale_andreani_claims() returns void language sql as 'select';
create function public.claim_andreani_shipment_creation(p_order_id bigint, p_claim_token uuid, p_environment text) returns integer language sql as 'select 0';
grant select, insert, update on public.site_settings to service_role;`
const LOCAL = { enabled: false, customerPrice: 2500, internalDeliveryCost: 2000, freeThreshold: 50_000, postalCodes: ["2000"], returnReservationDays: 7 }

test("migración de Transportistas: aditiva, sólo service_role + Admin, con versión y auditoría", async () => {
  const db = new PGlite()
  await db.exec(FIXTURE)
  await db.exec(SITE)
  await db.exec("alter role service_role bypassrls")
  await db.exec(`insert into public.profiles values ('${ADMIN}', 'admin', 'admin@beyonix.test'), ('${SUPER}', 'super_admin', 'super@beyonix.test'), ('${OPERATOR}', 'operador', 'op@beyonix.test'), ('${CUSTOMER}', 'cliente', 'c@beyonix.test')`)
  const sql = read(MIGRATION)
  assert.doesNotMatch(sql.replace(/^\s*--.*$/gm, ""), /\b(drop|truncate|delete from|alter table public\.(?!storefront_logistics_config))/i, "aditiva")
  await db.exec(sql)

  const save = (actor: string, section: string, version: number, document: unknown) =>
    db.query<{ v: number }>("select public.storefront_logistics_save($1, $2, $3, $4::jsonb) v", [actor, section, version, JSON.stringify(document)])
  assert.equal((await save(ADMIN, "carriers", 1, DEFAULT_CARRIER_RULES)).rows[0].v, 2)
  assert.equal((await save(ADMIN, "carriers", 1, DEFAULT_CARRIER_RULES)).rows[0].v, 2, "reintento idéntico: sin versión nueva")
  const changed = { ...DEFAULT_CARRIER_RULES, andreani: { home: true, branch: false } }
  await assert.rejects(save(SUPER, "carriers", 1, changed), /VERSION_CONFLICT/)
  assert.equal((await save(SUPER, "carriers", 2, changed)).rows[0].v, 3)
  // Cada sección versiona por separado.
  assert.equal((await save(ADMIN, "announcements", 1, DEFAULT_ANNOUNCEMENT_BAR)).rows[0].v, 2)
  await assert.rejects(save(ADMIN, "otra", 1, changed), /SECTION_NOT_FOUND/)
  await assert.rejects(save(ADMIN, "carriers", 3, { schemaVersion: 2 }), /document_check/)
  await assert.rejects(save(ADMIN, "carriers", 3, []), /document_check/)
  await assert.rejects(save(ADMIN, "local_schedule", 1, { schemaVersion: 1, cutoff: "16:00" }), /cutoff_check/)
  for (const actor of [OPERATOR, CUSTOMER]) await assert.rejects(save(actor, "carriers", 3, DEFAULT_CARRIER_RULES), /FORBIDDEN/)
  const audit = (await db.query<{ record_id: string; actor_email: string }>("select record_id, actor_email from public.audit_logs order by id")).rows
  assert.deepEqual(audit.map((row) => [row.record_id, row.actor_email]), [["carriers", "admin@beyonix.test"], ["carriers", "super@beyonix.test"], ["announcements", "admin@beyonix.test"]])

  for (const role of ["anon", "authenticated"]) {
    await db.exec(`set role ${role}`)
    await assert.rejects(db.query("select * from public.storefront_logistics_config"), /permission denied/)
    await assert.rejects(save(ADMIN, "carriers", 3, DEFAULT_CARRIER_RULES), /permission denied/)
    await db.exec("reset role")
  }
  await db.exec("set role service_role")
  await assert.rejects(db.query("update public.storefront_logistics_config set row_version = 9"), /permission denied/)
  assert.equal((await db.query("select * from public.storefront_logistics_config")).rows.length, 3)
  await db.exec("reset role")
  // Reversión documentada.
  await db.exec("drop function public.andreani_operations_set(uuid, boolean); drop function public.storefront_commercial_switch(uuid, text, boolean, jsonb); drop function public.storefront_logistics_save(uuid, text, integer, jsonb); drop table public.storefront_logistics_config; delete from public.site_settings where key = 'andreani_operations';")
  await db.exec(sql)
  await db.close()
})

test("interruptor comercial y suspensión operativa: sólo su campo, auditados, y la venta no bloquea envíos", async () => {
  const db = new PGlite()
  await db.exec(FIXTURE)
  await db.exec(SITE)
  await db.exec(`insert into public.profiles values ('${ADMIN}', 'admin', 'admin@beyonix.test'), ('${OPERATOR}', 'operador', 'op@beyonix.test')`)
  await db.query("insert into public.site_settings (key, value) values ('local_delivery', $1::jsonb), ('andreani_commercial', '{\"enabled\": true}'::jsonb)", [JSON.stringify(LOCAL)])
  await db.exec("insert into public.ordenes (id, estado, shipping_provider, shipping_type, paid_at, invoice_status, invoice_cae, invoice_number, invoice_point) values (1, 'pagado', 'andreani', 'domicilio', now(), 'authorized', '123', 1, 1)")
  await db.exec(read(MIGRATION))
  const toggle = async (actor: string, key: string, enabled: boolean, initial: object | null = null) =>
    (await db.query<{ v: object }>("select public.storefront_commercial_switch($1, $2, $3, $4::jsonb) v", [actor, key, enabled, JSON.stringify(initial)])).rows[0].v
  const audits = async () => (await db.query("select 1 from public.audit_logs")).rows.length
  assert.deepEqual(await toggle(ADMIN, "local_delivery", true), { ...LOCAL, enabled: true })
  await toggle(ADMIN, "local_delivery", true)
  assert.equal(await audits(), 1, "repetir no audita ni cambia nada")
  await assert.rejects(toggle(OPERATOR, "local_delivery", false), /FORBIDDEN/)
  await assert.rejects(toggle(ADMIN, "pricing", false), /SWITCH_INVALID/)
  await db.exec("update public.site_settings set value = jsonb_set(value, '{postalCodes}', '[]'::jsonb) where key = 'local_delivery'")
  await toggle(ADMIN, "local_delivery", false)
  await assert.rejects(toggle(ADMIN, "local_delivery", true), /NO_POSTAL_CODES/)

  const claim = async () => (await db.query<{ v: number | null }>("select public.claim_andreani_shipment_creation(1, gen_random_uuid(), 'QA') v")).rows[0].v
  const suspend = (actor: string, value: boolean) => db.query("select public.andreani_operations_set($1, $2)", [actor, value])
  await toggle(ADMIN, "andreani_commercial", false)
  assert.equal(await claim(), 1, "con la venta apagada se despacha lo ya vendido")
  await db.exec("update public.ordenes set andreani_creation_status = 'failed'")
  await assert.rejects(suspend(OPERATOR, true), /FORBIDDEN/)
  await suspend(ADMIN, true)
  assert.equal(await claim(), null)
  await suspend(ADMIN, false)
  assert.equal(await claim(), 2)
  await db.close()
})
