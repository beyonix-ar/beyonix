-- Orden único de locks por pedido: lock de restitución y después la fila.
--
-- HUECO (auditoría Codex, reproducido con PostgreSQL real: 40P01 deadlock detected):
-- request_customer_order_cancellation_with_claim bloqueaba la fila del pedido
-- (FOR UPDATE) y recién al reintegrar el saldo aplicado tomaba el advisory
-- lock 'order-credit-reversal:<id>' (dentro de reverse_customer_credit_for_order).
-- admin_cancel_order, super_admin_cancel_order y la baja del cron / reemplazo
-- de checkout (cancel_mercadopago_checkout_with_restitution) toman primero el
-- advisory y después la fila (20261202120000, 20261202130000, 20261202150000).
-- Un cliente y cualquiera de ellos sobre el mismo pedido con saldo aplicado
-- se bloqueaban mutuamente y PostgreSQL abortaba uno.
--
-- CORRECCIÓN: el advisory de restitución se toma ANTES de la fila del pedido
-- en la cancelación del cliente y en los demás caminos que hoy bloquean la
-- fila y después reintegran saldo (si sólo cambiara el cliente, quedarían
-- invertidos respecto de él):
--   * mutate_admin_order_claim (aprobación de la cancelación del reclamo);
--   * review_manual_transfer_payment (rechazo de transferencia);
--   * release_cancelled_order_customer_credit.
-- El advisory es reentrante dentro de la transacción: el que vuelve a tomar
-- reverse_customer_credit_for_order no espera. Ninguna firma, permiso, regla
-- logística o fiscal, auditoría ni idempotencia cambia: sólo se antepone una
-- sentencia. Mismo método que 20261202150000 (reemplazo textual de la
-- definición vigente, fallando cerrado: anterior 1 y nueva 0 => se aplica;
-- anterior 0 y nueva 1 => ya aplicado; otro caso => EXCEPTION). Una función
-- ausente (bases de prueba parciales) se informa y se saltea: sin ella no hay
-- inversión posible.

begin;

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
      ('public.request_customer_order_cancellation_with_claim(bigint,uuid,text)',
       $old$-- Mismo lock que hand_over_dispatch_batch: si el QR final se confirmó$old$,
       $new$perform pg_advisory_xact_lock(hashtext('order-credit-reversal:' || p_order_id::text)); -- Mismo lock que hand_over_dispatch_batch: si el QR final se confirmó$new$),
      ('public.mutate_admin_order_claim(bigint,uuid,timestamp with time zone,jsonb)',
       $old$select * into v_order from public.ordenes where id=(select order_id from public.order_claims where id=p_claim_id) for update;$old$,
       $new$perform pg_advisory_xact_lock(hashtext('order-credit-reversal:' || (select order_id from public.order_claims where id=p_claim_id)::text)); select * into v_order from public.ordenes where id=(select order_id from public.order_claims where id=p_claim_id) for update;$new$),
      ('public.review_manual_transfer_payment(bigint,uuid,text,text,text)',
       $old$select * into v_order from public.ordenes where id = p_order_id for update;$old$,
       $new$perform pg_advisory_xact_lock(hashtext('order-credit-reversal:' || p_order_id::text)); select * into v_order from public.ordenes where id = p_order_id for update;$new$),
      ('public.release_cancelled_order_customer_credit(bigint,uuid)',
       $old$select * into v_order from public.ordenes where id = p_order_id for update;$old$,
       $new$perform pg_advisory_xact_lock(hashtext('order-credit-reversal:' || p_order_id::text)); select * into v_order from public.ordenes where id = p_order_id for update;$new$)
    ) as t(signature, old_text, new_text)
  loop
    v_checked := v_checked + 1;
    if to_regprocedure(v_target.signature) is null then
      raise notice 'Función % ausente: sin cambios', v_target.signature;
      continue;
    end if;
    v_definition := pg_get_functiondef(to_regprocedure(v_target.signature));
    v_new := (length(v_definition) - length(replace(v_definition, v_target.new_text, ''))) / length(v_target.new_text);
    v_old := (length(v_definition) - length(replace(v_definition, v_target.old_text, ''))) / length(v_target.old_text) - v_new;
    if v_old = 0 and v_new = 1 then continue; end if;
    if v_old <> 1 or v_new <> 0 then
      raise exception 'ORDER_CREDIT_REVERSAL_LOCK_UNEXPECTED: % (anterior=%, nueva=%)', v_target.signature, v_old, v_new;
    end if;
    execute replace(v_definition, v_target.old_text, v_target.new_text);
    v_definition := pg_get_functiondef(to_regprocedure(v_target.signature));
    if position(v_target.new_text in v_definition) = 0
       or position('order-credit-reversal:' in v_definition) > position(v_target.old_text in v_definition) then
      raise exception 'ORDER_CREDIT_REVERSAL_LOCK_NOT_APPLIED: %', v_target.signature;
    end if;
  end loop;
  if v_checked <> 4 then
    raise exception 'ORDER_CREDIT_REVERSAL_LOCK_COUNT: % de 4', v_checked;
  end if;
end
$migration$;

notify pgrst, 'reload schema';

commit;
