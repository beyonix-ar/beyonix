-- Alerta "Pago aprobado pendiente de confirmación".
--
-- El cron de vencimiento de checkouts de Mercado Pago ya consulta Mercado Pago
-- y NO cancela un pedido con pago aprobado, pero hasta ahora lo salteaba en
-- silencio: si el webhook fallaba de forma persistente, el pedido quedaba
-- pendiente sin que nadie se enterara.
--
-- Se reutiliza el sistema existente de incidentes de pago (order_audit_events
-- + order_audit_incident_resolutions + panel "Incidentes de pago" + campana)
-- con una acción nueva: 'mp_approved_payment_unconfirmed'. Hace falta SQL
-- porque ese sistema filtra las acciones permitidas dentro de la base:
--
--   1. Índice único propio por incidentKey (el existente cubre sólo reintegros
--      y contracargos y no se toca): una alerta por pedido y pago, aunque el
--      cron corra repetido, en paralelo o después de un reinicio.
--   2. RPC propia que bloquea la fila del pedido y decide con su estado
--      actual: si el pedido ya quedó confirmado con ESE mismo pago no inserta
--      nada (el webhook ganó la carrera); en cualquier otro caso registra la
--      alerta -- también si el pedido se confirmó con OTRO pago mientras el
--      cron revisaba (posible doble cobro: nunca se pierde en silencio).
--      Sólo inserta en order_audit_events: nunca toca ordenes, pagos, stock,
--      saldo, facturas, envíos ni reintegros.
--   3. resolve_order_audit_incident acepta la acción nueva para que Admin y
--      Super Admin puedan marcarla como resuelta o falso positivo (misma
--      función, mismos permisos; sólo se amplía la lista de acciones).
--   4. open_unconfirmed_payment_incidents: definición ÚNICA de "alerta
--      abierta" (sin resolución y sin confirmarse con ese mismo pago; igual a
--      isUnconfirmedPaymentIncidentSettled en TypeScript). La usan la campana
--      (alertas viejas que siguen abiertas) y el bloqueo de archivo.
--   5. order_archive_blockers: una alerta abierta bloquea el archivo con el
--      código existente 'open_payment_incident'. El resto, sin cambios.
--   6. Cursor del cron de vencimiento: la siguiente corrida retoma donde
--      terminó la anterior, para que los pedidos protegidos que siguen
--      pendientes no impidan llegar a los posteriores.
--
-- record_mercadopago_payment_incident queda exactamente como estaba.
--
-- Orden de locks: la alerta toma FOR SHARE sobre ordenes y después inserta
-- el evento; archive_order_admin (FOR UPDATE) y classify_test_order_admin
-- (FOR NO KEY UPDATE) toman primero la misma fila y recién después evalúan
-- order_archive_blockers en otra sentencia (nueva instantánea). Se serializan
-- por la fila del pedido, siempre en el mismo orden: sin deadlocks nuevos.

begin;

-- 1. Idempotencia ----------------------------------------------------------

create unique index if not exists order_audit_events_unconfirmed_payment_key_idx
  on public.order_audit_events ((metadata->>'incidentKey'))
  where action = 'mp_approved_payment_unconfirmed'
    and metadata ? 'incidentKey';

-- 2. Registro de la alerta --------------------------------------------------

create or replace function public.record_mercadopago_unconfirmed_payment_incident(
  p_order_id bigint,
  p_incident_key text,
  p_metadata jsonb
)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_financial_status text;
  v_payment_id text;
  v_payment_confirmed_at timestamptz;
  v_id bigint;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'FORBIDDEN';
  end if;
  if length(btrim(coalesce(p_incident_key, ''))) = 0 then
    raise exception 'INCIDENT_KEY_REQUIRED';
  end if;
  if length(btrim(coalesce(p_metadata->>'paymentId', ''))) = 0 then
    raise exception 'PAYMENT_ID_REQUIRED';
  end if;

  -- FOR SHARE: espera a que termine una confirmación en curso del webhook
  -- (UPDATE de la misma fila) y relee su resultado antes de decidir.
  select coalesce(financial_status, 'pending_payment'), payment_id::text, payment_confirmed_at
    into v_financial_status, v_payment_id, v_payment_confirmed_at
  from public.ordenes
  where id = p_order_id
  for share;

  if not found then
    return 'order_not_found';
  end if;
  -- Confirmado con ESTE pago: no hay nada que alertar (misma regla que
  -- open_unconfirmed_payment_incidents). Con otro pago, cancelado o en
  -- cualquier otro estado, el pago aprobado sigue sin explicación: se alerta.
  if v_payment_confirmed_at is not null and v_payment_id = p_metadata->>'paymentId' then
    return 'already_confirmed';
  end if;

  insert into public.order_audit_events (order_id, actor_type, action, previous_status, new_status, metadata)
  values (
    p_order_id, 'system', 'mp_approved_payment_unconfirmed', v_financial_status, v_financial_status,
    coalesce(p_metadata, '{}'::jsonb) || jsonb_build_object('incidentKey', p_incident_key)
  )
  on conflict ((metadata->>'incidentKey'))
    where action = 'mp_approved_payment_unconfirmed' and metadata ? 'incidentKey'
  do nothing
  returning id into v_id;

  return case when v_id is null then 'duplicate' else 'recorded' end;
end;
$$;

revoke all on function public.record_mercadopago_unconfirmed_payment_incident(bigint, text, jsonb) from public, anon, authenticated;
grant execute on function public.record_mercadopago_unconfirmed_payment_incident(bigint, text, jsonb) to service_role;

comment on function public.record_mercadopago_unconfirmed_payment_incident(bigint, text, jsonb) is
  'Alerta "Pago aprobado pendiente de confirmación": una sola vez por incidentKey, salvo que el pedido ya esté confirmado con ese mismo pago. Nunca modifica el pedido.';

-- 3. Resolución manual (igual que 20261015110000, con la acción nueva) ------

create or replace function public.resolve_order_audit_incident(
  p_audit_event_id bigint,
  p_resolution text,
  p_note text,
  p_actor uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_event public.order_audit_events%rowtype;
  v_existing public.order_audit_incident_resolutions%rowtype;
  v_role text;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'FORBIDDEN';
  end if;

  select rol into v_role from public.profiles where id = p_actor;
  if coalesce(v_role, '') not in ('admin', 'super_admin') then
    raise exception 'INCIDENT_RESOLUTION_FORBIDDEN';
  end if;

  if p_resolution not in ('false_positive', 'resolved') then
    raise exception 'INVALID_INCIDENT_RESOLUTION';
  end if;
  if length(btrim(coalesce(p_note, ''))) < 3 then
    raise exception 'INCIDENT_RESOLUTION_NOTE_REQUIRED';
  end if;

  select * into v_event
  from public.order_audit_events
  where id = p_audit_event_id
  for update;

  if not found then
    raise exception 'INCIDENT_NOT_FOUND';
  end if;
  if v_event.action not in ('mp_external_refund_detected', 'mp_chargeback_detected', 'mp_approved_payment_unconfirmed') then
    raise exception 'NOT_A_PAYMENT_INCIDENT';
  end if;

  -- Idempotente: un segundo click (o dos pestañas) devuelve la resolución
  -- ya registrada y nunca la pisa.
  select * into v_existing
  from public.order_audit_incident_resolutions
  where audit_event_id = p_audit_event_id;
  if found then
    return jsonb_build_object(
      'audit_event_id', v_existing.audit_event_id,
      'resolution', v_existing.resolution,
      'note', v_existing.note,
      'resolved_at', v_existing.resolved_at,
      'already_resolved', true
    );
  end if;

  insert into public.order_audit_incident_resolutions (audit_event_id, resolution, note, resolved_by)
  values (p_audit_event_id, p_resolution, btrim(p_note), p_actor)
  returning * into v_existing;

  insert into public.order_audit_events (order_id, actor_type, actor_id, action, previous_status, new_status, metadata)
  values (
    v_event.order_id,
    'admin',
    p_actor,
    'audit_incident_resolved',
    v_event.new_status,
    v_event.new_status,
    jsonb_build_object(
      'auditEventId', p_audit_event_id,
      'incidentAction', v_event.action,
      'resolution', p_resolution,
      'note', btrim(p_note)
    )
  );

  return jsonb_build_object(
    'audit_event_id', v_existing.audit_event_id,
    'resolution', v_existing.resolution,
    'note', v_existing.note,
    'resolved_at', v_existing.resolved_at,
    'already_resolved', false
  );
end;
$$;

revoke all on function public.resolve_order_audit_incident(bigint, text, text, uuid) from public, anon, authenticated;
grant execute on function public.resolve_order_audit_incident(bigint, text, text, uuid) to service_role;

comment on function public.resolve_order_audit_incident(bigint, text, text, uuid) is
  'Marca un incidente de pago (reintegro externo / contracargo / pago aprobado sin confirmar) como falso positivo o resuelto, sin tocar el evento original. Idempotente.';

-- 4. Definición única de alerta abierta -------------------------------------

create or replace function public.open_unconfirmed_payment_incidents(p_order_id bigint default null)
returns table (audit_event_id bigint, order_id bigint, created_at timestamptz)
language sql
stable
security definer
set search_path = public
as $$
  select e.id, e.order_id, e.created_at
  from public.order_audit_events e
  left join public.ordenes o on o.id = e.order_id
  -- Mismo predicado que order_audit_events_unconfirmed_payment_key_idx (la
  -- RPC siempre agrega incidentKey): la búsqueda usa ese índice parcial.
  where e.action = 'mp_approved_payment_unconfirmed'
    and e.metadata ? 'incidentKey'
    and (p_order_id is null or e.order_id = p_order_id)
    and not exists (
      select 1 from public.order_audit_incident_resolutions r where r.audit_event_id = e.id
    )
    and not coalesce(
      o.payment_confirmed_at is not null
      and length(coalesce(e.metadata->>'paymentId', '')) > 0
      and o.payment_id::text = e.metadata->>'paymentId',
      false
    )
  order by e.created_at, e.id
$$;

revoke all on function public.open_unconfirmed_payment_incidents(bigint) from public, anon, authenticated;
grant execute on function public.open_unconfirmed_payment_incidents(bigint) to service_role;

comment on function public.open_unconfirmed_payment_incidents(bigint) is
  'Alertas "Pago aprobado pendiente de confirmación" abiertas: sin resolución y sin confirmarse el pedido con ese mismo pago. Sólo lectura.';

-- 5. Bloqueo de archivo (igual que 20261015150000 + la alerta abierta) -------

create or replace function public.order_archive_blockers(p_order_id bigint)
returns text[]
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_order public.ordenes%rowtype;
  v_blockers text[] := array[]::text[];
  v_authorized_nc numeric;
begin
  select * into v_order from public.ordenes where id = p_order_id;
  if not found then
    return array['not_found'];
  end if;

  if v_order.archived_at is not null then
    v_blockers := array_append(v_blockers, 'already_archived');
  end if;
  -- Pagado sin entregar, pendiente de pago, preparando, en camino, etc.
  if coalesce(v_order.estado, '') not in ('cancelado', 'entregado') then
    v_blockers := array_append(v_blockers, 'active_order');
  end if;
  if coalesce(v_order.financial_status, '') in ('cancellation_requested', 'refund_pending') then
    v_blockers := array_append(v_blockers, 'financial_in_progress');
  end if;
  if coalesce(v_order.invoice_status, '') in ('pending', 'processing', 'error') then
    v_blockers := array_append(v_blockers, 'invoice_in_progress');
  end if;
  if exists (select 1 from public.order_credit_notes where order_id = p_order_id and status = 'processing') then
    v_blockers := array_append(v_blockers, 'credit_note_processing');
  end if;
  select coalesce(sum(total_amount), 0) into v_authorized_nc
  from public.order_credit_notes where order_id = p_order_id and status = 'authorized';
  if v_order.credit_note_required is true
     and v_order.invoice_status = 'authorized'
     and v_authorized_nc + 0.01 < coalesce(v_order.total, 0) then
    v_blockers := array_append(v_blockers, 'credit_note_pending');
  end if;
  if exists (
    select 1 from public.mercadopago_order_refunds
    where order_id = p_order_id and status in ('requested', 'processing', 'needs_reconciliation')
  ) then
    v_blockers := array_append(v_blockers, 'refund_in_progress');
  end if;
  -- Reintegro externo / contracargo sin resolver, o pago aprobado sin
  -- confirmar todavía abierto (posible doble cobro aunque el pedido esté
  -- cerrado con otro pago).
  if exists (
    select 1 from public.order_audit_events e
    where e.order_id = p_order_id
      and e.action in ('mp_external_refund_detected', 'mp_chargeback_detected')
      and not exists (select 1 from public.order_audit_incident_resolutions r where r.audit_event_id = e.id)
  ) or exists (
    select 1 from public.open_unconfirmed_payment_incidents(p_order_id)
  ) then
    v_blockers := array_append(v_blockers, 'open_payment_incident');
  end if;
  if exists (
    select 1 from public.order_claims
    where order_id = p_order_id and coalesce(status, '') not in ('cerrado', 'rechazado')
  ) then
    v_blockers := array_append(v_blockers, 'open_claim');
  end if;
  if v_order.andreani_envio_id is not null and coalesce(v_order.estado, '') <> 'entregado' then
    v_blockers := array_append(v_blockers, 'shipment_in_progress');
  end if;
  return v_blockers;
end;
$$;

revoke all on function public.order_archive_blockers(bigint) from public, anon, authenticated;
grant execute on function public.order_archive_blockers(bigint) to service_role;

-- 6. Cursor del cron de vencimiento de Mercado Pago -------------------------
-- Una sola fila: último pedido examinado (orden por vencimiento + id). Sólo
-- el cron (service_role) la lee o escribe; no es un dato financiero.

create table if not exists public.mercadopago_expiration_scan_cursor (
  id smallint primary key default 1 check (id = 1),
  last_expires_at timestamptz,
  last_order_id bigint,
  updated_at timestamptz not null default now()
);

alter table public.mercadopago_expiration_scan_cursor enable row level security;
revoke all on table public.mercadopago_expiration_scan_cursor from public, anon, authenticated;
grant select, insert, update on table public.mercadopago_expiration_scan_cursor to service_role;

comment on table public.mercadopago_expiration_scan_cursor is
  'Posición del recorrido de expireAbandonedMercadoPagoOrders: la siguiente corrida continúa desde acá.';

commit;

notify pgrst, 'reload schema';
