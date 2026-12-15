-- Textos al cliente sin la marca del transportista.
--
-- Notificaciones de hitos del pedido (campana del cliente) sin nombrar al
-- operador logístico. La función se copia literalmente de su definición
-- vigente y sólo cambian literales de texto: misma lógica y mismas claves de
-- idempotencia (source_key). CREATE OR REPLACE conserva dueño, permisos y el
-- trigger existente. Las notificaciones ya creadas no se modifican.

-- notify_customer_order_changes: definición vigente en 20261021110000_andreani_tracking_history_and_milestones.sql; sólo cambian textos al cliente.
create or replace function public.notify_customer_order_changes()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
begin
  if new.usuario_id is null then
    return new;
  end if;

  if tg_op = 'INSERT' then
    if new.payment_method_id = 'transferencia'
       and coalesce(new.payment_status, '') = 'pendiente_comprobante'
       and new.payment_proof_url is null
       and new.payment_proof_uploaded_at is null then
      insert into public.customer_notifications (
        user_id,
        type,
        title,
        body,
        action_url,
        order_id,
        source_key
      ) values (
        new.usuario_id,
        'payment_proof_pending',
        'Comprobante pendiente',
        'Subí el comprobante para que podamos confirmar tu pago.',
        '/checkout/success?method=transferencia&order_id=' || new.id,
        new.id,
        'order:' || new.id || ':payment-proof-pending'
      )
      on conflict (source_key) do nothing;
    end if;

    return new;
  end if;

  if new.payment_method_id = 'transferencia'
     and (
       old.payment_proof_url is distinct from new.payment_proof_url
       or old.payment_proof_uploaded_at is distinct from new.payment_proof_uploaded_at
       or old.payment_status is distinct from new.payment_status
     )
     and coalesce(new.payment_status, '') <> 'confirmado'
     and (new.payment_proof_url is not null or new.payment_proof_uploaded_at is not null) then
    update public.customer_notifications
    set
      type = 'payment_proof_received',
      title = 'Comprobante recibido',
      body = 'Recibimos tu comprobante y estamos revisando el pago.',
      action_url = '/cuenta?tab=ordenes',
      is_read = false
    where order_id = new.id
      and type = 'payment_proof_pending';

    if not found then
      insert into public.customer_notifications (
        user_id,
        type,
        title,
        body,
        action_url,
        order_id,
        source_key
      ) values (
        new.usuario_id,
        'payment_proof_received',
        'Comprobante recibido',
        'Recibimos tu comprobante y estamos revisando el pago.',
        '/cuenta?tab=ordenes',
        new.id,
        'order:' || new.id || ':payment-proof-received'
      )
      on conflict (source_key) do update
      set
        type = excluded.type,
        title = excluded.title,
        body = excluded.body,
        action_url = excluded.action_url,
        is_read = false;
    end if;
  end if;

  if old.payment_status is distinct from new.payment_status
     and new.payment_status = 'confirmado' then
    update public.customer_notifications
    set
      type = 'payment_validated',
      title = 'Pago confirmado',
      body = 'Tu pago fue confirmado correctamente.',
      action_url = '/cuenta?tab=ordenes',
      is_read = false
    where order_id = new.id
      and type in ('payment_proof_pending', 'payment_proof_received');

    if not found then
      insert into public.customer_notifications (
        user_id, type, title, body, action_url, order_id, source_key
      ) values (
        new.usuario_id,
        'payment_validated',
        'Pago confirmado',
        'Tu pago fue confirmado correctamente.',
        '/cuenta?tab=ordenes',
        new.id,
        'order:' || new.id || ':payment-validated'
      )
      on conflict (source_key) do nothing;
    end if;
  end if;

  -- Un aviso por hito logístico (source_key distinto por hito): el mismo
  -- hito informado varias veces por Andreani, el cron o un Admin nunca
  -- duplica la notificación, y saltear un hito (pagado -> en_camino) sólo
  -- avisa el alcanzado.
  if old.estado is distinct from new.estado then
    if new.estado = 'enviado' then
      insert into public.customer_notifications (
        user_id, type, title, body, action_url, order_id, source_key
      ) values (
        new.usuario_id,
        'order_shipped',
        case when new.andreani_envio_id is not null then 'La empresa de envíos recibió tu paquete' else 'Pedido despachado' end,
        case when new.andreani_envio_id is not null
          then 'Tu pedido ' || 'BX-' || (1000 + new.id) || ' ya está en manos de la empresa de envíos.'
          else 'Tu pedido ' || 'BX-' || (1000 + new.id) || ' fue despachado.' end,
        '/cuenta/compras/' || new.id,
        new.id,
        'order:' || new.id || ':shipped'
      )
      on conflict (source_key) do nothing;
    elsif new.estado = 'en_camino' then
      insert into public.customer_notifications (
        user_id, type, title, body, action_url, order_id, source_key
      ) values (
        new.usuario_id,
        'order_shipped',
        'Tu pedido está en camino',
        'Tu pedido ' || 'BX-' || (1000 + new.id) || ' está en camino.',
        '/cuenta/compras/' || new.id,
        new.id,
        'order:' || new.id || ':in-transit'
      )
      on conflict (source_key) do nothing;
    elsif new.estado in ('en_sucursal', 'retiro_pendiente') then
      insert into public.customer_notifications (
        user_id, type, title, body, action_url, order_id, source_key
      ) values (
        new.usuario_id,
        'order_shipped',
        'Tu pedido llegó a la sucursal',
        'Tu pedido ' || 'BX-' || (1000 + new.id) || ' ya está disponible para retirar en la sucursal.',
        '/cuenta/compras/' || new.id,
        new.id,
        'order:' || new.id || ':at-branch'
      )
      on conflict (source_key) do nothing;
    elsif new.estado = 'entregado' then
      insert into public.customer_notifications (
        user_id, type, title, body, action_url, order_id, source_key
      ) values (
        new.usuario_id,
        'order_delivered',
        'Tu pedido fue entregado',
        'Tu pedido ' || 'BX-' || (1000 + new.id) || ' figura como entregado.',
        '/cuenta/compras/' || new.id,
        new.id,
        'order:' || new.id || ':delivered'
      )
      on conflict (source_key) do nothing;
    elsif new.estado = 'cancelado' then
      insert into public.customer_notifications (
        user_id, type, title, body, action_url, order_id, source_key
      ) values (
        new.usuario_id,
        'order_status',
        'Actualización de tu pedido',
        'El estado de tu pedido cambió. Revisá el detalle para más información.',
        '/cuenta?tab=ordenes',
        new.id,
        'order:' || new.id || ':cancelled'
      )
      on conflict (source_key) do nothing;
    end if;
  end if;

  return new;
end;
$$;
