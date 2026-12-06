-- Envío automático por correo de Facturas C y Notas de Crédito C autorizadas
-- (auditoría ARCA: hallazgos P2 "correo", "idempotencia del correo" y
-- "comprobantes autorizados sin seguimiento de correo").
--
-- DISEÑO
-- * Una fila por comprobante (voucher_key único): se encola en la base, en la
--   misma transacción que guarda el CAE, sólo para comprobantes de PRODUCCIÓN
--   (los de homologación no tienen validez fiscal y no se envían al cliente).
-- * El encolado nunca puede impedir que se guarde un CAE: cualquier error se
--   registra como WARNING y la autorización sigue. El correo jamás dispara
--   otra emisión: este circuito sólo lee comprobantes ya autorizados.
-- * Reconciliación (reconcile_arca_voucher_emails): si el encolado falló,
--   el worker encuentra el comprobante autorizado sin fila y lo encola
--   (idempotente). Sólo mira comprobantes autorizados desde esta migración y
--   dentro de la ventana de envío automático (7 días): nunca reenvía
--   masivamente comprobantes históricos.
-- * claim con lease + SKIP LOCKED: dos workers nunca envían la misma fila a la
--   vez. finish exige el número de intento del claim: un worker rezagado no
--   pisa el resultado de otro.
--
-- IDEMPOTENCIA DEL PROVEEDOR (Resend: Idempotency-Key válida 24 h; misma
-- clave con otro contenido -> 409)
-- * Clave = 'arca-voucher-email:' || voucher_key || ':g' || generación.
-- * El contenido (destinatario, asunto, HTML, nombre y bytes del PDF) se fija
--   con su SHA-256 en el primer intento de cada generación
--   (prepare_arca_voucher_email_send). Un reintento con otro contenido nunca
--   usa la misma clave: si ningún intento previo pudo llegar al proveedor se
--   abre una generación nueva; si alguno pudo llegar, va a revisión.
-- * Respuesta ambigua (timeout, red, 5xx, 409 concurrente): delivery_uncertain.
--   Se reintenta con la MISMA clave y el MISMO contenido sólo dentro de las
--   23 h desde el primer intento. Vencida esa protección, o agotados los
--   reintentos, la fila pasa a 'review' (incidencia de Admin): nunca se
--   reenvía sola.
-- * Rechazo confirmado (4xx salvo 409/429): 'failed', sin incertidumbre;
--   Admin puede reintentar (generación nueva, corrigiendo el email).
-- * 'review': Admin decide "Marcar como enviado" (verificado en el proveedor o
--   con el cliente) o "Reenviar" asumiendo un posible duplicado, ambos con
--   motivo obligatorio y auditados.

begin;

create table if not exists public.arca_voucher_email_settings (
  id boolean primary key default true,
  -- Corte: sólo comprobantes autorizados desde la publicación de esta migración.
  queue_since timestamptz not null default now(),
  constraint arca_voucher_email_settings_singleton check (id)
);
insert into public.arca_voucher_email_settings (id) values (true) on conflict (id) do nothing;
alter table public.arca_voucher_email_settings enable row level security;
revoke all on public.arca_voucher_email_settings from public, anon, authenticated;
grant select on public.arca_voucher_email_settings to service_role;

create table if not exists public.arca_voucher_emails (
  id uuid primary key default gen_random_uuid(),
  voucher_key text not null unique,
  order_id bigint not null references public.ordenes(id) on delete restrict,
  voucher_kind text not null,
  credit_note_id uuid references public.order_credit_notes(id) on delete restrict,
  recipient text,
  status text not null default 'pending',
  attempts integer not null default 0,
  next_attempt_at timestamptz default now(),
  lease_until timestamptz,
  last_error text,
  provider_message_id text,
  sent_at timestamptz,
  idempotency_generation integer not null default 1,
  payload_sha256 text,
  first_send_at timestamptz,
  delivery_uncertain boolean not null default false,
  review_reason text,
  resolution_note text,
  requested_by_admin_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint arca_voucher_emails_kind_check check (
    (voucher_kind = 'invoice' and credit_note_id is null)
    or (voucher_kind = 'credit_note' and credit_note_id is not null)
  ),
  constraint arca_voucher_emails_status_check
    check (status in ('pending', 'sending', 'sent', 'failed', 'skipped', 'review')),
  constraint arca_voucher_emails_sent_complete check (status <> 'sent' or sent_at is not null),
  constraint arca_voucher_emails_review_reason check (status <> 'review' or review_reason is not null),
  constraint arca_voucher_emails_attempts_check check (attempts >= 0 and idempotency_generation >= 1),
  constraint arca_voucher_emails_sha_check check (payload_sha256 is null or payload_sha256 ~ '^[0-9a-f]{64}$')
);

create index if not exists arca_voucher_emails_due_idx
  on public.arca_voucher_emails (next_attempt_at)
  where status in ('pending', 'sending');
create index if not exists arca_voucher_emails_order_idx on public.arca_voucher_emails (order_id);

alter table public.arca_voucher_emails enable row level security;
revoke all on public.arca_voucher_emails from public, anon, authenticated;
grant select on public.arca_voucher_emails to service_role;

create or replace function public.arca_voucher_email_recipient(p_order_id bigint)
returns text
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_email text;
begin
  select coalesce(nullif(btrim(o.cliente_email), ''), nullif(btrim(p.email), ''))
  into v_email
  from public.ordenes o
  left join public.profiles p on p.id = o.usuario_id
  where o.id = p_order_id;
  if v_email is null or v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then return null; end if;
  return lower(v_email);
end;
$$;

-- true si insertó una fila nueva.
create or replace function public.enqueue_arca_voucher_email(
  p_voucher_key text,
  p_order_id bigint,
  p_kind text,
  p_credit_note_id uuid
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
    v_recipient := public.arca_voucher_email_recipient(p_order_id);
    insert into public.arca_voucher_emails (voucher_key, order_id, voucher_kind, credit_note_id, recipient,
      status, next_attempt_at, last_error)
    values (p_voucher_key, p_order_id, p_kind, p_credit_note_id, v_recipient,
      case when v_recipient is null then 'skipped' else 'pending' end,
      case when v_recipient is null then null else now() end,
      case when v_recipient is null then 'El pedido no tiene un email válido del comprador.' else null end)
    on conflict (voucher_key) do nothing;
    get diagnostics v_inserted = row_count;
  exception when others then
    -- Nunca bloquea la autorización fiscal: el comprobante sigue disponible
    -- para descarga y la reconciliación lo vuelve a intentar.
    raise warning 'ARCA_VOUCHER_EMAIL_ENQUEUE_FAILED %: %', p_voucher_key, sqlerrm;
  end;
  return v_inserted > 0;
end;
$$;

create or replace function public.queue_invoice_email_on_authorization()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if old.invoice_cae is null and new.invoice_cae is not null
     and new.invoice_arca_environment = 'production' then
    perform public.enqueue_arca_voucher_email('invoice:' || new.id, new.id, 'invoice', null);
  end if;
  return null;
end;
$$;

drop trigger if exists zz_queue_invoice_email on public.ordenes;
create trigger zz_queue_invoice_email
  after update of invoice_cae on public.ordenes
  for each row execute function public.queue_invoice_email_on_authorization();

create or replace function public.queue_credit_note_email_on_authorization()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.status = 'authorized' and old.status is distinct from 'authorized'
     and new.arca_environment = 'production' then
    perform public.enqueue_arca_voucher_email('credit_note:' || new.id, new.order_id, 'credit_note', new.id);
  end if;
  return null;
end;
$$;

drop trigger if exists zz_queue_credit_note_email on public.order_credit_notes;
create trigger zz_queue_credit_note_email
  after update of status on public.order_credit_notes
  for each row execute function public.queue_credit_note_email_on_authorization();

-- Comprobantes de producción autorizados sin fila de correo (el encolado
-- falló): se encolan. Idempotente (voucher_key único). Ventana: desde el corte
-- de esta migración y no más de 7 días hacia atrás.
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
    select 'invoice:' || o.id as voucher_key, o.id as order_id, 'invoice' as kind, null::uuid as note_id
    from public.ordenes o
    where o.invoice_cae is not null and o.invoice_arca_environment = 'production'
      and o.invoice_created_at >= v_since
      and not exists (select 1 from public.arca_voucher_emails e where e.voucher_key = 'invoice:' || o.id)
    union all
    select 'credit_note:' || n.id, n.order_id, 'credit_note', n.id
    from public.order_credit_notes n
    where n.status = 'authorized' and n.arca_environment = 'production'
      and n.authorized_at >= v_since
      and not exists (select 1 from public.arca_voucher_emails e where e.voucher_key = 'credit_note:' || n.id)
    limit p_limit
  loop
    if public.enqueue_arca_voucher_email(v_row.voucher_key, v_row.order_id, v_row.kind, v_row.note_id) then
      v_count := v_count + 1;
    end if;
  end loop;
  return v_count;
end;
$$;

create or replace function public.claim_arca_voucher_emails(p_limit integer, p_lease_seconds integer)
returns setof public.arca_voucher_emails
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now timestamptz := clock_timestamp();
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;
  if p_limit is null or p_limit < 1 or p_limit > 50 or p_lease_seconds is null
     or p_lease_seconds < 30 or p_lease_seconds > 900 then
    raise exception 'INVALID_EMAIL_CLAIM';
  end if;

  -- Envío incierto con la protección de idempotencia vencida: revisión, nunca reenvío.
  update public.arca_voucher_emails e
  set status = 'review', review_reason = 'idempotency_window_expired', lease_until = null,
      next_attempt_at = null, updated_at = v_now,
      last_error = 'No se pudo confirmar el envío y venció la protección contra duplicados.'
  where e.delivery_uncertain and e.first_send_at <= v_now - interval '23 hours'
    and ((e.status = 'pending') or (e.status = 'sending' and e.lease_until <= v_now));

  -- Sin envío automático de comprobantes viejos (Admin puede enviarlos a mano).
  update public.arca_voucher_emails e
  set status = 'skipped', next_attempt_at = null, updated_at = v_now,
      last_error = 'Fuera del plazo de envío automático (7 días): enviarlo manualmente desde Admin.'
  where e.status = 'pending' and e.attempts = 0 and e.requested_by_admin_at is null
    and e.created_at <= v_now - interval '7 days';

  return query
    update public.arca_voucher_emails e
    set status = 'sending',
        attempts = e.attempts + 1,
        lease_until = v_now + make_interval(secs => p_lease_seconds),
        updated_at = v_now
    where e.id in (
      select c.id from public.arca_voucher_emails c
      where (c.status = 'pending' and c.next_attempt_at <= v_now)
         or (c.status = 'sending' and c.lease_until <= v_now)
      order by c.next_attempt_at nulls first, c.created_at
      limit p_limit
      for update skip locked
    )
    returning e.*;
end;
$$;

-- Antes de llamar al proveedor: fija el contenido de la generación y decide
-- 'send' (con la clave de idempotencia), 'review' o 'stale' (otro worker).
create or replace function public.prepare_arca_voucher_email_send(
  p_id uuid,
  p_attempt integer,
  p_payload_sha256 text
)
returns table (action text, idempotency_key text)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.arca_voucher_emails%rowtype;
  v_now timestamptz := clock_timestamp();
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;
  if p_payload_sha256 is null or p_payload_sha256 !~ '^[0-9a-f]{64}$' then
    raise exception 'INVALID_EMAIL_PAYLOAD_HASH';
  end if;

  select * into v_row from public.arca_voucher_emails where id = p_id for update;
  if not found then raise exception 'EMAIL_DELIVERY_NOT_FOUND'; end if;
  if v_row.status <> 'sending' or v_row.attempts <> p_attempt then
    return query select 'stale'::text, null::text;
    return;
  end if;

  if v_row.payload_sha256 is null then
    update public.arca_voucher_emails
    set payload_sha256 = p_payload_sha256, first_send_at = v_now, updated_at = v_now
    where id = p_id returning * into v_row;
  elsif v_row.payload_sha256 <> p_payload_sha256 then
    if v_row.delivery_uncertain then
      update public.arca_voucher_emails
      set status = 'review', review_reason = 'payload_changed', lease_until = null, next_attempt_at = null,
          last_error = 'El contenido del correo cambió después de un envío sin confirmar.', updated_at = v_now
      where id = p_id;
      return query select 'review'::text, null::text;
      return;
    end if;
    -- Ningún intento previo pudo llegar al proveedor: generación nueva, clave nueva.
    update public.arca_voucher_emails
    set idempotency_generation = idempotency_generation + 1, payload_sha256 = p_payload_sha256,
        first_send_at = v_now, updated_at = v_now
    where id = p_id returning * into v_row;
  elsif v_row.delivery_uncertain and v_row.first_send_at <= v_now - interval '23 hours' then
    update public.arca_voucher_emails
    set status = 'review', review_reason = 'idempotency_window_expired', lease_until = null, next_attempt_at = null,
        last_error = 'No se pudo confirmar el envío y venció la protección contra duplicados.', updated_at = v_now
    where id = p_id;
    return query select 'review'::text, null::text;
    return;
  end if;

  return query select 'send'::text,
    'arca-voucher-email:' || v_row.voucher_key || ':g' || v_row.idempotency_generation;
end;
$$;

-- p_outcome: sent | retry (transitorio) | failed (rechazo confirmado) | review.
-- p_uncertain: el intento pudo llegar al proveedor sin confirmación.
create or replace function public.finish_arca_voucher_email(
  p_id uuid,
  p_attempt integer,
  p_outcome text,
  p_error text,
  p_message_id text,
  p_uncertain boolean
)
returns public.arca_voucher_emails
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.arca_voucher_emails%rowtype;
  v_now timestamptz := clock_timestamp();
  v_uncertain boolean;
  v_status text;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;
  if p_outcome is null or p_outcome not in ('sent', 'retry', 'failed', 'review') then
    raise exception 'INVALID_EMAIL_OUTCOME';
  end if;

  select * into v_row from public.arca_voucher_emails where id = p_id for update;
  if not found then raise exception 'EMAIL_DELIVERY_NOT_FOUND'; end if;
  -- Otro worker retomó la fila (lease vencido) o ya se cerró: no se pisa.
  if v_row.status <> 'sending' or v_row.attempts <> p_attempt then
    return v_row;
  end if;

  v_uncertain := v_row.delivery_uncertain or coalesce(p_uncertain, false);
  v_status := case
    when p_outcome = 'sent' then 'sent'
    when p_outcome = 'review' then 'review'
    when p_outcome = 'retry' and v_row.attempts < 6 then 'pending'
    -- Reintentos agotados: si alguno pudo llegar al proveedor, revisión; si no, fallido.
    when p_outcome = 'retry' and v_uncertain then 'review'
    else 'failed' end;

  update public.arca_voucher_emails
  set status = v_status,
      delivery_uncertain = case when v_status = 'sent' then false else v_uncertain end,
      sent_at = case when v_status = 'sent' then v_now else null end,
      provider_message_id = case when v_status = 'sent' then left(p_message_id, 200) else provider_message_id end,
      last_error = case when v_status = 'sent' then null
        else left(coalesce(nullif(btrim(p_error), ''), 'Error de envío.'), 500) end,
      review_reason = case
        when v_status <> 'review' then null
        when p_outcome = 'review' then 'provider_conflict'
        else 'retries_exhausted_uncertain' end,
      next_attempt_at = case
        when v_status = 'pending'
          then v_now + least(interval '6 hours', interval '5 minutes' * power(2, greatest(attempts - 1, 0)))
        else null end,
      lease_until = null,
      updated_at = v_now
  where id = p_id
  returning * into v_row;
  return v_row;
end;
$$;

-- Reintento manual (failed / skipped / review). Siempre abre una generación
-- nueva (clave nueva). Desde 'review' el correo pudo haber llegado: exige
-- motivo, porque el cliente podría recibirlo dos veces.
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

  insert into public.order_audit_events (order_id, actor_type, actor_id, action, metadata)
  values (v_row.order_id, 'admin', p_actor_id, 'arca_voucher_email_retry',
    jsonb_build_object('voucherKey', v_row.voucher_key, 'previousStatus', v_previous,
      'recipientChanged', v_recipient is not null, 'reason', left(v_reason, 500)));
  return v_row;
end;
$$;

-- Revisión resuelta: Admin verificó que el correo llegó (panel del proveedor o
-- el cliente). No envía nada.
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

  insert into public.order_audit_events (order_id, actor_type, actor_id, action, metadata)
  values (v_row.order_id, 'admin', p_actor_id, 'arca_voucher_email_resolved_sent',
    jsonb_build_object('voucherKey', v_row.voucher_key, 'reason', left(v_reason, 500)));
  return v_row;
end;
$$;

revoke all on function public.arca_voucher_email_recipient(bigint) from public, anon, authenticated;
revoke all on function public.enqueue_arca_voucher_email(text, bigint, text, uuid) from public, anon, authenticated;
revoke all on function public.queue_invoice_email_on_authorization() from public, anon, authenticated;
revoke all on function public.queue_credit_note_email_on_authorization() from public, anon, authenticated;
revoke all on function public.reconcile_arca_voucher_emails(integer) from public, anon, authenticated;
revoke all on function public.claim_arca_voucher_emails(integer, integer) from public, anon, authenticated;
revoke all on function public.prepare_arca_voucher_email_send(uuid, integer, text) from public, anon, authenticated;
revoke all on function public.finish_arca_voucher_email(uuid, integer, text, text, text, boolean) from public, anon, authenticated;
revoke all on function public.retry_arca_voucher_email(uuid, uuid, text, text) from public, anon, authenticated;
revoke all on function public.resolve_arca_voucher_email_as_sent(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.reconcile_arca_voucher_emails(integer) to service_role;
grant execute on function public.claim_arca_voucher_emails(integer, integer) to service_role;
grant execute on function public.prepare_arca_voucher_email_send(uuid, integer, text) to service_role;
grant execute on function public.finish_arca_voucher_email(uuid, integer, text, text, text, boolean) to service_role;
grant execute on function public.retry_arca_voucher_email(uuid, uuid, text, text) to service_role;
grant execute on function public.resolve_arca_voucher_email_as_sent(uuid, uuid, text) to service_role;

commit;
