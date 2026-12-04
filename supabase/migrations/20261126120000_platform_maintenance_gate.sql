-- Mantenimiento efectivo para publicaciones con migraciones financieras.
--
-- HUECO: la publicación de 20261203 (incidencias y conciliación de Mercado Pago)
-- dependía de aplicarse en horario de poco tráfico. Mientras se aplicaban las
-- migraciones (o si una fallaba a mitad), la app anterior, el checkout, los crons,
-- los webhooks y los paneles seguían escribiendo pedidos, saldo y cargas sobre un
-- esquema a medio migrar.
--
-- CORRECCIÓN (inerte mientras no se activa):
-- * platform_maintenance: estado único. Activo => toda escritura que llegue por
--   PostgREST (session_user = 'authenticator': navegador, app, Admin, checkout,
--   cron y webhooks; con anon, authenticated o service_role, también dentro de
--   funciones SECURITY DEFINER) sobre las tablas financieras se rechaza con
--   PLATFORM_MAINTENANCE y su transacción vuelve atrás entera. Las migraciones
--   (CLI: cli_login_postgres), el SQL del operador y Auth no pasan por PostgREST.
--   No hay pg_cron en producción (verificado 2026-12-03).
-- * platform_maintenance_start / _end / _status: sólo postgres (ni service_role
--   puede activar o levantar el mantenimiento). Cada cambio queda en
--   platform_maintenance_events (sólo inserción).
-- * _end exige platform_release_readiness(<release>) completo y sin fallos. Esa
--   función la crea la ÚLTIMA migración del lote: si alguna falla, el
--   mantenimiento no puede levantarse hasta completar y verificar la secuencia.
-- * _status informa las transacciones de PostgREST iniciadas antes de activar
--   (en curso): las migraciones no se aplican hasta que sean 0.
-- Es la única migración del lote que se aplica con tráfico (antes de activar el
-- mantenimiento): crear los triggers toma un lock breve sobre cada tabla; con
-- lock_timeout falla entera (reintentable) en vez de encolar a la app detrás.

begin;

set local lock_timeout = '5s';

create table if not exists public.platform_maintenance (
  id smallint primary key default 1,
  active boolean not null default false,
  release text,
  reason text,
  started_at timestamptz,
  started_by text,
  ended_at timestamptz,
  ended_by text,
  constraint platform_maintenance_singleton check (id = 1),
  constraint platform_maintenance_active_release check (not active or (release is not null and started_at is not null))
);
insert into public.platform_maintenance (id, active) values (1, false) on conflict (id) do nothing;

create table if not exists public.platform_maintenance_events (
  id bigint generated always as identity primary key,
  action text not null,
  release text not null,
  reason text not null,
  detail jsonb not null default '{}'::jsonb,
  actor text not null default session_user,
  created_at timestamptz not null default now(),
  constraint platform_maintenance_events_action_check check (action in ('started', 'ended'))
);

alter table public.platform_maintenance enable row level security;
alter table public.platform_maintenance_events enable row level security;
revoke all on public.platform_maintenance, public.platform_maintenance_events from public, anon, authenticated, service_role;

create or replace function public.prevent_platform_maintenance_event_changes()
returns trigger
language plpgsql
set search_path = pg_catalog, public, pg_temp
as $$
begin
  raise exception 'PLATFORM_MAINTENANCE_HISTORY_IMMUTABLE';
end;
$$;

drop trigger if exists platform_maintenance_events_immutable on public.platform_maintenance_events;
create trigger platform_maintenance_events_immutable
  before update or delete or truncate on public.platform_maintenance_events
  for each statement execute function public.prevent_platform_maintenance_event_changes();

-- Compuerta (por sentencia: costo de una lectura por índice cuando está inactiva).
create or replace function public.platform_maintenance_gate()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if session_user = 'authenticator'
     and exists (select 1 from public.platform_maintenance where id = 1 and active) then
    raise exception 'PLATFORM_MAINTENANCE'
      using errcode = 'P0001',
            detail = 'BEYONIX está en mantenimiento: la operación no se registró. Intentá nuevamente en unos minutos.',
            hint = tg_table_name;
  end if;
  return null;
end;
$$;

-- Tablas de dinero, pedidos, saldo, reclamos y reservas del checkout. Falla si falta alguna.
create or replace function public.platform_maintenance_attach_gate(p_tables text[])
returns integer
language plpgsql
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_table text;
begin
  foreach v_table in array p_tables loop
    if to_regclass('public.' || v_table) is null then
      raise exception 'PLATFORM_MAINTENANCE_TABLE_MISSING: %', v_table;
    end if;
    execute format('drop trigger if exists zz_platform_maintenance_gate on public.%I', v_table);
    execute format('create trigger zz_platform_maintenance_gate before insert or update or delete on public.%I '
      || 'for each statement execute function public.platform_maintenance_gate()', v_table);
  end loop;
  return coalesce(array_length(p_tables, 1), 0);
end;
$$;

select public.platform_maintenance_attach_gate(array[
  'ordenes', 'orden_items', 'stock_reservations',
  'customer_credit_movements', 'customer_credit_topups', 'customer_gift_cards', 'customer_store_benefits',
  'order_audit_events', 'order_audit_incident_resolutions', 'order_cancellation_holds',
  'order_claims', 'order_claim_financial_exceptions', 'order_claim_item_resolutions', 'order_claim_operations',
  'order_credit_notes', 'order_credit_note_items', 'order_credit_note_refund_allocations',
  'order_financial_resolutions', 'order_refund_proofs', 'mercadopago_order_refunds',
  'transfer_verification_payment_claims']);

-- Operación (sólo postgres) ---------------------------------------------------------

create or replace function public.platform_maintenance_start(p_release text, p_reason text)
returns jsonb
language plpgsql
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_state public.platform_maintenance%rowtype;
begin
  if length(btrim(coalesce(p_release, ''))) < 3 or length(btrim(coalesce(p_reason, ''))) < 10 then
    raise exception 'PLATFORM_MAINTENANCE_REASON_REQUIRED';
  end if;
  select * into v_state from public.platform_maintenance where id = 1 for update;
  if v_state.active then
    if v_state.release is distinct from btrim(p_release) then
      raise exception 'PLATFORM_MAINTENANCE_OTHER_RELEASE_ACTIVE: %', v_state.release;
    end if;
    return to_jsonb(v_state);
  end if;
  update public.platform_maintenance
  set active = true, release = btrim(p_release), reason = btrim(p_reason), started_at = now(),
      started_by = session_user, ended_at = null, ended_by = null
  where id = 1
  returning * into v_state;
  insert into public.platform_maintenance_events (action, release, reason) values ('started', v_state.release, v_state.reason);
  return to_jsonb(v_state);
end;
$$;

-- Transacciones de PostgREST que empezaron antes de activar y siguen abiertas.
create or replace function public.platform_maintenance_status()
returns table (active boolean, release text, started_at timestamptz, inflight_transactions integer, unknown_sessions integer)
language sql
volatile
set search_path = pg_catalog, public, pg_temp
as $$
  select m.active, m.release, m.started_at,
    (select count(*)::integer from pg_stat_activity a
      where a.usename = 'authenticator' and a.pid <> pg_backend_pid()
        and a.xact_start is not null and m.started_at is not null and a.xact_start < m.started_at),
    -- Sin visibilidad de la sesión (privilegios): no se puede afirmar que terminó.
    (select count(*)::integer from pg_stat_activity a
      where a.usename = 'authenticator' and a.state is null)
  from public.platform_maintenance m
  where m.id = 1;
$$;

create or replace function public.platform_maintenance_end(p_release text, p_reason text)
returns jsonb
language plpgsql
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_state public.platform_maintenance%rowtype;
  v_failed text;
  v_checks integer;
begin
  if length(btrim(coalesce(p_reason, ''))) < 10 then
    raise exception 'PLATFORM_MAINTENANCE_REASON_REQUIRED';
  end if;
  select * into v_state from public.platform_maintenance where id = 1 for update;
  if not v_state.active then
    raise exception 'PLATFORM_MAINTENANCE_NOT_ACTIVE';
  end if;
  if v_state.release is distinct from btrim(coalesce(p_release, '')) then
    raise exception 'PLATFORM_MAINTENANCE_OTHER_RELEASE_ACTIVE: %', v_state.release;
  end if;
  -- La verificación la crea la última migración del lote: sin ella, el lote no terminó.
  if to_regprocedure('public.platform_release_readiness(text)') is null then
    raise exception 'PLATFORM_RELEASE_NOT_READY: falta platform_release_readiness (secuencia de migraciones incompleta)';
  end if;
  execute 'select count(*)::integer, string_agg(format(''%s=%s (esperado %s)'', check_name, value, expected), '', '')
      filter (where not ok) from public.platform_release_readiness($1)'
    into v_checks, v_failed using v_state.release;
  if v_checks = 0 or v_failed is not null then
    raise exception 'PLATFORM_RELEASE_NOT_READY: %', coalesce(v_failed, 'sin verificaciones');
  end if;
  update public.platform_maintenance
  set active = false, ended_at = now(), ended_by = session_user
  where id = 1
  returning * into v_state;
  insert into public.platform_maintenance_events (action, release, reason, detail)
  values ('ended', v_state.release, btrim(p_reason), jsonb_build_object('checks', v_checks));
  return to_jsonb(v_state);
end;
$$;

revoke all on function public.platform_maintenance_gate() from public, anon, authenticated, service_role;
revoke all on function public.platform_maintenance_attach_gate(text[]) from public, anon, authenticated, service_role;
revoke all on function public.platform_maintenance_start(text, text) from public, anon, authenticated, service_role;
revoke all on function public.platform_maintenance_status() from public, anon, authenticated, service_role;
revoke all on function public.platform_maintenance_end(text, text) from public, anon, authenticated, service_role;
revoke all on function public.prevent_platform_maintenance_event_changes() from public, anon, authenticated, service_role;

commit;
