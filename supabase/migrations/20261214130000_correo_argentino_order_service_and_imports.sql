-- Correo Argentino (API MiCorreo): transportista + servicio por pedido e
-- importación idempotente de envíos.
--
-- 1. ordenes.shipping_service: servicio elegido por el cliente. Correo
--    Argentino ofrece Clásico y Expreso, así que el pedido lo registra
--    siempre. Andreani y Envío BEYONIX tienen un único servicio por modalidad:
--    transportista (shipping_provider) + modalidad (shipping_type) ya lo
--    identifican, y el campo queda NULL (los pedidos históricos no cambian).
-- 2. ordenes.shipping_branch: snapshot de la sucursal Correo Argentino
--    verificada server-side (código, nombre, dirección). Andreani conserva sus
--    columnas andreani_sucursal_*.
-- 3. correo_argentino_shipments: una importación por pedido. /shipping/import
--    no devuelve número de envío y responde "La orden ya fue importada con
--    anterioridad" ante un extOrderId repetido, sin devolver los datos
--    importados. Esa respuesta NO prueba que el envío importado coincida con
--    el pedido: sólo se acepta como "requiere verificación" (hubo un intento
--    propio previo con el mismo contenido y resultado incierto) o como
--    "conflicto" (no hubo intento propio previo). Ambos exigen confirmar en
--    MiCorreo; ninguno reintenta con otro identificador (evita duplicados).
--    Un resultado incierto (timeout, red, 5xx, 429, reclamo vencido) nunca se
--    reenvía solo: el próximo intento queda en "requiere verificación" hasta
--    que Admin reconcilie en MiCorreo (confirmar importado o liberar como no
--    importado). Identificador y ambiente quedan fijos por pedido.
-- 4. Seguimiento: la API no devuelve número de envío; Admin lo registra desde
--    MiCorreo sólo sobre una importación confirmada, normalizado y bajo
--    bloqueo, igual en la importación y en el pedido. Un trigger sobre
--    ordenes impide despachar sin importación confirmada y seguimiento. Todas
--    las operaciones dejan evento en order_audit_events.
--
-- Orden único de bloqueo en todo el circuito: primero la fila de
-- public.ordenes (FOR UPDATE) y después la de correo_argentino_shipments. Todas
-- las funciones lo toman explícitamente al empezar, antes de cualquier
-- escritura, porque también hay bloqueos implícitos sobre el pedido: el FK de
-- correo_argentino_shipments y el de order_audit_events (FOR KEY SHARE) y el
-- UPDATE del seguimiento. La guarda sobre ordenes sólo lee la importación (sin
-- bloquearla), así que un UPDATE directo del pedido tampoco invierte el orden.
--
-- No modifica filas existentes.

alter table public.ordenes
  add column if not exists shipping_service text,
  add column if not exists shipping_branch jsonb;

comment on column public.ordenes.shipping_service is
  'Servicio del transportista elegido en checkout (Correo Argentino: clasico o expreso). NULL en Andreani y Envío BEYONIX: transportista + modalidad identifican su único servicio.';
comment on column public.ordenes.shipping_branch is
  'Snapshot de la sucursal Correo Argentino verificada en el servidor (code, name, address). NULL fuera de Correo Argentino sucursal.';

alter table public.ordenes
  drop constraint if exists ordenes_shipping_service_check;
alter table public.ordenes
  add constraint ordenes_shipping_service_check
    check (shipping_service is null or shipping_service in ('clasico', 'expreso'));

alter table public.ordenes
  drop constraint if exists ordenes_shipping_carrier_service_check;
alter table public.ordenes
  add constraint ordenes_shipping_carrier_service_check
    check (
      case
        when lower(coalesce(shipping_provider, '')) = 'correo_argentino' then
          shipping_service is not null
          and shipping_type in ('domicilio', 'sucursal')
          and (shipping_type = 'sucursal') = (shipping_branch is not null)
          and (
            shipping_branch is null
            or (
              jsonb_typeof(shipping_branch) = 'object'
              and coalesce(shipping_branch ->> 'code', '') ~ '^[A-Z][A-Z0-9]{1,15}$'
            )
          )
        else shipping_service is null and shipping_branch is null
      end
    );

create table if not exists public.correo_argentino_shipments (
  order_id bigint primary key references public.ordenes(id) on delete restrict,
  environment text not null check (environment in ('TEST', 'PROD')),
  ext_order_id text not null check (ext_order_id ~ '^[A-Za-z0-9._-]{1,64}$'),
  payload_hash text not null check (payload_hash ~ '^[0-9a-f]{64}$'),
  status text not null check (
    status in ('claimed', 'imported', 'uncertain', 'rejected', 'verification_required', 'conflict')
  ),
  claim_token uuid,
  claimed_at timestamptz,
  attempts integer not null default 0 check (attempts >= 0),
  -- createdAt informado por /shipping/import (sólo importaciones confirmadas).
  imported_at timestamptz,
  last_error text check (last_error is null or char_length(last_error) <= 500),
  -- La API no devuelve número de envío: se carga desde la plataforma MiCorreo.
  -- Siempre normalizado (public.correo_argentino_normalize_tracking); formato
  -- en correo_argentino_shipments_tracking_number_check.
  tracking_number text,
  verified_by uuid,
  verified_at timestamptz,
  verification_note text check (verification_note is null or char_length(verification_note) between 10 and 500),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint correo_argentino_shipments_ext_order_unique unique (environment, ext_order_id),
  constraint correo_argentino_shipments_claim_check check (
    (status = 'claimed') = (claim_token is not null and claimed_at is not null)
  ),
  constraint correo_argentino_shipments_verified_check check (
    (verified_at is null) = (verified_by is null)
    and (verified_at is null) = (verification_note is null)
  )
);

-- Restricción con nombre propio para reemplazarla también donde la tabla ya
-- existía (laboratorio) con el formato anterior, que admitía minúsculas.
alter table public.correo_argentino_shipments
  drop constraint if exists correo_argentino_shipments_tracking_number_check;
alter table public.correo_argentino_shipments
  add constraint correo_argentino_shipments_tracking_number_check
    check (tracking_number is null or tracking_number ~ '^[A-Z0-9]{1,40}$');

comment on table public.correo_argentino_shipments is
  'Importación MiCorreo por pedido: reclamo atómico, hash del contenido enviado y estados de resultado incierto o en conflicto. Escritura exclusiva de funciones service_role.';

alter table public.correo_argentino_shipments enable row level security;
revoke all on table public.correo_argentino_shipments from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on table public.correo_argentino_shipments from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke all on table public.correo_argentino_shipments from authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant select on table public.correo_argentino_shipments to service_role;
  end if;
end;
$$;

-- Criterio único de normalización del seguimiento (importación y pedido):
-- sin espacios exteriores y en mayúsculas. NULL si queda vacío; el formato lo
-- valida cada llamador.
create or replace function public.correo_argentino_normalize_tracking(p_value text)
returns text
language sql
immutable
set search_path = public, pg_temp
as $$
  select nullif(upper(btrim(coalesce(p_value, ''))), '')
$$;

-- Reclamo atómico de la importación de un pedido.
--   claimed          → el llamador puede invocar /shipping/import con este token.
--   already_imported → importación confirmada: no se vuelve a enviar.
--   in_progress      → otro reclamo vigente.
--   blocked          → conflicto, verificación pendiente, ambiente o
--                      identificador distintos, o un resultado incierto
--                      previo (sin reconciliar): nunca se envía.
--   not_eligible     → Correo Argentino desactivado, pedido no apto o con
--                      un bloqueo de despacho sin resolver.
create or replace function public.claim_correo_argentino_import(
  p_order_id bigint,
  p_claim_token uuid,
  p_environment text,
  p_ext_order_id text,
  p_payload_hash text,
  p_lease_seconds integer default 300
)
returns table (outcome text, shipment_status text, shipment_attempts integer)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_order public.ordenes%rowtype;
  v_row public.correo_argentino_shipments%rowtype;
begin
  if p_order_id is null or p_claim_token is null
     or p_environment not in ('TEST', 'PROD')
     or coalesce(p_ext_order_id, '') !~ '^[A-Za-z0-9._-]{1,64}$'
     or coalesce(p_payload_hash, '') !~ '^[0-9a-f]{64}$'
     or p_lease_seconds is null or p_lease_seconds not between 30 and 3600 then
    raise exception 'INVALID_CORREO_ARGENTINO_IMPORT_CLAIM' using errcode = '22023';
  end if;

  perform 1 from public.site_settings
  where key = 'shipping_carriers'
    and value -> 'correoArgentino' -> 'enabled' = 'true'::jsonb;
  if not found then
    return query select 'not_eligible'::text, null::text, 0;
    return;
  end if;

  select * into v_order from public.ordenes where id = p_order_id for update;
  if not found
     or lower(coalesce(v_order.shipping_provider, '')) <> 'correo_argentino'
     or v_order.shipping_service is null
     or lower(coalesce(v_order.estado, '')) not in ('pendiente', 'pagado')
     or lower(coalesce(v_order.financial_status, '')) in (
       'cancellation_requested', 'cancelled', 'refund_pending', 'refunded'
     )
     or not (
       v_order.paid_at is not null
       or coalesce(v_order.payment_confirmed_amount, 0) > 0
       or lower(coalesce(v_order.payment_status, '')) in ('confirmado', 'approved', 'confirmed')
       or lower(coalesce(v_order.financial_status, '')) = 'payment_confirmed'
     )
     or v_order.invoice_status is distinct from 'authorized'
     or nullif(btrim(coalesce(v_order.invoice_cae, '')), '') is null
     or v_order.invoice_number is null
     or v_order.invoice_point is null
     or exists (
       select 1 from public.dispatch_blocks b
       where b.order_id = p_order_id and b.resolved_at is null
     ) then
    return query select 'not_eligible'::text, null::text, 0;
    return;
  end if;

  select * into v_row from public.correo_argentino_shipments
  where order_id = p_order_id for update;

  if not found then
    insert into public.correo_argentino_shipments (
      order_id, environment, ext_order_id, payload_hash, status,
      claim_token, claimed_at, attempts
    ) values (
      p_order_id, p_environment, p_ext_order_id, p_payload_hash, 'claimed',
      p_claim_token, now(), 1
    );
    return query select 'claimed'::text, 'claimed'::text, 1;
    return;
  end if;

  if v_row.status = 'imported' then
    return query select 'already_imported'::text, v_row.status, v_row.attempts;
    return;
  end if;

  if v_row.status in ('conflict', 'verification_required') then
    return query select 'blocked'::text, v_row.status, v_row.attempts;
    return;
  end if;

  if v_row.status = 'claimed' and v_row.claimed_at > now() - make_interval(secs => p_lease_seconds) then
    return query select 'in_progress'::text, v_row.status, v_row.attempts;
    return;
  end if;

  if v_row.status = 'rejected' then
    -- Rechazo determinístico: MiCorreo no importó nada; se puede reenviar
    -- con datos corregidos, mismo identificador y ambiente.
    if v_row.environment <> p_environment or v_row.ext_order_id <> p_ext_order_id then
      return query select 'blocked'::text, v_row.status, v_row.attempts;
      return;
    end if;
  else
    -- 'uncertain' o reclamo vencido: el envío anterior pudo haberse
    -- importado. No se reenvía (ni igual ni modificado, ni con otro
    -- identificador): queda para reconciliación manual en MiCorreo.
    update public.correo_argentino_shipments
    set status = 'verification_required',
        claim_token = null,
        claimed_at = null,
        last_error = case
          when v_row.payload_hash <> p_payload_hash or v_row.ext_order_id <> p_ext_order_id or v_row.environment <> p_environment
            then 'El contenido cambió después de un resultado incierto: verificar en MiCorreo.'
          else 'Resultado incierto sin reconciliar: verificar en MiCorreo si el envío fue importado.'
        end,
        updated_at = now()
    where order_id = p_order_id;
    insert into public.order_audit_events (order_id, actor_type, action, previous_status, new_status, metadata)
    values (p_order_id, 'system', 'correo_argentino_import_blocked', v_row.status, 'verification_required',
      jsonb_build_object('environment', v_row.environment, 'extOrderId', v_row.ext_order_id, 'attempts', v_row.attempts,
        'contentChanged', v_row.payload_hash <> p_payload_hash or v_row.ext_order_id <> p_ext_order_id or v_row.environment <> p_environment));
    return query select 'blocked'::text, 'verification_required'::text, v_row.attempts;
    return;
  end if;

  update public.correo_argentino_shipments
  set status = 'claimed',
      payload_hash = p_payload_hash,
      claim_token = p_claim_token,
      claimed_at = now(),
      attempts = attempts + 1,
      updated_at = now()
  where order_id = p_order_id;

  return query select 'claimed'::text, 'claimed'::text, v_row.attempts + 1;
end;
$$;

-- Resultado de la llamada reclamada.
--   imported         → 2xx con createdAt.
--   already_imported → 402 "ya fue importada": verificación (hubo un intento
--                      propio previo con el mismo contenido) o conflicto.
--   uncertain        → timeout, error de red o 5xx: pudo haberse importado.
--   rejected         → 4xx determinístico: no se importó.
--
-- Una versión previa de esta migración (sólo en bases aisladas de laboratorio)
-- creó la firma de cinco parámetros, sin p_actor. CREATE OR REPLACE con seis
-- parámetros crea otra función: la anterior sobreviviría con su EXECUTE y las
-- llamadas por nombre serían ambiguas. Se elimina esa firma exacta (RESTRICT:
-- falla si algo dependiera de ella). En una base limpia no existe y no hace nada.
drop function if exists public.record_correo_argentino_import_result(bigint, uuid, text, timestamptz, text) restrict;

create or replace function public.record_correo_argentino_import_result(
  p_order_id bigint,
  p_claim_token uuid,
  p_result text,
  p_imported_at timestamptz default null,
  p_error text default null,
  p_actor uuid default null
)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_row public.correo_argentino_shipments%rowtype;
  v_status text;
  v_error text := left(nullif(btrim(coalesce(p_error, '')), ''), 500);
begin
  if p_result not in ('imported', 'already_imported', 'uncertain', 'rejected') then
    raise exception 'INVALID_CORREO_ARGENTINO_IMPORT_RESULT' using errcode = '22023';
  end if;

  perform 1 from public.ordenes where id = p_order_id for update;
  select * into v_row from public.correo_argentino_shipments
  where order_id = p_order_id for update;
  if not found or v_row.status <> 'claimed' or v_row.claim_token is distinct from p_claim_token then
    raise exception 'CORREO_ARGENTINO_IMPORT_CLAIM_LOST' using errcode = '40001';
  end if;

  if p_result = 'imported' then
    if p_imported_at is null then
      raise exception 'INVALID_CORREO_ARGENTINO_IMPORT_RESULT' using errcode = '22023';
    end if;
    v_status := 'imported';
  elsif p_result = 'already_imported' then
    -- Un intento propio previo (incierto y liberado por Admin) no prueba que
    -- lo importado coincida: verificación. Sin intento previo: conflicto.
    v_status := case when v_row.attempts > 1 then 'verification_required' else 'conflict' end;
    v_error := coalesce(v_error, case
      when v_row.attempts > 1 then 'MiCorreo informó que la orden ya fue importada tras un intento propio incierto: confirmar en MiCorreo que coincide.'
      else 'MiCorreo informó que la orden ya fue importada sin un intento previo de BEYONIX: revisar en MiCorreo.'
    end);
  elsif p_result = 'uncertain' then
    v_status := 'uncertain';
  else
    v_status := 'rejected';
  end if;

  update public.correo_argentino_shipments
  set status = v_status,
      claim_token = null,
      claimed_at = null,
      imported_at = case when v_status = 'imported' then p_imported_at else imported_at end,
      last_error = case when v_status = 'imported' then null else v_error end,
      updated_at = now()
  where order_id = p_order_id;

  insert into public.order_audit_events (order_id, actor_type, actor_id, action, previous_status, new_status, metadata)
  values (
    p_order_id,
    case when p_actor is null then 'system' else 'admin' end,
    p_actor,
    'correo_argentino_import_attempt',
    'claimed',
    v_status,
    jsonb_build_object('environment', v_row.environment, 'extOrderId', v_row.ext_order_id, 'attempt', v_row.attempts, 'result', p_result)
  );

  return v_status;
end;
$$;

-- Confirmación manual (Admin) de una importación incierta, en verificación o en
-- conflicto, después de revisar el envío en la plataforma MiCorreo.
create or replace function public.confirm_correo_argentino_import(
  p_order_id bigint,
  p_actor uuid,
  p_note text,
  p_tracking_number text default null
)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_row public.correo_argentino_shipments%rowtype;
  v_note text := btrim(coalesce(p_note, ''));
  v_tracking text := public.correo_argentino_normalize_tracking(p_tracking_number);
  v_order_tracking text;
  v_effective text;
begin
  if p_actor is null or char_length(v_note) not between 10 and 500
     or (v_tracking is not null and v_tracking !~ '^[A-Z0-9]{1,40}$') then
    raise exception 'INVALID_CORREO_ARGENTINO_IMPORT_CONFIRMATION' using errcode = '22023';
  end if;

  -- Orden único: pedido y después importación. Todo se valida antes de
  -- escribir: un rechazo no deja cambios.
  select public.correo_argentino_normalize_tracking(tracking_number) into v_order_tracking
  from public.ordenes where id = p_order_id for update;
  select * into v_row from public.correo_argentino_shipments
  where order_id = p_order_id for update;
  if not found or v_row.status not in ('uncertain', 'verification_required', 'conflict') then
    raise exception 'CORREO_ARGENTINO_IMPORT_NOT_PENDING_VERIFICATION' using errcode = '55000';
  end if;

  v_effective := coalesce(v_tracking, v_row.tracking_number);
  if (v_tracking is not null and v_row.tracking_number is not null and v_row.tracking_number <> v_tracking)
     or (v_order_tracking is not null and v_order_tracking is distinct from v_effective) then
    raise exception 'CORREO_ARGENTINO_TRACKING_ALREADY_SET' using errcode = '55000';
  end if;

  update public.correo_argentino_shipments
  set status = 'imported',
      verified_by = p_actor,
      verified_at = now(),
      verification_note = v_note,
      tracking_number = v_effective,
      last_error = null,
      updated_at = now()
  where order_id = p_order_id;

  if v_effective is not null then
    update public.ordenes
    set tracking_number = v_effective
    where id = p_order_id and tracking_number is distinct from v_effective;
  end if;

  insert into public.order_audit_events (order_id, actor_type, actor_id, action, previous_status, new_status, metadata)
  values (p_order_id, 'admin', p_actor, 'correo_argentino_import_confirmed', v_row.status, 'imported',
    jsonb_build_object('environment', v_row.environment, 'extOrderId', v_row.ext_order_id, 'note', v_note, 'trackingNumber', v_tracking));

  return 'imported';
end;
$$;

-- Reconciliación: Admin verificó en MiCorreo que el envío NO fue importado
-- (sólo después de un resultado incierto o en verificación). Habilita un nuevo intento con el
-- mismo identificador y ambiente. Un conflicto (la orden existe sin intento
-- propio) no se libera: repetir sólo volvería a chocar con ella.
create or replace function public.release_correo_argentino_import(
  p_order_id bigint,
  p_actor uuid,
  p_note text
)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_row public.correo_argentino_shipments%rowtype;
  v_note text := btrim(coalesce(p_note, ''));
  v_estado text;
begin
  if p_actor is null or char_length(v_note) not between 10 and 500 then
    raise exception 'INVALID_CORREO_ARGENTINO_IMPORT_RELEASE' using errcode = '22023';
  end if;

  select lower(coalesce(estado, '')) into v_estado from public.ordenes where id = p_order_id for update;
  select * into v_row from public.correo_argentino_shipments
  where order_id = p_order_id for update;
  if not found or v_row.status not in ('uncertain', 'verification_required') then
    raise exception 'CORREO_ARGENTINO_IMPORT_NOT_PENDING_VERIFICATION' using errcode = '55000';
  end if;
  -- Un pedido ya marcado como despachado o entregado no se libera: habilitaría
  -- una reimportación indebida. Sólo se reconcilia confirmando.
  if v_estado not in ('pendiente', 'pagado') then
    raise exception 'CORREO_ARGENTINO_IMPORT_ORDER_DISPATCHED' using errcode = '55000';
  end if;

  update public.correo_argentino_shipments
  set status = 'rejected',
      verified_by = p_actor,
      verified_at = now(),
      verification_note = v_note,
      last_error = 'Verificado en MiCorreo: no importado. Se puede volver a importar.',
      updated_at = now()
  where order_id = p_order_id;

  insert into public.order_audit_events (order_id, actor_type, actor_id, action, previous_status, new_status, metadata)
  values (p_order_id, 'admin', p_actor, 'correo_argentino_import_released', v_row.status, 'rejected',
    jsonb_build_object('environment', v_row.environment, 'extOrderId', v_row.ext_order_id, 'note', v_note));

  return 'rejected';
end;
$$;

-- Seguimiento: número de envío copiado de MiCorreo sobre una importación
-- confirmada. Se registra una sola vez (no se pisa un número distinto).
create or replace function public.register_correo_argentino_tracking(
  p_order_id bigint,
  p_actor uuid,
  p_tracking_number text
)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_row public.correo_argentino_shipments%rowtype;
  v_order_tracking_raw text;
  v_tracking text := public.correo_argentino_normalize_tracking(p_tracking_number);
begin
  if p_actor is null or coalesce(v_tracking, '') !~ '^[A-Z0-9]{1,40}$' then
    raise exception 'INVALID_CORREO_ARGENTINO_TRACKING' using errcode = '22023';
  end if;

  select tracking_number into v_order_tracking_raw
  from public.ordenes where id = p_order_id for update;
  select * into v_row from public.correo_argentino_shipments
  where order_id = p_order_id for update;
  if not found or v_row.status <> 'imported' then
    raise exception 'CORREO_ARGENTINO_IMPORT_NOT_CONFIRMED' using errcode = '55000';
  end if;

  if (v_row.tracking_number is not null and v_row.tracking_number <> v_tracking)
     or public.correo_argentino_normalize_tracking(v_order_tracking_raw) <> v_tracking then
    raise exception 'CORREO_ARGENTINO_TRACKING_ALREADY_SET' using errcode = '55000';
  end if;
  if v_row.tracking_number = v_tracking and v_order_tracking_raw = v_tracking then
    return v_tracking;
  end if;

  update public.correo_argentino_shipments
  set tracking_number = v_tracking, updated_at = now()
  where order_id = p_order_id and tracking_number is distinct from v_tracking;
  update public.ordenes set tracking_number = v_tracking
  where id = p_order_id and tracking_number is distinct from v_tracking;

  insert into public.order_audit_events (order_id, actor_type, actor_id, action, previous_status, new_status, metadata)
  values (p_order_id, 'admin', p_actor, 'correo_argentino_tracking_registered', null, null,
    jsonb_build_object('environment', v_row.environment, 'trackingNumber', v_tracking));

  return v_tracking;
end;
$$;

-- Pedidos entregados con despacho inconsistente (sin importación confirmada o
-- con seguimiento distinto entre importación y pedido): no están en la cola
-- operativa pero el tablero los muestra como excepción. Sólo lectura.
-- Paginado en el servidor: orden estable (created_at, id), página acotada a
-- 1..100 filas y el total de excepciones en cada fila. Una página fuera de
-- rango devuelve una sola fila con order_id NULL y el total (para corregir la
-- página sin otra consulta).
drop function if exists public.list_correo_argentino_delivered_exceptions(integer) restrict;
create or replace function public.list_correo_argentino_delivered_exceptions(
  p_page_size integer default 50,
  p_offset integer default 0
)
returns table (order_id bigint, total_count bigint)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with exceptions as (
    select o.id, o.created_at
    from public.ordenes o
    left join public.correo_argentino_shipments s on s.order_id = o.id
    where lower(coalesce(o.shipping_provider, '')) = 'correo_argentino'
      and o.estado = 'entregado'
      and o.test_order_at is null
      and (s.order_id is null or s.status <> 'imported' or s.tracking_number is null
           or o.tracking_number is distinct from s.tracking_number)
  ),
  total as (select count(*)::bigint as n from exceptions)
  select page.id, total.n
  from total
  left join lateral (
    select e.id, e.created_at from exceptions e
    order by e.created_at, e.id
    limit least(greatest(coalesce(p_page_size, 50), 1), 100)
    offset greatest(coalesce(p_offset, 0), 0)
  ) page on true
  order by page.created_at, page.id
$$;

-- Integridad del despacho Correo Argentino en public.ordenes, para cualquier
-- camino de escritura y cualquier rol (incluido Super Admin desde la ruta
-- general de estado):
--   * un estado de despacho exige la importación confirmada en MiCorreo y el
--     seguimiento registrado, igual en la importación y en el pedido;
--   * tracking_number sólo puede tomar el valor registrado en la importación
--     (lo escriben confirm/register, que actualizan primero la importación);
--   * un pedido con importación no cambia de transportista.
-- No bloquea correo_argentino_shipments (lectura simple): las funciones que lo
-- bloquean lo hacen antes que el pedido, así no hay orden de bloqueo inverso.
-- Un registro concurrente sin confirmar todavía no cuenta: se rechaza.
-- Andreani, Envío BEYONIX y los pedidos sin transportista no se evalúan.
create or replace function public.guard_correo_argentino_order_dispatch()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_was_correo boolean := tg_op = 'UPDATE' and lower(coalesce(old.shipping_provider, '')) = 'correo_argentino';
  v_is_correo boolean := lower(coalesce(new.shipping_provider, '')) = 'correo_argentino';
  v_status text;
  v_tracking text;
begin
  if not v_was_correo and not v_is_correo then
    return new;
  end if;

  select s.status, s.tracking_number into v_status, v_tracking
  from public.correo_argentino_shipments s where s.order_id = new.id;

  if v_was_correo and not v_is_correo and v_status is not null then
    raise exception 'CORREO_ARGENTINO_PROVIDER_LOCKED' using errcode = '55000';
  end if;
  if not v_is_correo then
    return new;
  end if;

  if new.tracking_number is not null
     and (tg_op = 'INSERT' or new.tracking_number is distinct from old.tracking_number)
     and (v_status is distinct from 'imported' or v_tracking is null or new.tracking_number <> v_tracking) then
    raise exception 'CORREO_ARGENTINO_TRACKING_NOT_REGISTERED' using errcode = '55000';
  end if;
  if tg_op = 'UPDATE' and old.tracking_number is not null and new.tracking_number is null
     and v_tracking is not null then
    raise exception 'CORREO_ARGENTINO_TRACKING_NOT_REGISTERED' using errcode = '55000';
  end if;

  if lower(coalesce(new.estado, '')) in (
       'enviado', 'en_camino', 'visita_fallida', 'en_sucursal', 'retiro_pendiente',
       'retiro_vencido', 'en_devolucion', 'devuelto_beyonix', 'entregado'
     )
     and (tg_op = 'INSERT' or new.estado is distinct from old.estado
          or new.shipping_provider is distinct from old.shipping_provider)
     and (v_status is distinct from 'imported' or v_tracking is null
          or new.tracking_number is distinct from v_tracking) then
    raise exception 'CORREO_ARGENTINO_DISPATCH_NOT_READY' using errcode = '55000';
  end if;

  return new;
end;
$$;

drop trigger if exists ordenes_correo_argentino_dispatch_guard on public.ordenes;
create trigger ordenes_correo_argentino_dispatch_guard
  before insert or update of estado, tracking_number, shipping_provider on public.ordenes
  for each row execute function public.guard_correo_argentino_order_dispatch();

revoke all on function public.correo_argentino_normalize_tracking(text) from public;
revoke all on function public.list_correo_argentino_delivered_exceptions(integer, integer) from public;
revoke all on function public.guard_correo_argentino_order_dispatch() from public;
revoke all on function public.claim_correo_argentino_import(bigint, uuid, text, text, text, integer) from public;
revoke all on function public.record_correo_argentino_import_result(bigint, uuid, text, timestamptz, text, uuid) from public;
revoke all on function public.confirm_correo_argentino_import(bigint, uuid, text, text) from public;
revoke all on function public.release_correo_argentino_import(bigint, uuid, text) from public;
revoke all on function public.register_correo_argentino_tracking(bigint, uuid, text) from public;
do $$
declare
  v_role text;
begin
  foreach v_role in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = v_role) then
      execute format('revoke all on function public.correo_argentino_normalize_tracking(text) from %I', v_role);
      execute format('revoke all on function public.list_correo_argentino_delivered_exceptions(integer, integer) from %I', v_role);
      execute format('revoke all on function public.guard_correo_argentino_order_dispatch() from %I', v_role);
      execute format('revoke all on function public.claim_correo_argentino_import(bigint, uuid, text, text, text, integer) from %I', v_role);
      execute format('revoke all on function public.record_correo_argentino_import_result(bigint, uuid, text, timestamptz, text, uuid) from %I', v_role);
      execute format('revoke all on function public.confirm_correo_argentino_import(bigint, uuid, text, text) from %I', v_role);
      execute format('revoke all on function public.release_correo_argentino_import(bigint, uuid, text) from %I', v_role);
      execute format('revoke all on function public.register_correo_argentino_tracking(bigint, uuid, text) from %I', v_role);
    end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function public.claim_correo_argentino_import(bigint, uuid, text, text, text, integer) to service_role;
    grant execute on function public.record_correo_argentino_import_result(bigint, uuid, text, timestamptz, text, uuid) to service_role;
    grant execute on function public.confirm_correo_argentino_import(bigint, uuid, text, text) to service_role;
    grant execute on function public.release_correo_argentino_import(bigint, uuid, text) to service_role;
    grant execute on function public.register_correo_argentino_tracking(bigint, uuid, text) to service_role;
    grant execute on function public.list_correo_argentino_delivered_exceptions(integer, integer) to service_role;
  end if;
end;
$$;

-- Comprobación final: una sola firma por función de este circuito. Si quedara
-- una sobrecarga de una versión previa, la migración falla (y revierte) en
-- vez de dejarla con permisos de ejecución.
do $$
declare
  v_name text;
  v_count integer;
begin
  foreach v_name in array array[
    'correo_argentino_normalize_tracking', 'guard_correo_argentino_order_dispatch',
    'claim_correo_argentino_import', 'record_correo_argentino_import_result',
    'confirm_correo_argentino_import', 'release_correo_argentino_import',
    'register_correo_argentino_tracking', 'list_correo_argentino_delivered_exceptions'
  ] loop
    select count(*) into v_count
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = v_name;
    if v_count <> 1 then
      raise exception 'CORREO_ARGENTINO_FUNCTION_OVERLOAD: % tiene % firmas', v_name, v_count;
    end if;
  end loop;
end;
$$;

notify pgrst, 'reload schema';
