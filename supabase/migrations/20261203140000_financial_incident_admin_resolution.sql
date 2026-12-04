-- Gestión administrativa de incidencias financieras de Mercado Pago (sin SQL manual).
--
-- HUECO: las incidencias de cargas de saldo (customer_credit_topup_payment_incidents:
-- pago adicional sobre una carga acreditada, pago aprobado que no pudo acreditarse,
-- carga no verificable) y los pedidos cancelados no verificables
-- (mercadopago_cancelled_order_reconciliation.unverifiable_at) llegaban a la
-- campana, pero no había forma de revisarlas ni cerrarlas desde el panel.
--
-- CORRECCIÓN (sólo columnas nuevas, una tabla de historial y funciones nuevas;
-- ninguna función existente cambia):
-- * Revisión administrativa (motivo obligatorio): deja constancia de quién
--   revisó, cuándo y por qué. NO cierra una obligación financiera: un pago
--   cobrado y no acreditado sigue abierto (y en la campana) hasta resolverse.
--   Una verificación pendiente (carga o pedido cancelado no verificable) sale
--   de la campana al revisarse: no hay obligación conocida; si la conciliación
--   automática detecta un pago, se registra una incidencia nueva.
-- * Resolución financiera: sólo para obligaciones (pago adicional / no
--   acreditado) y sólo con evidencia verificable:
--     credited_manually        movimiento de saldo real (crédito manual de Admin
--                              al mismo cliente, por al menos el importe cobrado,
--                              sin reversa, usado como evidencia una sola vez);
--     refunded_in_mercadopago  Mercado Pago informa el pago reintegrado o
--                              contracargado en su totalidad;
--     test_payment_no_funds    Mercado Pago informa que el pago no es real
--                              (live_mode = false).
--   La consulta a Mercado Pago la hace el servidor (nunca el navegador) y la
--   base exige que la evidencia corresponda al pago de la incidencia y sea
--   reciente. Nunca acredita, restituye ni reintegra nada.
-- * financial_incident_events: historial de sólo inserción (operador, rol,
--   fecha, motivo y evidencia). Ni service_role puede modificarlo o borrarlo.
-- * Concurrencia: fila de la incidencia bloqueada (FOR UPDATE); una segunda
--   revisión o resolución falla con un código explícito; un movimiento de
--   saldo no puede respaldar dos incidencias (índice único).
-- * Evidencia anulada: un crédito se anula con un movimiento 'debit' o
--   'expiration' cuyo related_movement_id apunta al crédito (anulación desde
--   /api/admin/customer-credit: debit + source_type 'reversal'; mismo criterio
--   que los reclamos). Un crédito con vencimiento (expires_at) tampoco es
--   evidencia durable: el saldo lo descuenta al vencer. Si se anula un crédito
--   que respalda una resolución, la incidencia se REABRE en la misma
--   transacción (reopened_at, evento 'reopened' del operador que anula) y
--   vuelve a la campana; sin operador Admin/Super Admin identificable, la
--   anulación se rechaza. El movimiento usado como evidencia no se modifica ni
--   se borra mientras respalde una resolución.

begin;

-- 1. Historial de sólo inserción ------------------------------------------------

create table if not exists public.financial_incident_events (
  id bigint generated always as identity primary key,
  incident_kind text not null,
  incident_ref text not null,
  action text not null,
  outcome text,
  note text not null,
  evidence jsonb not null default '{}'::jsonb,
  actor_id uuid not null,
  actor_role text not null,
  created_at timestamptz not null default now(),
  constraint financial_incident_events_kind_check
    check (incident_kind in ('credit_topup_payment', 'cancelled_order_reconciliation')),
  constraint financial_incident_events_action_check check (action in ('reviewed', 'resolved', 'reopened')),
  constraint financial_incident_events_note_check check (length(btrim(note)) between 10 and 1000),
  constraint financial_incident_events_role_check check (actor_role in ('admin', 'super_admin'))
);

comment on table public.financial_incident_events is
  'Historial inmutable de revisiones y resoluciones administrativas de incidencias financieras de Mercado Pago (operador, rol, fecha, motivo y evidencia).';

create index if not exists financial_incident_events_ref_idx
  on public.financial_incident_events (incident_kind, incident_ref, created_at desc);

create or replace function public.prevent_financial_incident_event_changes()
returns trigger
language plpgsql
set search_path = pg_catalog, public, pg_temp
as $$
begin
  raise exception 'FINANCIAL_INCIDENT_HISTORY_IMMUTABLE';
end;
$$;

drop trigger if exists financial_incident_events_immutable on public.financial_incident_events;
create trigger financial_incident_events_immutable
  before update or delete on public.financial_incident_events
  for each row execute function public.prevent_financial_incident_event_changes();
drop trigger if exists financial_incident_events_no_truncate on public.financial_incident_events;
create trigger financial_incident_events_no_truncate
  before truncate on public.financial_incident_events
  for each statement execute function public.prevent_financial_incident_event_changes();

alter table public.financial_incident_events enable row level security;
drop policy if exists "Admins can read financial incident events" on public.financial_incident_events;
create policy "Admins can read financial incident events"
  on public.financial_incident_events
  as permissive for select to authenticated
  using (current_user_role() = any (array['admin', 'super_admin']));
revoke all on public.financial_incident_events from public, anon, authenticated, service_role;
grant select on public.financial_incident_events to authenticated;
grant select, insert on public.financial_incident_events to service_role;

-- 2. Estado de revisión y evidencia ----------------------------------------------

alter table public.customer_credit_topup_payment_incidents
  add column if not exists reviewed_at timestamptz,
  add column if not exists reviewed_by uuid,
  add column if not exists review_note text,
  add column if not exists resolution_evidence jsonb,
  -- Sin FK: la baja de cuenta (auth.users -> customer_credit_movements en
  -- cascada) no debe quedar bloqueada por la evidencia. La RPC valida el
  -- movimiento al resolver y su id/importe quedan en resolution_evidence y en
  -- financial_incident_events (sin FK: el historial se conserva).
  add column if not exists evidence_movement_id uuid,
  -- Última reapertura por anulación de la evidencia (nuevo episodio en la campana).
  add column if not exists reopened_at timestamptz;

create unique index if not exists customer_credit_topup_payment_incidents_evidence_movement_key
  on public.customer_credit_topup_payment_incidents (evidence_movement_id)
  where evidence_movement_id is not null;

alter table public.customer_credit_topup_payment_incidents
  drop constraint if exists customer_credit_topup_payment_incidents_resolution_check;
alter table public.customer_credit_topup_payment_incidents
  add constraint customer_credit_topup_payment_incidents_resolution_check check (
    resolution is null or resolution in (
      'resolved', 'false_positive', 'auto_reconciled',
      'credited_manually', 'refunded_in_mercadopago', 'test_payment_no_funds'));
-- Desde ahora una obligación (pago cobrado sin acreditar) sólo se cierra con
-- evidencia. NOT VALID: no reescribe el historial anterior a esta migración.
alter table public.customer_credit_topup_payment_incidents
  drop constraint if exists credit_topup_incidents_obligation_evidence_check;
alter table public.customer_credit_topup_payment_incidents
  add constraint credit_topup_incidents_obligation_evidence_check check (
    resolved_at is null
    or reason = 'verification_pending'
    or (resolution in ('credited_manually', 'refunded_in_mercadopago', 'test_payment_no_funds')
        and resolution_evidence is not null and resolved_by is not null
        and (resolution <> 'credited_manually' or evidence_movement_id is not null))
  ) not valid;

alter table public.mercadopago_cancelled_order_reconciliation
  add column if not exists reviewed_at timestamptz,
  add column if not exists reviewed_by uuid,
  add column if not exists review_note text,
  add column if not exists reviewed_unverifiable_at timestamptz;
-- La revisión vale para el episodio revisado: si el pedido vuelve a quedar no
-- verificable (nuevo unverifiable_at), vuelve a requerir revisión.
alter table public.mercadopago_cancelled_order_reconciliation
  add column if not exists review_pending boolean
    generated always as (unverifiable_at is not null and reviewed_unverifiable_at is distinct from unverifiable_at) stored;

create index if not exists mercadopago_cancelled_order_reconciliation_review_pending_idx
  on public.mercadopago_cancelled_order_reconciliation (unverifiable_at desc)
  where review_pending;

-- 3. Funciones (sólo service_role; el operador se valida contra profiles) --------

create or replace function public.financial_incident_actor_role(p_actor uuid)
returns text
language plpgsql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_role text;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'FORBIDDEN';
  end if;
  select rol into v_role from public.profiles where id = p_actor;
  if coalesce(v_role, '') not in ('admin', 'super_admin') then
    raise exception 'FINANCIAL_INCIDENT_FORBIDDEN';
  end if;
  return v_role;
end;
$$;

create or replace function public.financial_incident_note(p_note text)
returns text
language plpgsql
immutable
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if length(btrim(coalesce(p_note, ''))) not between 10 and 1000 then
    raise exception 'FINANCIAL_INCIDENT_NOTE_REQUIRED';
  end if;
  return btrim(p_note);
end;
$$;

create or replace function public.review_customer_credit_topup_incident(
  p_incident_id bigint,
  p_actor uuid,
  p_note text
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_role text := public.financial_incident_actor_role(p_actor);
  v_note text := public.financial_incident_note(p_note);
  v_incident public.customer_credit_topup_payment_incidents%rowtype;
begin
  select * into v_incident
  from public.customer_credit_topup_payment_incidents
  where id = p_incident_id
  for update;
  if not found then
    raise exception 'FINANCIAL_INCIDENT_NOT_FOUND';
  end if;
  if v_incident.resolved_at is not null then
    raise exception 'FINANCIAL_INCIDENT_ALREADY_RESOLVED';
  end if;
  if v_incident.reviewed_at is not null then
    raise exception 'FINANCIAL_INCIDENT_ALREADY_REVIEWED';
  end if;

  update public.customer_credit_topup_payment_incidents
  set reviewed_at = now(), reviewed_by = p_actor, review_note = v_note
  where id = p_incident_id
  returning * into v_incident;

  insert into public.financial_incident_events (incident_kind, incident_ref, action, outcome, note, evidence, actor_id, actor_role)
  values ('credit_topup_payment', p_incident_id::text, 'reviewed', null, v_note,
    jsonb_build_object('reason', v_incident.reason, 'paymentId', v_incident.payment_id, 'topupId', v_incident.topup_id),
    p_actor, v_role);

  return to_jsonb(v_incident);
end;
$$;

create or replace function public.resolve_customer_credit_topup_incident(
  p_incident_id bigint,
  p_actor uuid,
  p_note text,
  p_method text,
  p_evidence jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_role text := public.financial_incident_actor_role(p_actor);
  v_note text := public.financial_incident_note(p_note);
  v_incident public.customer_credit_topup_payment_incidents%rowtype;
  v_topup_created_at timestamptz;
  v_amount numeric;
  v_movement public.customer_credit_movements%rowtype;
  v_movement_id uuid;
  v_evidence jsonb;
  v_verified_at timestamptz;
  v_transaction numeric;
  v_refunded numeric;
begin
  if p_method is null or p_method not in ('credited_manually', 'refunded_in_mercadopago', 'test_payment_no_funds') then
    raise exception 'FINANCIAL_RESOLUTION_METHOD_INVALID';
  end if;

  select * into v_incident
  from public.customer_credit_topup_payment_incidents
  where id = p_incident_id
  for update;
  if not found then
    raise exception 'FINANCIAL_INCIDENT_NOT_FOUND';
  end if;
  if v_incident.resolved_at is not null then
    raise exception 'FINANCIAL_INCIDENT_ALREADY_RESOLVED';
  end if;
  if v_incident.reason not in ('additional_approved_payment', 'approved_payment_not_credited') then
    raise exception 'FINANCIAL_INCIDENT_NOT_AN_OBLIGATION';
  end if;

  v_amount := case when coalesce(v_incident.detail ->> 'amount', '') ~ '^[0-9]+(\.[0-9]+)?$'
    then (v_incident.detail ->> 'amount')::numeric end;

  if p_method = 'credited_manually' then
    if coalesce(p_evidence ->> 'movementId', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      raise exception 'FINANCIAL_EVIDENCE_REQUIRED';
    end if;
    v_movement_id := (p_evidence ->> 'movementId')::uuid;
    if v_amount is null or v_amount <= 0 then
      raise exception 'FINANCIAL_EVIDENCE_AMOUNT_UNKNOWN';
    end if;
    select created_at into v_topup_created_at from public.customer_credit_topups where id = v_incident.topup_id;
    -- FOR UPDATE: dos resoluciones con el mismo movimiento se serializan y la
    -- segunda lo ve ya usado (FINANCIAL_EVIDENCE_ALREADY_USED).
    select * into v_movement from public.customer_credit_movements where id = v_movement_id for update;
    if not found
       or v_movement.user_id is distinct from v_incident.user_id
       or v_movement.movement_type <> 'credit'
       or v_movement.source_type <> 'admin_adjustment'
       or v_movement.amount < v_amount
       or v_movement.expires_at is not null
       or v_movement.created_at < coalesce(v_topup_created_at, v_incident.detected_at) then
      raise exception 'FINANCIAL_EVIDENCE_INVALID';
    end if;
    -- Lectura nueva después del FOR UPDATE: ve una anulación confirmada mientras se esperaba.
    if public.customer_credit_movement_annulled(v_movement.id) then
      raise exception 'FINANCIAL_EVIDENCE_INVALID';
    end if;
    if exists (select 1 from public.customer_credit_topup_payment_incidents i
               where i.evidence_movement_id = v_movement.id) then
      raise exception 'FINANCIAL_EVIDENCE_ALREADY_USED';
    end if;
    v_evidence := jsonb_build_object(
      'method', p_method, 'movementId', v_movement.id, 'movementAmount', v_movement.amount,
      'movementCreatedAt', v_movement.created_at, 'movementCreatedBy', v_movement.created_by,
      'incidentAmount', v_amount);
  else
    -- Evidencia obtenida por el servidor desde la API de Mercado Pago.
    if p_evidence ->> 'source' is distinct from 'mercadopago_api'
       or p_evidence ->> 'paymentId' is distinct from v_incident.payment_id
       or p_evidence ->> 'externalReference' is distinct from ('credit-topup:' || v_incident.topup_id::text)
       or coalesce(p_evidence ->> 'verifiedAt', '') !~ '^\d{4}-\d{2}-\d{2}T' then
      raise exception 'FINANCIAL_EVIDENCE_REQUIRED';
    end if;
    v_verified_at := (p_evidence ->> 'verifiedAt')::timestamptz;
    if v_verified_at < now() - interval '10 minutes' or v_verified_at > now() + interval '1 minute' then
      raise exception 'FINANCIAL_EVIDENCE_STALE';
    end if;
    if p_method = 'refunded_in_mercadopago' then
      v_transaction := case when coalesce(p_evidence ->> 'transactionAmount', '') ~ '^[0-9]+(\.[0-9]+)?$'
        then (p_evidence ->> 'transactionAmount')::numeric end;
      v_refunded := case when coalesce(p_evidence ->> 'refundedAmount', '') ~ '^[0-9]+(\.[0-9]+)?$'
        then (p_evidence ->> 'refundedAmount')::numeric end;
      if not (
        p_evidence ->> 'status' in ('refunded', 'charged_back')
        or (v_transaction > 0 and v_refunded >= v_transaction)
      ) then
        raise exception 'FINANCIAL_EVIDENCE_INVALID';
      end if;
    elsif (p_evidence ->> 'liveMode') is distinct from 'false' then
      raise exception 'FINANCIAL_EVIDENCE_INVALID';
    end if;
    v_evidence := jsonb_build_object('method', p_method) || (p_evidence - 'method');
  end if;

  update public.customer_credit_topup_payment_incidents
  set resolved_at = now(),
      resolved_by = p_actor,
      resolution = p_method,
      resolution_note = v_note,
      resolution_evidence = v_evidence,
      evidence_movement_id = v_movement_id
  where id = p_incident_id
  returning * into v_incident;

  insert into public.financial_incident_events (incident_kind, incident_ref, action, outcome, note, evidence, actor_id, actor_role)
  values ('credit_topup_payment', p_incident_id::text, 'resolved', p_method, v_note, v_evidence, p_actor, v_role);

  return to_jsonb(v_incident);
end;
$$;

create or replace function public.review_cancelled_order_reconciliation(
  p_order_id bigint,
  p_actor uuid,
  p_note text
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_role text := public.financial_incident_actor_role(p_actor);
  v_note text := public.financial_incident_note(p_note);
  v_row public.mercadopago_cancelled_order_reconciliation%rowtype;
begin
  select * into v_row
  from public.mercadopago_cancelled_order_reconciliation
  where order_id = p_order_id
  for update;
  if not found then
    raise exception 'FINANCIAL_INCIDENT_NOT_FOUND';
  end if;
  if v_row.unverifiable_at is null then
    raise exception 'FINANCIAL_INCIDENT_NOT_PENDING';
  end if;
  if v_row.reviewed_unverifiable_at is not distinct from v_row.unverifiable_at then
    raise exception 'FINANCIAL_INCIDENT_ALREADY_REVIEWED';
  end if;

  update public.mercadopago_cancelled_order_reconciliation
  set reviewed_at = now(), reviewed_by = p_actor, review_note = v_note,
      reviewed_unverifiable_at = unverifiable_at
  where order_id = p_order_id
  returning * into v_row;

  insert into public.financial_incident_events (incident_kind, incident_ref, action, outcome, note, evidence, actor_id, actor_role)
  values ('cancelled_order_reconciliation', p_order_id::text, 'reviewed', null, v_note,
    jsonb_build_object('unverifiableAt', v_row.unverifiable_at, 'lastResult', v_row.last_result),
    p_actor, v_role);

  return to_jsonb(v_row);
end;
$$;

revoke all on function public.financial_incident_actor_role(uuid) from public, anon, authenticated;
revoke all on function public.financial_incident_note(text) from public, anon, authenticated;
revoke all on function public.review_customer_credit_topup_incident(bigint, uuid, text) from public, anon, authenticated;
revoke all on function public.resolve_customer_credit_topup_incident(bigint, uuid, text, text, jsonb) from public, anon, authenticated;
revoke all on function public.review_cancelled_order_reconciliation(bigint, uuid, text) from public, anon, authenticated;
grant execute on function public.financial_incident_actor_role(uuid) to service_role;
grant execute on function public.financial_incident_note(text) to service_role;
grant execute on function public.review_customer_credit_topup_incident(bigint, uuid, text) to service_role;
grant execute on function public.resolve_customer_credit_topup_incident(bigint, uuid, text, text, jsonb) to service_role;
grant execute on function public.review_cancelled_order_reconciliation(bigint, uuid, text) to service_role;

-- 4. Evidencia de saldo anulada -> la incidencia se reabre ----------------------

-- Anulación efectiva de un crédito: débito o vencimiento vinculado a él.
create or replace function public.customer_credit_movement_annulled(p_movement_id uuid)
returns boolean
language sql
volatile
security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select exists (
    select 1 from public.customer_credit_movements r
    where r.related_movement_id = p_movement_id
      and r.movement_type in ('debit', 'expiration'));
$$;

create or replace function public.guard_credit_topup_incident_evidence_movement()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_incident public.customer_credit_topup_payment_incidents%rowtype;
  v_role text;
  v_note text;
begin
  -- El propio movimiento de evidencia: inmutable mientras respalde una resolución.
  if tg_op in ('UPDATE', 'DELETE') and exists (
      select 1 from public.customer_credit_topup_payment_incidents
      where evidence_movement_id = old.id and resolved_at is not null) then
    -- Excepción: la baja de la cuenta dueña (cascada de auth.users), que ya
    -- verificó sus obligaciones y borra también sus incidencias.
    if (tg_op = 'DELETE' and exists (select 1 from auth.users where id = old.user_id))
       or (tg_op = 'UPDATE' and (new.user_id is distinct from old.user_id
       or new.movement_type is distinct from old.movement_type
       or new.amount is distinct from old.amount
       or new.source_type is distinct from old.source_type
       or new.expires_at is distinct from old.expires_at)) then
      raise exception 'FINANCIAL_EVIDENCE_MOVEMENT_IMMUTABLE';
    end if;
  end if;
  if tg_op = 'DELETE' then
    return old;
  end if;

  -- Anulación (nueva o re-vinculada) de un crédito.
  if new.related_movement_id is null or new.movement_type not in ('debit', 'expiration') then
    return new;
  end if;
  if tg_op = 'UPDATE'
     and new.related_movement_id is not distinct from old.related_movement_id
     and old.movement_type in ('debit', 'expiration') then
    return new;
  end if;

  -- Mismo orden que la resolución sobre el movimiento (FOR UPDATE): una
  -- resolución en curso con este crédito termina antes y su resultado se ve
  -- abajo; una resolución posterior espera y ve esta anulación.
  perform 1 from public.customer_credit_movements where id = new.related_movement_id for update;

  for v_incident in
    select * from public.customer_credit_topup_payment_incidents
    where evidence_movement_id = new.related_movement_id
      and resolved_at is not null
    order by id
    for update
  loop
    select rol into v_role from public.profiles where id = new.created_by;
    if coalesce(v_role, '') not in ('admin', 'super_admin') then
      -- Sin operador responsable no hay reapertura auditable: no se anula.
      raise exception 'FINANCIAL_EVIDENCE_ANNULMENT_FORBIDDEN';
    end if;
    v_note := 'Incidencia reabierta: se anuló el crédito de saldo usado como evidencia de su resolución.';

    update public.customer_credit_topup_payment_incidents
    set resolved_at = null,
        resolved_by = null,
        resolution = null,
        resolution_note = null,
        resolution_evidence = null,
        evidence_movement_id = null,
        reopened_at = now()
    where id = v_incident.id;

    insert into public.financial_incident_events (incident_kind, incident_ref, action, outcome, note, evidence, actor_id, actor_role)
    values ('credit_topup_payment', v_incident.id::text, 'reopened', v_incident.resolution, v_note,
      jsonb_build_object(
        'annulledMovementId', new.related_movement_id,
        'annulmentMovementId', new.id,
        'annulmentMovementType', new.movement_type,
        'previousResolution', v_incident.resolution,
        'previousResolvedAt', v_incident.resolved_at,
        'previousResolvedBy', v_incident.resolved_by,
        'previousEvidence', v_incident.resolution_evidence),
      new.created_by, v_role);
  end loop;
  return new;
end;
$$;

drop trigger if exists guard_credit_topup_incident_evidence_movement on public.customer_credit_movements;
create trigger guard_credit_topup_incident_evidence_movement
  before insert or update or delete on public.customer_credit_movements
  for each row execute function public.guard_credit_topup_incident_evidence_movement();

revoke all on function public.customer_credit_movement_annulled(uuid) from public, anon, authenticated, service_role;
revoke all on function public.guard_credit_topup_incident_evidence_movement() from public, anon, authenticated, service_role;

notify pgrst, 'reload schema';

commit;
