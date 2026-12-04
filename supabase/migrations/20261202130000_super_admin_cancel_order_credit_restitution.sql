-- P1 n.º 4 (auditoría Codex): la cancelación forzada de Super Admin no
-- restituía el saldo a favor aplicado.
--
-- HUECO: super_admin_cancel_order (20261017110000, con el ajuste de envío
-- BEYONIX de 20261104120000) cancelaba el pedido y nunca llamaba a
-- reverse_customer_credit_for_order, a diferencia de admin_cancel_order y de
-- las demás cancelaciones. En un pedido sin obligación fiscal (sin pago
-- confirmado ni factura) el saldo no volvía por ningún otro camino: el trigger
-- de NC nunca se dispara y el pedido ya cancelado sale de toda corrida.
--
-- CORRECCIÓN (misma firma y mismo tipo de retorno: la ruta publicada sigue
-- funcionando sin cambios):
-- * Cuerpo idéntico a la definición vigente (20261017110000 + 20261104120000)
--   salvo lo marcado como NUEVO.
-- * Lock de restitución ('order-credit-reversal:<id>') ANTES de la fila del
--   pedido, el mismo orden que reverse_customer_credit_for_order y
--   cancel_mercadopago_checkout_with_restitution (P1 n.º 3): sin deadlocks
--   entre cancelaciones, cron y NC concurrentes.
-- * reverse_customer_credit_for_order en la MISMA transacción. Conserva sus
--   reglas: idempotente por source_key, diferida con obligación fiscal (vuelve
--   con la NC C) o con pickeo (vuelve por decisión explícita de Admin).
-- * Verificación antes de confirmar: si el saldo no quedó restituido ni
--   diferido por esas reglas, se aborta TODO (el pedido no queda cancelado).
-- * La auditoría registra el resultado de la restitución.

begin;

create or replace function public.super_admin_cancel_order(
  p_order_id bigint, p_actor_id uuid, p_reason_code text, p_reason_text text)
returns public.ordenes language plpgsql security definer
set search_path = pg_catalog, public, pg_temp as $$
declare
  v_order public.ordenes%rowtype;
  v_before public.ordenes%rowtype;
  v_batch record;
  v_hold_id bigint;
  v_now timestamptz := now();
  v_paid boolean;
  v_refund_due boolean;
  v_invoiced boolean;
  v_credit_pending boolean;
  v_dispatched boolean;
  v_stock_consumed boolean;
  v_units integer;
  v_stock_items jsonb;
  v_credit_movement_id uuid;
  v_credit_restored numeric := 0;
  v_credit_deferred boolean := false;
begin
  if auth.role() is distinct from 'service_role' then raise exception 'FORBIDDEN'; end if;
  if not exists (select 1 from public.profiles where id = p_actor_id and rol = 'super_admin')
    then raise exception 'SUPER_ADMIN_REQUIRED'; end if;
  if p_reason_code not in ('solicitud_cliente','pago_no_recibido','pago_invalido',
                          'falta_stock','error_administrativo','otro')
     or length(btrim(coalesce(p_reason_text,''))) not between 10 and 600
    then raise exception 'CANCELLATION_REASON_REQUIRED'; end if;

  -- NUEVO: mismo orden de locks que reverse_customer_credit_for_order.
  perform pg_advisory_xact_lock(hashtext('order-credit-reversal:' || p_order_id::text));

  select * into v_order from public.ordenes where id = p_order_id for update;
  if not found then raise exception 'ORDER_NOT_FOUND'; end if;
  if v_order.estado = 'cancelado' then raise exception 'ORDER_ALREADY_CANCELLED'; end if;
  v_before := v_order;
  v_paid := v_order.paid_at is not null
    or coalesce(v_order.payment_confirmed_amount,0) > 0
    or coalesce(v_order.payment_status,'') in ('confirmado','approved','confirmed')
    or coalesce(v_order.financial_status,'') in ('payment_confirmed','refund_pending','refunded');
  v_invoiced := v_order.invoice_status = 'authorized'
    or v_order.invoice_cae is not null
    or (v_order.invoice_number is not null and v_order.invoice_point is not null);
  if v_invoiced then
    select coalesce(sum(total_amount),0) < coalesce(v_order.total,0)
      into v_credit_pending from public.order_credit_notes
      where order_id = p_order_id and status = 'authorized';
  else
    v_credit_pending := coalesce(v_order.credit_note_required,false);
  end if;
  v_refund_due := v_paid and v_order.financial_status is distinct from 'refunded';
  v_dispatched := (v_order.andreani_handed_over_at is not null and not public.order_is_local_delivery(v_order))
    or v_order.estado in ('enviado','en_camino','visita_fallida','en_sucursal',
      'retiro_pendiente','retiro_vencido','en_devolucion','devuelto_beyonix','entregado');
  v_stock_consumed := public.inventory_order_consumes_stock(v_order.estado, v_order.payment_status);
  select coalesce(sum(cantidad),0)::integer,
    coalesce(jsonb_agg(jsonb_build_object('productId',producto_id,'variantId',variante_id,
      'conditionedStockId',conditioned_stock_id,'quantity',cantidad) order by id),'[]'::jsonb)
    into v_units,v_stock_items from public.orden_items where orden_id = p_order_id;
  select i.batch_id, b.code, b.status into v_batch
    from public.dispatch_batch_items i
    join public.dispatch_batches b on b.id = i.batch_id
    where i.order_id = p_order_id and i.removed_at is null
    limit 1;

  update public.ordenes set
    estado = 'cancelado', cancelled_at = v_now,
    cancellation_requested_at = v_now, cancellation_requested_by = p_actor_id,
    financial_status = case when v_refund_due then 'refund_pending'
      when v_order.financial_status = 'refunded' then 'refunded' else 'cancelled' end,
    refund_pending_at = case when v_refund_due then v_now else v_order.refund_pending_at end,
    credit_note_required = v_credit_pending,
    auto_cancellation_next_attempt_at = 'infinity'::timestamptz,
    super_admin_stock_retained_at = case when v_stock_consumed and v_dispatched then v_now
      else super_admin_stock_retained_at end
    where id = p_order_id returning * into v_order;

  select id into v_hold_id from public.order_cancellation_holds
    where order_id = p_order_id and resolved_at is null;

  -- NUEVO: restitución del saldo en la misma transacción. Las reglas fiscales
  -- y de pickeo viven en reverse_customer_credit_for_order (diferimiento).
  if v_order.usuario_id is not null and coalesce(v_order.credit_balance_used, 0) > 0 then
    select r.movement_id, coalesce(r.restored_amount, 0)
      into v_credit_movement_id, v_credit_restored
      from public.reverse_customer_credit_for_order(
        p_order_id, 'Reintegro de saldo a favor por cancelación de pedido', p_actor_id) r;
    select * into v_order from public.ordenes where id = p_order_id;
    if coalesce(v_order.credit_balance_used, 0) > 0 then
      v_credit_deferred := public.order_customer_credit_reversal_on_hold(p_order_id);
      if not v_credit_deferred then
        raise exception 'CREDIT_RESTITUTION_NOT_VERIFIED';
      end if;
    end if;
  end if;

  insert into public.order_audit_events(
    order_id,actor_type,actor_id,action,previous_status,new_status,metadata)
  values (p_order_id,'admin',p_actor_id,'order_force_cancelled_by_super_admin',
    v_before.estado,v_order.estado,
    jsonb_build_object(
      'at',v_now,'reasonCode',p_reason_code,'reasonText',btrim(p_reason_text),
      'previousEstado',v_before.estado,'newEstado','cancelado',
      'batchId',v_batch.batch_id,'batchCode',v_batch.code,'batchStatus',v_batch.status,
      'stock',jsonb_build_object('units',v_units,'items',v_stock_items,'previouslyConsumed',v_stock_consumed,
        'physicalHoldId',v_hold_id,'dispatchedRetention',v_order.super_admin_stock_retained_at is not null,
        'resolution',case when v_hold_id is not null then 'physical_removal_pending'
          when v_order.super_admin_stock_retained_at is not null then 'return_pending'
          else 'released_by_existing_inventory_rules' end),
      'fiscal',jsonb_build_object('invoiceStatus',v_before.invoice_status,
        'invoiceCae',v_before.invoice_cae,'creditNoteRequired',v_order.credit_note_required,
        'resolution',case when v_order.credit_note_required then 'pending' else 'not_required' end),
      'financial',jsonb_build_object('previousStatus',v_before.financial_status,
        'newStatus',v_order.financial_status,'paymentStatus',v_before.payment_status,
        'creditBalanceUsed',v_before.credit_balance_used,
        -- NUEVO: resultado de la restitución del saldo a favor.
        'creditRestitution',case
          when v_before.usuario_id is null or coalesce(v_before.credit_balance_used,0) <= 0 then 'not_required'
          when v_credit_deferred then 'deferred'
          else 'restored' end,
        'creditRestored',v_credit_restored,
        'creditMovementId',v_credit_movement_id,
        'refundResolution',case when v_refund_due then 'pending'
          when v_order.financial_status = 'refunded' then 'completed' else 'not_required' end),
      'andreani',jsonb_build_object('creationStatus',v_before.andreani_creation_status,
        'envioId',v_before.andreani_envio_id,'tracking',v_before.andreani_tracking)));
  return v_order;
end $$;

revoke all on function public.super_admin_cancel_order(bigint,uuid,text,text)
  from public,anon,authenticated;
grant execute on function public.super_admin_cancel_order(bigint,uuid,text,text)
  to service_role;
comment on function public.super_admin_cancel_order(bigint,uuid,text,text) is
  'Cancelación operativa inmediata sólo para Super Admin; restituye (o difiere según las reglas fiscales y de pickeo) el saldo a favor en la misma transacción, deja NC y reintegro pendientes, retiene stock físico y audita la intervención.';

notify pgrst, 'reload schema';

commit;
