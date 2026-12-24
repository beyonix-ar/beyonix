/**
 * Base PGlite con la migración REAL del simulador para pruebas. Las tablas de
 * Supabase (auth, profiles, audit_logs) son representaciones mínimas: estas
 * pruebas NO reemplazan la validación sobre el esquema histórico completo.
 */

import { readFileSync } from "node:fs"
import { join } from "node:path"
import { PGlite } from "@electric-sql/pglite"

import { testDocument } from "./fixtures.test-support.ts"

export const MIGRATION = "supabase/migrations/20261221120000_correo_argentino_tariff_simulator.sql"
export const ACTIVATION_MIGRATION = "supabase/migrations/20261224120000_correo_sim_activate_tariff.sql"
export const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8").replace(/\r\n/g, "\n")
export const ADMIN = "10000000-0000-4000-8000-000000000001"
export const SUPER = "10000000-0000-4000-8000-000000000002"
export const OPERATOR = "10000000-0000-4000-8000-000000000003"
export const CUSTOMER = "10000000-0000-4000-8000-000000000004"
export const TODAY = new Date().toISOString().slice(0, 10)

export const FIXTURE = `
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

export async function setup() {
  const db = new PGlite()
  await db.exec(FIXTURE)
  await db.exec(read(MIGRATION))
  await db.exec(read(ACTIVATION_MIGRATION))
  await db.exec(`insert into public.profiles values
    ('${ADMIN}', 'admin', 'admin@beyonix.test'), ('${SUPER}', 'super_admin', 'super@beyonix.test'),
    ('${OPERATOR}', 'operador', 'op@beyonix.test'), ('${CUSTOMER}', 'cliente', 'cliente@beyonix.test')`)
  return db
}

export const METADATA = { name: "PAQ.AR Rosario — prueba", validFrom: "2026-12-01", validUntil: null, source: "Cotizador MiCorreo", verifiedOn: "2026-12-21", notes: null }
export type Row = Record<string, unknown>
let counter = 0
export const key = (prefix: string) => `${prefix}-${String(++counter).padStart(8, "0")}`

export async function createTariff(db: PGlite, kind = "new", source: string | null = null, document: unknown = testDocument(), actor = ADMIN, idempotencyKey = key("tariff")) {
  const result = await db.query<{ r: Row }>(
    "select to_jsonb(public.correo_sim_create_tariff_version($1, $2, $3, $4::jsonb, $5::jsonb, $6)) as r",
    [actor, kind, source, JSON.stringify(METADATA), JSON.stringify(document), idempotencyKey],
  )
  return result.rows[0].r
}

export async function setStatus(db: PGlite, id: string, rowVersion: number, status: string) {
  return (await db.query<{ r: Row }>("select to_jsonb(public.correo_sim_set_tariff_status($1, $2, $3, $4)) as r", [ADMIN, id, rowVersion, status])).rows[0].r
}

export async function setMode(db: PGlite, mode: string, rowVersion: number, active: string | null = null, actor = ADMIN) {
  return (await db.query<{ r: Row }>("select to_jsonb(public.correo_sim_update_settings($1, $2, $3, $4)) as r", [actor, rowVersion, mode, active])).rows[0].r
}

export function simulationPayload(overrides: Row = {}) {
  return {
    status: "quoted",
    service: "paqar_clasico",
    deliveryMode: "home",
    zone: { code: "Z2", name: "Zona 2" },
    rateRuleId: "r2",
    declaredValueCents: 5_900_000,
    subtotalCents: 5_900_000,
    parcel: { realWeightG: 1800, volumetricWeightG: 2880, billableWeightG: 2880, volumeCm3: 14400 },
    price: { carrierCostCents: 1_250_000, logisticCostCents: 1_250_000, bonusCents: 0, customerAmountCents: 1_250_000 },
    input: { simulationMode: "manual", originCode: "ros-17", quoteDate: TODAY, engineVersion: 2, destination: { provinceCode: "C", postalCode: "1193", locality: "CABA" } },
    ...overrides,
  }
}

export async function publishedTariff(db: PGlite) {
  const tariff = await createTariff(db)
  return setStatus(db, tariff.id as string, tariff.row_version as number, "published")
}

