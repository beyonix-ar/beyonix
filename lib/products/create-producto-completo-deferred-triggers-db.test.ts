import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import { PGlite } from "@electric-sql/pglite"

// Regresión 55006 de create_producto_completo contra PostgreSQL real (PGlite).
// La versión de 20260827200001 deshabilitaba los triggers de auditoría con
// ALTER TABLE dentro de la transacción; como productos tiene un constraint
// trigger DEFERRABLE INITIALLY DEFERRED (validate_product_commercial_state),
// el INSERT deja un evento pendiente y el ALTER TABLE ... ENABLE TRIGGER
// falla con "cannot ALTER TABLE because it has pending trigger events".
// La migración 20261211120000 suprime la auditoría por fila con
// app.audit_skip (LOCAL) y registra el resumen consolidado al final.

const root = process.cwd()
const readSql = (path: string) => readFileSync(join(root, path), "utf8").replace(/\r\n/g, "\n")

function lastFunction(path: string, name: string) {
  const source = readSql(path)
  const pattern = new RegExp(`create or replace function public\\.${name}\\(`, "gi")
  let start = -1
  for (const match of source.matchAll(pattern)) start = match.index ?? -1
  assert.ok(start >= 0, `${name} en ${path}`)
  const end = source.slice(start).search(/\n\$(function)?\$;/)
  assert.ok(end > 0, `fin de ${name} en ${path}`)
  return source.slice(start, start + end).concat(source.slice(start + end).match(/^\n\$(function)?\$;/)![0])
}

function baselineAuditFunction() {
  const source = readSql("supabase/baselines/production-schema-2026-09-21.sql")
  const start = source.indexOf('CREATE FUNCTION "public"."audit_log_change"()')
  const end = source.indexOf("\n$$;", start)
  assert.ok(start >= 0 && end > start, "audit_log_change en la línea base")
  return source.slice(start, end + 4).replace("CREATE FUNCTION", "CREATE OR REPLACE FUNCTION")
}

const PREVIOUS = lastFunction("supabase/migrations/20260827200001_fix_product_functions_installments_columns.sql", "create_producto_completo")
const FIXED = lastFunction("supabase/migrations/20261211120000_fix_create_producto_completo_pending_trigger_events.sql", "create_producto_completo")
const ADMIN = "00000000-0000-4000-8000-000000000001"
const CLIENT = "00000000-0000-4000-8000-000000000002"

async function database(fn: string) {
  const db = new PGlite()
  await db.exec(`
    create schema auth;
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    create function auth.jwt() returns jsonb language sql stable as $$ select jsonb_build_object('email', current_setting('request.jwt.claim.email', true)) $$;
    create table public.profiles (id uuid primary key, email text, rol text not null);
    insert into public.profiles values ('${ADMIN}', 'admin@example.test', 'admin'), ('${CLIENT}', 'cliente@example.test', 'cliente');
    create table public.audit_logs (id bigserial primary key, table_name text, action text, record_id text, actor_user_id uuid, actor_email text, before_data jsonb, after_data jsonb);
    create table public.productos (
      id serial primary key, nombre text not null, slug text unique not null, descripcion text, video_url text,
      precio numeric not null, precio_anterior numeric, descuento integer,
      cuotas_2_habilitadas boolean not null default false, cuotas_3_habilitadas boolean not null default false, cuotas_6_habilitadas boolean not null default false,
      stock integer not null default 0, categoria_id integer, destacado boolean not null default false, activo boolean not null default false, imagen_principal text
    );
    create table public.imagenes_producto (id serial primary key, producto_id integer not null references public.productos(id), url text not null, orden integer not null);
    create table public.producto_variantes (id serial primary key, producto_id integer not null references public.productos(id), nombre text, color_hex text, stock integer not null default 0, imagenes jsonb, activo boolean not null default true, orden integer not null default 1);
    create table public.producto_especificaciones (id serial primary key, producto_id integer not null references public.productos(id), icono text, texto text, orden integer, activo boolean);
    ${baselineAuditFunction()}
    create trigger productos_audit_log_trigger after insert or update or delete on public.productos for each row execute function public.audit_log_change();
    create trigger imagenes_producto_audit_log_trigger after insert or update or delete on public.imagenes_producto for each row execute function public.audit_log_change();
    create trigger producto_variantes_audit_log_trigger after insert or update or delete on public.producto_variantes for each row execute function public.audit_log_change();
    -- Igual que validate_product_commercial_state: se evalúa al COMMIT.
    create function public.validate_product_commercial_state() returns trigger language plpgsql as $$
    begin
      if new.activo and new.precio <= 0 then raise exception 'Producto activo sin precio válido.'; end if;
      return null;
    end $$;
    create constraint trigger validate_product_commercial_state after insert or update on public.productos
      deferrable initially deferred for each row execute function public.validate_product_commercial_state();
  `)
  await db.exec(fn)
  return db
}

async function asUser(db: PGlite, user: string, sql: string, params: unknown[] = []) {
  return db.transaction(async (tx) => {
    await tx.query("select set_config('request.jwt.claim.sub', $1, true), set_config('request.jwt.claim.email', 'admin@example.test', true)", [user])
    return tx.query(sql, params)
  })
}

const CREATE = "select (public.create_producto_completo($1::jsonb, $2::jsonb, $3::jsonb, '[]'::jsonb)).id as id"
const product = (slug: string, extra: Record<string, unknown> = {}) => JSON.stringify({ nombre: ` ${slug} `, slug, precio: 1000, activo: false, ...extra })
const variants = JSON.stringify([{ nombre: "Negro", color_hex: "#000000", stock: 3 }])
const images = JSON.stringify([{ url: "https://example.test/a.webp", orden: 1 }])

test("versión anterior: reproduce 55006 (pending trigger events) con el constraint trigger diferido", async () => {
  const db = await database(PREVIOUS)
  await assert.rejects(asUser(db, ADMIN, CREATE, [product("anterior"), images, variants]), (error: { code?: string; message?: string }) => {
    assert.equal(error.code, "55006", error.message)
    return true
  })
  assert.equal((await db.query<{ n: number }>("select count(*)::int as n from public.productos")).rows[0].n, 0)
})

test("corrección: crea producto, imágenes y variantes con un único registro de auditoría consolidado", async () => {
  const db = await database(FIXED)
  const result = await asUser(db, ADMIN, CREATE, [product("corregido"), images, variants])
  const id = (result.rows[0] as { id: number }).id
  assert.ok(id > 0)
  const counts = (await db.query<{ p: number; i: number; v: number }>(
    "select (select count(*)::int from public.productos) p, (select count(*)::int from public.imagenes_producto) i, (select count(*)::int from public.producto_variantes) v",
  )).rows[0]
  assert.deepEqual({ ...counts }, { p: 1, i: 1, v: 1 })
  const logs = (await db.query<{ table_name: string; action: string; record_id: string; actor_user_id: string; extra: Record<string, number> }>(
    "select table_name, action, record_id, actor_user_id::text, jsonb_build_object('imagenes', after_data->'imagenes_cargadas', 'variantes', after_data->'variantes_cargadas') extra from public.audit_logs",
  )).rows
  assert.deepEqual(logs.map((row) => ({ ...row })), [{ table_name: "productos", action: "INSERT", record_id: String(id), actor_user_id: ADMIN, extra: { imagenes: 1, variantes: 1 } }])
  // Ningún trigger quedó deshabilitado.
  const disabled = await db.query("select tgname from pg_trigger where not tgisinternal and tgenabled = 'D'")
  assert.equal(disabled.rows.length, 0)
})

test("corrección: la auditoría por fila se restablece después del alta, dentro de la misma transacción", async () => {
  const db = await database(FIXED)
  const audited = await db.transaction(async (tx) => {
    await tx.query("select set_config('request.jwt.claim.sub', $1, true)", [ADMIN])
    const created = await tx.query<{ id: number }>(CREATE, [product("seguido"), "[]", "[]"])
    await tx.query("update public.productos set descripcion = 'editada' where id = $1", [created.rows[0].id])
    return (await tx.query<{ skip: string | null }>("select current_setting('app.audit_skip', true) as skip")).rows[0].skip
  })
  assert.ok(audited === "" || audited === null)
  const actions = (await db.query<{ action: string }>("select action from public.audit_logs order by id")).rows.map((row) => row.action)
  assert.deepEqual(actions, ["INSERT", "UPDATE"])
})

test("corrección: el constraint trigger diferido sigue validando al COMMIT y revierte todo", async () => {
  const db = await database(FIXED)
  await assert.rejects(asUser(db, ADMIN, CREATE, [product("invalido", { activo: true, precio: 0 }), images, variants]), /Producto activo sin precio válido/)
  const left = (await db.query<{ p: number; a: number }>("select (select count(*)::int from public.productos) p, (select count(*)::int from public.audit_logs) a")).rows[0]
  assert.deepEqual({ ...left }, { p: 0, a: 0 })
})

test("corrección: conserva los permisos (sin sesión y sin rol administrativo se rechaza)", async () => {
  const db = await database(FIXED)
  await assert.rejects(db.query(CREATE, [product("anonimo"), "[]", "[]"]), /Tenés que iniciar sesión/)
  await assert.rejects(asUser(db, CLIENT, CREATE, [product("cliente"), "[]", "[]"]), /Solo un administrador/)
  // Un error a mitad del alta no deja la supresión de auditoría activa en la sesión.
  assert.equal((await db.query<{ skip: string | null }>("select current_setting('app.audit_skip', true) as skip")).rows[0].skip ?? "", "")
})
