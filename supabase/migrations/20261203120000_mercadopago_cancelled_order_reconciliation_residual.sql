-- Conciliación de pedidos cancelados de Mercado Pago: cierre prematuro y
-- alertas perdidas (auditoría Codex sobre 20261202150000).
--
-- HUECO:
-- 1. La conciliación se cerraba para siempre 7 días después de la cancelación
--    (o del vencimiento de la preferencia) con una sola búsqueda completa sin
--    pagos: una aprobación tardía sin webhook ya no se detectaba nunca.
-- 2. Sólo entraban a la cola pedidos cancelados en los últimos 30 días: los
--    anteriores quedaban excluidos en silencio.
-- 3. 'unverifiable' era terminal y excluía el pedido de la cola: la alerta
--    nunca se recuperaba aunque una verificación posterior fuera correcta.
--
-- CORRECCIÓN (la política vive en lib/orders/mercadopago-cancelled-order-reconciliation.ts,
-- la misma que las cargas de saldo, 20261202160000):
-- * claim sin límite de antigüedad: todo pedido cancelado de Mercado Pago sin
--   pago confirmado entra a la cola. next_attempt_at NULL en una fila de la
--   cola = conciliación cerrada (conciliado o fuera del horizonte de búsqueda).
-- * finish:
--     'reconciled'          cierra (última verificación posible dentro del horizonte).
--     'retry'               reprograma; con p_verified resuelve la alerta.
--     'unverifiable'        alerta visible (unverifiable_at) y sigue reintentando.
--     'unverifiable_final'  alerta visible y cierra: fuera del horizonte de
--                           /v1/payments/search no hay forma automática de verificar.
-- * Se reabren las filas cerradas por la política anterior (conciliadas a los
--   7 días o marcadas no verificables sin estar fuera del horizonte).
-- Sólo service_role. Ninguna regla reactiva pedidos ni reintegra dinero.

begin;

drop function if exists public.claim_mercadopago_cancelled_order_reconciliation(integer, integer, integer);

create or replace function public.claim_mercadopago_cancelled_order_reconciliation(
  p_limit integer,
  p_lease_seconds integer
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
      and (r.order_id is null
        or (r.reconciled_at is null and r.next_attempt_at is not null and r.next_attempt_at <= now()))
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

revoke all on function public.claim_mercadopago_cancelled_order_reconciliation(integer, integer) from public, anon, authenticated;
grant execute on function public.claim_mercadopago_cancelled_order_reconciliation(integer, integer) to service_role;

drop function if exists public.finish_mercadopago_cancelled_order_reconciliation(bigint, text, text, integer);

create or replace function public.finish_mercadopago_cancelled_order_reconciliation(
  p_order_id bigint,
  p_result text,
  p_outcome text,
  p_retry_seconds integer,
  p_verified boolean default false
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
  if p_outcome is null or p_outcome not in ('reconciled', 'retry', 'unverifiable', 'unverifiable_final') then
    raise exception 'INVALID_RECONCILIATION_OUTCOME';
  end if;
  update public.mercadopago_cancelled_order_reconciliation
  set last_result = left(coalesce(p_result, ''), 80),
      reconciled_at = case when p_outcome = 'reconciled' then now() end,
      unverifiable_at = case
        when p_outcome in ('unverifiable', 'unverifiable_final') then coalesce(unverifiable_at, now())
        when p_outcome = 'reconciled' or coalesce(p_verified, false) then null
        else unverifiable_at
      end,
      next_attempt_at = case when p_outcome in ('retry', 'unverifiable')
        then now() + make_interval(secs => greatest(coalesce(p_retry_seconds, 900), 60)) end,
      updated_at = now()
  where order_id = p_order_id
    and reconciled_at is null;
end;
$$;

revoke all on function public.finish_mercadopago_cancelled_order_reconciliation(bigint, text, text, integer, boolean)
  from public, anon, authenticated;
grant execute on function public.finish_mercadopago_cancelled_order_reconciliation(bigint, text, text, integer, boolean)
  to service_role;

drop index if exists public.mercadopago_cancelled_order_reconciliation_queue_idx;
create index if not exists mercadopago_cancelled_order_reconciliation_open_queue_idx
  on public.mercadopago_cancelled_order_reconciliation (next_attempt_at)
  where reconciled_at is null and next_attempt_at is not null;

comment on table public.mercadopago_cancelled_order_reconciliation is
  'Verificación posterior contra Mercado Pago de pedidos cancelados sin pago confirmado. reconciled_at = conciliado (cerrado); unverifiable_at = requiere revisión manual (se resuelve sola al verificar); next_attempt_at NULL sin reconciled_at = fuera del horizonte de búsqueda.';

-- Reapertura de lo cerrado por la política anterior (cierre a los 7 días /
-- no verificable a los 30). Lo que ya estaba fuera del horizonte de búsqueda
-- queda cerrado y visible.
update public.mercadopago_cancelled_order_reconciliation
set reconciled_at = null,
    next_attempt_at = now(),
    updated_at = now()
where next_attempt_at is null
  and coalesce(last_result, '') not like '%outside_search_horizon%';

notify pgrst, 'reload schema';

commit;
