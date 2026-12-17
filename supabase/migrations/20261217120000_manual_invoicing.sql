-- Facturación manual: Factura C / NC C para ventas externas (presencial,
-- WhatsApp, Instagram, Mercado Libre u otro canal) sin cuenta de cliente ni
-- pedido ficticio.
--
-- ARQUITECTURA (sin refactorizar lo existente)
-- * Las Facturas C de pedidos web siguen en ordenes.invoice_* y sus NC en
--   order_credit_notes: no se migran ni se reescriben comprobantes históricos.
-- * Comprobantes de ventas externas en tablas propias:
--     manual_invoices        cabecera, receptor capturado, totales, estado ARCA
--     manual_invoice_items   detalle inmutable (catálogo, concepto, venta existente)
--     manual_credit_notes    NC C asociadas a una factura manual
--     manual_invoice_events  trazabilidad de cada paso (actor, intento, ARCA)
--   La venta comercial vive en external_sales (única entidad de venta
--   externa): confirmar una venta nueva la registra ahí (con o sin stock) y
--   facturar una venta ya registrada sólo la vincula, sin mover stock.
-- * Una única numeración por CUIT + ambiente + punto de venta + tipo:
--     - Factura C: el claim manual toma el MISMO advisory lock que
--       claim_arca_invoice y nunca corre con un pedido 'processing' (ni al
--       revés: trigger zz_manual_invoice_exclusive_processing en ordenes).
--     - NC C: exclusión entre order_credit_notes y manual_credit_notes.
--     - Unicidad cruzada de números pedidos/autorizados entre tablas, bajo un
--       advisory lock por número (además de los índices únicos de cada tabla).
-- * Número + ambiente + receptor + importe se persisten ANTES de pedir el CAE;
--   un número pedido se concilia contra ARCA antes de pedir otro.
-- * Una factura autorizada es inmutable; nada se borra.
-- * Correo: la cola existente arca_voucher_emails, extendida a comprobantes
--   manuales. Un error de correo nunca toca el comprobante.
-- * Historial fiscal unificado (search_admin_fiscal_history) con origen.
-- * Sin grants a anon/authenticated: los clientes nunca ven estos comprobantes.

begin;

set local lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- 1. Tablas
-- ---------------------------------------------------------------------------

create table public.manual_invoices (
  id uuid primary key default gen_random_uuid(),
  invoice_code bigint generated always as identity,
  status text not null default 'draft',
  sale_mode text not null,
  stock_effect text not null default 'none',
  sale_date date not null,
  channel text not null,
  channel_label text,
  payment_method text not null,
  payment_label text,
  notes text,
  receiver_doc_type smallint not null,
  receiver_doc_number bigint not null,
  receiver_name text,
  receiver_vat_condition smallint not null,
  receiver_email text,
  include_address boolean not null default false,
  address_street text,
  address_number text,
  address_floor text,
  address_apartment text,
  address_locality text,
  address_province text,
  address_postal_code text,
  subtotal numeric(12,2) not null,
  discount_total numeric(12,2) not null,
  total numeric(12,2) not null,
  version integer not null default 1,
  draft_idempotency_key text not null,
  draft_request_hash text not null,
  created_by uuid references auth.users(id) on delete set null,
  updated_by uuid references auth.users(id) on delete set null,
  confirmed_at timestamptz,
  confirmed_by uuid references auth.users(id) on delete set null,
  discarded_at timestamptz,
  discarded_by uuid references auth.users(id) on delete set null,
  discard_reason text,
  invoice_attempts integer not null default 0,
  processing_started_at timestamptz,
  last_attempt_at timestamptz,
  invoice_error text,
  block_reason text,
  requested_point integer,
  requested_type smallint,
  requested_number bigint,
  requested_total numeric(12,2),
  requested_date text,
  requested_at timestamptz,
  arca_environment text,
  voucher_point integer,
  voucher_type smallint,
  voucher_number bigint,
  cae text,
  cae_due date,
  authorized_at timestamptz,
  reconciled boolean,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint manual_invoices_code_unique unique (invoice_code),
  constraint manual_invoices_draft_key_unique unique (draft_idempotency_key),
  constraint manual_invoices_status_check
    check (status in ('draft', 'pending', 'processing', 'error', 'authorized', 'discarded')),
  constraint manual_invoices_sale_mode_check check (sale_mode in ('new_sale', 'existing_sale')),
  constraint manual_invoices_stock_effect_check check (
    stock_effect in ('none', 'consume') and (sale_mode = 'new_sale' or stock_effect = 'none')
  ),
  constraint manual_invoices_channel_check
    check (channel in ('in_person', 'whatsapp', 'instagram', 'mercadolibre', 'other')),
  constraint manual_invoices_payment_check
    check (payment_method in ('cash', 'transfer', 'debit_card', 'credit_card', 'other')),
  constraint manual_invoices_labels_check check (
    (channel_label is null or length(channel_label) between 1 and 80)
    and (payment_label is null or length(payment_label) between 1 and 80)
    and (notes is null or length(notes) <= 1000)
  ),
  constraint manual_invoices_amounts_check check (
    subtotal >= 0 and discount_total >= 0 and total > 0 and total = subtotal - discount_total
  ),
  -- Mismas reglas que record_arca_invoice_request (RG ARCA 5866/2026).
  constraint manual_invoices_receiver_check check (
    public.arca_fiscal_receiver_error(receiver_doc_type, receiver_doc_number, receiver_name,
      receiver_vat_condition, total) is null
    and (receiver_name is null or receiver_name = btrim(receiver_name))
  ),
  constraint manual_invoices_email_check check (
    receiver_email is null or (receiver_email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' and length(receiver_email) <= 254
      and receiver_email = lower(receiver_email))
  ),
  constraint manual_invoices_address_check check (
    (not include_address and address_street is null and address_number is null and address_floor is null
      and address_apartment is null and address_locality is null and address_province is null
      and address_postal_code is null)
    or (include_address and length(btrim(coalesce(address_street, ''))) between 2 and 160
      and length(btrim(coalesce(address_locality, ''))) between 2 and 120
      and length(btrim(coalesce(address_province, ''))) between 2 and 80
      and (address_number is null or length(address_number) <= 20)
      and (address_floor is null or length(address_floor) <= 20)
      and (address_apartment is null or length(address_apartment) <= 20)
      and (address_postal_code is null or length(address_postal_code) <= 12))
  ),
  constraint manual_invoices_key_check
    check (length(draft_idempotency_key) between 8 and 240 and draft_request_hash ~ '^[0-9a-f]{32}$'),
  constraint manual_invoices_environment_check
    check (arca_environment is null or arca_environment in ('homologation', 'production')),
  constraint manual_invoices_request_complete check (
    (requested_number is null and requested_point is null and requested_type is null
      and requested_total is null and requested_date is null)
    or (requested_number > 0 and requested_point > 0 and requested_type = 11
      and requested_total = total and requested_date ~ '^\d{8}$' and arca_environment is not null)
  ),
  constraint manual_invoices_authorized_complete check (
    (status <> 'authorized' and cae is null and voucher_number is null)
    or (status = 'authorized' and cae is not null and btrim(cae) <> '' and cae_due is not null
      and voucher_point > 0 and voucher_type = 11 and voucher_number > 0
      and authorized_at is not null and arca_environment is not null
      and voucher_point = requested_point and voucher_number = requested_number)
  ),
  constraint manual_invoices_confirmed_check check (
    (status in ('draft') and confirmed_at is null)
    or (status = 'discarded')
    or (status in ('pending', 'processing', 'error', 'authorized') and confirmed_at is not null)
  ),
  constraint manual_invoices_discarded_check check (
    (status <> 'discarded' and discarded_at is null and discard_reason is null)
    or (status = 'discarded' and discarded_at is not null and length(btrim(coalesce(discard_reason, ''))) >= 5
      and requested_number is null and cae is null)
  ),
  constraint manual_invoices_block_reason_check check (
    block_reason is null or block_reason in ('fiscal_data_invalid', 'reconciliation_conflict')
  ),
  constraint manual_invoices_version_check check (version >= 1 and invoice_attempts >= 0)
);

create unique index manual_invoices_requested_voucher_unique
  on public.manual_invoices (arca_environment, requested_point, requested_type, requested_number)
  where requested_number is not null;
create unique index manual_invoices_authorized_voucher_unique
  on public.manual_invoices (arca_environment, voucher_point, voucher_type, voucher_number)
  where cae is not null;
create index manual_invoices_status_idx on public.manual_invoices (status, updated_at desc);
create index manual_invoices_created_at_idx on public.manual_invoices (created_at desc);
create index manual_invoices_authorized_at_idx on public.manual_invoices (authorized_at desc)
  where status = 'authorized';

comment on table public.manual_invoices is
  'Factura C de una venta externa (sin pedido ni cuenta de cliente). Receptor, detalle y totales se congelan al confirmar; número, ambiente e importe antes de pedir el CAE. Autorizada = inmutable.';

create table public.manual_invoice_items (
  id bigint generated always as identity primary key,
  manual_invoice_id uuid not null references public.manual_invoices(id) on delete restrict,
  position smallint not null,
  kind text not null,
  product_id bigint,
  variant_id bigint,
  external_sale_id uuid references public.external_sales(id) on delete restrict,
  -- Versión de la venta registrada que vio el borrador; confirmar exige la misma.
  external_sale_version integer,
  description text not null,
  variant_name text,
  sku text,
  quantity integer not null,
  unit_price numeric(12,2) not null,
  discount_amount numeric(12,2) not null default 0,
  line_total numeric(12,2) not null,
  constraint manual_invoice_items_position_unique unique (manual_invoice_id, position),
  constraint manual_invoice_items_kind_check check (kind in ('catalog', 'custom', 'external_sale')),
  constraint manual_invoice_items_kind_refs_check check (
    (kind = 'catalog' and product_id is not null)
    or (kind = 'custom' and product_id is null and variant_id is null)
    or (kind = 'external_sale' and external_sale_id is not null and external_sale_version is not null)
  ),
  constraint manual_invoice_items_text_check check (
    length(btrim(description)) between 1 and 240 and description = btrim(description)
    and (variant_name is null or length(variant_name) <= 160)
    and (sku is null or length(sku) <= 120)
  ),
  constraint manual_invoice_items_amounts_check check (
    position between 1 and 200
    and quantity between 1 and 100000
    and unit_price >= 0 and unit_price <= 999999999
    and discount_amount >= 0 and discount_amount <= quantity * unit_price
    and line_total = quantity * unit_price - discount_amount
  )
);

create index manual_invoice_items_invoice_idx on public.manual_invoice_items (manual_invoice_id, position);
create index manual_invoice_items_external_sale_idx on public.manual_invoice_items (external_sale_id)
  where external_sale_id is not null;

create table public.manual_credit_notes (
  id uuid primary key default gen_random_uuid(),
  credit_note_code bigint generated always as identity,
  manual_invoice_id uuid not null references public.manual_invoices(id) on delete restrict,
  status text not null default 'pending',
  amount numeric(12,2) not null,
  reason text not null,
  receiver_doc_type smallint not null,
  receiver_doc_number bigint not null,
  receiver_name text,
  receiver_vat_condition smallint not null,
  idempotency_key text not null,
  request_hash text not null,
  created_by uuid references auth.users(id) on delete set null,
  cancelled_at timestamptz,
  cancelled_by uuid references auth.users(id) on delete set null,
  cancel_reason text,
  attempts integer not null default 0,
  processing_started_at timestamptz,
  last_attempt_at timestamptz,
  error text,
  block_reason text,
  requested_point integer,
  requested_number bigint,
  requested_total numeric(12,2),
  requested_date text,
  requested_at timestamptz,
  arca_environment text,
  voucher_point integer,
  voucher_number bigint,
  cae text,
  cae_due date,
  authorized_at timestamptz,
  reconciled boolean,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint manual_credit_notes_code_unique unique (credit_note_code),
  constraint manual_credit_notes_key_unique unique (idempotency_key),
  constraint manual_credit_notes_status_check
    check (status in ('pending', 'processing', 'error', 'authorized', 'cancelled')),
  constraint manual_credit_notes_amount_check check (amount > 0),
  constraint manual_credit_notes_reason_check check (length(btrim(reason)) between 5 and 500),
  constraint manual_credit_notes_key_check
    check (length(idempotency_key) between 8 and 240 and request_hash ~ '^[0-9a-f]{32}$'),
  constraint manual_credit_notes_environment_check
    check (arca_environment is null or arca_environment in ('homologation', 'production')),
  constraint manual_credit_notes_request_complete check (
    (requested_number is null and requested_point is null and requested_total is null and requested_date is null)
    or (requested_number > 0 and requested_point > 0 and requested_total = amount
      and requested_date ~ '^\d{8}$' and arca_environment is not null)
  ),
  constraint manual_credit_notes_authorized_complete check (
    (status <> 'authorized' and cae is null and voucher_number is null)
    or (status = 'authorized' and cae is not null and btrim(cae) <> '' and cae_due is not null
      and voucher_point > 0 and voucher_number > 0 and authorized_at is not null
      and arca_environment is not null
      and voucher_point = requested_point and voucher_number = requested_number)
  ),
  constraint manual_credit_notes_cancelled_check check (
    (status <> 'cancelled' and cancelled_at is null)
    or (status = 'cancelled' and cancelled_at is not null and requested_number is null and cae is null
      and length(btrim(coalesce(cancel_reason, ''))) >= 5)
  ),
  constraint manual_credit_notes_block_reason_check check (
    block_reason is null or block_reason = 'reconciliation_conflict'
  )
);

create unique index manual_credit_notes_requested_voucher_unique
  on public.manual_credit_notes (arca_environment, requested_point, requested_number)
  where requested_number is not null;
create unique index manual_credit_notes_authorized_voucher_unique
  on public.manual_credit_notes (arca_environment, voucher_point, voucher_number)
  where cae is not null;
create index manual_credit_notes_invoice_idx on public.manual_credit_notes (manual_invoice_id, created_at);

create table public.manual_invoice_events (
  id bigint generated always as identity primary key,
  manual_invoice_id uuid not null references public.manual_invoices(id) on delete restrict,
  manual_credit_note_id uuid references public.manual_credit_notes(id) on delete restrict,
  actor_type text not null,
  actor_id uuid,
  action text not null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default clock_timestamp(),
  constraint manual_invoice_events_actor_check check (actor_type in ('admin', 'system')),
  constraint manual_invoice_events_metadata_check check (jsonb_typeof(metadata) = 'object')
);

create index manual_invoice_events_invoice_idx on public.manual_invoice_events (manual_invoice_id, created_at);

alter table public.manual_invoices enable row level security;
alter table public.manual_invoice_items enable row level security;
alter table public.manual_credit_notes enable row level security;
alter table public.manual_invoice_events enable row level security;
revoke all on public.manual_invoices, public.manual_invoice_items, public.manual_credit_notes,
  public.manual_invoice_events from public, anon, authenticated, service_role;
-- Lectura para la API de Admin (service_role). Toda escritura pasa por las RPC.
grant select on public.manual_invoices, public.manual_invoice_items, public.manual_credit_notes,
  public.manual_invoice_events to service_role;

-- ---------------------------------------------------------------------------
-- 2. Inmutabilidad
-- ---------------------------------------------------------------------------

create or replace function public.guard_manual_invoice_update()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'MANUAL_INVOICE_IMMUTABLE: los comprobantes manuales no se eliminan.';
  end if;
  if old.status = 'authorized' then
    if (to_jsonb(new) - 'updated_at') is distinct from (to_jsonb(old) - 'updated_at') then
      raise exception 'MANUAL_INVOICE_IMMUTABLE: una factura autorizada no se modifica.';
    end if;
    return new;
  end if;
  if old.status = 'discarded' then
    raise exception 'MANUAL_INVOICE_IMMUTABLE: la factura fue descartada.';
  end if;
  if old.status <> 'draft' and (
    new.sale_mode, new.stock_effect, new.sale_date, new.channel, new.channel_label, new.payment_method,
    new.payment_label, new.subtotal, new.discount_total, new.total, new.draft_idempotency_key,
    new.draft_request_hash, new.created_by, new.confirmed_at, new.confirmed_by
  ) is distinct from (
    old.sale_mode, old.stock_effect, old.sale_date, old.channel, old.channel_label, old.payment_method,
    old.payment_label, old.subtotal, old.discount_total, old.total, old.draft_idempotency_key,
    old.draft_request_hash, old.created_by, old.confirmed_at, old.confirmed_by
  ) then
    raise exception 'MANUAL_INVOICE_IMMUTABLE: el detalle y los importes se congelan al confirmar.';
  end if;
  -- Con un número pedido a ARCA el receptor ya viajó (o pudo viajar).
  if (old.requested_number is not null or old.cae is not null) and (
    new.receiver_doc_type, new.receiver_doc_number, new.receiver_name, new.receiver_vat_condition,
    new.receiver_email, new.include_address, new.address_street, new.address_number, new.address_floor,
    new.address_apartment, new.address_locality, new.address_province, new.address_postal_code
  ) is distinct from (
    old.receiver_doc_type, old.receiver_doc_number, old.receiver_name, old.receiver_vat_condition,
    old.receiver_email, old.include_address, old.address_street, old.address_number, old.address_floor,
    old.address_apartment, old.address_locality, old.address_province, old.address_postal_code
  ) then
    raise exception 'MANUAL_INVOICE_IMMUTABLE: el receptor no cambia con un número pedido a ARCA.';
  end if;
  new.updated_at := clock_timestamp();
  return new;
end;
$$;

create trigger guard_manual_invoice_update
  before update or delete on public.manual_invoices
  for each row execute function public.guard_manual_invoice_update();

create or replace function public.guard_manual_invoice_items()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_status text;
begin
  select status into v_status from public.manual_invoices
  where id = case when tg_op = 'DELETE' then old.manual_invoice_id else new.manual_invoice_id end;
  if v_status is distinct from 'draft' then
    raise exception 'MANUAL_INVOICE_IMMUTABLE: el detalle sólo cambia en borrador.';
  end if;
  if tg_op = 'UPDATE' and new.manual_invoice_id <> old.manual_invoice_id then
    raise exception 'MANUAL_INVOICE_IMMUTABLE: un ítem no cambia de factura.';
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end;
$$;

create trigger guard_manual_invoice_items
  before insert or update or delete on public.manual_invoice_items
  for each row execute function public.guard_manual_invoice_items();

create or replace function public.guard_manual_credit_note_update()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'MANUAL_CREDIT_NOTE_IMMUTABLE: las notas de crédito no se eliminan.';
  end if;
  if old.status in ('authorized', 'cancelled')
     and (to_jsonb(new) - 'updated_at') is distinct from (to_jsonb(old) - 'updated_at') then
    raise exception 'MANUAL_CREDIT_NOTE_IMMUTABLE: la nota de crédito ya no se modifica.';
  end if;
  if (new.manual_invoice_id, new.amount, new.reason, new.receiver_doc_type, new.receiver_doc_number,
      new.receiver_name, new.receiver_vat_condition, new.idempotency_key, new.request_hash)
     is distinct from
     (old.manual_invoice_id, old.amount, old.reason, old.receiver_doc_type, old.receiver_doc_number,
      old.receiver_name, old.receiver_vat_condition, old.idempotency_key, old.request_hash) then
    raise exception 'MANUAL_CREDIT_NOTE_IMMUTABLE: importe, motivo y receptor no cambian.';
  end if;
  new.updated_at := clock_timestamp();
  return new;
end;
$$;

create trigger guard_manual_credit_note_update
  before update or delete on public.manual_credit_notes
  for each row execute function public.guard_manual_credit_note_update();

create or replace function public.guard_manual_invoice_events()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  raise exception 'MANUAL_INVOICE_EVENTS_APPEND_ONLY';
end;
$$;

create trigger guard_manual_invoice_events
  before update or delete on public.manual_invoice_events
  for each row execute function public.guard_manual_invoice_events();

-- Una venta externa facturada no cambia cantidad ni importe desde que la
-- factura se confirmó (pending/processing/error/authorized: la emisión fiscal
-- comenzó o pudo comenzar, incluso con respuesta incierta de ARCA). Mientras
-- la factura es un borrador la venta se puede corregir: confirmar vuelve a
-- validar cantidad, importe y versión de cada venta bajo lock. Anularla o
-- devolverla sigue disponible en Ventas externas; la NC se emite desde
-- Facturación manual.
create or replace function public.guard_invoiced_external_sale()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if (new.quantity, new.gross_amount) is distinct from (old.quantity, old.gross_amount)
     and exists (
       select 1 from public.manual_invoice_items i
       join public.manual_invoices m on m.id = i.manual_invoice_id
       where i.external_sale_id = old.id and m.status not in ('draft', 'discarded')
     ) then
    raise exception 'EXTERNAL_SALE_INVALID: la venta tiene una factura manual confirmada: no se puede cambiar la cantidad ni el precio final.';
  end if;
  return new;
end;
$$;

create trigger guard_invoiced_external_sale
  before update of quantity, gross_amount on public.external_sales
  for each row execute function public.guard_invoiced_external_sale();

-- ---------------------------------------------------------------------------
-- 3. Numeración compartida con los pedidos
-- ---------------------------------------------------------------------------

create or replace function public.arca_voucher_number_lock(
  p_environment text, p_point integer, p_type integer, p_number bigint
)
returns void
language sql
set search_path = public
as $$
  select pg_advisory_xact_lock(hashtext('beyonix-arca-voucher-number'),
    hashtext(concat_ws(':', p_environment, p_point, p_type, p_number)));
$$;

-- ¿Ese número de Factura C ya está pedido o autorizado en algún origen?
create or replace function public.arca_invoice_number_taken(
  p_environment text, p_point integer, p_type integer, p_number bigint,
  p_except_order bigint, p_except_manual uuid
)
returns boolean
language sql
stable
set search_path = public
as $$
  select exists (
    select 1 from public.ordenes o
    where (p_except_order is null or o.id <> p_except_order)
      and o.invoice_arca_environment = p_environment
      and ((o.invoice_requested_point = p_point and o.invoice_requested_type = p_type
            and o.invoice_requested_number = p_number)
        or (o.invoice_cae is not null and o.invoice_point = p_point
            and coalesce(o.invoice_voucher_type, 11) = p_type and o.invoice_number = p_number))
  ) or exists (
    select 1 from public.manual_invoices m
    where (p_except_manual is null or m.id <> p_except_manual)
      and m.arca_environment = p_environment
      and ((m.requested_point = p_point and m.requested_type = p_type and m.requested_number = p_number)
        or (m.cae is not null and m.voucher_point = p_point and m.voucher_type = p_type
            and m.voucher_number = p_number))
  );
$$;

create or replace function public.arca_credit_note_number_taken(
  p_environment text, p_point integer, p_number bigint, p_except_order_note uuid, p_except_manual uuid
)
returns boolean
language sql
stable
set search_path = public
as $$
  select exists (
    select 1 from public.order_credit_notes n
    where (p_except_order_note is null or n.id <> p_except_order_note)
      and n.arca_environment = p_environment and n.voucher_point = p_point and n.voucher_number = p_number
  ) or exists (
    select 1 from public.manual_credit_notes m
    where (p_except_manual is null or m.id <> p_except_manual)
      and m.arca_environment = p_environment
      and ((m.requested_point = p_point and m.requested_number = p_number)
        or (m.cae is not null and m.voucher_point = p_point and m.voucher_number = p_number))
  );
$$;

-- Pedidos: un 'processing' nuevo espera a que no haya una factura manual en
-- curso; un número pedido no puede existir en una factura manual. Corre
-- dentro de claim_arca_invoice / record_arca_invoice_request (que ya toman el
-- lock de procesamiento) y no cambia nada más de esas funciones.
create or replace function public.guard_order_invoice_shared_numbering()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  -- Incluye retomar un 'processing' con el lease vencido.
  if new.invoice_status = 'processing' and (old.invoice_status is distinct from 'processing'
     or new.invoice_processing_started_at is distinct from old.invoice_processing_started_at) then
    perform pg_advisory_xact_lock(hashtext('beyonix-arca-invoice-processing'));
    if exists (
      select 1 from public.manual_invoices m
      where m.status = 'processing' and m.processing_started_at > clock_timestamp() - interval '10 minutes'
    ) then
      raise exception 'INVOICE_PROCESSING_IN_PROGRESS';
    end if;
  end if;
  if new.invoice_requested_number is not null
     and new.invoice_requested_number is distinct from old.invoice_requested_number then
    perform public.arca_voucher_number_lock(new.invoice_arca_environment, new.invoice_requested_point,
      new.invoice_requested_type, new.invoice_requested_number);
    if exists (
      select 1 from public.manual_invoices m
      where m.arca_environment = new.invoice_arca_environment
        and ((m.requested_point = new.invoice_requested_point and m.requested_type = new.invoice_requested_type
              and m.requested_number = new.invoice_requested_number)
          or (m.cae is not null and m.voucher_point = new.invoice_requested_point
              and m.voucher_type = new.invoice_requested_type and m.voucher_number = new.invoice_requested_number))
    ) then
      raise exception 'INVOICE_NUMBER_ALREADY_REQUESTED' using errcode = '23505';
    end if;
  end if;
  return new;
end;
$$;

create trigger zz_manual_invoice_shared_numbering
  before update of invoice_status, invoice_processing_started_at, invoice_requested_number on public.ordenes
  for each row execute function public.guard_order_invoice_shared_numbering();

create or replace function public.guard_order_credit_note_shared_numbering()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.status = 'processing' and (tg_op = 'INSERT' or old.status is distinct from 'processing') then
    perform pg_advisory_xact_lock(hashtext('beyonix-arca-credit-note-processing'));
    if exists (
      select 1 from public.manual_credit_notes m
      where m.status = 'processing' and m.processing_started_at > clock_timestamp() - interval '10 minutes'
    ) then
      raise exception 'CREDIT_NOTE_PROCESSING_IN_PROGRESS: hay una nota de crédito de facturación manual en emisión. Reintentá en unos minutos.';
    end if;
  end if;
  if new.voucher_number is not null and new.arca_environment is not null
     and (tg_op = 'INSERT' or new.voucher_number is distinct from old.voucher_number) then
    perform public.arca_voucher_number_lock(new.arca_environment, new.voucher_point, 13, new.voucher_number);
    if exists (
      select 1 from public.manual_credit_notes m
      where m.arca_environment = new.arca_environment
        and ((m.requested_point = new.voucher_point and m.requested_number = new.voucher_number)
          or (m.cae is not null and m.voucher_point = new.voucher_point and m.voucher_number = new.voucher_number))
    ) then
      raise exception 'CREDIT_NOTE_NUMBER_ALREADY_USED' using errcode = '23505';
    end if;
  end if;
  return new;
end;
$$;

create trigger zz_manual_credit_note_shared_numbering
  before insert or update of status, voucher_number on public.order_credit_notes
  for each row execute function public.guard_order_credit_note_shared_numbering();

-- ---------------------------------------------------------------------------
-- 4. Auxiliares
-- ---------------------------------------------------------------------------

create or replace function public.manual_invoice_event(
  p_invoice_id uuid, p_note_id uuid, p_actor_type text, p_actor_id uuid, p_action text, p_metadata jsonb
)
returns void
language sql
security definer
set search_path = public
as $$
  insert into public.manual_invoice_events (manual_invoice_id, manual_credit_note_id, actor_type, actor_id, action, metadata)
  values (p_invoice_id, p_note_id, p_actor_type, p_actor_id, p_action, coalesce(p_metadata, '{}'::jsonb));
$$;

-- Auditoría general (Admin > Auditoría) de los pasos hechos por personas.
create or replace function public.manual_invoice_audit(
  p_action text, p_invoice public.manual_invoices, p_actor_id uuid, p_scope text, p_before jsonb
)
returns void
language sql
security definer
set search_path = public
as $$
  insert into public.audit_logs (table_name, action, record_id, actor_user_id, actor_email, before_data, after_data)
  select 'manual_invoices', p_action, p_invoice.id::text, p_actor_id,
    (select profiles.email from public.profiles where profiles.id = p_actor_id),
    p_before,
    jsonb_build_object('scope', p_scope, 'invoiceCode', p_invoice.invoice_code, 'status', p_invoice.status,
      'total', p_invoice.total, 'saleMode', p_invoice.sale_mode, 'stockEffect', p_invoice.stock_effect,
      'channel', p_invoice.channel, 'receiverDocType', p_invoice.receiver_doc_type,
      'voucherNumber', p_invoice.voucher_number, 'environment', p_invoice.arca_environment);
$$;

create or replace function public.manual_invoice_text(p_value text, p_max integer)
returns text
language sql
immutable
set search_path = public
as $$
  select left(nullif(regexp_replace(btrim(coalesce(p_value, '')), '\s+', ' ', 'g'), ''), p_max);
$$;

-- Normaliza y valida un borrador. Devuelve la cabecera y los ítems calculados
-- en el servidor: ningún importe enviado por el navegador se usa sin recalcular.
create or replace function public.manual_invoice_prepare(p_payload jsonb, p_exclude_invoice uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_mode text := p_payload ->> 'sale_mode';
  v_stock text := coalesce(nullif(p_payload ->> 'stock_effect', ''), 'none');
  v_receiver jsonb := p_payload -> 'receiver';
  v_address jsonb := p_payload -> 'address';
  v_include_address boolean;
  v_header jsonb;
  v_items jsonb := '[]'::jsonb;
  v_item jsonb;
  v_position integer := 0;
  v_quantity integer;
  v_unit numeric;
  v_discount numeric;
  v_line numeric;
  v_subtotal numeric := 0;
  v_discount_total numeric := 0;
  v_product record;
  v_variant_id bigint;
  v_variant_name text;
  v_variant_sku text;
  v_sale record;
  v_description text;
  v_doc_type integer;
  v_doc_number bigint;
  v_vat integer;
  v_name text;
  v_email text;
  v_receiver_error text;
  v_sale_date date;
  v_today date := (now() at time zone 'America/Argentina/Buenos_Aires')::date;
  v_ids uuid[];
begin
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception 'MANUAL_INVOICE_INVALID: los datos de la factura no son válidos.';
  end if;
  if v_mode is null or v_mode not in ('new_sale', 'existing_sale') then
    raise exception 'MANUAL_INVOICE_INVALID: elegí si registrás una venta nueva o facturás una registrada.';
  end if;
  if v_stock not in ('none', 'consume') or (v_mode = 'existing_sale' and v_stock <> 'none') then
    raise exception 'MANUAL_INVOICE_INVALID: el descuento de stock sólo aplica a una venta nueva.';
  end if;
  if coalesce(p_payload ->> 'channel', '') not in ('in_person', 'whatsapp', 'instagram', 'mercadolibre', 'other') then
    raise exception 'MANUAL_INVOICE_INVALID: el canal de venta no es válido.';
  end if;
  if coalesce(p_payload ->> 'payment_method', '') not in ('cash', 'transfer', 'debit_card', 'credit_card', 'other') then
    raise exception 'MANUAL_INVOICE_INVALID: el medio de pago no es válido.';
  end if;
  begin
    v_sale_date := coalesce(nullif(p_payload ->> 'sale_date', '')::date, v_today);
  exception when others then
    raise exception 'MANUAL_INVOICE_INVALID: la fecha de la venta no es válida.';
  end;
  if v_sale_date < v_today - 365 or v_sale_date > v_today then
    raise exception 'MANUAL_INVOICE_INVALID: la fecha de la venta no puede ser futura ni de hace más de un año.';
  end if;

  -- Receptor --------------------------------------------------------------
  if v_receiver is null or jsonb_typeof(v_receiver) <> 'object' then
    raise exception 'MANUAL_INVOICE_INVALID: faltan los datos del receptor.';
  end if;
  begin
    v_doc_type := (v_receiver ->> 'doc_type')::integer;
    v_doc_number := coalesce(nullif(regexp_replace(coalesce(v_receiver ->> 'doc_number', ''), '\D', '', 'g'), ''), '0')::bigint;
    v_vat := coalesce(nullif(v_receiver ->> 'vat_condition', '')::integer, 5);
  exception when others then
    raise exception 'MANUAL_INVOICE_INVALID: el documento o la condición fiscal del receptor no son válidos.';
  end;
  v_name := public.manual_invoice_text(v_receiver ->> 'name', 200);
  if v_doc_type = 99 then v_name := null; end if;
  v_email := lower(public.manual_invoice_text(v_receiver ->> 'email', 254));
  if v_email is not null and v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    raise exception 'MANUAL_INVOICE_INVALID: el correo electrónico del receptor no es válido.';
  end if;

  v_include_address := coalesce((p_payload ->> 'include_address')::boolean, false);
  if v_include_address and (v_address is null or jsonb_typeof(v_address) <> 'object'
     or public.manual_invoice_text(v_address ->> 'street', 160) is null
     or public.manual_invoice_text(v_address ->> 'locality', 120) is null
     or public.manual_invoice_text(v_address ->> 'province', 80) is null) then
    raise exception 'MANUAL_INVOICE_INVALID: para incluir el domicilio completá calle, localidad y provincia.';
  end if;

  -- Detalle ---------------------------------------------------------------
  if v_mode = 'new_sale' then
    if jsonb_typeof(p_payload -> 'items') <> 'array' or jsonb_array_length(p_payload -> 'items') = 0 then
      raise exception 'MANUAL_INVOICE_INVALID: agregá al menos un producto o concepto.';
    end if;
    if jsonb_array_length(p_payload -> 'items') > 200 then
      raise exception 'MANUAL_INVOICE_INVALID: la factura admite hasta 200 líneas.';
    end if;
    for v_item in select value from jsonb_array_elements(p_payload -> 'items') loop
      v_position := v_position + 1;
      begin
        v_quantity := (v_item ->> 'quantity')::integer;
        v_unit := round((v_item ->> 'unit_price')::numeric, 2);
        v_discount := round(coalesce(nullif(v_item ->> 'discount_amount', '')::numeric, 0), 2);
      exception when others then
        raise exception 'MANUAL_INVOICE_INVALID: línea %: cantidad, precio o descuento inválidos.', v_position;
      end;
      if v_quantity is null or v_quantity < 1 or v_quantity > 100000 then
        raise exception 'MANUAL_INVOICE_INVALID: línea %: la cantidad debe ser un entero mayor a cero.', v_position;
      end if;
      if v_unit is null or v_unit < 0 or v_unit > 999999999 then
        raise exception 'MANUAL_INVOICE_INVALID: línea %: el precio unitario no es válido.', v_position;
      end if;
      if v_discount < 0 or v_discount > v_quantity * v_unit then
        raise exception 'MANUAL_INVOICE_INVALID: línea %: el descuento no puede superar el subtotal.', v_position;
      end if;
      v_line := v_quantity * v_unit - v_discount;

      if v_item ->> 'kind' = 'catalog' then
        select p.id, p.nombre, p.sku into v_product
        from public.productos p where p.id = nullif(v_item ->> 'product_id', '')::bigint;
        if not found then
          raise exception 'MANUAL_INVOICE_INVALID: línea %: el producto ya no existe.', v_position;
        end if;
        v_variant_id := null;
        v_variant_name := null;
        v_variant_sku := null;
        if nullif(v_item ->> 'variant_id', '') is not null then
          select v.id, v.nombre, v.sku into v_variant_id, v_variant_name, v_variant_sku
          from public.producto_variantes v
          where v.id = (v_item ->> 'variant_id')::bigint and v.producto_id = v_product.id;
          if not found then
            raise exception 'MANUAL_INVOICE_INVALID: línea %: la variante no corresponde al producto.', v_position;
          end if;
        elsif exists (select 1 from public.producto_variantes v where v.producto_id = v_product.id) then
          raise exception 'MANUAL_INVOICE_INVALID: línea %: elegí la variante de %.', v_position, v_product.nombre;
        end if;
        v_items := v_items || jsonb_build_object(
          'position', v_position, 'kind', 'catalog', 'product_id', v_product.id, 'variant_id', v_variant_id,
          'description', public.manual_invoice_text(v_product.nombre, 240),
          'variant_name', public.manual_invoice_text(v_variant_name, 160),
          'sku', left(coalesce(v_variant_sku, v_product.sku), 120),
          'quantity', v_quantity, 'unit_price', v_unit, 'discount_amount', v_discount, 'line_total', v_line);
      elsif v_item ->> 'kind' = 'custom' then
        v_description := public.manual_invoice_text(v_item ->> 'description', 240);
        if v_description is null then
          raise exception 'MANUAL_INVOICE_INVALID: línea %: describí el concepto.', v_position;
        end if;
        v_items := v_items || jsonb_build_object(
          'position', v_position, 'kind', 'custom', 'description', v_description,
          'quantity', v_quantity, 'unit_price', v_unit, 'discount_amount', v_discount, 'line_total', v_line);
      else
        raise exception 'MANUAL_INVOICE_INVALID: línea %: tipo de línea inválido.', v_position;
      end if;
      v_subtotal := v_subtotal + v_quantity * v_unit;
      v_discount_total := v_discount_total + v_discount;
    end loop;
  else
    begin
      select array_agg(distinct value::uuid) into v_ids
      from jsonb_array_elements_text(p_payload -> 'external_sale_ids');
    exception when others then
      raise exception 'MANUAL_INVOICE_INVALID: la selección de ventas no es válida.';
    end;
    if v_ids is null or cardinality(v_ids) = 0 or cardinality(v_ids) > 200 then
      raise exception 'MANUAL_INVOICE_INVALID: elegí entre 1 y 200 ventas registradas.';
    end if;
    for v_sale in
      select s.* from public.external_sales s where s.id = any(v_ids) order by s.sale_number
    loop
      v_position := v_position + 1;
      if v_sale.status = 'reversed' then
        raise exception 'MANUAL_INVOICE_INVALID: la venta VE-% está anulada.', v_sale.sale_number;
      end if;
      if v_sale.gross_amount <= 0 then
        raise exception 'MANUAL_INVOICE_INVALID: la venta VE-% no tiene importe a facturar.', v_sale.sale_number;
      end if;
      if exists (
        select 1 from public.manual_invoice_items i join public.manual_invoices m on m.id = i.manual_invoice_id
        where i.external_sale_id = v_sale.id and m.status <> 'discarded'
          and (p_exclude_invoice is null or m.id <> p_exclude_invoice)
      ) then
        raise exception 'MANUAL_INVOICE_INVALID: la venta VE-% ya tiene una factura manual.', v_sale.sale_number;
      end if;
      -- Precio unitario redondeado hacia arriba al centavo; la diferencia es
      -- un descuento: el total facturado es exactamente el precio final.
      v_unit := ceil(v_sale.gross_amount * 100 / v_sale.quantity) / 100;
      v_discount := v_sale.quantity * v_unit - v_sale.gross_amount;
      v_items := v_items || jsonb_build_object(
        'position', v_position, 'kind', 'external_sale', 'external_sale_id', v_sale.id,
        'product_id', v_sale.product_id, 'variant_id', v_sale.variant_id,
        'description', public.manual_invoice_text(v_sale.product_name, 240), 'sku', left(v_sale.sku, 120),
        'quantity', v_sale.quantity, 'unit_price', v_unit, 'discount_amount', v_discount,
        'line_total', v_sale.gross_amount, 'sale_number', v_sale.sale_number, 'external_sale_version', v_sale.version);
      v_subtotal := v_subtotal + v_sale.quantity * v_unit;
      v_discount_total := v_discount_total + v_discount;
    end loop;
    if v_position <> cardinality(v_ids) then
      raise exception 'MANUAL_INVOICE_INVALID: alguna de las ventas elegidas ya no existe.';
    end if;
  end if;

  if v_subtotal - v_discount_total <= 0 then
    raise exception 'MANUAL_INVOICE_INVALID: el total de la factura debe ser mayor a cero.';
  end if;
  v_receiver_error := public.arca_fiscal_receiver_error(v_doc_type, v_doc_number, v_name, v_vat,
    v_subtotal - v_discount_total);
  if v_receiver_error is not null then
    raise exception 'MANUAL_INVOICE_RECEIVER: %', v_receiver_error;
  end if;

  v_header := jsonb_build_object(
    'sale_mode', v_mode, 'stock_effect', v_stock, 'sale_date', v_sale_date,
    'channel', p_payload ->> 'channel',
    'channel_label', public.manual_invoice_text(p_payload ->> 'channel_label', 80),
    'payment_method', p_payload ->> 'payment_method',
    'payment_label', public.manual_invoice_text(p_payload ->> 'payment_label', 80),
    'notes', public.manual_invoice_text(p_payload ->> 'notes', 1000),
    'receiver_doc_type', v_doc_type, 'receiver_doc_number', v_doc_number, 'receiver_name', v_name,
    'receiver_vat_condition', v_vat, 'receiver_email', v_email,
    'include_address', v_include_address,
    'address_street', case when v_include_address then public.manual_invoice_text(v_address ->> 'street', 160) end,
    'address_number', case when v_include_address then public.manual_invoice_text(v_address ->> 'number', 20) end,
    'address_floor', case when v_include_address then public.manual_invoice_text(v_address ->> 'floor', 20) end,
    'address_apartment', case when v_include_address then public.manual_invoice_text(v_address ->> 'apartment', 20) end,
    'address_locality', case when v_include_address then public.manual_invoice_text(v_address ->> 'locality', 120) end,
    'address_province', case when v_include_address then public.manual_invoice_text(v_address ->> 'province', 80) end,
    'address_postal_code', case when v_include_address then public.manual_invoice_text(v_address ->> 'postal_code', 12) end,
    'subtotal', v_subtotal, 'discount_total', v_discount_total, 'total', v_subtotal - v_discount_total);
  return jsonb_build_object('header', v_header, 'items', v_items);
end;
$$;

create or replace function public.manual_invoice_write_items(p_invoice_id uuid, p_items jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  delete from public.manual_invoice_items where manual_invoice_id = p_invoice_id;
  insert into public.manual_invoice_items (manual_invoice_id, position, kind, product_id, variant_id,
    external_sale_id, external_sale_version, description, variant_name, sku, quantity, unit_price, discount_amount, line_total)
  select p_invoice_id, (i ->> 'position')::smallint, i ->> 'kind', nullif(i ->> 'product_id', '')::bigint,
    nullif(i ->> 'variant_id', '')::bigint, nullif(i ->> 'external_sale_id', '')::uuid,
    nullif(i ->> 'external_sale_version', '')::integer, i ->> 'description',
    nullif(i ->> 'variant_name', ''), nullif(i ->> 'sku', ''), (i ->> 'quantity')::integer,
    (i ->> 'unit_price')::numeric, (i ->> 'discount_amount')::numeric, (i ->> 'line_total')::numeric
  from jsonb_array_elements(p_items) i;
end;
$$;

-- ---------------------------------------------------------------------------
-- 5. Borrador
-- ---------------------------------------------------------------------------

-- p_id null: crea (idempotente por clave). Con p_id: reemplaza un borrador
-- con control de versión.
create or replace function public.save_manual_invoice_draft(
  p_id uuid,
  p_payload jsonb,
  p_actor_id uuid,
  p_idempotency_key text,
  p_expected_version integer
)
returns public.manual_invoices
language plpgsql
security definer
set search_path = public
as $$
declare
  v_invoice public.manual_invoices%rowtype;
  v_prepared jsonb;
  v_h jsonb;
  v_hash text := md5(coalesce(p_payload, 'null'::jsonb)::text);
begin
  perform public.external_sale_require_admin(p_actor_id);

  if p_id is null then
    if p_idempotency_key is null or length(p_idempotency_key) not between 8 and 240 then
      raise exception 'IDEMPOTENCY_KEY_INVALID';
    end if;
    perform pg_advisory_xact_lock(hashtext('manual-invoice-draft'), hashtext(p_idempotency_key));
    select * into v_invoice from public.manual_invoices where draft_idempotency_key = p_idempotency_key;
    if found then
      if v_invoice.draft_request_hash <> v_hash or v_invoice.created_by is distinct from p_actor_id then
        raise exception 'IDEMPOTENCY_PAYLOAD_MISMATCH';
      end if;
      return v_invoice;
    end if;
  else
    select * into v_invoice from public.manual_invoices where id = p_id for update;
    if not found then raise exception 'MANUAL_INVOICE_NOT_FOUND'; end if;
    if v_invoice.status <> 'draft' then raise exception 'MANUAL_INVOICE_NOT_DRAFT'; end if;
    if p_expected_version is distinct from v_invoice.version then raise exception 'MANUAL_INVOICE_VERSION_CONFLICT'; end if;
  end if;

  v_prepared := public.manual_invoice_prepare(p_payload, p_id);
  v_h := v_prepared -> 'header';

  if p_id is null then
    insert into public.manual_invoices (
      sale_mode, stock_effect, sale_date, channel, channel_label, payment_method, payment_label, notes,
      receiver_doc_type, receiver_doc_number, receiver_name, receiver_vat_condition, receiver_email,
      include_address, address_street, address_number, address_floor, address_apartment,
      address_locality, address_province, address_postal_code, subtotal, discount_total, total,
      draft_idempotency_key, draft_request_hash, created_by, updated_by
    ) values (
      v_h ->> 'sale_mode', v_h ->> 'stock_effect', (v_h ->> 'sale_date')::date, v_h ->> 'channel',
      v_h ->> 'channel_label', v_h ->> 'payment_method', v_h ->> 'payment_label', v_h ->> 'notes',
      (v_h ->> 'receiver_doc_type')::smallint, (v_h ->> 'receiver_doc_number')::bigint, v_h ->> 'receiver_name',
      (v_h ->> 'receiver_vat_condition')::smallint, v_h ->> 'receiver_email', (v_h ->> 'include_address')::boolean,
      v_h ->> 'address_street', v_h ->> 'address_number', v_h ->> 'address_floor', v_h ->> 'address_apartment',
      v_h ->> 'address_locality', v_h ->> 'address_province', v_h ->> 'address_postal_code',
      (v_h ->> 'subtotal')::numeric, (v_h ->> 'discount_total')::numeric, (v_h ->> 'total')::numeric,
      p_idempotency_key, v_hash, p_actor_id, p_actor_id
    ) returning * into v_invoice;
    perform public.manual_invoice_write_items(v_invoice.id, v_prepared -> 'items');
    perform public.manual_invoice_event(v_invoice.id, null, 'admin', p_actor_id, 'draft_created',
      jsonb_build_object('total', v_invoice.total, 'saleMode', v_invoice.sale_mode));
    perform public.manual_invoice_audit('INSERT', v_invoice, p_actor_id, 'manual_invoice_draft', null);
  else
    update public.manual_invoices set
      sale_mode = v_h ->> 'sale_mode', stock_effect = v_h ->> 'stock_effect',
      sale_date = (v_h ->> 'sale_date')::date, channel = v_h ->> 'channel', channel_label = v_h ->> 'channel_label',
      payment_method = v_h ->> 'payment_method', payment_label = v_h ->> 'payment_label', notes = v_h ->> 'notes',
      receiver_doc_type = (v_h ->> 'receiver_doc_type')::smallint,
      receiver_doc_number = (v_h ->> 'receiver_doc_number')::bigint, receiver_name = v_h ->> 'receiver_name',
      receiver_vat_condition = (v_h ->> 'receiver_vat_condition')::smallint, receiver_email = v_h ->> 'receiver_email',
      include_address = (v_h ->> 'include_address')::boolean, address_street = v_h ->> 'address_street',
      address_number = v_h ->> 'address_number', address_floor = v_h ->> 'address_floor',
      address_apartment = v_h ->> 'address_apartment', address_locality = v_h ->> 'address_locality',
      address_province = v_h ->> 'address_province', address_postal_code = v_h ->> 'address_postal_code',
      subtotal = (v_h ->> 'subtotal')::numeric, discount_total = (v_h ->> 'discount_total')::numeric,
      total = (v_h ->> 'total')::numeric, version = version + 1, updated_by = p_actor_id
    where id = p_id
    returning * into v_invoice;
    perform public.manual_invoice_write_items(v_invoice.id, v_prepared -> 'items');
    perform public.manual_invoice_event(v_invoice.id, null, 'admin', p_actor_id, 'draft_updated',
      jsonb_build_object('total', v_invoice.total, 'version', v_invoice.version));
  end if;
  return v_invoice;
end;
$$;

-- ---------------------------------------------------------------------------
-- 6. Confirmación: registra la venta (con o sin stock) y congela todo
-- ---------------------------------------------------------------------------

create or replace function public.confirm_manual_invoice(
  p_id uuid,
  p_actor_id uuid,
  p_expected_version integer,
  p_expected_total numeric
)
returns public.manual_invoices
language plpgsql
security definer
set search_path = public
as $$
declare
  v_invoice public.manual_invoices%rowtype;
  v_item public.manual_invoice_items%rowtype;
  v_prepared jsonb;
  v_input public.external_sales%rowtype;
  v_sale public.external_sales%rowtype;
  v_payload jsonb;
  v_channel text;
  v_channel_label text;
  v_payment_code text;
  v_payment_label text;
  v_customer text;
  v_reference text;
  v_need record;
  v_available integer;
  v_hashes text[] := '{}';
begin
  perform public.external_sale_require_admin(p_actor_id);
  select * into v_invoice from public.manual_invoices where id = p_id for update;
  if not found then raise exception 'MANUAL_INVOICE_NOT_FOUND'; end if;
  -- Idempotente: confirmar dos veces devuelve la misma factura confirmada.
  if v_invoice.status in ('pending', 'processing', 'error', 'authorized') then return v_invoice; end if;
  if v_invoice.status <> 'draft' then raise exception 'MANUAL_INVOICE_NOT_DRAFT'; end if;
  if p_expected_version is distinct from v_invoice.version then raise exception 'MANUAL_INVOICE_VERSION_CONFLICT'; end if;
  if p_expected_total is null or round(p_expected_total, 2) <> v_invoice.total then
    raise exception 'MANUAL_INVOICE_TOTAL_MISMATCH';
  end if;

  if v_invoice.sale_mode = 'existing_sale' then
    -- Bloquea las ventas y vuelve a calcular: si alguna cambió o se anuló
    -- desde el borrador, no se factura lo que el Admin no vio.
    perform 1 from public.external_sales s
    where s.id in (select i.external_sale_id from public.manual_invoice_items i where i.manual_invoice_id = p_id)
    order by s.id for update;
    v_prepared := public.manual_invoice_prepare(jsonb_build_object(
      'sale_mode', 'existing_sale', 'stock_effect', 'none', 'sale_date', v_invoice.sale_date,
      'channel', v_invoice.channel, 'payment_method', v_invoice.payment_method,
      'receiver', jsonb_build_object('doc_type', v_invoice.receiver_doc_type, 'doc_number', v_invoice.receiver_doc_number,
        'name', v_invoice.receiver_name, 'vat_condition', v_invoice.receiver_vat_condition),
      'external_sale_ids', (select jsonb_agg(i.external_sale_id) from public.manual_invoice_items i where i.manual_invoice_id = p_id)
    ), p_id);
    -- Cada venta debe coincidir exactamente con lo que mostró el borrador:
    -- versión, cantidad, precio unitario, descuento e importe.
    if ((v_prepared -> 'header' ->> 'total')::numeric) <> v_invoice.total
       or jsonb_array_length(v_prepared -> 'items') <> (select count(*) from public.manual_invoice_items where manual_invoice_id = p_id)
       or exists (
         select 1
         from public.manual_invoice_items i
         left join jsonb_array_elements(v_prepared -> 'items') p
           on (p ->> 'external_sale_id')::uuid = i.external_sale_id
         where i.manual_invoice_id = p_id
           and (p is null
             or (p ->> 'external_sale_version')::integer is distinct from i.external_sale_version
             or (p ->> 'quantity')::integer <> i.quantity
             or (p ->> 'unit_price')::numeric <> i.unit_price
             or (p ->> 'discount_amount')::numeric <> i.discount_amount
             or (p ->> 'line_total')::numeric <> i.line_total)
       ) then
      raise exception 'MANUAL_INVOICE_SALE_CHANGED';
    end if;
  else
    v_channel := case v_invoice.channel when 'in_person' then 'direct' when 'whatsapp' then 'whatsapp'
      when 'instagram' then 'instagram' else 'other' end;
    v_channel_label := case v_invoice.channel when 'mercadolibre' then 'Mercado Libre'
      when 'other' then coalesce(v_invoice.channel_label, 'Otro') else null end;
    v_payment_code := case v_invoice.payment_method when 'cash' then 'cash' when 'transfer' then 'transfer'
      when 'debit_card' then 'card' when 'credit_card' then 'card' else 'other' end;
    v_payment_label := case v_invoice.payment_method when 'cash' then 'Efectivo' when 'transfer' then 'Transferencia'
      when 'debit_card' then 'Tarjeta de débito' when 'credit_card' then 'Tarjeta de crédito'
      else coalesce(v_invoice.payment_label, 'Otro') end;
    v_customer := coalesce(v_invoice.receiver_name, 'Consumidor final');
    v_reference := 'FM-' || lpad(v_invoice.invoice_code::text, 6, '0');

    -- Orden de locks igual que las ventas externas: huellas -> productos.
    for v_item in select * from public.manual_invoice_items where manual_invoice_id = p_id order by position loop
      -- Las filas se crean sin SKU (el producto se vincula por id).
      v_hashes := v_hashes || public.external_sale_content_hash(v_invoice.sale_date,
        null, v_customer, v_item.quantity, v_item.line_total);
    end loop;
    perform public.external_sale_lock_content_hashes(v_hashes);
    perform public.external_sale_lock_products(array(
      select i.product_id from public.manual_invoice_items i
      where i.manual_invoice_id = p_id and i.product_id is not null));

    if v_invoice.stock_effect = 'consume' then
      for v_need in
        select i.product_id, i.variant_id, sum(i.quantity)::integer as quantity, min(i.description) as description
        from public.manual_invoice_items i
        where i.manual_invoice_id = p_id and i.kind = 'catalog'
        group by i.product_id, i.variant_id
      loop
        v_available := public.external_sale_available_units(v_need.product_id, v_need.variant_id);
        if v_need.quantity > coalesce(v_available, 0) then
          raise exception 'EXTERNAL_SALE_STOCK_UNAVAILABLE: % tiene % unidades disponibles (descontando reservas web) y la factura pide %.',
            v_need.description, greatest(coalesce(v_available, 0), 0), v_need.quantity;
        end if;
      end loop;
    end if;

    perform public.external_sale_begin_write(p_actor_id);
    for v_item in select * from public.manual_invoice_items where manual_invoice_id = p_id order by position loop
      v_payload := jsonb_build_object(
        'sale_date', v_invoice.sale_date, 'quantity', v_item.quantity, 'gross_amount', v_item.line_total,
        'customer_name', v_customer, 'channel', v_channel, 'channel_label', v_channel_label,
        'payment_method_code', v_payment_code, 'payment_method', v_payment_label,
        'reference', v_reference, 'notes', 'Factura manual ' || v_reference, 'status', 'completed',
        'product_id', v_item.product_id, 'variant_id', v_item.variant_id,
        'product_name', v_item.description || coalesce(' · ' || v_item.variant_name, ''));
      if v_item.kind = 'catalog' then
        -- Misma validación que el alta manual de Ventas externas.
        v_input := public.external_sale_prepare(v_payload, v_invoice.stock_effect, true);
      else
        -- Concepto personalizado: sin producto, nunca mueve stock.
        v_input := null;
        v_input.sale_date := v_invoice.sale_date;
        v_input.quantity := v_item.quantity;
        v_input.gross_amount := v_item.line_total;
        v_input.unit_price := round(v_item.line_total / v_item.quantity, 2);
        v_input.unit_cost := 0;
        v_input.fee_type := 'amount';
        v_input.fee_value := 0;
        v_input.fee_amount := 0;
        v_input.shipping_amount := 0;
        v_input.other_expense_amount := 0;
        v_input.net_amount := v_item.line_total;
        v_input.product_name := v_item.description;
        v_input.payment_method := v_payment_label;
        v_input.payment_method_code := v_payment_code;
        v_input.reference := v_reference;
        v_input.customer_name := v_customer;
        v_input.notes := 'Factura manual ' || v_reference;
        v_input.channel := v_channel;
        v_input.channel_label := v_channel_label;
        v_input.status := 'completed';
        v_input.stock_effect := 'none';
      end if;
      insert into public.external_sales (
        sale_date, product_id, variant_id, product_name, sku, quantity, unit_price, unit_cost,
        gross_amount, fee_type, fee_value, fee_amount, shipping_amount, other_expense_amount,
        net_amount, payment_method, payment_method_code, reference, customer_name, notes,
        channel, channel_label, status, declared_profit, stock_effect, origin,
        created_by, updated_by, creation_idempotency_key, creation_request
      ) values (
        v_input.sale_date, v_input.product_id, v_input.variant_id, v_input.product_name, v_input.sku,
        v_input.quantity, v_input.unit_price, v_input.unit_cost, v_input.gross_amount,
        v_input.fee_type, v_input.fee_value, v_input.fee_amount, v_input.shipping_amount,
        v_input.other_expense_amount, v_input.net_amount, v_input.payment_method,
        v_input.payment_method_code, v_input.reference, v_input.customer_name, v_input.notes,
        v_input.channel, v_input.channel_label, v_input.status, null, v_input.stock_effect, 'manual',
        p_actor_id, p_actor_id, 'manual-invoice:' || p_id || ':' || v_item.position, v_payload
      ) returning * into v_sale;
      perform public.external_sale_write_audit('INSERT', v_sale.id::text, p_actor_id, null,
        public.external_sale_audit_payload(v_sale)
          || jsonb_build_object('scope', 'external_sale_create', 'manualInvoiceId', p_id));
      update public.manual_invoice_items set external_sale_id = v_sale.id where id = v_item.id;
    end loop;
    perform public.external_sale_end_write();
  end if;

  update public.manual_invoices
  set status = 'pending', confirmed_at = clock_timestamp(), confirmed_by = p_actor_id, updated_by = p_actor_id
  where id = p_id
  returning * into v_invoice;
  perform public.manual_invoice_event(p_id, null, 'admin', p_actor_id, 'confirmed',
    jsonb_build_object('total', v_invoice.total, 'saleMode', v_invoice.sale_mode, 'stockEffect', v_invoice.stock_effect,
      'externalSales', (select jsonb_agg(i.external_sale_id order by i.position) from public.manual_invoice_items i where i.manual_invoice_id = p_id)));
  perform public.manual_invoice_audit('UPDATE', v_invoice, p_actor_id, 'manual_invoice_confirm', null);
  return v_invoice;
end;
$$;

-- Corrección del receptor mientras ARCA no recibió ningún número (p. ej.
-- ARCA rechazó el documento). Detalle e importes siguen congelados.
create or replace function public.update_manual_invoice_receiver(
  p_id uuid, p_actor_id uuid, p_receiver jsonb, p_include_address boolean, p_address jsonb, p_reason text
)
returns public.manual_invoices
language plpgsql
security definer
set search_path = public
as $$
declare
  v_invoice public.manual_invoices%rowtype;
  v_before jsonb;
  v_prepared jsonb;
  v_h jsonb;
  v_reason text := public.manual_invoice_text(p_reason, 500);
begin
  perform public.external_sale_require_admin(p_actor_id);
  if v_reason is null or length(v_reason) < 5 then raise exception 'MANUAL_INVOICE_REASON_REQUIRED'; end if;
  select * into v_invoice from public.manual_invoices where id = p_id for update;
  if not found then raise exception 'MANUAL_INVOICE_NOT_FOUND'; end if;
  if v_invoice.status not in ('pending', 'error') or v_invoice.requested_number is not null or v_invoice.cae is not null then
    raise exception 'MANUAL_INVOICE_RECEIVER_LOCKED';
  end if;
  -- Valida el receptor con las mismas reglas, usando el total congelado.
  v_prepared := public.manual_invoice_prepare(jsonb_build_object(
    'sale_mode', 'new_sale', 'stock_effect', 'none', 'sale_date', v_invoice.sale_date,
    'channel', v_invoice.channel, 'payment_method', v_invoice.payment_method,
    'receiver', p_receiver, 'include_address', coalesce(p_include_address, false), 'address', p_address,
    'items', jsonb_build_array(jsonb_build_object('kind', 'custom', 'description', 'validación',
      'quantity', 1, 'unit_price', v_invoice.total, 'discount_amount', 0))
  ), p_id);
  v_h := v_prepared -> 'header';
  v_before := jsonb_build_object('docType', v_invoice.receiver_doc_type, 'docNumber', v_invoice.receiver_doc_number,
    'name', v_invoice.receiver_name, 'vatCondition', v_invoice.receiver_vat_condition, 'email', v_invoice.receiver_email,
    'includeAddress', v_invoice.include_address);
  update public.manual_invoices set
    receiver_doc_type = (v_h ->> 'receiver_doc_type')::smallint,
    receiver_doc_number = (v_h ->> 'receiver_doc_number')::bigint, receiver_name = v_h ->> 'receiver_name',
    receiver_vat_condition = (v_h ->> 'receiver_vat_condition')::smallint, receiver_email = v_h ->> 'receiver_email',
    include_address = (v_h ->> 'include_address')::boolean, address_street = v_h ->> 'address_street',
    address_number = v_h ->> 'address_number', address_floor = v_h ->> 'address_floor',
    address_apartment = v_h ->> 'address_apartment', address_locality = v_h ->> 'address_locality',
    address_province = v_h ->> 'address_province', address_postal_code = v_h ->> 'address_postal_code',
    block_reason = null, version = version + 1, updated_by = p_actor_id
  where id = p_id
  returning * into v_invoice;
  perform public.manual_invoice_event(p_id, null, 'admin', p_actor_id, 'receiver_updated',
    jsonb_build_object('before', v_before, 'reason', v_reason));
  perform public.manual_invoice_audit('UPDATE', v_invoice, p_actor_id, 'manual_invoice_receiver', v_before);
  return v_invoice;
end;
$$;

-- Descarta un borrador, o una factura confirmada que nunca llegó a ARCA. La
-- venta registrada (si la hubo) queda registrada y puede facturarse después.
create or replace function public.discard_manual_invoice(p_id uuid, p_actor_id uuid, p_reason text)
returns public.manual_invoices
language plpgsql
security definer
set search_path = public
as $$
declare
  v_invoice public.manual_invoices%rowtype;
  v_reason text := public.manual_invoice_text(p_reason, 500);
begin
  perform public.external_sale_require_admin(p_actor_id);
  if v_reason is null or length(v_reason) < 5 then raise exception 'MANUAL_INVOICE_REASON_REQUIRED'; end if;
  select * into v_invoice from public.manual_invoices where id = p_id for update;
  if not found then raise exception 'MANUAL_INVOICE_NOT_FOUND'; end if;
  if v_invoice.status = 'discarded' then return v_invoice; end if;
  if v_invoice.status not in ('draft', 'pending', 'error') or v_invoice.requested_number is not null
     or v_invoice.cae is not null then
    raise exception 'MANUAL_INVOICE_NOT_DISCARDABLE';
  end if;
  update public.manual_invoices
  set status = 'discarded', discarded_at = clock_timestamp(), discarded_by = p_actor_id, discard_reason = v_reason,
      updated_by = p_actor_id
  where id = p_id
  returning * into v_invoice;
  perform public.manual_invoice_event(p_id, null, 'admin', p_actor_id, 'discarded', jsonb_build_object('reason', v_reason));
  perform public.manual_invoice_audit('UPDATE', v_invoice, p_actor_id, 'manual_invoice_discard', null);
  return v_invoice;
end;
$$;

-- ---------------------------------------------------------------------------
-- 7. Emisión de la Factura C (máquina de estados, igual que los pedidos)
-- ---------------------------------------------------------------------------

create or replace function public.claim_manual_invoice(p_id uuid, p_lease interval default interval '10 minutes')
returns public.manual_invoices
language plpgsql
security definer
set search_path = public
as $$
declare
  v_invoice public.manual_invoices%rowtype;
  v_now timestamptz := clock_timestamp();
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;
  -- El mismo lock que claim_arca_invoice: una sola Factura C en curso.
  perform pg_advisory_xact_lock(hashtext('beyonix-arca-invoice-processing'));

  select * into v_invoice from public.manual_invoices where id = p_id for update;
  if not found then raise exception 'MANUAL_INVOICE_NOT_FOUND'; end if;
  if v_invoice.status = 'authorized' then raise exception 'MANUAL_INVOICE_ALREADY_AUTHORIZED'; end if;
  if v_invoice.status = 'draft' then raise exception 'MANUAL_INVOICE_NOT_CONFIRMED'; end if;
  if v_invoice.status = 'discarded' then raise exception 'MANUAL_INVOICE_DISCARDED'; end if;
  if v_invoice.status = 'processing' and v_invoice.processing_started_at > v_now - p_lease then
    raise exception 'MANUAL_INVOICE_ALREADY_PROCESSING';
  end if;
  if exists (
    select 1 from public.ordenes o
    where o.invoice_status = 'processing' and o.invoice_processing_started_at > v_now - p_lease
  ) or exists (
    select 1 from public.manual_invoices m
    where m.id <> p_id and m.status = 'processing' and m.processing_started_at > v_now - p_lease
  ) then
    raise exception 'INVOICE_PROCESSING_IN_PROGRESS';
  end if;

  update public.manual_invoices
  set status = 'processing', processing_started_at = v_now, last_attempt_at = v_now,
      invoice_attempts = invoice_attempts + 1
  where id = p_id
  returning * into v_invoice;
  perform public.manual_invoice_event(p_id, null, 'system', null, 'arca_attempt_started',
    jsonb_build_object('attempt', v_invoice.invoice_attempts,
      'reconciling', v_invoice.requested_number is not null, 'requestedNumber', v_invoice.requested_number));
  return v_invoice;
end;
$$;

create or replace function public.record_manual_invoice_request(
  p_id uuid, p_point integer, p_type integer, p_number bigint, p_total numeric, p_date text, p_environment text
)
returns public.manual_invoices
language plpgsql
security definer
set search_path = public
as $$
declare
  v_invoice public.manual_invoices%rowtype;
  v_error text;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;
  if p_point is null or p_point <= 0 or p_type is distinct from 11 or p_number is null or p_number <= 0
     or p_total is null or p_total <= 0 or coalesce(p_date, '') !~ '^\d{8}$'
     or p_environment is null or p_environment not in ('homologation', 'production') then
    raise exception 'INVALID_INVOICE_REQUEST';
  end if;

  select * into v_invoice from public.manual_invoices where id = p_id for update;
  if not found or v_invoice.status is distinct from 'processing' then raise exception 'INVOICE_NOT_PROCESSING'; end if;
  if v_invoice.requested_number is not null then
    if v_invoice.requested_point = p_point and v_invoice.requested_type = p_type
       and v_invoice.requested_number = p_number and v_invoice.arca_environment = p_environment then
      return v_invoice;
    end if;
    raise exception 'INVOICE_REQUEST_PENDING_RECONCILIATION';
  end if;
  if round(p_total, 2) <> v_invoice.total then raise exception 'INVOICE_TOTAL_MISMATCH'; end if;
  v_error := public.arca_fiscal_receiver_error(v_invoice.receiver_doc_type, v_invoice.receiver_doc_number,
    v_invoice.receiver_name, v_invoice.receiver_vat_condition, v_invoice.total);
  if v_error is not null then raise exception '%', v_error; end if;

  perform public.arca_voucher_number_lock(p_environment, p_point, p_type, p_number);
  if public.arca_invoice_number_taken(p_environment, p_point, p_type, p_number, null, p_id) then
    raise exception 'INVOICE_NUMBER_ALREADY_REQUESTED';
  end if;

  update public.manual_invoices
  set requested_point = p_point, requested_type = p_type, requested_number = p_number,
      requested_total = round(p_total, 2), requested_date = p_date, requested_at = clock_timestamp(),
      arca_environment = p_environment
  where id = p_id
  returning * into v_invoice;
  perform public.manual_invoice_event(p_id, null, 'system', null, 'arca_number_requested',
    jsonb_build_object('point', p_point, 'number', p_number, 'environment', p_environment, 'date', p_date,
      'total', v_invoice.total));
  return v_invoice;
exception
  when unique_violation then
    raise exception 'INVOICE_NUMBER_ALREADY_REQUESTED';
end;
$$;

create or replace function public.complete_manual_invoice(
  p_id uuid, p_point integer, p_type integer, p_number bigint, p_cae text, p_cae_due date,
  p_issued_at timestamptz, p_reconciled boolean, p_environment text
)
returns public.manual_invoices
language plpgsql
security definer
set search_path = public
as $$
declare
  v_invoice public.manual_invoices%rowtype;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;
  if coalesce(btrim(p_cae), '') = '' or p_cae_due is null or p_number is null
     or p_environment is null or p_environment not in ('homologation', 'production') then
    raise exception 'INVALID_INVOICE_AUTHORIZATION';
  end if;
  select * into v_invoice from public.manual_invoices where id = p_id for update;
  if not found then raise exception 'MANUAL_INVOICE_NOT_FOUND'; end if;
  if v_invoice.status = 'authorized' then
    if v_invoice.cae = p_cae and v_invoice.voucher_number = p_number and v_invoice.voucher_point = p_point
       and v_invoice.arca_environment = p_environment then
      return v_invoice;
    end if;
    raise exception 'INVOICE_ALREADY_AUTHORIZED_WITH_OTHER_VOUCHER';
  end if;
  if v_invoice.requested_number is distinct from p_number or v_invoice.requested_point is distinct from p_point
     or v_invoice.requested_type is distinct from p_type or v_invoice.arca_environment is distinct from p_environment then
    raise exception 'INVOICE_AUTHORIZATION_DOES_NOT_MATCH_REQUEST';
  end if;

  update public.manual_invoices
  set status = 'authorized', voucher_point = p_point, voucher_type = p_type, voucher_number = p_number,
      cae = p_cae, cae_due = p_cae_due, authorized_at = coalesce(p_issued_at, clock_timestamp()),
      reconciled = coalesce(p_reconciled, false), invoice_error = null, block_reason = null,
      processing_started_at = null
  where id = p_id
  returning * into v_invoice;
  perform public.manual_invoice_event(p_id, null, 'system', null, 'arca_authorized',
    jsonb_build_object('point', p_point, 'number', p_number, 'cae', p_cae, 'caeDue', p_cae_due,
      'reconciled', p_reconciled, 'environment', p_environment));
  return v_invoice;
end;
$$;

create or replace function public.fail_manual_invoice_attempt(p_id uuid, p_error text, p_release_request boolean)
returns public.manual_invoices
language plpgsql
security definer
set search_path = public
as $$
declare
  v_invoice public.manual_invoices%rowtype;
  v_message text := left(coalesce(nullif(btrim(p_error), ''), 'Error de facturación.'), 1000);
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;
  select * into v_invoice from public.manual_invoices where id = p_id for update;
  if not found then raise exception 'MANUAL_INVOICE_NOT_FOUND'; end if;
  if v_invoice.status is distinct from 'processing' then return v_invoice; end if;
  update public.manual_invoices
  set status = 'error', invoice_error = v_message, processing_started_at = null,
      requested_point = case when p_release_request then null else requested_point end,
      requested_type = case when p_release_request then null else requested_type end,
      requested_number = case when p_release_request then null else requested_number end,
      requested_total = case when p_release_request then null else requested_total end,
      requested_date = case when p_release_request then null else requested_date end,
      requested_at = case when p_release_request then null else requested_at end,
      arca_environment = case when p_release_request then null else arca_environment end
  where id = p_id
  returning * into v_invoice;
  perform public.manual_invoice_event(p_id, null, 'system', null, 'arca_attempt_failed',
    jsonb_build_object('error', v_message, 'requestReleased', coalesce(p_release_request, false),
      'pendingReconciliation', v_invoice.requested_number, 'environment', v_invoice.arca_environment,
      'attempt', v_invoice.invoice_attempts));
  return v_invoice;
end;
$$;

create or replace function public.block_manual_invoice_attempt(p_id uuid, p_reason text, p_error text)
returns public.manual_invoices
language plpgsql
security definer
set search_path = public
as $$
declare
  v_invoice public.manual_invoices%rowtype;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;
  if p_reason is null or p_reason not in ('fiscal_data_invalid', 'reconciliation_conflict') then
    raise exception 'INVALID_INVOICE_BLOCK_REASON';
  end if;
  select * into v_invoice from public.manual_invoices where id = p_id for update;
  if not found then raise exception 'MANUAL_INVOICE_NOT_FOUND'; end if;
  if v_invoice.status is distinct from 'processing' then return v_invoice; end if;
  -- Nunca libera un número pedido.
  update public.manual_invoices
  set status = 'error', block_reason = p_reason, processing_started_at = null,
      invoice_error = left(coalesce(nullif(btrim(p_error), ''), 'Emisión bloqueada.'), 1000)
  where id = p_id
  returning * into v_invoice;
  perform public.manual_invoice_event(p_id, null, 'system', null, 'arca_blocked',
    jsonb_build_object('reason', p_reason, 'error', left(p_error, 1000),
      'pendingReconciliation', v_invoice.requested_number, 'environment', v_invoice.arca_environment));
  return v_invoice;
end;
$$;

-- ---------------------------------------------------------------------------
-- 8. Nota de Crédito C
-- ---------------------------------------------------------------------------

create or replace function public.create_manual_credit_note(
  p_invoice_id uuid, p_amount numeric, p_reason text, p_actor_id uuid, p_idempotency_key text
)
returns public.manual_credit_notes
language plpgsql
security definer
set search_path = public
as $$
declare
  v_invoice public.manual_invoices%rowtype;
  v_note public.manual_credit_notes%rowtype;
  v_amount numeric := round(p_amount, 2);
  v_reason text := public.manual_invoice_text(p_reason, 500);
  v_hash text := md5(concat_ws('|', p_invoice_id, round(p_amount, 2), public.manual_invoice_text(p_reason, 500)));
  v_used numeric;
begin
  perform public.external_sale_require_admin(p_actor_id);
  if p_idempotency_key is null or length(p_idempotency_key) not between 8 and 240 then
    raise exception 'IDEMPOTENCY_KEY_INVALID';
  end if;
  perform pg_advisory_xact_lock(hashtext('manual-credit-note'), hashtext(p_idempotency_key));
  select * into v_note from public.manual_credit_notes where idempotency_key = p_idempotency_key;
  if found then
    if v_note.request_hash <> v_hash or v_note.created_by is distinct from p_actor_id then
      raise exception 'IDEMPOTENCY_PAYLOAD_MISMATCH';
    end if;
    return v_note;
  end if;
  if v_reason is null or length(v_reason) < 5 then raise exception 'MANUAL_CREDIT_NOTE_REASON_REQUIRED'; end if;
  if v_amount is null or v_amount <= 0 then raise exception 'MANUAL_CREDIT_NOTE_AMOUNT_INVALID'; end if;

  select * into v_invoice from public.manual_invoices where id = p_invoice_id for update;
  if not found then raise exception 'MANUAL_INVOICE_NOT_FOUND'; end if;
  if v_invoice.status <> 'authorized' then raise exception 'MANUAL_INVOICE_NOT_AUTHORIZED'; end if;
  select coalesce(sum(amount), 0) into v_used from public.manual_credit_notes
  where manual_invoice_id = p_invoice_id and status <> 'cancelled';
  if v_used + v_amount > v_invoice.total then
    raise exception 'MANUAL_CREDIT_NOTE_EXCEEDS_INVOICE';
  end if;

  insert into public.manual_credit_notes (manual_invoice_id, amount, reason, receiver_doc_type, receiver_doc_number,
    receiver_name, receiver_vat_condition, idempotency_key, request_hash, created_by)
  values (p_invoice_id, v_amount, v_reason, v_invoice.receiver_doc_type, v_invoice.receiver_doc_number,
    v_invoice.receiver_name, v_invoice.receiver_vat_condition, p_idempotency_key, v_hash, p_actor_id)
  returning * into v_note;
  perform public.manual_invoice_event(p_invoice_id, v_note.id, 'admin', p_actor_id, 'credit_note_created',
    jsonb_build_object('amount', v_amount, 'reason', v_reason, 'remaining', v_invoice.total - v_used - v_amount));
  perform public.manual_invoice_audit('UPDATE', v_invoice, p_actor_id, 'manual_credit_note_create',
    jsonb_build_object('creditNoteId', v_note.id, 'amount', v_amount, 'reason', v_reason));
  return v_note;
end;
$$;

create or replace function public.cancel_manual_credit_note(p_id uuid, p_actor_id uuid, p_reason text)
returns public.manual_credit_notes
language plpgsql
security definer
set search_path = public
as $$
declare
  v_note public.manual_credit_notes%rowtype;
  v_reason text := public.manual_invoice_text(p_reason, 500);
begin
  perform public.external_sale_require_admin(p_actor_id);
  if v_reason is null or length(v_reason) < 5 then raise exception 'MANUAL_INVOICE_REASON_REQUIRED'; end if;
  select * into v_note from public.manual_credit_notes where id = p_id for update;
  if not found then raise exception 'MANUAL_CREDIT_NOTE_NOT_FOUND'; end if;
  if v_note.status = 'cancelled' then return v_note; end if;
  if v_note.status not in ('pending', 'error') or v_note.requested_number is not null then
    raise exception 'MANUAL_CREDIT_NOTE_NOT_CANCELLABLE';
  end if;
  update public.manual_credit_notes
  set status = 'cancelled', cancelled_at = clock_timestamp(), cancelled_by = p_actor_id, cancel_reason = v_reason
  where id = p_id
  returning * into v_note;
  perform public.manual_invoice_event(v_note.manual_invoice_id, p_id, 'admin', p_actor_id, 'credit_note_cancelled',
    jsonb_build_object('reason', v_reason));
  return v_note;
end;
$$;

create or replace function public.claim_manual_credit_note(p_id uuid, p_lease interval default interval '10 minutes')
returns public.manual_credit_notes
language plpgsql
security definer
set search_path = public
as $$
declare
  v_note public.manual_credit_notes%rowtype;
  v_now timestamptz := clock_timestamp();
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtext('beyonix-arca-credit-note-processing'));
  select * into v_note from public.manual_credit_notes where id = p_id for update;
  if not found then raise exception 'MANUAL_CREDIT_NOTE_NOT_FOUND'; end if;
  if v_note.status = 'authorized' then raise exception 'MANUAL_CREDIT_NOTE_ALREADY_AUTHORIZED'; end if;
  if v_note.status = 'cancelled' then raise exception 'MANUAL_CREDIT_NOTE_CANCELLED'; end if;
  if v_note.status = 'processing' and v_note.processing_started_at > v_now - p_lease then
    raise exception 'MANUAL_CREDIT_NOTE_ALREADY_PROCESSING';
  end if;
  -- Una sola NC C en curso en toda la tienda (order_credit_notes_single_processing).
  if exists (select 1 from public.order_credit_notes n where n.status = 'processing')
     or exists (select 1 from public.manual_credit_notes m
                where m.id <> p_id and m.status = 'processing' and m.processing_started_at > v_now - p_lease) then
    raise exception 'CREDIT_NOTE_PROCESSING_IN_PROGRESS';
  end if;
  update public.manual_credit_notes
  set status = 'processing', processing_started_at = v_now, last_attempt_at = v_now, attempts = attempts + 1
  where id = p_id
  returning * into v_note;
  perform public.manual_invoice_event(v_note.manual_invoice_id, p_id, 'system', null, 'credit_note_arca_attempt_started',
    jsonb_build_object('attempt', v_note.attempts, 'reconciling', v_note.requested_number is not null));
  return v_note;
end;
$$;

create or replace function public.record_manual_credit_note_request(
  p_id uuid, p_point integer, p_number bigint, p_total numeric, p_date text, p_environment text
)
returns public.manual_credit_notes
language plpgsql
security definer
set search_path = public
as $$
declare
  v_note public.manual_credit_notes%rowtype;
  v_invoice_environment text;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;
  if p_point is null or p_point <= 0 or p_number is null or p_number <= 0 or p_total is null or p_total <= 0
     or coalesce(p_date, '') !~ '^\d{8}$' or p_environment is null or p_environment not in ('homologation', 'production') then
    raise exception 'INVALID_CREDIT_NOTE_REQUEST';
  end if;
  select * into v_note from public.manual_credit_notes where id = p_id for update;
  if not found or v_note.status is distinct from 'processing' then raise exception 'CREDIT_NOTE_NOT_CLAIMED'; end if;
  if round(p_total, 2) <> v_note.amount then raise exception 'CREDIT_NOTE_AMOUNT_MISMATCH'; end if;
  select arca_environment into v_invoice_environment from public.manual_invoices
  where id = v_note.manual_invoice_id and status = 'authorized';
  if v_invoice_environment is distinct from p_environment then raise exception 'CREDIT_NOTE_ENVIRONMENT_MISMATCH'; end if;
  if v_note.requested_number is not null then
    if v_note.requested_point = p_point and v_note.requested_number = p_number and v_note.arca_environment = p_environment then
      return v_note;
    end if;
    raise exception 'CREDIT_NOTE_REQUEST_PENDING_RECONCILIATION';
  end if;
  perform public.arca_voucher_number_lock(p_environment, p_point, 13, p_number);
  if public.arca_credit_note_number_taken(p_environment, p_point, p_number, null, p_id) then
    raise exception 'CREDIT_NOTE_NUMBER_ALREADY_USED';
  end if;
  update public.manual_credit_notes
  set requested_point = p_point, requested_number = p_number, requested_total = round(p_total, 2),
      requested_date = p_date, requested_at = clock_timestamp(), arca_environment = p_environment
  where id = p_id
  returning * into v_note;
  perform public.manual_invoice_event(v_note.manual_invoice_id, p_id, 'system', null, 'credit_note_number_requested',
    jsonb_build_object('point', p_point, 'number', p_number, 'environment', p_environment, 'date', p_date));
  return v_note;
exception
  when unique_violation then
    raise exception 'CREDIT_NOTE_NUMBER_ALREADY_USED';
end;
$$;

create or replace function public.complete_manual_credit_note(
  p_id uuid, p_point integer, p_number bigint, p_cae text, p_cae_due date, p_authorized_at timestamptz,
  p_reconciled boolean, p_environment text
)
returns public.manual_credit_notes
language plpgsql
security definer
set search_path = public
as $$
declare
  v_note public.manual_credit_notes%rowtype;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;
  if coalesce(btrim(p_cae), '') = '' or p_cae_due is null or p_number is null
     or p_environment is null or p_environment not in ('homologation', 'production') then
    raise exception 'INVALID_CREDIT_NOTE_AUTHORIZATION';
  end if;
  select * into v_note from public.manual_credit_notes where id = p_id for update;
  if not found then raise exception 'MANUAL_CREDIT_NOTE_NOT_FOUND'; end if;
  if v_note.status = 'authorized' then
    if v_note.cae = p_cae and v_note.voucher_number = p_number and v_note.voucher_point = p_point
       and v_note.arca_environment = p_environment then
      return v_note;
    end if;
    raise exception 'CREDIT_NOTE_ALREADY_AUTHORIZED_WITH_OTHER_VOUCHER';
  end if;
  if v_note.requested_number is distinct from p_number or v_note.requested_point is distinct from p_point
     or v_note.arca_environment is distinct from p_environment then
    raise exception 'CREDIT_NOTE_AUTHORIZATION_DOES_NOT_MATCH_REQUEST';
  end if;
  update public.manual_credit_notes
  set status = 'authorized', voucher_point = p_point, voucher_number = p_number, cae = p_cae, cae_due = p_cae_due,
      authorized_at = coalesce(p_authorized_at, clock_timestamp()), reconciled = coalesce(p_reconciled, false),
      error = null, block_reason = null, processing_started_at = null
  where id = p_id
  returning * into v_note;
  perform public.manual_invoice_event(v_note.manual_invoice_id, p_id, 'system', null, 'credit_note_arca_authorized',
    jsonb_build_object('point', p_point, 'number', p_number, 'cae', p_cae, 'reconciled', p_reconciled,
      'environment', p_environment, 'amount', v_note.amount));
  return v_note;
end;
$$;

-- p_outcome: rejected (libera el número) | unknown (conserva para conciliar)
-- | manual_review (bloqueo con número conservado).
create or replace function public.fail_manual_credit_note_attempt(p_id uuid, p_error text, p_outcome text)
returns public.manual_credit_notes
language plpgsql
security definer
set search_path = public
as $$
declare
  v_note public.manual_credit_notes%rowtype;
  v_message text := left(coalesce(nullif(btrim(p_error), ''), 'Error al emitir la nota de crédito.'), 1000);
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;
  if p_outcome is null or p_outcome not in ('rejected', 'unknown', 'manual_review') then
    raise exception 'INVALID_CREDIT_NOTE_OUTCOME';
  end if;
  select * into v_note from public.manual_credit_notes where id = p_id for update;
  if not found then raise exception 'MANUAL_CREDIT_NOTE_NOT_FOUND'; end if;
  if v_note.status is distinct from 'processing' then return v_note; end if;
  update public.manual_credit_notes
  set status = 'error', error = v_message, processing_started_at = null,
      block_reason = case when p_outcome = 'manual_review' then 'reconciliation_conflict' else block_reason end,
      requested_point = case when p_outcome = 'rejected' then null else requested_point end,
      requested_number = case when p_outcome = 'rejected' then null else requested_number end,
      requested_total = case when p_outcome = 'rejected' then null else requested_total end,
      requested_date = case when p_outcome = 'rejected' then null else requested_date end,
      requested_at = case when p_outcome = 'rejected' then null else requested_at end,
      arca_environment = case when p_outcome = 'rejected' then null else arca_environment end
  where id = p_id
  returning * into v_note;
  perform public.manual_invoice_event(v_note.manual_invoice_id, p_id, 'system', null, 'credit_note_arca_attempt_failed',
    jsonb_build_object('outcome', p_outcome, 'error', v_message, 'pendingVoucherNumber', v_note.requested_number,
      'environment', v_note.arca_environment));
  return v_note;
end;
$$;

-- ---------------------------------------------------------------------------
-- 9. Correo: la cola existente, extendida a comprobantes manuales
-- ---------------------------------------------------------------------------

alter table public.arca_voucher_emails
  alter column order_id drop not null,
  add column manual_invoice_id uuid references public.manual_invoices(id) on delete restrict,
  add column manual_credit_note_id uuid references public.manual_credit_notes(id) on delete restrict;

alter table public.arca_voucher_emails drop constraint arca_voucher_emails_kind_check;
alter table public.arca_voucher_emails add constraint arca_voucher_emails_kind_check check (
  (voucher_kind = 'invoice' and order_id is not null and credit_note_id is null
    and manual_invoice_id is null and manual_credit_note_id is null)
  or (voucher_kind = 'credit_note' and order_id is not null and credit_note_id is not null
    and manual_invoice_id is null and manual_credit_note_id is null)
  or (voucher_kind = 'manual_invoice' and order_id is null and credit_note_id is null
    and manual_invoice_id is not null and manual_credit_note_id is null)
  or (voucher_kind = 'manual_credit_note' and order_id is null and credit_note_id is null
    and manual_invoice_id is not null and manual_credit_note_id is not null)
);
create index arca_voucher_emails_manual_invoice_idx on public.arca_voucher_emails (manual_invoice_id)
  where manual_invoice_id is not null;

-- Encolado automático (sólo producción, como los pedidos). Nunca bloquea la
-- autorización: un error queda en warning y lo recupera la reconciliación.
create or replace function public.enqueue_manual_voucher_email(
  p_voucher_key text, p_invoice_id uuid, p_note_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_recipient text;
  v_inserted integer := 0;
begin
  begin
    select receiver_email into v_recipient from public.manual_invoices where id = p_invoice_id;
    insert into public.arca_voucher_emails (voucher_key, order_id, voucher_kind, credit_note_id,
      manual_invoice_id, manual_credit_note_id, recipient, status, next_attempt_at, last_error)
    values (p_voucher_key, null, case when p_note_id is null then 'manual_invoice' else 'manual_credit_note' end,
      null, p_invoice_id, p_note_id, v_recipient,
      case when v_recipient is null then 'skipped' else 'pending' end,
      case when v_recipient is null then null else now() end,
      case when v_recipient is null then 'La factura no tiene un email del receptor.' else null end)
    on conflict (voucher_key) do nothing;
    get diagnostics v_inserted = row_count;
  exception when others then
    raise warning 'ARCA_VOUCHER_EMAIL_ENQUEUE_FAILED %: %', p_voucher_key, sqlerrm;
  end;
  return v_inserted > 0;
end;
$$;

create or replace function public.queue_manual_invoice_email_on_authorization()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.status = 'authorized' and old.status is distinct from 'authorized'
     and new.arca_environment = 'production' then
    perform public.enqueue_manual_voucher_email('manual_invoice:' || new.id, new.id, null);
  end if;
  return null;
end;
$$;

create trigger zz_queue_manual_invoice_email
  after update of status on public.manual_invoices
  for each row execute function public.queue_manual_invoice_email_on_authorization();

create or replace function public.queue_manual_credit_note_email_on_authorization()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.status = 'authorized' and old.status is distinct from 'authorized'
     and new.arca_environment = 'production' then
    perform public.enqueue_manual_voucher_email('manual_credit_note:' || new.id, new.manual_invoice_id, new.id);
  end if;
  return null;
end;
$$;

create trigger zz_queue_manual_credit_note_email
  after update of status on public.manual_credit_notes
  for each row execute function public.queue_manual_credit_note_email_on_authorization();

-- Igual que 20261205123000, con los comprobantes manuales autorizados.
create or replace function public.reconcile_arca_voucher_emails(p_limit integer)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_since timestamptz;
  v_count integer := 0;
  v_row record;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;
  if p_limit is null or p_limit < 1 or p_limit > 500 then raise exception 'INVALID_EMAIL_RECONCILE'; end if;

  select greatest(s.queue_since, clock_timestamp() - interval '7 days') into v_since
  from public.arca_voucher_email_settings s where s.id;
  if v_since is null then return 0; end if;

  for v_row in
    select 'invoice:' || o.id as voucher_key, o.id as order_id, 'invoice' as kind, null::uuid as note_id,
      null::uuid as manual_invoice_id, null::uuid as manual_note_id
    from public.ordenes o
    where o.invoice_cae is not null and o.invoice_arca_environment = 'production'
      and o.invoice_created_at >= v_since
      and not exists (select 1 from public.arca_voucher_emails e where e.voucher_key = 'invoice:' || o.id)
    union all
    select 'credit_note:' || n.id, n.order_id, 'credit_note', n.id, null, null
    from public.order_credit_notes n
    where n.status = 'authorized' and n.arca_environment = 'production'
      and n.authorized_at >= v_since
      and not exists (select 1 from public.arca_voucher_emails e where e.voucher_key = 'credit_note:' || n.id)
    union all
    select 'manual_invoice:' || m.id, null, 'manual_invoice', null, m.id, null
    from public.manual_invoices m
    where m.status = 'authorized' and m.arca_environment = 'production' and m.authorized_at >= v_since
      and not exists (select 1 from public.arca_voucher_emails e where e.voucher_key = 'manual_invoice:' || m.id)
    union all
    select 'manual_credit_note:' || c.id, null, 'manual_credit_note', null, c.manual_invoice_id, c.id
    from public.manual_credit_notes c
    where c.status = 'authorized' and c.arca_environment = 'production' and c.authorized_at >= v_since
      and not exists (select 1 from public.arca_voucher_emails e where e.voucher_key = 'manual_credit_note:' || c.id)
    limit p_limit
  loop
    if v_row.manual_invoice_id is not null then
      if public.enqueue_manual_voucher_email(v_row.voucher_key, v_row.manual_invoice_id, v_row.manual_note_id) then
        v_count := v_count + 1;
      end if;
    elsif public.enqueue_arca_voucher_email(v_row.voucher_key, v_row.order_id, v_row.kind, v_row.note_id) then
      v_count := v_count + 1;
    end if;
  end loop;
  return v_count;
end;
$$;

-- Igual que 20261205123000; la auditoría de un comprobante manual va a su historial.
create or replace function public.retry_arca_voucher_email(
  p_id uuid,
  p_actor_id uuid,
  p_recipient text,
  p_reason text
)
returns public.arca_voucher_emails
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.arca_voucher_emails%rowtype;
  v_previous text;
  v_role text;
  v_recipient text := lower(nullif(btrim(coalesce(p_recipient, '')), ''));
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
  v_metadata jsonb;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;
  select rol into v_role from public.profiles where id = p_actor_id;
  if coalesce(v_role, '') not in ('admin', 'super_admin') then
    raise exception 'EMAIL_RETRY_ACTOR_FORBIDDEN';
  end if;
  if v_recipient is not null and v_recipient !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    raise exception 'EMAIL_RECIPIENT_INVALID';
  end if;

  select * into v_row from public.arca_voucher_emails where id = p_id for update;
  if not found then raise exception 'EMAIL_DELIVERY_NOT_FOUND'; end if;
  if v_row.status = 'sent' then raise exception 'EMAIL_ALREADY_SENT'; end if;
  if v_row.status in ('pending', 'sending') then raise exception 'EMAIL_DELIVERY_IN_PROGRESS'; end if;
  if v_row.status = 'review' and (v_reason is null or length(v_reason) < 3) then
    raise exception 'EMAIL_RETRY_REASON_REQUIRED';
  end if;
  if coalesce(v_recipient, v_row.recipient) is null then raise exception 'EMAIL_RECIPIENT_REQUIRED'; end if;
  v_previous := v_row.status;

  update public.arca_voucher_emails
  set status = 'pending', recipient = coalesce(v_recipient, recipient), attempts = 0,
      idempotency_generation = idempotency_generation + 1, payload_sha256 = null, first_send_at = null,
      delivery_uncertain = false, review_reason = null, requested_by_admin_at = clock_timestamp(),
      next_attempt_at = clock_timestamp(), lease_until = null, last_error = null, updated_at = clock_timestamp()
  where id = p_id
  returning * into v_row;

  v_metadata := jsonb_build_object('voucherKey', v_row.voucher_key, 'previousStatus', v_previous,
    'recipientChanged', v_recipient is not null, 'reason', left(v_reason, 500));
  if v_row.order_id is not null then
    insert into public.order_audit_events (order_id, actor_type, actor_id, action, metadata)
    values (v_row.order_id, 'admin', p_actor_id, 'arca_voucher_email_retry', v_metadata);
  else
    perform public.manual_invoice_event(v_row.manual_invoice_id, v_row.manual_credit_note_id, 'admin', p_actor_id,
      'voucher_email_retry', v_metadata);
  end if;
  return v_row;
end;
$$;

create or replace function public.resolve_arca_voucher_email_as_sent(
  p_id uuid,
  p_actor_id uuid,
  p_reason text
)
returns public.arca_voucher_emails
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.arca_voucher_emails%rowtype;
  v_role text;
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
  v_metadata jsonb;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;
  select rol into v_role from public.profiles where id = p_actor_id;
  if coalesce(v_role, '') not in ('admin', 'super_admin') then
    raise exception 'EMAIL_RETRY_ACTOR_FORBIDDEN';
  end if;
  if v_reason is null or length(v_reason) < 3 then raise exception 'EMAIL_RESOLUTION_REASON_REQUIRED'; end if;

  select * into v_row from public.arca_voucher_emails where id = p_id for update;
  if not found then raise exception 'EMAIL_DELIVERY_NOT_FOUND'; end if;
  if v_row.status <> 'review' then raise exception 'EMAIL_NOT_IN_REVIEW'; end if;

  update public.arca_voucher_emails
  set status = 'sent', sent_at = clock_timestamp(), delivery_uncertain = false, review_reason = null,
      resolution_note = left(v_reason, 500), next_attempt_at = null, lease_until = null, updated_at = clock_timestamp()
  where id = p_id
  returning * into v_row;

  v_metadata := jsonb_build_object('voucherKey', v_row.voucher_key, 'reason', left(v_reason, 500));
  if v_row.order_id is not null then
    insert into public.order_audit_events (order_id, actor_type, actor_id, action, metadata)
    values (v_row.order_id, 'admin', p_actor_id, 'arca_voucher_email_resolved_sent', v_metadata);
  else
    perform public.manual_invoice_event(v_row.manual_invoice_id, v_row.manual_credit_note_id, 'admin', p_actor_id,
      'voucher_email_resolved_sent', v_metadata);
  end if;
  return v_row;
end;
$$;

-- Envío o reenvío pedido por Admin desde Facturación manual (cualquier
-- ambiente: un comprobante de homologación viaja con su leyenda de prueba).
-- Sólo LEE el comprobante autorizado; reenviar abre una clave nueva.
create or replace function public.request_manual_voucher_email(
  p_invoice_id uuid, p_note_id uuid, p_actor_id uuid, p_recipient text, p_reason text
)
returns public.arca_voucher_emails
language plpgsql
security definer
set search_path = public
as $$
declare
  v_invoice public.manual_invoices%rowtype;
  v_note public.manual_credit_notes%rowtype;
  v_key text;
  v_row public.arca_voucher_emails%rowtype;
  v_recipient text := lower(nullif(btrim(coalesce(p_recipient, '')), ''));
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
  v_previous text;
begin
  perform public.external_sale_require_admin(p_actor_id);
  if v_recipient is not null and (v_recipient !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' or length(v_recipient) > 254) then
    raise exception 'EMAIL_RECIPIENT_INVALID';
  end if;
  select * into v_invoice from public.manual_invoices where id = p_invoice_id;
  if not found then raise exception 'MANUAL_INVOICE_NOT_FOUND'; end if;
  if p_note_id is null then
    if v_invoice.status <> 'authorized' then raise exception 'MANUAL_INVOICE_NOT_AUTHORIZED'; end if;
    v_key := 'manual_invoice:' || p_invoice_id;
  else
    select * into v_note from public.manual_credit_notes where id = p_note_id and manual_invoice_id = p_invoice_id;
    if not found or v_note.status <> 'authorized' then raise exception 'MANUAL_CREDIT_NOTE_NOT_AUTHORIZED'; end if;
    v_key := 'manual_credit_note:' || p_note_id;
  end if;
  v_recipient := coalesce(v_recipient, v_invoice.receiver_email);
  if v_recipient is null then raise exception 'EMAIL_RECIPIENT_REQUIRED'; end if;

  perform pg_advisory_xact_lock(hashtext('manual-voucher-email'), hashtext(v_key));
  select * into v_row from public.arca_voucher_emails where voucher_key = v_key for update;
  if not found then
    insert into public.arca_voucher_emails (voucher_key, order_id, voucher_kind, credit_note_id, manual_invoice_id,
      manual_credit_note_id, recipient, status, next_attempt_at, requested_by_admin_at)
    values (v_key, null, case when p_note_id is null then 'manual_invoice' else 'manual_credit_note' end, null,
      p_invoice_id, p_note_id, v_recipient, 'pending', clock_timestamp(), clock_timestamp())
    returning * into v_row;
    v_previous := null;
  else
    if v_row.status in ('pending', 'sending') then raise exception 'EMAIL_DELIVERY_IN_PROGRESS'; end if;
    if v_row.status = 'review' and (v_reason is null or length(v_reason) < 3) then
      raise exception 'EMAIL_RETRY_REASON_REQUIRED';
    end if;
    v_previous := v_row.status;
    update public.arca_voucher_emails
    set status = 'pending', recipient = v_recipient, attempts = 0,
        idempotency_generation = idempotency_generation + 1, payload_sha256 = null, first_send_at = null,
        delivery_uncertain = false, review_reason = null, requested_by_admin_at = clock_timestamp(),
        next_attempt_at = clock_timestamp(), lease_until = null, last_error = null, sent_at = null,
        updated_at = clock_timestamp()
    where id = v_row.id
    returning * into v_row;
  end if;
  perform public.manual_invoice_event(p_invoice_id, p_note_id, 'admin', p_actor_id,
    case when v_previous = 'sent' then 'voucher_email_resend' else 'voucher_email_requested' end,
    jsonb_build_object('voucherKey', v_key, 'previousStatus', v_previous, 'reason', left(v_reason, 500)));
  return v_row;
end;
$$;

-- ---------------------------------------------------------------------------
-- 10. Historial fiscal unificado (con origen)
-- ---------------------------------------------------------------------------

drop function if exists public.search_admin_fiscal_history(text, date, date, text, text, text, text, text, date, text, numeric, text, integer, integer);
create or replace function public.search_admin_fiscal_history(
  p_kind text,
  p_from date default null,
  p_to date default null,
  p_search text default null,
  p_number text default null,
  p_order text default null,
  p_client text default null,
  p_document text default null,
  p_date date default null,
  p_cae text default null,
  p_amount numeric default null,
  p_status text default null,
  p_page integer default 1,
  p_page_size integer default 30,
  p_source text default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_result jsonb;
  v_from timestamptz;
  v_to timestamptz;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;
  if p_kind not in ('invoice', 'credit_note')
     or p_page is null or p_page < 1 or p_page > 100000
     or p_page_size is null or p_page_size < 1 or p_page_size > 251
     or length(coalesce(p_search, '')) > 120
     or length(coalesce(p_number, '')) > 80
     or length(coalesce(p_order, '')) > 80
     or length(coalesce(p_client, '')) > 120
     or length(coalesce(p_document, '')) > 80
     or length(coalesce(p_cae, '')) > 80
     or p_amount < 0
     or (p_source is not null and p_source not in ('order', 'manual'))
     or (p_from is not null and p_to is not null and p_from >= p_to) then
    raise exception 'INVALID_FISCAL_HISTORY_FILTER';
  end if;

  v_from := case when p_from is null then null
    else p_from::timestamp at time zone 'America/Argentina/Buenos_Aires' end;
  v_to := case when p_to is null then null
    else p_to::timestamp at time zone 'America/Argentina/Buenos_Aires' end;

  with documents as (
    select 'invoice'::text as kind, o.id::text as id, 'order'::text as source, o.id as order_id,
      null::uuid as manual_invoice_id, null::text as reference, o.id as sort_order_id,
      o.invoice_point as point, o.invoice_number as number,
      o.cliente_nombre as client, o.cliente_dni as document,
      o.invoice_created_at as issued_at, coalesce(o.invoice_requested_total, o.total) as amount,
      o.invoice_cae as cae, o.invoice_status as status,
      o.invoice_arca_environment as environment,
      null::text as reason, null::integer as original_point,
      null::bigint as original_number
    from public.ordenes o
    where p_kind = 'invoice' and (p_source is null or p_source = 'order')
      and o.invoice_status = 'authorized'
      and o.invoice_cae is not null and o.invoice_number is not null
      and o.invoice_created_at is not null
      and (v_from is null or o.invoice_created_at >= v_from)
      and (v_to is null or o.invoice_created_at < v_to)

    union all

    select 'credit_note'::text, n.id::text, 'order', n.order_id, null::uuid, null::text, n.order_id,
      n.voucher_point, n.voucher_number,
      o.cliente_nombre, o.cliente_dni,
      n.authorized_at, n.total_amount,
      n.cae, n.status, n.arca_environment,
      n.reason, n.invoice_point, n.invoice_number
    from public.order_credit_notes n
    join public.ordenes o on o.id = n.order_id
    where p_kind = 'credit_note' and (p_source is null or p_source = 'order')
      and n.status = 'authorized'
      and n.cae is not null and n.voucher_number is not null
      and n.authorized_at is not null
      and (v_from is null or n.authorized_at >= v_from)
      and (v_to is null or n.authorized_at < v_to)

    union all

    select 'invoice'::text, 'm-' || m.id::text, 'manual', null::bigint, m.id,
      'FM-' || lpad(m.invoice_code::text, 6, '0'), 0::bigint,
      m.voucher_point, m.voucher_number,
      coalesce(m.receiver_name, 'Consumidor final'),
      case when m.receiver_doc_type = 99 then null else m.receiver_doc_number::text end,
      m.authorized_at, m.total, m.cae, m.status, m.arca_environment,
      null::text, null::integer, null::bigint
    from public.manual_invoices m
    where p_kind = 'invoice' and (p_source is null or p_source = 'manual')
      and m.status = 'authorized'
      and (v_from is null or m.authorized_at >= v_from)
      and (v_to is null or m.authorized_at < v_to)

    union all

    select 'credit_note'::text, 'm-' || c.id::text, 'manual', null::bigint, m.id,
      'FM-' || lpad(m.invoice_code::text, 6, '0'), 0::bigint,
      c.voucher_point, c.voucher_number,
      coalesce(c.receiver_name, 'Consumidor final'),
      case when c.receiver_doc_type = 99 then null else c.receiver_doc_number::text end,
      c.authorized_at, c.amount, c.cae, c.status, c.arca_environment,
      c.reason, m.voucher_point, m.voucher_number
    from public.manual_credit_notes c
    join public.manual_invoices m on m.id = c.manual_invoice_id
    where p_kind = 'credit_note' and (p_source is null or p_source = 'manual')
      and c.status = 'authorized'
      and (v_from is null or c.authorized_at >= v_from)
      and (v_to is null or c.authorized_at < v_to)
  ), filtered as (
    select d.*,
      (d.issued_at at time zone 'America/Argentina/Buenos_Aires')::date as day,
      lpad(d.point::text, 4, '0') || '-' || lpad(d.number::text, 8, '0') as display_number
    from documents d
    where (p_search is null or p_search = '' or position(lower(p_search) in lower(concat_ws(' ',
        d.id, d.order_id::text, case when d.order_id is not null then 'BX-' || (d.order_id + 1000)::text end,
        d.reference, d.client, d.document, d.cae, d.reason,
        lpad(d.point::text, 4, '0') || '-' || lpad(d.number::text, 8, '0'),
        d.amount::text, d.status))) > 0)
      and (p_number is null or p_number = '' or position(lower(p_number) in lower(
        lpad(d.point::text, 4, '0') || '-' || lpad(d.number::text, 8, '0'))) > 0)
      and (p_order is null or p_order = '' or position(lower(p_order) in lower(concat_ws(' ',
        d.order_id::text, case when d.order_id is not null then 'BX-' || (d.order_id + 1000)::text end,
        d.reference))) > 0)
      and (p_client is null or p_client = '' or position(lower(p_client) in lower(coalesce(d.client, ''))) > 0)
      and (p_document is null or p_document = '' or position(lower(p_document) in lower(coalesce(d.document, ''))) > 0)
      and (p_date is null or (d.issued_at at time zone 'America/Argentina/Buenos_Aires')::date = p_date)
      and (p_cae is null or p_cae = '' or position(lower(p_cae) in lower(coalesce(d.cae, ''))) > 0)
      and (p_amount is null or round(d.amount::numeric, 2) = round(p_amount, 2))
      and (p_status is null or p_status = '' or d.status = p_status)
  ), page as (
    select * from filtered
    order by issued_at desc, sort_order_id desc, id desc
    limit p_page_size offset (p_page - 1) * p_page_size
  )
  select jsonb_build_object(
    'total', (select count(*) from filtered),
    'items', coalesce((select jsonb_agg(to_jsonb(page) - 'sort_order_id' order by issued_at desc, sort_order_id desc, id desc) from page), '[]'::jsonb)
  ) into v_result;

  return v_result;
end;
$$;

-- ---------------------------------------------------------------------------
-- 11. Permisos: sólo service_role (las RPC validan además el actor Admin)
-- ---------------------------------------------------------------------------

do $$
declare
  v_signature text;
begin
  foreach v_signature in array array[
    'public.guard_manual_invoice_update()',
    'public.guard_manual_invoice_items()',
    'public.guard_manual_credit_note_update()',
    'public.guard_manual_invoice_events()',
    'public.guard_invoiced_external_sale()',
    'public.guard_order_invoice_shared_numbering()',
    'public.guard_order_credit_note_shared_numbering()',
    'public.arca_voucher_number_lock(text, integer, integer, bigint)',
    'public.arca_invoice_number_taken(text, integer, integer, bigint, bigint, uuid)',
    'public.arca_credit_note_number_taken(text, integer, bigint, uuid, uuid)',
    'public.manual_invoice_event(uuid, uuid, text, uuid, text, jsonb)',
    'public.manual_invoice_audit(text, public.manual_invoices, uuid, text, jsonb)',
    'public.manual_invoice_text(text, integer)',
    'public.manual_invoice_prepare(jsonb, uuid)',
    'public.manual_invoice_write_items(uuid, jsonb)',
    'public.enqueue_manual_voucher_email(text, uuid, uuid)',
    'public.queue_manual_invoice_email_on_authorization()',
    'public.queue_manual_credit_note_email_on_authorization()',
    'public.save_manual_invoice_draft(uuid, jsonb, uuid, text, integer)',
    'public.confirm_manual_invoice(uuid, uuid, integer, numeric)',
    'public.update_manual_invoice_receiver(uuid, uuid, jsonb, boolean, jsonb, text)',
    'public.discard_manual_invoice(uuid, uuid, text)',
    'public.claim_manual_invoice(uuid, interval)',
    'public.record_manual_invoice_request(uuid, integer, integer, bigint, numeric, text, text)',
    'public.complete_manual_invoice(uuid, integer, integer, bigint, text, date, timestamptz, boolean, text)',
    'public.fail_manual_invoice_attempt(uuid, text, boolean)',
    'public.block_manual_invoice_attempt(uuid, text, text)',
    'public.create_manual_credit_note(uuid, numeric, text, uuid, text)',
    'public.cancel_manual_credit_note(uuid, uuid, text)',
    'public.claim_manual_credit_note(uuid, interval)',
    'public.record_manual_credit_note_request(uuid, integer, bigint, numeric, text, text)',
    'public.complete_manual_credit_note(uuid, integer, bigint, text, date, timestamptz, boolean, text)',
    'public.fail_manual_credit_note_attempt(uuid, text, text)',
    'public.request_manual_voucher_email(uuid, uuid, uuid, text, text)',
    'public.reconcile_arca_voucher_emails(integer)',
    'public.retry_arca_voucher_email(uuid, uuid, text, text)',
    'public.resolve_arca_voucher_email_as_sent(uuid, uuid, text)',
    'public.search_admin_fiscal_history(text, date, date, text, text, text, text, text, date, text, numeric, text, integer, integer, text)'
  ] loop
    execute format('revoke all on function %s from public, anon, authenticated, service_role', v_signature);
  end loop;
end;
$$;

grant execute on function public.save_manual_invoice_draft(uuid, jsonb, uuid, text, integer) to service_role;
grant execute on function public.confirm_manual_invoice(uuid, uuid, integer, numeric) to service_role;
grant execute on function public.update_manual_invoice_receiver(uuid, uuid, jsonb, boolean, jsonb, text) to service_role;
grant execute on function public.discard_manual_invoice(uuid, uuid, text) to service_role;
grant execute on function public.claim_manual_invoice(uuid, interval) to service_role;
grant execute on function public.record_manual_invoice_request(uuid, integer, integer, bigint, numeric, text, text) to service_role;
grant execute on function public.complete_manual_invoice(uuid, integer, integer, bigint, text, date, timestamptz, boolean, text) to service_role;
grant execute on function public.fail_manual_invoice_attempt(uuid, text, boolean) to service_role;
grant execute on function public.block_manual_invoice_attempt(uuid, text, text) to service_role;
grant execute on function public.create_manual_credit_note(uuid, numeric, text, uuid, text) to service_role;
grant execute on function public.cancel_manual_credit_note(uuid, uuid, text) to service_role;
grant execute on function public.claim_manual_credit_note(uuid, interval) to service_role;
grant execute on function public.record_manual_credit_note_request(uuid, integer, bigint, numeric, text, text) to service_role;
grant execute on function public.complete_manual_credit_note(uuid, integer, bigint, text, date, timestamptz, boolean, text) to service_role;
grant execute on function public.fail_manual_credit_note_attempt(uuid, text, text) to service_role;
grant execute on function public.request_manual_voucher_email(uuid, uuid, uuid, text, text) to service_role;
grant execute on function public.reconcile_arca_voucher_emails(integer) to service_role;
grant execute on function public.retry_arca_voucher_email(uuid, uuid, text, text) to service_role;
grant execute on function public.resolve_arca_voucher_email_as_sent(uuid, uuid, text) to service_role;
grant execute on function public.search_admin_fiscal_history(text, date, date, text, text, text, text, text, date, text, numeric, text, integer, integer, text) to service_role;

notify pgrst, 'reload schema';

commit;
