-- P1 (auditoría Codex): reintegros fallidos al cancelar checkouts de Mercado Pago.
--
-- HUECO: el cron de vencimiento (lib/orders/mercadopago-expiration.ts) y el
-- reemplazo de checkout (lib/mercadopago/checkout-supersede.ts) cancelaban el
-- pedido con un UPDATE y DESPUÉS, en llamadas separadas, devolvían el saldo
-- (reverse_customer_credit_for_order) y el beneficio de tienda. Si cualquiera
-- de esos pasos fallaba, el pedido ya estaba cancelado, salía de las próximas
-- corridas y el cliente quedaba sin su saldo o beneficio indefinidamente.
--
-- CORRECCIÓN (sólo funciones nuevas; ninguna tabla ni función existente cambia,
-- así que el código publicado sigue funcionando igual hasta que se despliegue
-- el que las usa):
-- 1. cancel_mercadopago_checkout_with_restitution: cancelación + saldo +
--    beneficio + auditoría en UNA transacción. Reutiliza
--    reverse_customer_credit_for_order (idempotente por source_key) y la misma
--    regla de liberación del beneficio que restoreStoreBenefitFromSupersededOrder.
--    Verifica la restitución antes de confirmar: si no quedó aplicada, aborta y
--    el pedido sigue pendiente (la próxima corrida lo reintenta).
-- 2. recover_mercadopago_checkout_restitutions: recuperación automática de
--    pedidos YA cancelados por esos dos caminos (versiones anteriores, o un
--    corte entre pasos) que todavía tienen la restitución pendiente. La
--    obligación es durable en la propia fila: credit_balance_used > 0 (el
--    reintegro lo pone en 0) o el beneficio sigue 'used' por ese pedido.
--
-- Orden de locks (igual que reverse_customer_credit_for_order y sus callers):
-- advisory lock 'order-credit-reversal:<id>' y después la fila del pedido.

begin;

create or replace function public.cancel_mercadopago_checkout_with_restitution(
  p_order_id bigint,
  p_payment_status text,
  p_cancelled_at timestamptz,
  p_credit_description text,
  p_audit_action text,
  p_audit_metadata jsonb default '{}'::jsonb,
  p_preference_expired_before timestamptz default null,
  p_supersedable_payment_statuses text[] default null,
  p_claim_cutoff timestamptz default null
)
returns table (
  cancelled boolean,
  credit_restored numeric,
  credit_movement_id uuid,
  credit_deferred boolean,
  benefit_restored boolean
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order public.ordenes%rowtype;
  v_after public.ordenes%rowtype;
  v_reversal record;
  v_benefit_rows integer := 0;
  v_deferred boolean := false;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'FORBIDDEN';
  end if;
  if p_order_id is null then
    raise exception 'ORDER_REQUIRED';
  end if;
  if not (
    (p_payment_status = 'checkout_expired' and p_audit_action = 'mercadopago_checkout_auto_expired')
    or (p_payment_status = 'checkout_superseded' and p_audit_action = 'mercadopago_checkout_superseded')
  ) then
    raise exception 'INVALID_CANCELLATION_KIND';
  end if;

  perform pg_advisory_xact_lock(hashtext('order-credit-reversal:' || p_order_id::text));

  -- Mismas condiciones que los UPDATE condicionales anteriores del cron y del
  -- reemplazo: si otro proceso cambió el pedido, no se toca nada.
  select o.* into v_order
  from public.ordenes o
  where o.id = p_order_id
    and o.payment_method_id = 'mercadopago'
    and o.estado = 'pendiente'
    and o.financial_status = 'pending_payment'
    and (o.andreani_creation_status is null or o.andreani_creation_status in ('failed', 'rejected'))
    and nullif(btrim(coalesce(o.andreani_envio_id::text, '')), '') is null
    and (p_preference_expired_before is null or o.mercadopago_preference_expires_at <= p_preference_expired_before)
    and (p_supersedable_payment_statuses is null or o.payment_status = any (p_supersedable_payment_statuses))
    and (p_claim_cutoff is null or o.mercadopago_preference_claimed_at is null or o.mercadopago_preference_claimed_at < p_claim_cutoff)
  for update;

  if not found then
    return query select false, 0::numeric, null::uuid, false, false;
    return;
  end if;

  update public.ordenes
  set estado = 'cancelado',
      payment_status = p_payment_status,
      financial_status = 'cancelled',
      cancelled_at = p_cancelled_at,
      mercadopago_init_point = null,
      mercadopago_preference_claim_token = null,
      mercadopago_preference_claimed_at = null
  where id = p_order_id;

  select * into v_reversal
  from public.reverse_customer_credit_for_order(
    p_order_id,
    coalesce(nullif(btrim(p_credit_description), ''), 'Reintegro de saldo a favor por cancelación'),
    null
  );

  if v_order.store_benefit_id is not null then
    update public.customer_store_benefits
    set status = 'active', used_at = null, used_order_id = null
    where id = v_order.store_benefit_id and status = 'used' and used_order_id = p_order_id;
    get diagnostics v_benefit_rows = row_count;
  end if;

  -- Verificación: la restitución quedó efectivamente aplicada (o diferida por
  -- la regla fiscal existente). Si no, se aborta TODO y el pedido sigue pendiente.
  select * into v_after from public.ordenes where id = p_order_id;
  v_deferred := public.order_customer_credit_reversal_on_hold(p_order_id);
  if v_after.usuario_id is not null
     and coalesce(v_after.credit_balance_used, 0) > 0
     and not v_deferred then
    raise exception 'CREDIT_RESTITUTION_NOT_VERIFIED';
  end if;
  if v_order.store_benefit_id is not null and exists (
    select 1 from public.customer_store_benefits b
    where b.id = v_order.store_benefit_id and b.status = 'used' and b.used_order_id = p_order_id
  ) then
    raise exception 'BENEFIT_RESTITUTION_NOT_VERIFIED';
  end if;

  insert into public.order_audit_events (order_id, actor_type, action, previous_status, new_status, metadata)
  values (
    p_order_id, 'system', p_audit_action,
    coalesce(v_order.financial_status, v_order.payment_status, 'pending_payment'), 'cancelled',
    coalesce(p_audit_metadata, '{}'::jsonb) || jsonb_build_object(
      'restitution', jsonb_build_object(
        'creditRestored', coalesce(v_reversal.restored_amount, 0),
        'creditMovementId', v_reversal.movement_id,
        'creditDeferred', v_deferred and coalesce(v_after.credit_balance_used, 0) > 0,
        'benefitRestored', v_benefit_rows > 0
      )
    )
  );

  return query select
    true,
    coalesce(v_reversal.restored_amount, 0)::numeric,
    v_reversal.movement_id,
    v_deferred and coalesce(v_after.credit_balance_used, 0) > 0,
    v_benefit_rows > 0;
end;
$$;

revoke all on function public.cancel_mercadopago_checkout_with_restitution(bigint, text, timestamptz, text, text, jsonb, timestamptz, text[], timestamptz)
  from public, anon, authenticated;
grant execute on function public.cancel_mercadopago_checkout_with_restitution(bigint, text, timestamptz, text, text, jsonb, timestamptz, text[], timestamptz)
  to service_role;

comment on function public.cancel_mercadopago_checkout_with_restitution(bigint, text, timestamptz, text, text, jsonb, timestamptz, text[], timestamptz) is
  'Cancela un checkout de Mercado Pago (vencido o reemplazado) y restituye saldo y beneficio en la MISMA transacción, verificando la restitución antes de confirmar.';

-- Pedido cancelado por el cron o el reemplazo que todavía debe saldo o beneficio.
create or replace function public.mercadopago_checkout_restitution_pending(p_order public.ordenes)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select p_order.estado = 'cancelado'
    and p_order.payment_method_id = 'mercadopago'
    and p_order.payment_status in ('checkout_expired', 'checkout_superseded')
    and (
      (
        p_order.usuario_id is not null
        and coalesce(p_order.credit_balance_used, 0) > 0
        and not public.order_customer_credit_reversal_on_hold(p_order.id)
      )
      or exists (
        select 1 from public.customer_store_benefits b
        where b.id = p_order.store_benefit_id and b.status = 'used' and b.used_order_id = p_order.id
      )
    )
$$;

revoke all on function public.mercadopago_checkout_restitution_pending(public.ordenes) from public, anon, authenticated;
grant execute on function public.mercadopago_checkout_restitution_pending(public.ordenes) to service_role;

create or replace function public.recover_mercadopago_checkout_restitutions(p_limit integer default 20)
returns table (
  order_id bigint,
  recovered boolean,
  credit_restored numeric,
  benefit_restored boolean,
  error_code text
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_candidate bigint;
  v_order public.ordenes%rowtype;
  v_reversal record;
  v_benefit_rows integer;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'FORBIDDEN';
  end if;

  for v_candidate in
    select o.id from public.ordenes o
    where o.estado = 'cancelado'
      and o.payment_method_id = 'mercadopago'
      and o.payment_status in ('checkout_expired', 'checkout_superseded')
      and public.mercadopago_checkout_restitution_pending(o)
    order by o.id
    limit greatest(1, least(coalesce(p_limit, 20), 100))
  loop
    begin
      -- Subtransacción por pedido: un fallo no frena a los demás y no deja
      -- restituciones a medias (saldo sin beneficio o al revés).
      perform pg_advisory_xact_lock(hashtext('order-credit-reversal:' || v_candidate::text));
      select * into v_order from public.ordenes where id = v_candidate for update;
      -- Otra ejecución concurrente pudo haberla resuelto mientras se esperaba el lock.
      if not public.mercadopago_checkout_restitution_pending(v_order) then
        continue;
      end if;

      select * into v_reversal
      from public.reverse_customer_credit_for_order(
        v_candidate,
        case when v_order.payment_status = 'checkout_superseded'
          then 'Reintegro de saldo: la compra se actualizó con nuevos precios o condiciones'
          else 'Reintegro de saldo por checkout de Mercado Pago vencido'
        end,
        null
      );

      v_benefit_rows := 0;
      if v_order.store_benefit_id is not null then
        update public.customer_store_benefits
        set status = 'active', used_at = null, used_order_id = null
        where id = v_order.store_benefit_id and status = 'used' and used_order_id = v_candidate;
        get diagnostics v_benefit_rows = row_count;
      end if;

      select * into v_order from public.ordenes where id = v_candidate;
      if public.mercadopago_checkout_restitution_pending(v_order) then
        raise exception 'RESTITUTION_NOT_VERIFIED';
      end if;

      insert into public.order_audit_events (order_id, actor_type, action, previous_status, new_status, metadata)
      values (
        v_candidate, 'system', 'mercadopago_checkout_restitution_recovered', 'cancelled', 'cancelled',
        jsonb_build_object(
          'creditRestored', coalesce(v_reversal.restored_amount, 0),
          'creditMovementId', v_reversal.movement_id,
          'benefitRestored', v_benefit_rows > 0,
          'cancellation', v_order.payment_status
        )
      );

      order_id := v_candidate;
      recovered := true;
      credit_restored := coalesce(v_reversal.restored_amount, 0);
      benefit_restored := v_benefit_rows > 0;
      error_code := null;
      return next;
    exception when others then
      order_id := v_candidate;
      recovered := false;
      credit_restored := 0;
      benefit_restored := false;
      error_code := sqlstate;
      return next;
    end;
  end loop;
end;
$$;

revoke all on function public.recover_mercadopago_checkout_restitutions(integer) from public, anon, authenticated;
grant execute on function public.recover_mercadopago_checkout_restitutions(integer) to service_role;

comment on function public.recover_mercadopago_checkout_restitutions(integer) is
  'Recupera saldo y beneficio de pedidos YA cancelados por vencimiento o reemplazo de checkout de Mercado Pago que quedaron con la restitución pendiente. Idempotente y seguro ante ejecuciones concurrentes.';

commit;
