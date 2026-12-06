-- Nota de Crédito C con el receptor de su Factura C original (hallazgo P1).
--
-- La NC viajaba con DocTipo=99 / DocNro=0 por defecto aunque la factura se
-- hubiera emitido a un receptor identificado. Ahora record_credit_note_request
-- copia, en la base, el receptor capturado en la factura
-- (ordenes.invoice_receiver_*) o, para una factura anterior a 20261205120000,
-- el que realmente se envió a ARCA (99/0/Consumidor Final). La aplicación
-- toma ese receptor de la fila devuelta: no puede elegir otro.

begin;

alter table public.order_credit_notes
  add column if not exists receiver_doc_type smallint,
  add column if not exists receiver_doc_number bigint,
  add column if not exists receiver_name text,
  add column if not exists receiver_vat_condition smallint;

alter table public.order_credit_notes drop constraint if exists order_credit_notes_receiver_complete;
alter table public.order_credit_notes add constraint order_credit_notes_receiver_complete check (
  (receiver_doc_type is null and receiver_doc_number is null and receiver_vat_condition is null and receiver_name is null)
  or (receiver_doc_type is not null and receiver_doc_number is not null and receiver_vat_condition is not null)
);

create or replace function public.guard_credit_note_receiver_immutable()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if old.cae is not null and (
    new.receiver_doc_type is distinct from old.receiver_doc_type
    or new.receiver_doc_number is distinct from old.receiver_doc_number
    or new.receiver_name is distinct from old.receiver_name
    or new.receiver_vat_condition is distinct from old.receiver_vat_condition
  ) then
    raise exception 'CREDIT_NOTE_RECEIVER_IMMUTABLE';
  end if;
  return new;
end;
$$;

revoke all on function public.guard_credit_note_receiver_immutable() from public, anon, authenticated;

drop trigger if exists ab_guard_credit_note_receiver_immutable on public.order_credit_notes;
create trigger ab_guard_credit_note_receiver_immutable
  before update on public.order_credit_notes
  for each row execute function public.guard_credit_note_receiver_immutable();

-- record_credit_note_request: idéntica a 20260927120000 salvo la copia del
-- receptor de la factura asociada (marcada NUEVO).
create or replace function public.record_credit_note_request(
  p_note_id uuid,
  p_point integer,
  p_number bigint,
  p_total numeric,
  p_date text,
  p_environment text
)
returns public.order_credit_notes
language plpgsql
security definer
set search_path = public
as $$
declare
  v_note public.order_credit_notes%rowtype;
  v_invoice public.ordenes%rowtype;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;
  if p_point is null or p_point <= 0 or p_number is null or p_number <= 0
     or p_total is null or p_total <= 0 or coalesce(p_date, '') !~ '^\d{8}$'
     or p_environment is null or p_environment not in ('homologation', 'production') then
    raise exception 'INVALID_CREDIT_NOTE_REQUEST';
  end if;

  select * into v_note from public.order_credit_notes where id = p_note_id for update;
  if not found or v_note.status is distinct from 'processing'
     or v_note.arca_claimed_until is null or v_note.arca_claimed_until <= clock_timestamp() then
    raise exception 'CREDIT_NOTE_NOT_CLAIMED';
  end if;
  if round(p_total, 2) <> v_note.total_amount then
    raise exception 'CREDIT_NOTE_AMOUNT_MISMATCH';
  end if;

  -- La NC se emite en el ambiente de su Factura C asociada, nunca en otro.
  select * into v_invoice
  from public.ordenes
  where id = v_note.order_id
    and invoice_cae is not null
    and invoice_point = v_note.invoice_point
    and invoice_number = v_note.invoice_number;
  if v_invoice.invoice_arca_environment is distinct from p_environment then
    raise exception 'CREDIT_NOTE_ENVIRONMENT_MISMATCH';
  end if;

  if v_note.voucher_number is not null then
    if v_note.voucher_point = p_point and v_note.voucher_number = p_number
       and v_note.arca_environment = p_environment then
      return v_note;
    end if;
    raise exception 'CREDIT_NOTE_REQUEST_PENDING_RECONCILIATION';
  end if;

  update public.order_credit_notes
  set voucher_point = p_point,
      voucher_number = p_number,
      arca_environment = p_environment,
      requested_total = round(p_total, 2),
      requested_date = p_date,
      requested_at = clock_timestamp(),
      updated_at = clock_timestamp(),
      -- NUEVO: receptor de la factura original (sin captura: 99/0/CF).
      receiver_doc_type = coalesce(v_invoice.invoice_receiver_doc_type, 99),
      receiver_doc_number = case when v_invoice.invoice_receiver_doc_type is null then 0
        else v_invoice.invoice_receiver_doc_number end,
      receiver_name = case when v_invoice.invoice_receiver_doc_type is null then null
        else v_invoice.invoice_receiver_name end,
      receiver_vat_condition = coalesce(v_invoice.invoice_receiver_vat_condition, 5)
  where id = p_note_id
  returning * into v_note;
  return v_note;
exception
  when unique_violation then
    raise exception 'CREDIT_NOTE_NUMBER_ALREADY_USED';
end;
$$;

revoke all on function public.record_credit_note_request(uuid, integer, bigint, numeric, text, text) from public, anon, authenticated;
grant execute on function public.record_credit_note_request(uuid, integer, bigint, numeric, text, text) to service_role;

commit;
