-- P1 n.º 5 (auditoría Codex): conciliación de cargas de saldo de Mercado Pago.
--
-- HUECO:
-- 1. El cron /api/cron/expire-mercadopago-orders cancelaba en bloque toda carga
--    'pendiente_pago' con más de 45 minutos, SIN consultar Mercado Pago. Si el
--    cliente pagó y el webhook nunca llegó, la carga quedaba 'cancelado' sin
--    acreditación y nada volvía a revisarla.
-- 2. Un segundo pago aprobado sobre una carga ya acreditada hacía fallar
--    credit_customer_credit_topup_from_mercadopago con
--    TOPUP_ALREADY_CREDITED_BY_DIFFERENT_PAYMENT: el webhook respondía 500
--    hasta que Mercado Pago dejaba de reintentar y el dinero cobrado quedaba
--    sin registro.
--
-- CORRECCIÓN (sólo agrega columnas nullable/con default, una tabla y funciones
-- nuevas: el código publicado sigue funcionando sin cambios; ninguna función
-- existente se redefine):
-- * Progreso durable por carga (mercadopago_reconcile_*): cada carga de
--   Mercado Pago no terminal se verifica contra Mercado Pago hasta quedar
--   conciliada (búsqueda completa, sin pagos en curso y fuera de la ventana en
--   la que todavía puede aparecer un pago). Incluye las ya canceladas a
--   ciegas por versiones anteriores y las acreditadas (pagos adicionales).
--   Rotación justa con backoff: una carga protegida no frena a las demás.
-- * claim_customer_credit_topup_reconciliation: reclama un lote con
--   FOR UPDATE SKIP LOCKED + lease; dos corridas concurrentes no procesan la
--   misma carga (y si lo hicieran, acreditar sigue siendo idempotente).
-- * expire_customer_credit_topup_checkout: único camino de cancelación por
--   vencimiento, condicional a 'pendiente_pago' (si el webhook acreditó en el
--   medio, no hace nada). Lo llama el cron sólo con evidencia completa.
-- * customer_credit_topup_payment_incidents + record_...: registro durable e
--   idempotente (incident_key único) de pagos aprobados que no acreditan
--   (pago adicional, validación fallida) y de cargas que no pueden
--   verificarse. Visible para Admin/Super Admin (RLS de lectura).
-- * finish_customer_credit_topup_reconciliation: guarda el resultado y el
--   próximo intento; al conciliar, cierra la alerta de verificación pendiente.
-- Nunca se reintegra dinero automáticamente.

begin;

-- 1. Progreso de conciliación por carga --------------------------------------

alter table public.customer_credit_topups
  add column if not exists mercadopago_reconciled_at timestamptz,
  add column if not exists mercadopago_reconcile_next_at timestamptz,
  add column if not exists mercadopago_reconcile_attempts integer not null default 0,
  add column if not exists mercadopago_reconcile_last_result text;

comment on column public.customer_credit_topups.mercadopago_reconciled_at is
  'Conciliación con Mercado Pago terminada: búsqueda completa, sin pagos en curso y fuera de la ventana de pago. NULL = la carga sigue en verificación periódica.';
comment on column public.customer_credit_topups.mercadopago_reconcile_next_at is
  'Próxima verificación contra Mercado Pago (NULL = cuanto antes). También actúa como lease del cron.';

create index if not exists customer_credit_topups_mp_reconcile_queue_idx
  on public.customer_credit_topups (mercadopago_reconcile_next_at nulls first, created_at, id)
  where payment_method = 'mercadopago' and mercadopago_reconciled_at is null;

-- 2. Incidencias durables ------------------------------------------------------

create table if not exists public.customer_credit_topup_payment_incidents (
  id bigint generated always as identity primary key,
  topup_id uuid not null references public.customer_credit_topups(id) on delete cascade,
  user_id uuid not null,
  incident_key text not null,
  reason text not null,
  payment_id text,
  payment_status text,
  detail jsonb not null default '{}'::jsonb,
  detected_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  occurrences integer not null default 1,
  resolved_at timestamptz,
  resolved_by uuid,
  resolution text,
  resolution_note text,
  constraint customer_credit_topup_payment_incidents_key_unique unique (incident_key),
  constraint customer_credit_topup_payment_incidents_reason_check check (reason in (
    'additional_approved_payment', 'approved_payment_not_credited', 'verification_pending')),
  constraint customer_credit_topup_payment_incidents_payment_check check (
    reason = 'verification_pending' or nullif(btrim(coalesce(payment_id, '')), '') is not null),
  constraint customer_credit_topup_payment_incidents_resolution_check check (
    resolution is null or resolution in ('resolved', 'false_positive', 'auto_reconciled'))
);

comment on table public.customer_credit_topup_payment_incidents is
  'Cargas de saldo de Mercado Pago que requieren revisión: pagos aprobados que no se acreditaron (adicionales o con validación fallida) y cargas que no pueden verificarse. Nunca reintegra ni acredita por sí sola.';

create index if not exists customer_credit_topup_payment_incidents_open_idx
  on public.customer_credit_topup_payment_incidents (detected_at desc)
  where resolved_at is null;

alter table public.customer_credit_topup_payment_incidents enable row level security;

drop policy if exists "Admins can read credit topup incidents" on public.customer_credit_topup_payment_incidents;
create policy "Admins can read credit topup incidents"
  on public.customer_credit_topup_payment_incidents
  as permissive
  for select
  to authenticated
  using (current_user_role() = any (array['admin', 'super_admin']));

revoke all on public.customer_credit_topup_payment_incidents from public, anon, authenticated;
grant select on public.customer_credit_topup_payment_incidents to authenticated;
grant all on public.customer_credit_topup_payment_incidents to service_role;

-- 3. Registro de incidencias ---------------------------------------------------

create or replace function public.record_customer_credit_topup_payment_incident(
  p_topup_id uuid,
  p_reason text,
  p_payment_id text,
  p_payment_status text,
  p_detail jsonb default '{}'::jsonb
)
returns text
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_topup public.customer_credit_topups%rowtype;
  v_payment_id text := nullif(btrim(coalesce(p_payment_id, '')), '');
  v_key text;
  v_inserted boolean;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'FORBIDDEN';
  end if;
  if p_reason not in ('additional_approved_payment', 'approved_payment_not_credited', 'verification_pending') then
    raise exception 'INVALID_INCIDENT_REASON';
  end if;
  if p_reason <> 'verification_pending' and v_payment_id is null then
    raise exception 'PAYMENT_ID_REQUIRED';
  end if;

  -- FOR SHARE: espera una acreditación en curso de la misma carga y decide
  -- con su resultado (mismo criterio que la alerta de pedidos).
  select * into v_topup from public.customer_credit_topups where id = p_topup_id for share;
  if not found then
    return 'topup_not_found';
  end if;
  if v_payment_id is not null
     and v_topup.status = 'acreditado'
     and v_topup.mercadopago_payment_id = v_payment_id then
    return 'already_credited';
  end if;

  v_key := p_topup_id::text || ':' || coalesce(v_payment_id, p_reason);

  insert into public.customer_credit_topup_payment_incidents (
    topup_id, user_id, incident_key, reason, payment_id, payment_status, detail)
  values (
    p_topup_id, v_topup.user_id, v_key, p_reason, v_payment_id, p_payment_status,
    coalesce(p_detail, '{}'::jsonb))
  on conflict (incident_key) do update
    set last_seen_at = now(),
        occurrences = public.customer_credit_topup_payment_incidents.occurrences + 1,
        payment_status = coalesce(excluded.payment_status, public.customer_credit_topup_payment_incidents.payment_status)
  returning (xmax = 0) into v_inserted;

  return case when v_inserted then 'recorded' else 'duplicate' end;
end;
$$;

revoke all on function public.record_customer_credit_topup_payment_incident(uuid, text, text, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.record_customer_credit_topup_payment_incident(uuid, text, text, text, jsonb)
  to service_role;

-- 4. Cola de conciliación ------------------------------------------------------

create or replace function public.claim_customer_credit_topup_reconciliation(
  p_limit integer,
  p_lease_seconds integer,
  p_min_age_seconds integer
)
returns table (
  id uuid,
  user_id uuid,
  status text,
  external_reference text,
  mercadopago_payment_id text,
  created_at timestamptz,
  attempts integer
)
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'FORBIDDEN';
  end if;

  return query
  with candidates as (
    select t.id
    from public.customer_credit_topups t
    where t.payment_method = 'mercadopago'
      and t.mercadopago_reconciled_at is null
      and t.status in ('pendiente_pago', 'cancelado', 'rechazado', 'acreditado')
      and t.external_reference like 'credit-topup:%'
      and t.created_at <= now() - make_interval(secs => greatest(coalesce(p_min_age_seconds, 0), 0))
      and (t.mercadopago_reconcile_next_at is null or t.mercadopago_reconcile_next_at <= now())
    order by t.mercadopago_reconcile_next_at nulls first, t.created_at, t.id
    limit greatest(1, least(coalesce(p_limit, 20), 100))
    for update skip locked
  )
  update public.customer_credit_topups t
  set mercadopago_reconcile_next_at = now() + make_interval(secs => greatest(coalesce(p_lease_seconds, 600), 60)),
      mercadopago_reconcile_attempts = t.mercadopago_reconcile_attempts + 1
  from candidates c
  where t.id = c.id
  returning t.id, t.user_id, t.status, t.external_reference, t.mercadopago_payment_id, t.created_at,
    t.mercadopago_reconcile_attempts;
end;
$$;

revoke all on function public.claim_customer_credit_topup_reconciliation(integer, integer, integer)
  from public, anon, authenticated;
grant execute on function public.claim_customer_credit_topup_reconciliation(integer, integer, integer)
  to service_role;

-- Cancelación por vencimiento: sólo una carga todavía pendiente. Si el webhook
-- (o la conciliación) acreditó en el medio, no cambia nada.
create or replace function public.expire_customer_credit_topup_checkout(p_topup_id uuid)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_rows integer;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'FORBIDDEN';
  end if;

  update public.customer_credit_topups
  set status = 'cancelado',
      mercadopago_status = 'checkout_expired',
      updated_at = now()
  where id = p_topup_id
    and payment_method = 'mercadopago'
    and status = 'pendiente_pago';
  get diagnostics v_rows = row_count;
  return v_rows > 0;
end;
$$;

revoke all on function public.expire_customer_credit_topup_checkout(uuid) from public, anon, authenticated;
grant execute on function public.expire_customer_credit_topup_checkout(uuid) to service_role;

create or replace function public.finish_customer_credit_topup_reconciliation(
  p_topup_id uuid,
  p_result text,
  p_reconciled boolean,
  p_retry_seconds integer
)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'FORBIDDEN';
  end if;

  update public.customer_credit_topups
  set mercadopago_reconcile_last_result = left(coalesce(p_result, ''), 80),
      mercadopago_reconciled_at = case when p_reconciled then now() else null end,
      mercadopago_reconcile_next_at = case when p_reconciled then null
        else now() + make_interval(secs => greatest(coalesce(p_retry_seconds, 900), 60)) end
  where id = p_topup_id
    and mercadopago_reconciled_at is null;

  if p_reconciled then
    update public.customer_credit_topup_payment_incidents
    set resolved_at = now(), resolution = 'auto_reconciled'
    where topup_id = p_topup_id
      and reason = 'verification_pending'
      and resolved_at is null;
  end if;
end;
$$;

revoke all on function public.finish_customer_credit_topup_reconciliation(uuid, text, boolean, integer)
  from public, anon, authenticated;
grant execute on function public.finish_customer_credit_topup_reconciliation(uuid, text, boolean, integer)
  to service_role;

notify pgrst, 'reload schema';

commit;
