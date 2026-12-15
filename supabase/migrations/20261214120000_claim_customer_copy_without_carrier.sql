-- Textos al cliente sin la marca del transportista.
--
-- La tienda deja de nombrar al operador logístico en los mensajes que ve el
-- cliente (reclamos y notificaciones). Cada función se copia literalmente de
-- su definición vigente y sólo cambian literales de texto: misma firma,
-- misma lógica, mismas claves de idempotencia. CREATE OR REPLACE conserva
-- dueño y permisos. Los mensajes ya publicados no se modifican, y el dato
-- interno de trazabilidad (order_claims.replacement_shipping_company) sigue
-- registrando el transportista real.

-- order_claim_shipment_created_effects: definición vigente en 20261001170000_claim_return_dropoff_copy.sql; sólo cambian textos al cliente.
create or replace function public.order_claim_shipment_created_effects(p_shipment public.order_claim_shipments)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tracking text := coalesce(p_shipment.andreani_tracking, p_shipment.andreani_envio_id);
  v_key text := ':' || p_shipment.id;
  v_branch text := coalesce(nullif(concat_ws(' · ', p_shipment.branch_name, p_shipment.branch_address), ''), 'la sucursal indicada');
begin
  insert into public.order_audit_events (order_id, actor_type, action, previous_status, new_status, metadata)
  values (p_shipment.order_id, 'system', 'claim_shipment_created', 'pendiente', 'generada',
    jsonb_build_object('claimId', p_shipment.claim_id, 'shipmentId', p_shipment.id, 'direction', p_shipment.direction,
      'attempt', p_shipment.attempt, 'envioId', p_shipment.andreani_envio_id, 'tracking', p_shipment.andreani_tracking,
      'modality', p_shipment.modality, 'environment', p_shipment.environment, 'costAmount', p_shipment.cost_amount));

  if p_shipment.direction = 'devolucion' then
    perform public.post_order_claim_system_message(p_shipment.claim_id, 'return_generated' || v_key,
      concat_ws(E'\n',
        'Generamos la devolución. Descargá la etiqueta de devolución desde este reclamo y pegala en el paquete cerrado.',
        'Cuando tengas el paquete listo, acercalo a una sucursal habilitada del operador logístico con la etiqueta de devolución. Al escanearla, el operador identificará automáticamente los datos del envío y su destino.',
        'Seguimiento del envío: ' || v_tracking));
    return;
  end if;

  if p_shipment.direction = 'cambio' then
    perform public.post_order_claim_system_message(p_shipment.claim_id, 'exchange_generated' || v_key,
      concat_ws(E'\n',
        'Generamos el cambio. Seguimiento del envío: ' || v_tracking,
        'Cuando la empresa de envíos te avise que el producto nuevo está en ' || v_branch || ', acercate con el producto original completo y embalado y tu DNI: en la sucursal te entregan el nuevo al recibir el original.',
        'Si no se entrega el producto original, no se entrega el nuevo: queda en la sucursal por un tiempo limitado y después vuelve a BEYONIX.'));
  else
    perform public.post_order_claim_system_message(p_shipment.claim_id, 'replacement_dispatched' || v_key,
      'Revisamos tu producto y te enviamos el reemplazo.');
    perform public.post_order_claim_system_message(p_shipment.claim_id, 'replacement_dispatch_details' || v_key,
      concat_ws(E'\n',
        'Seguimiento del envío: ' || v_tracking,
        'Retiralo en ' || v_branch || ' cuando la empresa de envíos te avise que está disponible; llevá tu DNI.'));
  end if;

  -- Mismos datos que antes se cargaban a mano en el reclamo.
  update public.order_claims
  set replacement_shipping_company = coalesce(replacement_shipping_company, 'Andreani'),
      replacement_tracking = coalesce(replacement_tracking, v_tracking),
      replacement_sent_at = coalesce(replacement_sent_at, now())
  where id = p_shipment.claim_id;
end;
$$;

-- order_claim_leg_progress_effects: definición vigente en 20261001100000_claim_logistics_hardening.sql; sólo cambian textos al cliente.
create or replace function public.order_claim_leg_progress_effects(
  p_leg public.order_claim_shipments,
  p_previous_status text
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_key text := ':' || p_leg.id;
  v_moved integer;
begin
  -- Andreani ya tiene la unidad que viaja en este tramo.
  if public.order_claim_leg_rank(p_leg.status) >= 2 then
    if p_leg.direction = 'devolucion' then
      update public.order_claim_units set location = 'en_andreani', updated_at = clock_timestamp()
      where shipment_id = p_leg.id and role = 'original' and location = 'con_cliente';
    else
      update public.order_claim_units set location = 'en_andreani', updated_at = clock_timestamp()
      where shipment_id = p_leg.id and role = 'reemplazo' and location = 'reservada';
    end if;
  end if;

  if p_leg.direction = 'cambio' and p_leg.status = 'en_sucursal' and p_leg.exchange_outcome is null then
    perform public.post_order_claim_system_message(p_leg.claim_id, 'exchange_at_branch' || v_key,
      'Tu producto nuevo está disponible temporalmente en la sucursal. Acercate con el producto original completo y embalado y tu DNI para hacer el cambio. Si no se retira, vuelve a BEYONIX.');
  end if;

  if p_leg.status <> 'entregada' or p_previous_status = 'entregada' then return; end if;

  if p_leg.direction = 'devolucion' then
    perform public.post_order_claim_system_message(p_leg.claim_id, 'return_delivered' || v_key,
      'La empresa de envíos informó que tu producto llegó a BEYONIX. Vamos a revisarlo y te avisaremos por este medio cómo sigue.', true);
  elsif p_leg.direction = 'reemplazo' then
    update public.order_claim_units set location = 'entregada_cliente', updated_at = clock_timestamp()
    where shipment_id = p_leg.id and role = 'reemplazo' and location in ('reservada', 'en_andreani');
    get diagnostics v_moved = row_count;
    if v_moved > 0 then
      perform public.post_order_claim_system_message(p_leg.claim_id, 'replacement_delivered' || v_key,
        'La empresa de envíos informó que tu producto de reemplazo fue entregado.', true);
    end if;
  else
    -- Cambio: Andreani entrega el nuevo SÓLO si recibe el original.
    update public.order_claim_units set location = 'entregada_cliente', updated_at = clock_timestamp()
    where shipment_id = p_leg.id and role = 'reemplazo' and location in ('reservada', 'en_andreani');
    get diagnostics v_moved = row_count;
    if v_moved > 0 then
      update public.order_claim_units set location = 'en_andreani', updated_at = clock_timestamp()
      where shipment_id = p_leg.id and role = 'original' and location = 'con_cliente';
      update public.order_claim_shipments set exchange_outcome = 'completado', updated_at = clock_timestamp()
      where id = p_leg.id;
      perform public.post_order_claim_system_message(p_leg.claim_id, 'exchange_completed' || v_key,
        'La empresa de envíos informó que el cambio se completó: te entregó el producto nuevo y retiró el original. Cuando el original llegue a BEYONIX lo revisamos y te avisamos.', true);
    else
      -- El producto nuevo ya fue recibido de vuelta en BEYONIX: un "entregado"
      -- posterior no cambia nada físico; queda para revisión del Admin.
      update public.order_claims set admin_needs_action = true
      where id = p_leg.claim_id and status not in ('cerrado', 'rechazado');
      perform public.log_order_claim_logistics(p_leg.claim_id, null, 'claim_shipment_event_after_reception',
        jsonb_build_object('shipmentId', p_leg.id, 'event', p_leg.andreani_last_event));
    end if;
  end if;

  insert into public.order_audit_events (order_id, actor_type, action, previous_status, new_status, metadata)
  values (p_leg.order_id, 'system', 'claim_shipment_delivered', p_previous_status, 'entregada',
    jsonb_build_object('claimId', p_leg.claim_id, 'shipmentId', p_leg.id, 'direction', p_leg.direction,
      'envioId', p_leg.andreani_envio_id, 'tracking', p_leg.andreani_tracking, 'event', p_leg.andreani_last_event));
end;
$$;

-- mark_order_claim_exchange_not_completed: definición vigente en 20261001100000_claim_logistics_hardening.sql; sólo cambian textos al cliente.
create or replace function public.mark_order_claim_exchange_not_completed(
  p_shipment_id bigint,
  p_actor_id uuid,
  p_note text
)
returns public.order_claim_shipments
language plpgsql
security definer
set search_path = public
as $$
declare
  v_leg public.order_claim_shipments%rowtype;
begin
  perform public.assert_order_claim_logistics_admin(p_actor_id);
  if length(btrim(coalesce(p_note, ''))) < 10 then raise exception 'CLAIM_LOGISTICS_NOTE_REQUIRED'; end if;
  perform 1 from public.order_claims
  where id = (select claim_id from public.order_claim_shipments where id = p_shipment_id) for update;
  select * into v_leg from public.order_claim_shipments where id = p_shipment_id for update;
  if not found then raise exception 'CLAIM_SHIPMENT_NOT_FOUND'; end if;
  -- El producto nuevo tiene que estar en manos de Andreani.
  if v_leg.direction <> 'cambio' or v_leg.creation_status <> 'created' or v_leg.exchange_outcome is not null
     or v_leg.closed_at is not null or v_leg.status not in ('en_transito', 'en_sucursal') then
    raise exception 'CLAIM_EXCHANGE_STATE';
  end if;

  update public.order_claim_shipments
  set exchange_outcome = 'no_completado', updated_at = clock_timestamp()
  where id = v_leg.id returning * into v_leg;
  update public.order_claim_units set location = 'en_andreani', updated_at = clock_timestamp()
  where shipment_id = v_leg.id and role = 'reemplazo' and location = 'reservada';

  perform public.post_order_claim_system_message(v_leg.claim_id, 'exchange_not_completed:' || v_leg.id,
    'El cambio no se pudo completar porque no se entregó el producto original. El producto nuevo queda temporalmente en la sucursal y después vuelve a BEYONIX. Si todavía querés hacer el cambio, escribinos por este medio.');
  perform public.log_order_claim_logistics(v_leg.claim_id, p_actor_id, 'claim_exchange_not_completed',
    jsonb_build_object('shipmentId', v_leg.id, 'notes', left(btrim(p_note), 1000)));
  return v_leg;
end;
$$;

-- register_order_claim_units_arrival: definición vigente en 20261001100000_claim_logistics_hardening.sql; sólo cambian textos al cliente.
create or replace function public.register_order_claim_units_arrival(
  p_claim_id bigint,
  p_actor_id uuid,
  p_role text,
  p_order_item_id bigint,
  p_quantity integer,
  p_note text,
  p_incident_type text,
  p_idempotency_key text
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_claim public.order_claims%rowtype;
  v_ids bigint[];
  v_corrected integer;
  v_leg record;
begin
  perform public.assert_order_claim_logistics_admin(p_actor_id);
  if p_role not in ('original', 'reemplazo') or p_quantity is null or p_quantity <= 0 then
    raise exception 'CLAIM_LOGISTICS_INVALID';
  end if;
  if p_incident_type is not null and (
    p_incident_type not in ('producto_distinto', 'cantidad_incorrecta', 'faltantes_accesorios', 'paquete_vacio', 'dano_estado', 'otro')
    or length(btrim(coalesce(p_note, ''))) < 5) then
    raise exception 'CLAIM_LOGISTICS_NOTE_REQUIRED';
  end if;
  select * into v_claim from public.order_claims where id = p_claim_id for update;
  if not found then raise exception 'CLAIM_NOT_FOUND'; end if;
  if v_claim.status in ('cerrado', 'rechazado') then raise exception 'CLAIM_TERMINAL'; end if;
  if not public.begin_order_claim_unit_event(p_claim_id, p_idempotency_key, 'arrival:' || p_role, p_actor_id,
    jsonb_build_object('orderItemId', p_order_item_id, 'quantity', p_quantity, 'incidentType', p_incident_type,
      'notes', left(btrim(coalesce(p_note, '')), 1000))) then
    return 0;
  end if;

  select array_agg(id order by prio, id) into v_ids from (
    select id, case location when 'en_andreani' then 0 when 'con_cliente' then 1 else 2 end prio
    from public.order_claim_units
    where claim_id = p_claim_id and role = p_role and order_item_id = p_order_item_id
      and location = any (case p_role when 'original' then array['en_andreani', 'con_cliente'] else array['en_andreani', 'entregada_cliente'] end)
    order by prio, id
    limit p_quantity
    for update
  ) picked;
  if coalesce(array_length(v_ids, 1), 0) < p_quantity then raise exception 'CLAIM_UNITS_NOT_AVAILABLE'; end if;

  select count(*) into v_corrected from public.order_claim_units where id = any (v_ids) and location = 'entregada_cliente';
  if v_corrected > 0 and length(btrim(coalesce(p_note, ''))) < 10 then raise exception 'CLAIM_LOGISTICS_NOTE_REQUIRED'; end if;

  -- Corrección: el "entregado" de Andreani no fue un cambio real. El original
  -- nunca salió del cliente.
  for v_leg in
    select distinct s.id, s.exchange_outcome from public.order_claim_units u
    join public.order_claim_shipments s on s.id = u.shipment_id
    where u.id = any (v_ids) and u.location = 'entregada_cliente' and s.direction = 'cambio'
  loop
    update public.order_claim_shipments set exchange_outcome = 'no_completado', updated_at = clock_timestamp()
    where id = v_leg.id;
    update public.order_claim_units set location = 'con_cliente', updated_at = clock_timestamp()
    where shipment_id = v_leg.id and role = 'original' and location = 'en_andreani';
    perform public.log_order_claim_logistics(p_claim_id, p_actor_id, 'claim_exchange_outcome_corrected',
      jsonb_build_object('shipmentId', v_leg.id, 'previousOutcome', v_leg.exchange_outcome, 'notes', left(btrim(p_note), 1000)));
  end loop;

  update public.order_claim_units
  set location = 'recibida_beyonix',
      incident_open = incident_open or p_incident_type is not null,
      incident_type = coalesce(p_incident_type, incident_type),
      incident_note = case when p_incident_type is not null
        then left(concat_ws(E'\n', incident_note, btrim(p_note)), 2000) else incident_note end,
      updated_at = clock_timestamp()
  where id = any (v_ids);

  if p_role = 'original' then
    perform public.post_order_claim_system_message(p_claim_id, 'original_received',
      'Recibimos tu producto en BEYONIX. Lo vamos a revisar y te avisaremos por este medio cómo sigue.');
  else
    for v_leg in
      select distinct s.id, s.direction, s.exchange_outcome from public.order_claim_units u
      join public.order_claim_shipments s on s.id = u.shipment_id where u.id = any (v_ids)
    loop
      if v_leg.direction = 'cambio' and v_leg.exchange_outcome is null then
        update public.order_claim_shipments set exchange_outcome = 'no_completado', updated_at = clock_timestamp()
        where id = v_leg.id;
      end if;
      perform public.post_order_claim_system_message(p_claim_id, 'replacement_returned:' || v_leg.id,
        case when v_leg.direction = 'cambio'
          then 'El producto nuevo volvió a BEYONIX porque el cambio no se completó. Te vamos a escribir por este medio para definir cómo seguimos.'
          else 'El producto de reemplazo volvió a BEYONIX porque la empresa de envíos no pudo entregarlo. Te vamos a escribir por este medio para definir cómo seguimos.'
        end);
      perform public.refresh_order_claim_leg_closure(v_leg.id);
    end loop;
  end if;
  for v_leg in select distinct shipment_id id from public.order_claim_units where id = any (v_ids) and shipment_id is not null loop
    perform public.refresh_order_claim_leg_closure(v_leg.id);
  end loop;

  perform public.log_order_claim_logistics(p_claim_id, p_actor_id, 'claim_units_received',
    jsonb_build_object('role', p_role, 'orderItemId', p_order_item_id, 'quantity', p_quantity,
      'unitIds', to_jsonb(v_ids), 'incidentType', p_incident_type, 'notes', left(btrim(coalesce(p_note, '')), 1000)));
  if p_incident_type is not null then
    update public.order_claims set admin_needs_action = true where id = p_claim_id;
  end if;
  return p_quantity;
end;
$$;

-- request_order_claim_resend_without_return: definición vigente en 20261020110000_claim_item_return_obligation.sql; sólo cambian textos al cliente.
create or replace function public.request_order_claim_resend_without_return(
  p_claim_id bigint,
  p_actor_id uuid,
  p_note text,
  p_branch_id text,
  p_branch_name text,
  p_branch_address text
)
returns public.order_claim_shipments
language plpgsql
security definer
set search_path = public
as $$
declare
  v_claim public.order_claims%rowtype;
  v_open public.order_claim_shipments%rowtype;
  v_note text := btrim(coalesce(p_note, ''));
  v_count integer;
begin
  perform public.assert_order_claim_logistics_admin(p_actor_id);
  if length(v_note) < 10 then raise exception 'CLAIM_LOGISTICS_NOTE_REQUIRED'; end if;
  if nullif(btrim(coalesce(p_branch_id, '')), '') is null then raise exception 'CLAIM_LOGISTICS_BRANCH_REQUIRED'; end if;
  select * into v_claim from public.order_claims where id = p_claim_id for update;
  if not found then raise exception 'CLAIM_NOT_FOUND'; end if;
  if not public.order_claim_is_accepted(v_claim) or not public.order_claim_includes_replacement(v_claim) then
    raise exception 'CLAIM_LOGISTICS_NOT_ALLOWED';
  end if;

  -- Reclamo mixto: la devolución se define por producto al aprobar. "Sin
  -- devolución" nunca dispensa unidades que deben volver (reintegro, saldo o
  -- un reemplazo con devolución): con alguna pendiente, primero el retiro.
  if v_claim.resolution = 'mixta' then
    perform public.ensure_order_claim_original_units(v_claim);
    if exists (select 1 from public.order_claim_units
               where claim_id = p_claim_id and role = 'original' and location in ('con_cliente', 'en_andreani', 'recibida_beyonix')) then
      raise exception 'CLAIM_RETURN_REQUIRED';
    end if;
    return public.request_order_claim_logistics(p_claim_id, p_actor_id, 'reemplazo', v_note, p_branch_id, p_branch_name, p_branch_address);
  end if;

  -- Reintento: la devolución ya se dispensó; request_order_claim_logistics
  -- devuelve el tramo abierto (o abre el siguiente intento).
  if public.order_claim_return_waived(p_claim_id) then
    return public.request_order_claim_logistics(p_claim_id, p_actor_id, 'reemplazo', v_note, p_branch_id, p_branch_name, p_branch_address);
  end if;

  if v_claim.logistics_legacy and (
    exists (select 1 from public.order_replacements where claim_id = p_claim_id)
    or exists (
      select 1 from public.inventory_return_movements m
      where m.order_id = v_claim.order_id and m.created_at >= v_claim.created_at
        and m.order_item_id in (select (x->>'order_item_id')::bigint from jsonb_array_elements(v_claim.affected_items) x)
    )
  ) then
    raise exception 'CLAIM_LOGISTICS_LEGACY';
  end if;
  if exists (select 1 from public.order_claim_units where claim_id = p_claim_id and incident_open)
     or exists (select 1 from public.order_claim_shipments where claim_id = p_claim_id and review_required) then
    raise exception 'CLAIM_LOGISTICS_INCIDENT';
  end if;
  if exists (select 1 from public.order_claim_shipments
             where claim_id = p_claim_id and status <> 'cancelada' and creation_status in ('processing', 'created', 'manual_review')) then
    raise exception 'CLAIM_RETURN_ALREADY_STARTED';
  end if;
  if exists (select 1 from public.order_claim_units where claim_id = p_claim_id and role = 'reemplazo') then
    raise exception 'CLAIM_LOGISTICS_RESERVATION_ACTIVE';
  end if;
  if exists (select 1 from public.order_credit_notes where claim_id = p_claim_id and status in ('processing', 'authorized')) then
    raise exception 'CLAIM_LOGISTICS_CREDIT_NOTE_ACTIVE';
  end if;

  -- Un tramo pendiente que nunca llegó a Andreani se cancela (auditado).
  select * into v_open from public.order_claim_shipments
  where claim_id = p_claim_id and closed_at is null order by id desc limit 1 for update;
  if found then
    if v_open.legacy or v_open.status <> 'pendiente' or v_open.creation_status not in ('not_started', 'failed') then
      raise exception 'CLAIM_LOGISTICS_OPEN';
    end if;
    update public.order_claim_shipments
    set status = 'cancelada', closed_at = clock_timestamp(), updated_at = clock_timestamp()
    where id = v_open.id;
    perform public.release_order_claim_leg_units(v_open.id);
    perform public.log_order_claim_logistics(p_claim_id, p_actor_id, 'claim_logistics_cancelled',
      jsonb_build_object('shipmentId', v_open.id, 'direction', v_open.direction, 'reason', 'return_waived',
        'notes', left(v_note, 1000)));
  end if;

  perform public.ensure_order_claim_original_units(v_claim);
  if exists (select 1 from public.order_claim_units
             where claim_id = p_claim_id and role = 'original' and location <> 'con_cliente') then
    raise exception 'CLAIM_RETURN_ALREADY_STARTED';
  end if;
  update public.order_claim_units set location = 'conservada_cliente', updated_at = clock_timestamp()
  where claim_id = p_claim_id and role = 'original' and location = 'con_cliente';
  get diagnostics v_count = row_count;
  perform public.log_order_claim_logistics(p_claim_id, p_actor_id, 'claim_original_return_waived',
    jsonb_build_object('mode', 'before_resend', 'quantity', v_count, 'notes', left(v_note, 1000)));
  perform public.post_order_claim_system_message(p_claim_id, 'resend_without_return',
    'No hace falta que devuelvas el producto. Te vamos a enviar el reemplazo a una sucursal de retiro y te avisamos cuando esté en camino.');

  return public.request_order_claim_logistics(p_claim_id, p_actor_id, 'reemplazo', v_note, p_branch_id, p_branch_name, p_branch_address);
end;
$$;

-- notify_order_claim_customer_milestone: definición vigente en 20261020130000_claim_customer_milestone_notifications.sql; sólo cambian textos al cliente.
create or replace function public.notify_order_claim_customer_milestone(
  p_claim public.order_claims,
  p_milestone text,
  p_leg_scope text
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_code text := 'BX-' || (1000 + p_claim.order_id);
  v_title text;
  v_body text;
  v_scope text;
  v_id public.customer_notifications.id%type;
begin
  if p_claim.id is null or p_claim.user_id is null or p_milestone is null then return false; end if;

  case p_milestone
    when 'approved' then
      v_title := 'Aprobamos tu reclamo';
      v_body := 'Ya sabemos cómo vamos a resolver tu reclamo del pedido ' || v_code || '.';
    when 'return_ready' then
      v_title := 'Llevá el producto a la sucursal';
      v_body := 'Ya podés llevar el producto del pedido ' || v_code || ' a una sucursal habilitada.';
    when 'product_received' then
      v_title := 'Recibimos tu producto';
      v_body := 'Ya tenemos el producto del pedido ' || v_code || '. Lo vamos a revisar.';
    when 'preparing_replacement' then
      v_title := 'Estamos preparando tu reemplazo';
      v_body := 'No hace falta que devuelvas el producto del pedido ' || v_code || '. Te avisamos cuando lo enviemos.';
    when 'replacement_sent' then
      v_title := 'Tu reemplazo está en camino';
      v_body := 'Enviamos el reemplazo de tu pedido ' || v_code || ' a una sucursal habilitada.';
    when 'replacement_at_branch' then
      v_title := 'Tu reemplazo te espera en la sucursal';
      v_body := 'El producto nuevo de tu pedido ' || v_code || ' ya está en la sucursal.';
    when 'replacement_delivered' then
      v_title := 'Tu reemplazo fue entregado';
      v_body := 'El reemplazo de tu pedido ' || v_code || ' figura como entregado.';
    else
      return false;
  end case;

  -- Hitos que pasan una sola vez por reclamo; los de envío, una vez por tramo.
  v_scope := case when p_milestone in ('approved', 'product_received', 'preparing_replacement') then null
    else nullif(btrim(coalesce(p_leg_scope, '')), '') end;

  insert into public.customer_notifications(user_id, type, title, body, action_url, order_id, source_key)
  values (
    p_claim.user_id, 'claim_update', v_title, v_body,
    '/cuenta/compras/' || p_claim.order_id || '/ayuda', p_claim.order_id,
    'claim-milestone:' || p_claim.id || ':' || p_milestone || coalesce(':' || v_scope, '')
  )
  on conflict (source_key) do nothing
  returning id into v_id;
  return v_id is not null;
end;
$$;
