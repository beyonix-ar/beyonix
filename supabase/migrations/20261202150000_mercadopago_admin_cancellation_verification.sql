-- P1 n.º 6 (auditoría Codex): cancelación administrativa y conciliación posterior.
--
-- HUECO:
-- 1. admin_cancel_order (rechazo de un pedido impago) y super_admin_cancel_order
--    decidían sólo con el estado local: si Mercado Pago acababa de aprobar un
--    pago y el webhook no llegó (o llegó tarde), el pedido quedaba cancelado y
--    cobrado. Cualquier consumidor service_role de esas RPC podía cancelar sin
--    consultar Mercado Pago.
-- 2. Carrera residual del P1 n.º 2: la cancelación transaccional del cron y
--    del reemplazo (cancel_mercadopago_checkout_with_restitution) no miraba la
--    alerta durable "pago aprobado pendiente de confirmación" registrada en
--    paralelo por otro proceso.
-- 3. Un pedido cancelado no volvía a verificarse contra Mercado Pago: sin
--    webhook, una aprobación tardía quedaba sin seguimiento.
--
-- CORRECCIÓN (ninguna firma ni tipo de retorno cambia):
-- * mercadopago_order_cancellation_checks: constancia de que la app consultó
--   Mercado Pago (búsqueda completa, sin pagos aprobados ni en curso) para ese
--   pedido y ese operador. Vale 2 minutos y se consume una sola vez.
-- * assert_mercadopago_order_cancellation_verified: dentro de admin_cancel_order
--   y super_admin_cancel_order, con la fila del pedido ya bloqueada, exige esa
--   constancia para un pedido de Mercado Pago SIN pago confirmado y rechaza la
--   cancelación ante evidencia financiera local (alerta abierta de pago
--   aprobado, autorización o mediación, o un pago en curso aparecido después
--   de la verificación). Pedidos pagados y devoluciones: sin cambios.
-- * cancel_mercadopago_checkout_with_restitution: no cancela si hay evidencia
--   financiera local abierta (devuelve cancelled=false, como cualquier pedido
--   no elegible).
-- * Conciliación de pedidos cancelados: cola persistente con lease y backoff
--   (mercadopago_cancelled_order_reconciliation). Horizonte: pedidos cancelados
--   en los últimos 30 días; se dan por conciliados 7 días después de la
--   cancelación (o del vencimiento de la preferencia, lo último) con una
--   búsqueda completa sin pagos en curso. Un aprobado tardío se registra con la
--   alerta durable existente (nunca reactiva el pedido ni reintegra). Lo que no
--   puede verificarse queda marcado como 'unverifiable', visible para Admin.

begin;

-- 1. Constancia de verificación previa ----------------------------------------

create table if not exists public.mercadopago_order_cancellation_checks (
  id uuid primary key default gen_random_uuid(),
  order_id bigint not null references public.ordenes(id) on delete cascade,
  actor_id uuid not null,
  order_payment_status text,
  evidence jsonb not null default '{}'::jsonb,
  checked_at timestamptz not null default now(),
  consumed_at timestamptz
);

create index if not exists mercadopago_order_cancellation_checks_open_idx
  on public.mercadopago_order_cancellation_checks (order_id, actor_id, checked_at desc)
  where consumed_at is null;

alter table public.mercadopago_order_cancellation_checks enable row level security;
revoke all on public.mercadopago_order_cancellation_checks from public, anon, authenticated;
grant all on public.mercadopago_order_cancellation_checks to service_role;

create or replace function public.record_mercadopago_order_cancellation_check(
  p_order_id bigint,
  p_actor_id uuid,
  p_evidence jsonb default '{}'::jsonb
)
returns uuid
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_payment_status text;
  v_id uuid;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'FORBIDDEN';
  end if;
  if not exists (
    select 1 from public.profiles where id = p_actor_id and rol in ('operador', 'admin', 'super_admin')
  ) then
    raise exception 'FORBIDDEN';
  end if;
  select payment_status into v_payment_status from public.ordenes where id = p_order_id;
  if not found then
    raise exception 'ORDER_NOT_FOUND';
  end if;
  insert into public.mercadopago_order_cancellation_checks (order_id, actor_id, order_payment_status, evidence)
  values (p_order_id, p_actor_id, v_payment_status, coalesce(p_evidence, '{}'::jsonb))
  returning id into v_id;
  return v_id;
end;
$$;

revoke all on function public.record_mercadopago_order_cancellation_check(bigint, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.record_mercadopago_order_cancellation_check(bigint, uuid, jsonb) to service_role;

-- 2. Evidencia financiera local ------------------------------------------------

create or replace function public.order_has_open_mercadopago_payment_evidence(p_order public.ordenes)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(p_order.payment_status, '') in ('authorized', 'in_mediation')
    or exists (select 1 from public.open_unconfirmed_payment_incidents(p_order.id))
$$;

revoke all on function public.order_has_open_mercadopago_payment_evidence(public.ordenes) from public, anon, authenticated;
grant execute on function public.order_has_open_mercadopago_payment_evidence(public.ordenes) to service_role;

-- Se llama con la fila del pedido YA bloqueada (FOR UPDATE) por la RPC de
-- cancelación: el webhook y la alerta del cron toman la misma fila, así que
-- toda evidencia registrada antes es visible acá y la posterior ve el pedido
-- cancelado (y queda como alerta / conciliación).
create or replace function public.assert_mercadopago_order_cancellation_verified(
  p_order public.ordenes,
  p_actor_id uuid
)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_check public.mercadopago_order_cancellation_checks%rowtype;
begin
  if p_order.payment_method_id is distinct from 'mercadopago' then
    return;
  end if;
  -- Pedido con pago confirmado: rigen las reglas existentes (reintegro, NC).
  if p_order.paid_at is not null
     or coalesce(p_order.payment_confirmed_amount, 0) > 0
     or coalesce(p_order.payment_status, '') in ('confirmado', 'approved', 'confirmed')
     or coalesce(p_order.financial_status, '') in ('payment_confirmed', 'refund_pending', 'refunded') then
    return;
  end if;

  if public.order_has_open_mercadopago_payment_evidence(p_order) then
    raise exception 'MERCADOPAGO_PAYMENT_EVIDENCE_PRESENT';
  end if;

  select * into v_check
  from public.mercadopago_order_cancellation_checks
  where order_id = p_order.id
    and actor_id = p_actor_id
    and consumed_at is null
    and checked_at >= now() - interval '2 minutes'
  order by checked_at desc
  limit 1
  for update;
  if not found then
    raise exception 'MERCADOPAGO_VERIFICATION_REQUIRED';
  end if;
  -- Un pago en curso informado DESPUÉS de la verificación la invalida.
  if coalesce(p_order.payment_status, '') in ('pending', 'in_process')
     and p_order.payment_status is distinct from v_check.order_payment_status then
    raise exception 'MERCADOPAGO_PAYMENT_EVIDENCE_PRESENT';
  end if;

  update public.mercadopago_order_cancellation_checks set consumed_at = now() where id = v_check.id;
end;
$$;

revoke all on function public.assert_mercadopago_order_cancellation_verified(public.ordenes, uuid) from public, anon, authenticated;
grant execute on function public.assert_mercadopago_order_cancellation_verified(public.ordenes, uuid) to service_role;

-- 3. Guardas dentro de las transiciones de cancelación ---------------------------
-- Mismo método que 20261104120000: se reemplaza sólo el texto indicado de la
-- definición vigente, fallando cerrado (anterior 1 y nueva 0 => se aplica;
-- anterior 0 y nueva 1 => ya aplicado; otro caso o función ausente => EXCEPTION).
do $migration$
declare
  v_target record;
  v_definition text;
  v_old integer;
  v_new integer;
  v_checked integer := 0;
begin
  for v_target in
    select * from (values
      -- Orden de locks único (advisory del pedido -> fila), como super_admin_cancel_order y
      -- la baja del cron: antes admin_cancel_order tomaba la fila y luego, en el reintegro,
      -- el advisory, y una cancelación concurrente de Super Admin terminaba en deadlock.
      ('public.admin_cancel_order(bigint,uuid,text,text,text,text)',
       $old$v_action := lower(coalesce(p_action, ''));$old$,
       $new$perform pg_advisory_xact_lock(hashtext('order-credit-reversal:' || p_order_id::text)); v_action := lower(coalesce(p_action, ''));$new$),
      ('public.admin_cancel_order(bigint,uuid,text,text,text,text)',
       $old$v_next_financial_status := case$old$,
       $new$perform public.assert_mercadopago_order_cancellation_verified(v_order, p_admin_id); v_next_financial_status := case$new$),
      ('public.super_admin_cancel_order(bigint,uuid,text,text)',
       $old$v_refund_due := v_paid and v_order.financial_status is distinct from 'refunded';$old$,
       $new$perform public.assert_mercadopago_order_cancellation_verified(v_order, p_actor_id); v_refund_due := v_paid and v_order.financial_status is distinct from 'refunded';$new$),
      ('public.cancel_mercadopago_checkout_with_restitution(bigint,text,timestamp with time zone,text,text,jsonb,timestamp with time zone,text[],timestamp with time zone)',
       $old$and (p_claim_cutoff is null or o.mercadopago_preference_claimed_at is null or o.mercadopago_preference_claimed_at < p_claim_cutoff)$old$,
       $new$and (p_claim_cutoff is null or o.mercadopago_preference_claimed_at is null or o.mercadopago_preference_claimed_at < p_claim_cutoff) and not public.order_has_open_mercadopago_payment_evidence(o)$new$)
    ) as t(signature, old_text, new_text)
  loop
    v_checked := v_checked + 1;
    if to_regprocedure(v_target.signature) is null then
      raise exception 'MP_CANCELLATION_GUARD_FUNCTION_MISSING: %', v_target.signature;
    end if;
    v_definition := pg_get_functiondef(to_regprocedure(v_target.signature));
    v_new := (length(v_definition) - length(replace(v_definition, v_target.new_text, ''))) / length(v_target.new_text);
    v_old := (length(v_definition) - length(replace(v_definition, v_target.old_text, ''))) / length(v_target.old_text) - v_new;
    if v_old = 0 and v_new = 1 then continue; end if;
    if v_old <> 1 or v_new <> 0 then
      raise exception 'MP_CANCELLATION_GUARD_UNEXPECTED: % (anterior=%, nueva=%)', v_target.signature, v_old, v_new;
    end if;
    execute replace(v_definition, v_target.old_text, v_target.new_text);
    v_definition := pg_get_functiondef(to_regprocedure(v_target.signature));
    if position(v_target.new_text in v_definition) = 0 then
      raise exception 'MP_CANCELLATION_GUARD_NOT_APPLIED: %', v_target.signature;
    end if;
  end loop;
  if v_checked <> 4 then
    raise exception 'MP_CANCELLATION_GUARD_COUNT: % de 4', v_checked;
  end if;
end
$migration$;

-- 4. Conciliación periódica de pedidos cancelados ------------------------------

create table if not exists public.mercadopago_cancelled_order_reconciliation (
  order_id bigint primary key references public.ordenes(id) on delete cascade,
  attempts integer not null default 0,
  next_attempt_at timestamptz,
  last_result text,
  reconciled_at timestamptz,
  unverifiable_at timestamptz,
  updated_at timestamptz not null default now()
);

comment on table public.mercadopago_cancelled_order_reconciliation is
  'Verificación posterior contra Mercado Pago de pedidos cancelados sin pago confirmado (últimos 30 días). reconciled_at = conciliado; unverifiable_at = requiere revisión manual.';

create index if not exists mercadopago_cancelled_order_reconciliation_queue_idx
  on public.mercadopago_cancelled_order_reconciliation (next_attempt_at nulls first)
  where reconciled_at is null and unverifiable_at is null;

alter table public.mercadopago_cancelled_order_reconciliation enable row level security;
drop policy if exists "Admins can read cancelled order reconciliation" on public.mercadopago_cancelled_order_reconciliation;
create policy "Admins can read cancelled order reconciliation"
  on public.mercadopago_cancelled_order_reconciliation
  as permissive for select to authenticated
  using (current_user_role() = any (array['admin', 'super_admin']));
revoke all on public.mercadopago_cancelled_order_reconciliation from public, anon, authenticated;
grant select on public.mercadopago_cancelled_order_reconciliation to authenticated;
grant all on public.mercadopago_cancelled_order_reconciliation to service_role;

create or replace function public.claim_mercadopago_cancelled_order_reconciliation(
  p_limit integer,
  p_lease_seconds integer,
  p_horizon_days integer
)
returns table (order_row jsonb, attempts integer)
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'FORBIDDEN';
  end if;
  -- Reclamos serializados (son breves): dos corridas nunca toman el mismo pedido.
  perform pg_advisory_xact_lock(hashtext('mercadopago-cancelled-order-reconciliation'));

  return query
  with candidates as (
    select o.id
    from public.ordenes o
    left join public.mercadopago_cancelled_order_reconciliation r on r.order_id = o.id
    where o.payment_method_id = 'mercadopago'
      and o.estado = 'cancelado'
      and o.payment_confirmed_at is null
      and o.paid_at is null
      and coalesce(o.payment_confirmed_amount, 0) = 0
      and r.reconciled_at is null
      and r.unverifiable_at is null
      and (r.order_id is not null
        or o.cancelled_at >= now() - make_interval(days => greatest(coalesce(p_horizon_days, 30), 1)))
      and (r.next_attempt_at is null or r.next_attempt_at <= now())
    order by r.next_attempt_at nulls first, o.cancelled_at nulls last, o.id
    limit greatest(1, least(coalesce(p_limit, 20), 100))
  ),
  claimed as (
    insert into public.mercadopago_cancelled_order_reconciliation as q (order_id, attempts, next_attempt_at, updated_at)
    select c.id, 1, now() + make_interval(secs => greatest(coalesce(p_lease_seconds, 600), 60)), now()
    from candidates c
    on conflict (order_id) do update
      set attempts = q.attempts + 1, next_attempt_at = excluded.next_attempt_at, updated_at = now()
    returning q.order_id, q.attempts
  )
  select jsonb_build_object(
      'id', o.id, 'created_at', o.created_at, 'estado', o.estado, 'total', o.total,
      'external_amount_due', o.external_amount_due, 'financial_status', o.financial_status,
      'payment_status', o.payment_status, 'payment_id', o.payment_id,
      'payment_confirmed_at', o.payment_confirmed_at, 'cancelled_at', o.cancelled_at,
      'mercadopago_preference_expires_at', o.mercadopago_preference_expires_at,
      'mercadopago_reference', o.mercadopago_reference,
      'mercadopago_reference_assigned_at', o.mercadopago_reference_assigned_at,
      'mercadopago_checkout_fingerprint', o.mercadopago_checkout_fingerprint),
    c.attempts
  from claimed c
  join public.ordenes o on o.id = c.order_id;
end;
$$;

revoke all on function public.claim_mercadopago_cancelled_order_reconciliation(integer, integer, integer) from public, anon, authenticated;
grant execute on function public.claim_mercadopago_cancelled_order_reconciliation(integer, integer, integer) to service_role;

create or replace function public.finish_mercadopago_cancelled_order_reconciliation(
  p_order_id bigint,
  p_result text,
  p_outcome text,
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
  if p_outcome not in ('reconciled', 'retry', 'unverifiable') then
    raise exception 'INVALID_RECONCILIATION_OUTCOME';
  end if;
  update public.mercadopago_cancelled_order_reconciliation
  set last_result = left(coalesce(p_result, ''), 80),
      reconciled_at = case when p_outcome = 'reconciled' then now() end,
      unverifiable_at = case when p_outcome = 'unverifiable' then now() end,
      next_attempt_at = case when p_outcome = 'retry'
        then now() + make_interval(secs => greatest(coalesce(p_retry_seconds, 900), 60)) end,
      updated_at = now()
  where order_id = p_order_id
    and reconciled_at is null
    and unverifiable_at is null;
end;
$$;

revoke all on function public.finish_mercadopago_cancelled_order_reconciliation(bigint, text, text, integer) from public, anon, authenticated;
grant execute on function public.finish_mercadopago_cancelled_order_reconciliation(bigint, text, text, integer) to service_role;

notify pgrst, 'reload schema';

commit;
