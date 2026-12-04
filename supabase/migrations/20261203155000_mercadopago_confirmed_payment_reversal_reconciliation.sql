-- Conciliación de reintegros y contracargos sobre pagos de Mercado Pago ya
-- confirmados, sin depender del webhook.
--
-- HUECO (Codex): un reintegro externo o un contracargo sobre un pago ya
-- confirmado sólo se registraba si llegaba el webhook. Si el webhook fallaba
-- (p. ej. escrituras rechazadas por el mantenimiento) y Mercado Pago no lo
-- reenviaba, la reversión se perdía: ningún cron volvía a consultar pagos ya
-- confirmados. Además, el cambio de payment_status y su evento de auditoría
-- eran dos escrituras separadas y la auditoría fallida se silenciaba: un
-- reintento ya no la repetía (el UPDATE condicional ya no aplicaba).
--
-- CORRECCIÓN (la política vive en lib/mercadopago/payment-reversal-reconciliation.ts
-- y el procesamiento, común al webhook, en lib/mercadopago/post-confirmation-reversal.ts):
-- * record_mercadopago_payment_reversal: payment_status del reintegro total o
--   contracargo + evento de auditoría en UNA transacción, con la fila del pedido
--   bloqueada y el pago verificado contra el pedido. Idempotente: un segundo
--   registro (webhook y conciliación a la vez, reintentos) devuelve
--   'already_recorded' sin duplicar nada. Nunca toca financial_status, estado,
--   stock, saldo, facturas, notas de crédito, envíos ni reintegros.
-- * mercadopago_payment_reversal_reconciliation: cola persistente por pedido y
--   pago confirmado (lease, intentos, última verificación, alerta de
--   verificación imposible y pago que Mercado Pago ya no deja consultar).
--   Ningún pago confirmado sale de la cola por antigüedad: Mercado Pago
--   documenta 180 días para REINTEGRAR, pero no hay un plazo máximo
--   verificable para los CONTRACARGOS. La antigüedad sólo baja la frecuencia
--   (la política vive en la app); nunca excluye.
-- * claim/finish: sólo service_role; reclamos serializados (dos corridas nunca
--   toman el mismo pago). Todo pago confirmado sin fila en la cola es
--   candidato, sea cual sea su antigüedad.
-- * Recuperación después del mantenimiento: al levantarse
--   (platform_maintenance active true -> false) toda la cola vuelve a
--   verificarse de inmediato, de lo más reciente a lo más antiguo.
--   mercadopago_payment_reversal_recovery_status() distingue verificaciones
--   pendientes, pagos no verificables, pagos no consultables, reversiones
--   detectadas e incidencias de reversión sin resolver; recovery_complete
--   sólo es true cuando ninguna de esas condiciones impide afirmarlo.
-- Ninguna regla genera reintegros: sólo GET a Mercado Pago (desde la app) y
-- registro de evidencia.

begin;

-- 1. Registro atómico de la reversión ----------------------------------------

create or replace function public.record_mercadopago_payment_reversal(
  p_order_id bigint,
  p_payment_id text,
  p_payment_status text,
  p_metadata jsonb
)
returns text
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_order public.ordenes%rowtype;
  v_status text;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'FORBIDDEN';
  end if;
  if p_payment_status is null or p_payment_status not in ('refunded', 'charged_back') then
    raise exception 'INVALID_PAYMENT_REVERSAL_STATUS';
  end if;
  if length(btrim(coalesce(p_payment_id, ''))) = 0 then
    raise exception 'PAYMENT_ID_REQUIRED';
  end if;

  select * into v_order from public.ordenes where id = p_order_id for update;
  if not found then
    return 'order_not_found';
  end if;
  if coalesce(v_order.payment_method_id, '') <> 'mercadopago'
     or v_order.payment_id is distinct from btrim(p_payment_id)
     or coalesce(v_order.payment_confirmed_at, v_order.paid_at) is null then
    return 'payment_mismatch';
  end if;
  if v_order.payment_status is not distinct from p_payment_status then
    return 'already_recorded';
  end if;

  update public.ordenes set payment_status = p_payment_status where id = p_order_id;

  v_status := coalesce(v_order.financial_status, 'payment_confirmed');
  insert into public.order_audit_events (order_id, actor_type, action, previous_status, new_status, metadata)
  values (
    p_order_id, 'system',
    case when p_payment_status = 'charged_back' then 'payment_charged_back' else 'payment_refunded_by_provider' end,
    v_status, v_status,
    coalesce(p_metadata, '{}'::jsonb) || jsonb_build_object(
      'provider', 'mercadopago',
      'paymentStatus', p_payment_status,
      'previousPaymentStatus', v_order.payment_status)
  );
  return 'recorded';
end;
$$;

revoke all on function public.record_mercadopago_payment_reversal(bigint, text, text, jsonb) from public, anon, authenticated;
grant execute on function public.record_mercadopago_payment_reversal(bigint, text, text, jsonb) to service_role;

-- 2. Cola persistente ------------------------------------------------------------

create table if not exists public.mercadopago_payment_reversal_reconciliation (
  order_id bigint not null references public.ordenes(id) on delete cascade,
  payment_id text not null,
  attempts integer not null default 0,
  next_attempt_at timestamptz,
  last_verified_at timestamptz,
  last_result text,
  unverifiable_at timestamptz,
  not_queryable_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (order_id, payment_id)
);

comment on table public.mercadopago_payment_reversal_reconciliation is
  'Verificación periódica contra Mercado Pago de pagos confirmados (reintegros externos y contracargos sin webhook), sin exclusión por antigüedad. last_verified_at = última consulta concluyente; unverifiable_at = sin verificación concluyente pasado el umbral por fallas del proveedor (se resuelve sola); not_queryable_at = Mercado Pago ya no permite consultar el pago (revisión manual pendiente; se resuelve sola si vuelve a responder).';

create index if not exists mercadopago_payment_reversal_reconciliation_due_idx
  on public.mercadopago_payment_reversal_reconciliation (next_attempt_at);

alter table public.mercadopago_payment_reversal_reconciliation enable row level security;
drop policy if exists "Admins can read payment reversal reconciliation" on public.mercadopago_payment_reversal_reconciliation;
create policy "Admins can read payment reversal reconciliation"
  on public.mercadopago_payment_reversal_reconciliation
  as permissive for select to authenticated
  using (current_user_role() = any (array['admin', 'super_admin']));
revoke all on public.mercadopago_payment_reversal_reconciliation from public, anon, authenticated;
grant select on public.mercadopago_payment_reversal_reconciliation to authenticated;
grant all on public.mercadopago_payment_reversal_reconciliation to service_role;

-- Pago confirmado de Mercado Pago revisable: id numérico (sólo esos existen en
-- /v1/payments) y fecha de confirmación (o de pago, en pedidos legados), SIN
-- límite de antigüedad. Primero los que nunca se verificaron y los vencidos
-- (más antiguo vencido primero); a igual vencimiento, lo más reciente primero.
create or replace function public.claim_mercadopago_payment_reversal_reconciliation(
  p_limit integer,
  p_lease_seconds integer
)
returns table (order_row jsonb, attempts integer, queued_at timestamptz, last_verified_at timestamptz)
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'FORBIDDEN';
  end if;
  perform pg_advisory_xact_lock(hashtext('mercadopago-payment-reversal-reconciliation'));

  return query
  with candidates as (
    select o.id, o.payment_id
    from public.ordenes o
    left join public.mercadopago_payment_reversal_reconciliation r
      on r.order_id = o.id and r.payment_id = o.payment_id
    where o.payment_method_id = 'mercadopago'
      and o.payment_id ~ '^[0-9]+$'
      and coalesce(o.payment_confirmed_at, o.paid_at) is not null
      and (r.order_id is null or r.next_attempt_at is null or r.next_attempt_at <= now())
    order by r.next_attempt_at nulls first, coalesce(o.payment_confirmed_at, o.paid_at) desc, o.id
    limit greatest(1, least(coalesce(p_limit, 20), 100))
  ),
  claimed as (
    insert into public.mercadopago_payment_reversal_reconciliation as q
      (order_id, payment_id, attempts, next_attempt_at, updated_at)
    select c.id, c.payment_id, 1, now() + make_interval(secs => greatest(coalesce(p_lease_seconds, 600), 60)), now()
    from candidates c
    on conflict (order_id, payment_id) do update
      set attempts = q.attempts + 1, next_attempt_at = excluded.next_attempt_at, updated_at = now()
    returning q.order_id, q.payment_id, q.attempts, q.created_at, q.last_verified_at
  )
  select jsonb_build_object(
      'id', o.id, 'created_at', o.created_at, 'estado', o.estado, 'total', o.total,
      'external_amount_due', o.external_amount_due, 'financial_status', o.financial_status,
      'payment_method_id', o.payment_method_id, 'payment_status', o.payment_status, 'payment_id', o.payment_id,
      'payment_confirmed_at', o.payment_confirmed_at, 'payment_confirmed_amount', o.payment_confirmed_amount,
      'paid_at', o.paid_at, 'mercadopago_reference', o.mercadopago_reference,
      'mercadopago_reference_assigned_at', o.mercadopago_reference_assigned_at,
      'mercadopago_checkout_fingerprint', o.mercadopago_checkout_fingerprint),
    c.attempts, c.created_at, c.last_verified_at
  from claimed c
  join public.ordenes o on o.id = c.order_id;
end;
$$;

revoke all on function public.claim_mercadopago_payment_reversal_reconciliation(integer, integer)
  from public, anon, authenticated;
grant execute on function public.claim_mercadopago_payment_reversal_reconciliation(integer, integer)
  to service_role;

create or replace function public.finish_mercadopago_payment_reversal_reconciliation(
  p_order_id bigint,
  p_payment_id text,
  p_result text,
  p_outcome text,
  p_retry_seconds integer,
  p_verified boolean
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_found boolean;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'FORBIDDEN';
  end if;
  -- Sin resultado de cierre: todo pago vuelve a verificarse (nunca sale de la cola).
  if p_outcome is null or p_outcome not in ('retry', 'unverifiable', 'not_queryable') then
    raise exception 'INVALID_RECONCILIATION_OUTCOME';
  end if;
  if p_outcome = 'not_queryable' and coalesce(p_verified, false) then
    raise exception 'INVALID_RECONCILIATION_OUTCOME';
  end if;
  update public.mercadopago_payment_reversal_reconciliation
  set last_result = left(coalesce(p_result, ''), 80),
      last_verified_at = case when coalesce(p_verified, false) then now() else last_verified_at end,
      unverifiable_at = case
        when p_outcome = 'unverifiable' then coalesce(unverifiable_at, now())
        when p_outcome = 'not_queryable' or coalesce(p_verified, false) then null
        else unverifiable_at
      end,
      not_queryable_at = case
        when p_outcome = 'not_queryable' then coalesce(not_queryable_at, now())
        when coalesce(p_verified, false) then null
        else not_queryable_at
      end,
      next_attempt_at = now() + make_interval(secs => greatest(coalesce(p_retry_seconds, 900), 60)),
      updated_at = now()
  where order_id = p_order_id
    and payment_id = p_payment_id
  returning true into v_found;
  return coalesce(v_found, false);
end;
$$;

revoke all on function public.finish_mercadopago_payment_reversal_reconciliation(bigint, text, text, text, integer, boolean)
  from public, anon, authenticated;
grant execute on function public.finish_mercadopago_payment_reversal_reconciliation(bigint, text, text, text, integer, boolean)
  to service_role;

-- 3. Recuperación después del mantenimiento -------------------------------------

create or replace function public.requeue_mercadopago_payment_reversals_after_maintenance()
returns trigger
language plpgsql
set search_path = pg_catalog, public, pg_temp
as $$
begin
  -- Toda la cola, sin importar la antigüedad del pago (filtro explícito sobre la
  -- clave: compatible con safeupdate); los pagos confirmados que todavía no
  -- tienen fila ya son candidatos del reclamo.
  if old.active and not new.active then
    update public.mercadopago_payment_reversal_reconciliation
    set next_attempt_at = now(), updated_at = now()
    where order_id is not null;
  end if;
  return new;
end;
$$;

revoke all on function public.requeue_mercadopago_payment_reversals_after_maintenance() from public, anon, authenticated, service_role;

drop trigger if exists requeue_mercadopago_payment_reversals on public.platform_maintenance;
create trigger requeue_mercadopago_payment_reversals
  after update of active on public.platform_maintenance
  for each row execute function public.requeue_mercadopago_payment_reversals_after_maintenance();

-- Indicadores de la recuperación (todas las cifras son disjuntas salvo
-- reversals_detected, que es informativa):
-- * pending_verification: pagos confirmados sin verificación concluyente
--   posterior al último fin de mantenimiento (incluye los que nunca se
--   consultaron), todavía dentro del reintento normal.
-- * unverifiable: sin verificación concluyente por más del umbral por fallas
--   del proveedor (se resuelve sola).
-- * not_queryable: Mercado Pago ya no permite consultar el pago: revisión
--   manual pendiente (se resuelve sola si vuelve a responder).
-- * reversals_detected: pagos con reintegro (total o parcial) o contracargo
--   detectado.
-- * open_reversal_incidents: incidencias de reintegro externo o contracargo
--   (incluida la evidencia que no corresponde al pedido) sin resolver.
-- recovery_complete sólo es true sin pendientes, no verificables, no
-- consultables ni incidencias abiertas: verificar todo no alcanza si quedan
-- obligaciones financieras sin resolver.
create or replace function public.mercadopago_payment_reversal_recovery_status()
returns table (
  maintenance_ended_at timestamptz,
  confirmed_payments bigint,
  pending_verification bigint,
  unverifiable bigint,
  not_queryable bigint,
  reversals_detected bigint,
  open_reversal_incidents bigint,
  recovery_complete boolean
)
language sql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
  with pm as (select ended_at from public.platform_maintenance where id = 1),
  payments as (
    select o.payment_status, r.last_verified_at, r.unverifiable_at, r.not_queryable_at, r.last_result
    from public.ordenes o
    left join public.mercadopago_payment_reversal_reconciliation r
      on r.order_id = o.id and r.payment_id = o.payment_id
    where o.payment_method_id = 'mercadopago'
      and o.payment_id ~ '^[0-9]+$'
      and coalesce(o.payment_confirmed_at, o.paid_at) is not null
  ),
  totals as (
    select count(*) confirmed_payments,
      count(*) filter (where not_queryable_at is null and unverifiable_at is null
        and (last_verified_at is null
          or last_verified_at < coalesce((select ended_at from pm), '-infinity'::timestamptz))) pending_verification,
      count(*) filter (where not_queryable_at is null and unverifiable_at is not null) unverifiable,
      count(*) filter (where not_queryable_at is not null) not_queryable,
      count(*) filter (where payment_status in ('refunded', 'charged_back')
        or last_result ~ '^(chargeback|total_refund|partial_refund)') reversals_detected
    from payments
  ),
  incidents as (
    select count(*) open_reversal_incidents
    from public.order_audit_events e
    where e.action in ('mp_external_refund_detected', 'mp_chargeback_detected')
      and not exists (select 1 from public.order_audit_incident_resolutions x where x.audit_event_id = e.id)
  )
  select (select ended_at from pm), t.confirmed_payments, t.pending_verification, t.unverifiable,
    t.not_queryable, t.reversals_detected, i.open_reversal_incidents,
    t.pending_verification = 0 and t.unverifiable = 0 and t.not_queryable = 0 and i.open_reversal_incidents = 0
  from totals t cross join incidents i
$$;

revoke all on function public.mercadopago_payment_reversal_recovery_status() from public, anon, authenticated;
grant execute on function public.mercadopago_payment_reversal_recovery_status() to service_role;

notify pgrst, 'reload schema';

commit;
