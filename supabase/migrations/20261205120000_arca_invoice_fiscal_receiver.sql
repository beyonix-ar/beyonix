-- Receptor fiscal de la Factura C (auditoría ARCA, hallazgos P1 y P2).
--
-- HUECO P1: FECAESolicitar viajaba SIEMPRE con DocTipo=99 / DocNro=0
-- (consumidor final sin identificar), mientras el PDF y el QR imprimían el
-- DNI del destinatario del ENVÍO (ordenes.cliente_dni). El comprobante impreso
-- no coincidía con el autorizado, no había forma de facturar a un CUIT y una
-- venta igual o superior al tope de identificación (RG 5866/2026) se emitía
-- sin identificar.
--
-- CORRECCIÓN
-- 1. Captura INMUTABLE del receptor usado para pedir el CAE
--    (ordenes.invoice_receiver_*): se graba junto con el número pedido
--    (record_arca_invoice_request, antes de contactar a ARCA). Con un número
--    pedido o un CAE no cambia más; si ARCA confirma que el número no se
--    autorizó y se libera, la captura se libera con él.
--    Facturas anteriores a esta migración: sin captura. El código las trata
--    como 99/0/Consumidor Final, que es exactamente lo que se envió a ARCA.
-- 2. Receptor informado por Admin (order_fiscal_receivers): CUIT/CUIL/CDI/DNI,
--    nombre o razón social y condición frente al IVA. Tiene prioridad y sólo
--    puede cambiar mientras no haya un número pedido ni un CAE.
-- 3. Datos de facturación del CHECKOUT (ordenes.billing_*): capturados al
--    crear el pedido, antes de cualquier pago, e inmutables. Consumidor final
--    con nombre y DNI informados, o CUIT con razón social y condición frente al
--    IVA. Nunca se sustituyen por otro receptor.
-- 4. Sólo pedidos anteriores a la captura en checkout: DNI y nombre del PERFIL
--    del comprador; si no, consumidor final sin identificar (99/0) por debajo
--    del tope. Desde el tope sin identificación (RG 5866/2026: DNI, CUIL, CDI o
--    CUIT) la emisión se BLOQUEA (invoice_block_reason) y queda visible en Admin.
-- 5. record_arca_invoice_request valida el receptor en la base y exige que
--    coincida con la fuente declarada (Admin, checkout, perfil o anónimo), y
--    sólo acepta Factura C (11): el emisor es monotributista.
-- 6. block_arca_invoice_attempt: bloqueo recuperable (datos fiscales
--    faltantes/ inválidos o conciliación con discrepancias). No reintenta solo
--    y nunca libera un número pedido.

begin;

set local lock_timeout = '5s';

-- Validación del receptor --------------------------------------------------------

-- Tope desde el cual el consumidor final debe identificarse (DNI, CUIL o CDI;
-- también CUIT) -- RG ARCA 5866/2026, vigente desde el 01/07/2026. Mismo valor que
-- CONSUMER_FINAL_IDENTIFICATION_THRESHOLD en lib/arca/fiscal-receiver.ts.
create or replace function public.arca_consumer_final_identification_threshold()
returns numeric
language sql
immutable
set search_path = pg_catalog
as $$ select 10000000::numeric $$;

-- Dígito verificador de CUIT/CUIL/CDI (módulo 11).
create or replace function public.arca_cuit_is_valid(p_number bigint)
returns boolean
language plpgsql
immutable
set search_path = pg_catalog
as $$
declare
  v_digits text := coalesce(p_number::text, '');
  v_weights integer[] := array[5, 4, 3, 2, 7, 6, 5, 4, 3, 2];
  v_sum integer := 0;
  v_check integer;
  v_index integer;
begin
  if v_digits !~ '^\d{11}$' then return false; end if;
  for v_index in 1..10 loop
    v_sum := v_sum + substr(v_digits, v_index, 1)::integer * v_weights[v_index];
  end loop;
  v_check := 11 - (v_sum % 11);
  if v_check = 11 then v_check := 0; end if;
  if v_check = 10 then return false; end if;
  return v_check = substr(v_digits, 11, 1)::integer;
end;
$$;

-- NULL = válido; si no, el código del primer problema. Mismas reglas que
-- validateFiscalReceiver (lib/arca/fiscal-receiver.ts).
--   Tipos de documento: 80 CUIT, 86 CUIL, 87 CDI, 96 DNI, 99 sin identificar.
--   Condiciones IVA del receptor admitidas para comprobantes clase C.
create or replace function public.arca_fiscal_receiver_error(
  p_doc_type integer,
  p_doc_number bigint,
  p_name text,
  p_vat_condition integer,
  p_total numeric
)
returns text
language plpgsql
immutable
set search_path = pg_catalog, public
as $$
begin
  if p_doc_type is null or p_doc_type not in (80, 86, 87, 96, 99) then
    return 'RECEIVER_DOC_TYPE_INVALID';
  end if;
  if p_vat_condition is null or p_vat_condition not in (1, 4, 5, 6, 7, 10, 13, 15, 16) then
    return 'RECEIVER_VAT_CONDITION_INVALID';
  end if;
  if p_doc_type = 99 then
    if p_doc_number is distinct from 0 then return 'RECEIVER_DOC_NUMBER_INVALID'; end if;
    if p_vat_condition <> 5 then return 'RECEIVER_CONDITION_REQUIRES_CUIT'; end if;
  elsif p_doc_type = 96 then
    if p_doc_number is null or p_doc_number < 1000000 or p_doc_number > 99999999 then
      return 'RECEIVER_DOC_NUMBER_INVALID';
    end if;
  elsif not public.arca_cuit_is_valid(p_doc_number) then
    return 'RECEIVER_DOC_NUMBER_INVALID';
  end if;
  -- Responsable inscripto, exento, monotributo, etc. se identifican con CUIT.
  if p_vat_condition <> 5 and p_doc_type <> 80 then
    return 'RECEIVER_CONDITION_REQUIRES_CUIT';
  end if;
  if p_doc_type <> 99 and length(btrim(coalesce(p_name, ''))) < 2 then
    return 'RECEIVER_NAME_REQUIRED';
  end if;
  if p_doc_type <> 99 and length(btrim(p_name)) > 200 then
    return 'RECEIVER_NAME_INVALID';
  end if;
  -- RG ARCA 5866/2026: desde el tope basta DNI, CUIL o CDI (o CUIT); sólo
  -- el consumidor final sin identificar queda excluido.
  if coalesce(p_total, 0) >= public.arca_consumer_final_identification_threshold()
     and p_doc_type = 99 then
    return 'RECEIVER_IDENTIFICATION_REQUIRED';
  end if;
  return null;
end;
$$;

revoke all on function public.arca_consumer_final_identification_threshold() from public, anon, authenticated;
revoke all on function public.arca_cuit_is_valid(bigint) from public, anon, authenticated;
revoke all on function public.arca_fiscal_receiver_error(integer, bigint, text, integer, numeric) from public, anon, authenticated;
grant execute on function public.arca_consumer_final_identification_threshold() to service_role;
grant execute on function public.arca_cuit_is_valid(bigint) to service_role;
grant execute on function public.arca_fiscal_receiver_error(integer, bigint, text, integer, numeric) to service_role;

-- Captura del receptor autorizado ------------------------------------------------

alter table public.ordenes
  add column if not exists invoice_receiver_doc_type smallint,
  add column if not exists invoice_receiver_doc_number bigint,
  add column if not exists invoice_receiver_name text,
  add column if not exists invoice_receiver_vat_condition smallint,
  add column if not exists invoice_receiver_source text,
  add column if not exists invoice_block_reason text;

alter table public.ordenes drop constraint if exists ordenes_invoice_receiver_complete;
alter table public.ordenes add constraint ordenes_invoice_receiver_complete check (
  (invoice_receiver_doc_type is null and invoice_receiver_doc_number is null
    and invoice_receiver_vat_condition is null and invoice_receiver_source is null
    and invoice_receiver_name is null)
  or (invoice_receiver_doc_type is not null and invoice_receiver_doc_number is not null
    and invoice_receiver_vat_condition is not null
    and invoice_receiver_source in ('admin', 'checkout', 'buyer_profile', 'anonymous'))
);

alter table public.ordenes drop constraint if exists ordenes_invoice_block_reason_check;
alter table public.ordenes add constraint ordenes_invoice_block_reason_check check (
  invoice_block_reason is null
  or invoice_block_reason in ('fiscal_data_required', 'fiscal_data_invalid', 'reconciliation_conflict')
);

comment on column public.ordenes.invoice_receiver_doc_type is
  'Receptor con el que se pidió/autorizó el CAE (inmutable con número pedido o CAE). NULL en facturas anteriores a 20261205120000: se emitieron como 99/0/Consumidor Final.';
comment on column public.ordenes.invoice_block_reason is
  'Emisión bloqueada hasta intervención de Admin: fiscal_data_required / fiscal_data_invalid / reconciliation_conflict.';

create or replace function public.guard_invoice_receiver_snapshot()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_changed boolean;
begin
  v_changed := new.invoice_receiver_doc_type is distinct from old.invoice_receiver_doc_type
    or new.invoice_receiver_doc_number is distinct from old.invoice_receiver_doc_number
    or new.invoice_receiver_name is distinct from old.invoice_receiver_name
    or new.invoice_receiver_vat_condition is distinct from old.invoice_receiver_vat_condition
    or new.invoice_receiver_source is distinct from old.invoice_receiver_source;

  if v_changed and old.invoice_cae is not null then
    raise exception 'INVOICE_RECEIVER_IMMUTABLE';
  end if;

  -- Número liberado (ARCA confirmó que no lo autorizó) sin CAE: la captura
  -- se libera con él; el próximo pedido vuelve a resolver el receptor.
  if old.invoice_requested_number is not null and new.invoice_requested_number is null
     and new.invoice_cae is null then
    new.invoice_receiver_doc_type := null;
    new.invoice_receiver_doc_number := null;
    new.invoice_receiver_name := null;
    new.invoice_receiver_vat_condition := null;
    new.invoice_receiver_source := null;
  elsif v_changed and old.invoice_requested_number is not null
        and new.invoice_requested_number is not null then
    raise exception 'INVOICE_RECEIVER_IMMUTABLE';
  end if;

  -- Un intento nuevo (o la autorización) cierra el bloqueo anterior: si el
  -- problema persiste, el intento lo vuelve a registrar.
  if new.invoice_status in ('processing', 'authorized')
     and new.invoice_status is distinct from old.invoice_status then
    new.invoice_block_reason := null;
  end if;
  return new;
end;
$$;

revoke all on function public.guard_invoice_receiver_snapshot() from public, anon, authenticated;

drop trigger if exists ab_guard_invoice_receiver_snapshot on public.ordenes;
create trigger ab_guard_invoice_receiver_snapshot
  before update on public.ordenes
  for each row execute function public.guard_invoice_receiver_snapshot();

-- Datos de facturación del checkout ----------------------------------------------

alter table public.ordenes
  add column if not exists billing_kind text,
  add column if not exists billing_doc_type smallint,
  add column if not exists billing_doc_number bigint,
  add column if not exists billing_name text,
  add column if not exists billing_vat_condition smallint;

alter table public.ordenes drop constraint if exists ordenes_billing_complete;
alter table public.ordenes add constraint ordenes_billing_complete check (
  (billing_kind is null and billing_doc_type is null and billing_doc_number is null
    and billing_name is null and billing_vat_condition is null)
  or (billing_kind = 'consumer_final' and billing_doc_type = 96 and billing_vat_condition = 5
    and billing_doc_number is not null and billing_name is not null)
  or (billing_kind = 'cuit' and billing_doc_type = 80
    and billing_doc_number is not null and billing_name is not null and billing_vat_condition is not null)
);

comment on column public.ordenes.billing_kind is
  'Intención fiscal elegida en el checkout (consumer_final / cuit), capturada al crear el pedido e inmutable. NULL en pedidos anteriores a 20261205120000.';

-- Se valida con las mismas reglas que el receptor (sin tope: DNI y CUIT ya
-- identifican) y no cambia después de la creación del pedido.
create or replace function public.guard_order_billing()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_error text;
begin
  if tg_op = 'UPDATE' then
    if new.billing_kind is distinct from old.billing_kind
       or new.billing_doc_type is distinct from old.billing_doc_type
       or new.billing_doc_number is distinct from old.billing_doc_number
       or new.billing_name is distinct from old.billing_name
       or new.billing_vat_condition is distinct from old.billing_vat_condition then
      raise exception 'ORDER_BILLING_IMMUTABLE';
    end if;
    return new;
  end if;
  if new.billing_kind is not null then
    new.billing_name := btrim(new.billing_name);
    v_error := public.arca_fiscal_receiver_error(new.billing_doc_type, new.billing_doc_number,
      new.billing_name, new.billing_vat_condition, 0);
    if v_error is not null then raise exception '%', v_error; end if;
  end if;
  return new;
end;
$$;

revoke all on function public.guard_order_billing() from public, anon, authenticated;

drop trigger if exists ab_guard_order_billing on public.ordenes;
create trigger ab_guard_order_billing
  before insert or update of billing_kind, billing_doc_type, billing_doc_number, billing_name, billing_vat_condition
  on public.ordenes
  for each row execute function public.guard_order_billing();

-- Receptor informado por Admin --------------------------------------------------

create table if not exists public.order_fiscal_receivers (
  order_id bigint primary key references public.ordenes(id) on delete cascade,
  doc_type smallint not null,
  doc_number bigint not null,
  name text,
  vat_condition smallint not null,
  reason text not null,
  updated_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint order_fiscal_receivers_reason_check check (length(btrim(reason)) >= 3)
);

alter table public.order_fiscal_receivers enable row level security;
revoke all on public.order_fiscal_receivers from public, anon, authenticated;
grant select, insert, update on public.order_fiscal_receivers to service_role;

-- Lo que la aplicación necesita para resolver el receptor (sólo service_role).
create or replace function public.arca_invoice_receiver_inputs(p_order_id bigint)
returns table (
  explicit_doc_type smallint,
  explicit_doc_number bigint,
  explicit_name text,
  explicit_vat_condition smallint,
  billing_kind text,
  billing_doc_type smallint,
  billing_doc_number bigint,
  billing_name text,
  billing_vat_condition smallint,
  buyer_name text,
  buyer_dni text,
  order_total numeric
)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;
  return query
    select r.doc_type, r.doc_number, r.name, r.vat_condition,
      o.billing_kind, o.billing_doc_type, o.billing_doc_number, o.billing_name, o.billing_vat_condition,
      p.nombre::text, p.dni::text, o.total::numeric
    from public.ordenes o
    left join public.order_fiscal_receivers r on r.order_id = o.id
    left join public.profiles p on p.id = o.usuario_id
    where o.id = p_order_id;
end;
$$;

revoke all on function public.arca_invoice_receiver_inputs(bigint) from public, anon, authenticated;
grant execute on function public.arca_invoice_receiver_inputs(bigint) to service_role;

create or replace function public.set_order_fiscal_receiver(
  p_order_id bigint,
  p_doc_type integer,
  p_doc_number bigint,
  p_name text,
  p_vat_condition integer,
  p_reason text,
  p_actor_id uuid
)
returns public.order_fiscal_receivers
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order public.ordenes%rowtype;
  v_role text;
  v_error text;
  v_receiver public.order_fiscal_receivers%rowtype;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;
  select rol into v_role from public.profiles where id = p_actor_id;
  if coalesce(v_role, '') not in ('admin', 'super_admin') then
    raise exception 'FISCAL_RECEIVER_ACTOR_FORBIDDEN';
  end if;
  if length(btrim(coalesce(p_reason, ''))) < 3 then
    raise exception 'FISCAL_RECEIVER_REASON_REQUIRED';
  end if;

  select * into v_order from public.ordenes where id = p_order_id for update;
  if not found then raise exception 'ORDER_NOT_FOUND'; end if;
  if v_order.invoice_cae is not null then raise exception 'INVOICE_ALREADY_AUTHORIZED'; end if;
  if v_order.invoice_requested_number is not null then
    raise exception 'INVOICE_REQUEST_PENDING_RECONCILIATION';
  end if;
  if v_order.invoice_status = 'processing' then raise exception 'INVOICE_PROCESSING_IN_PROGRESS'; end if;

  v_error := public.arca_fiscal_receiver_error(p_doc_type, p_doc_number, p_name, p_vat_condition, v_order.total);
  if v_error is not null then raise exception '%', v_error; end if;

  insert into public.order_fiscal_receivers as r
    (order_id, doc_type, doc_number, name, vat_condition, reason, updated_by)
  values (p_order_id, p_doc_type, p_doc_number, nullif(btrim(coalesce(p_name, '')), ''),
    p_vat_condition, btrim(p_reason), p_actor_id)
  on conflict (order_id) do update
    set doc_type = excluded.doc_type, doc_number = excluded.doc_number, name = excluded.name,
        vat_condition = excluded.vat_condition, reason = excluded.reason,
        updated_by = excluded.updated_by, updated_at = now()
  returning * into v_receiver;

  -- Una obligación bloqueada por datos fiscales vuelve a la cola.
  if v_order.invoice_block_reason in ('fiscal_data_required', 'fiscal_data_invalid') then
    update public.ordenes
    set invoice_block_reason = null, invoice_next_attempt_at = clock_timestamp()
    where id = p_order_id;
  end if;

  insert into public.order_audit_events (order_id, actor_type, actor_id, action, previous_status, new_status, metadata)
  values (p_order_id, 'admin', p_actor_id, 'arca_invoice_receiver_set', v_order.invoice_status, v_order.invoice_status,
    jsonb_build_object('docType', p_doc_type, 'vatCondition', p_vat_condition,
      'previousBlockReason', v_order.invoice_block_reason, 'reason', left(btrim(p_reason), 500)));
  return v_receiver;
end;
$$;

revoke all on function public.set_order_fiscal_receiver(bigint, integer, bigint, text, integer, text, uuid) from public, anon, authenticated;
grant execute on function public.set_order_fiscal_receiver(bigint, integer, bigint, text, integer, text, uuid) to service_role;

-- Pedido de CAE con receptor ------------------------------------------------------

drop function if exists public.record_arca_invoice_request(bigint, integer, integer, bigint, numeric, text, text);

create or replace function public.record_arca_invoice_request(
  p_order_id bigint,
  p_point integer,
  p_type integer,
  p_number bigint,
  p_total numeric,
  p_date text,
  p_environment text,
  p_receiver_doc_type integer,
  p_receiver_doc_number bigint,
  p_receiver_name text,
  p_receiver_vat_condition integer,
  p_receiver_source text
)
returns public.ordenes
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order public.ordenes%rowtype;
  v_explicit public.order_fiscal_receivers%rowtype;
  v_buyer_name text;
  v_buyer_dni text;
  v_name text := nullif(btrim(coalesce(p_receiver_name, '')), '');
  v_error text;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;
  -- Emisor monotributista: el pedido de factura es siempre Factura C (11).
  if p_point is null or p_point <= 0 or p_type is distinct from 11 or p_number is null or p_number <= 0
     or p_total is null or p_total <= 0 or coalesce(p_date, '') !~ '^\d{8}$'
     or p_environment is null or p_environment not in ('homologation', 'production') then
    raise exception 'INVALID_INVOICE_REQUEST';
  end if;

  select * into v_order from public.ordenes where id = p_order_id for update;
  if not found or v_order.invoice_status is distinct from 'processing' then
    raise exception 'INVOICE_NOT_PROCESSING';
  end if;

  if v_order.invoice_requested_number is not null then
    if v_order.invoice_requested_point = p_point and v_order.invoice_requested_type = p_type
       and v_order.invoice_requested_number = p_number
       and v_order.invoice_arca_environment = p_environment
       and v_order.invoice_receiver_doc_type is not distinct from p_receiver_doc_type::smallint
       and v_order.invoice_receiver_doc_number is not distinct from p_receiver_doc_number
       and v_order.invoice_receiver_vat_condition is not distinct from p_receiver_vat_condition::smallint then
      return v_order;
    end if;
    raise exception 'INVOICE_REQUEST_PENDING_RECONCILIATION';
  end if;

  v_error := public.arca_fiscal_receiver_error(p_receiver_doc_type, p_receiver_doc_number, v_name,
    p_receiver_vat_condition, p_total);
  if v_error is not null then raise exception '%', v_error; end if;

  -- La fuente declarada tiene que ser la que corresponde a este pedido.
  select * into v_explicit from public.order_fiscal_receivers where order_id = p_order_id;
  if found then
    if p_receiver_source is distinct from 'admin'
       or v_explicit.doc_type <> p_receiver_doc_type or v_explicit.doc_number <> p_receiver_doc_number
       or v_explicit.vat_condition <> p_receiver_vat_condition
       or v_explicit.name is distinct from v_name then
      raise exception 'INVOICE_RECEIVER_MISMATCH';
    end if;
  elsif v_order.billing_kind is not null then
    -- Lo pedido en el checkout: ninguna otra fuente puede sustituirlo.
    if p_receiver_source is distinct from 'checkout'
       or v_order.billing_doc_type <> p_receiver_doc_type or v_order.billing_doc_number <> p_receiver_doc_number
       or v_order.billing_vat_condition <> p_receiver_vat_condition
       or v_order.billing_name is distinct from v_name then
      raise exception 'INVOICE_RECEIVER_MISMATCH';
    end if;
  elsif p_receiver_source = 'buyer_profile' then
    select btrim(coalesce(nombre, '')), regexp_replace(coalesce(dni, ''), '\D', '', 'g')
    into v_buyer_name, v_buyer_dni
    from public.profiles where id = v_order.usuario_id;
    if p_receiver_doc_type <> 96 or p_receiver_vat_condition <> 5
       or coalesce(v_buyer_dni, '') !~ '^\d{7,8}$' or v_buyer_dni::bigint <> p_receiver_doc_number
       or v_buyer_name is distinct from v_name then
      raise exception 'INVOICE_RECEIVER_MISMATCH';
    end if;
  elsif p_receiver_source = 'anonymous' then
    if p_receiver_doc_type <> 99 or p_receiver_doc_number <> 0 or p_receiver_vat_condition <> 5
       or v_name is not null then
      raise exception 'INVOICE_RECEIVER_MISMATCH';
    end if;
  else
    raise exception 'INVOICE_RECEIVER_MISMATCH';
  end if;

  update public.ordenes
  set invoice_requested_point = p_point,
      invoice_requested_type = p_type,
      invoice_requested_number = p_number,
      invoice_requested_total = round(p_total, 2),
      invoice_requested_date = p_date,
      invoice_requested_at = clock_timestamp(),
      invoice_arca_environment = p_environment,
      invoice_receiver_doc_type = p_receiver_doc_type,
      invoice_receiver_doc_number = p_receiver_doc_number,
      invoice_receiver_name = v_name,
      invoice_receiver_vat_condition = p_receiver_vat_condition,
      invoice_receiver_source = p_receiver_source
  where id = p_order_id
  returning * into v_order;
  return v_order;
exception
  when unique_violation then
    raise exception 'INVOICE_NUMBER_ALREADY_REQUESTED';
end;
$$;

revoke all on function public.record_arca_invoice_request(bigint, integer, integer, bigint, numeric, text, text, integer, bigint, text, integer, text) from public, anon, authenticated;
grant execute on function public.record_arca_invoice_request(bigint, integer, integer, bigint, numeric, text, text, integer, bigint, text, integer, text) to service_role;

-- Bloqueo recuperable ----------------------------------------------------------

create or replace function public.block_arca_invoice_attempt(
  p_order_id bigint,
  p_reason text,
  p_error text
)
returns public.ordenes
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order public.ordenes%rowtype;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;
  if p_reason is null or p_reason not in ('fiscal_data_required', 'fiscal_data_invalid', 'reconciliation_conflict') then
    raise exception 'INVALID_INVOICE_BLOCK_REASON';
  end if;

  select * into v_order from public.ordenes where id = p_order_id for update;
  if not found then raise exception 'ORDER_NOT_FOUND'; end if;
  if v_order.invoice_status is distinct from 'processing' then
    return v_order;
  end if;

  -- Nunca libera un número pedido: una discrepancia exige revisión humana.
  update public.ordenes
  set invoice_status = 'error',
      invoice_error = left(coalesce(nullif(btrim(p_error), ''), 'Emisión bloqueada.'), 1000),
      invoice_block_reason = p_reason,
      invoice_next_attempt_at = null,
      invoice_processing_started_at = null
  where id = p_order_id
  returning * into v_order;

  insert into public.order_audit_events (order_id, actor_type, action, previous_status, new_status, metadata)
  values (p_order_id, 'system', 'arca_invoice_blocked', 'processing', 'error',
    jsonb_build_object('reason', p_reason, 'error', left(p_error, 1000), 'attempt', v_order.invoice_attempts,
      'pendingReconciliation', v_order.invoice_requested_number,
      'environment', v_order.invoice_arca_environment));
  return v_order;
end;
$$;

revoke all on function public.block_arca_invoice_attempt(bigint, text, text) from public, anon, authenticated;
grant execute on function public.block_arca_invoice_attempt(bigint, text, text) to service_role;

commit;
