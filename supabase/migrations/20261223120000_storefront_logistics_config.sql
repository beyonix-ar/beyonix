-- Etapa 2A — Configuración de Transportistas, calendario de cadetería y barra
-- de anuncios.
--
-- 1. Tabla storefront_logistics_config (una fila por sección) y su escritura.
-- 2. storefront_commercial_switch: enciende o apaga la venta de un operador
--    cambiando sólo `enabled`, sin reescribir precio, cobertura ni umbrales.
-- 3. andreani_operations: suspensión excepcional de la creación de envíos,
--    separada de la venta (andreani_commercial). claim_andreani_shipment_creation
--    pasa a depender de ella; el resto de la función queda idéntico a
--    20260917100000_andreani_manual_reconciliation.sql.
--
-- Precio, cobertura y umbral de Envío BEYONIX, bonificación nacional e
-- interruptores generales siguen en site_settings. No modifica pedidos ni pagos.
--
-- No va en site_settings porque esa tabla es de lectura pública y no controla
-- versiones: los borradores de anuncios y las notas de cadetería son internos.
--
-- Sin aplicar, la tienda usa los valores iniciales y Admin sólo previsualiza.
--
-- Reversión:
--   1. volver a ejecutar el CREATE OR REPLACE de claim_andreani_shipment_creation
--      de 20260917100000_andreani_manual_reconciliation.sql;
--   2. drop function public.andreani_operations_set(uuid, boolean);
--      drop function public.storefront_commercial_switch(uuid, text, boolean, jsonb);
--      drop function public.storefront_logistics_save(uuid, text, integer, jsonb);
--      drop table public.storefront_logistics_config;
--      delete from public.site_settings where key = 'andreani_operations';
-- La aplicación sin la fila andreani_operations vuelve a la regla anterior.

begin;

create table public.storefront_logistics_config (
  section text primary key,
  -- {} = sin personalizar: la aplicación usa sus valores iniciales.
  document jsonb not null default '{}'::jsonb,
  row_version integer not null default 1,
  updated_by uuid,
  updated_at timestamptz not null default clock_timestamp(),
  constraint storefront_logistics_config_section_check check (section in ('carriers', 'local_schedule', 'announcements')),
  constraint storefront_logistics_config_row_version_check check (row_version >= 1),
  constraint storefront_logistics_config_document_check check (
    jsonb_typeof(document) = 'object'
    and (document = '{}'::jsonb or coalesce(document ->> 'schemaVersion' = '1', false))
    and pg_column_size(document) <= 131072
  ),
  -- Entrega en el día: el límite nunca es posterior a las 14:00.
  constraint storefront_logistics_config_cutoff_check check (
    section <> 'local_schedule' or document = '{}'::jsonb or coalesce(document ->> 'cutoff' <= '14:00', false)
  )
);

insert into public.storefront_logistics_config (section) values ('carriers'), ('local_schedule'), ('announcements');

alter table public.storefront_logistics_config enable row level security;
revoke all on public.storefront_logistics_config from public, anon, authenticated, service_role;
grant select on public.storefront_logistics_config to service_role;

-- Única escritura: revalida al Admin, controla la versión y audita en la misma transacción.
create function public.storefront_logistics_save(p_actor_id uuid, p_section text, p_expected_row_version integer, p_document jsonb)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_before public.storefront_logistics_config%rowtype;
  v_after public.storefront_logistics_config%rowtype;
begin
  if auth.role() is distinct from 'service_role' or p_actor_id is null or not exists (
    select 1 from public.profiles where id = p_actor_id and rol in ('admin', 'super_admin')
  ) then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;
  select * into v_before from public.storefront_logistics_config where section = p_section for update;
  if not found then
    raise exception 'STOREFRONT_LOGISTICS_SECTION_NOT_FOUND' using errcode = 'P0001';
  end if;
  -- Reintento de un guardado que ya se había aplicado: mismo contenido, nada que hacer.
  if v_before.document = p_document then
    return v_before.row_version;
  end if;
  if p_expected_row_version is distinct from v_before.row_version then
    raise exception 'STOREFRONT_LOGISTICS_VERSION_CONFLICT' using errcode = 'P0001';
  end if;
  update public.storefront_logistics_config set
    document = p_document,
    row_version = row_version + 1,
    updated_by = p_actor_id,
    updated_at = clock_timestamp()
  where section = p_section
  returning * into v_after;
  insert into public.audit_logs (table_name, action, record_id, actor_user_id, actor_email, before_data, after_data)
  values ('storefront_logistics_config', 'UPDATE', p_section, p_actor_id,
    (select email from public.profiles where id = p_actor_id), to_jsonb(v_before), to_jsonb(v_after));
  return v_after.row_version;
end;
$$;

revoke all on function public.storefront_logistics_save(uuid, text, integer, jsonb) from public, anon, authenticated, service_role;
grant execute on function public.storefront_logistics_save(uuid, text, integer, jsonb) to service_role;

-- Venta de un operador: cambia sólo `enabled` sobre el valor vigente, con la fila
-- bloqueada. Dos administradores simultáneos nunca se pisan otros campos.
create function public.storefront_commercial_switch(p_actor_id uuid, p_key text, p_enabled boolean, p_default jsonb)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_before jsonb;
  v_after jsonb;
begin
  if auth.role() is distinct from 'service_role' or p_actor_id is null or not exists (
    select 1 from public.profiles where id = p_actor_id and rol in ('admin', 'super_admin')
  ) then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;
  if p_key is null or p_key not in ('andreani_commercial', 'local_delivery') or p_enabled is null then
    raise exception 'STOREFRONT_SWITCH_INVALID' using errcode = 'P0001';
  end if;
  -- Nunca configurado: se parte del valor inicial de la aplicación.
  if jsonb_typeof(p_default) = 'object' then
    insert into public.site_settings (key, value, updated_by) values (p_key, p_default, p_actor_id)
    on conflict (key) do nothing;
  end if;
  select value into v_before from public.site_settings where key = p_key for update;
  if not found or jsonb_typeof(v_before) is distinct from 'object' then
    raise exception 'STOREFRONT_SWITCH_NOT_CONFIGURED' using errcode = 'P0001';
  end if;
  if p_key = 'local_delivery' and p_enabled and (
    jsonb_typeof(v_before -> 'postalCodes') is distinct from 'array' or v_before -> 'postalCodes' = '[]'::jsonb
  ) then
    raise exception 'STOREFRONT_SWITCH_NO_POSTAL_CODES' using errcode = 'P0001';
  end if;
  if v_before -> 'enabled' = to_jsonb(p_enabled) then
    return v_before;
  end if;
  v_after := jsonb_set(v_before, '{enabled}', to_jsonb(p_enabled));
  update public.site_settings set value = v_after, updated_by = p_actor_id, updated_at = clock_timestamp() where key = p_key;
  insert into public.audit_logs (table_name, action, record_id, actor_user_id, actor_email, before_data, after_data)
  values ('site_settings', 'UPDATE', p_key, p_actor_id, (select email from public.profiles where id = p_actor_id), v_before, v_after);
  return v_after;
end;
$$;

revoke all on function public.storefront_commercial_switch(uuid, text, boolean, jsonb) from public, anon, authenticated, service_role;
grant execute on function public.storefront_commercial_switch(uuid, text, boolean, jsonb) to service_role;

-- Suspensión operativa de Andreani. Inicial: sin suspender.
insert into public.site_settings (key, value) values ('andreani_operations', '{"suspended": false}'::jsonb)
on conflict (key) do nothing;

create function public.andreani_operations_set(p_actor_id uuid, p_suspended boolean)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_before jsonb;
  v_after jsonb := jsonb_build_object('suspended', p_suspended);
begin
  if auth.role() is distinct from 'service_role' or p_actor_id is null or not exists (
    select 1 from public.profiles where id = p_actor_id and rol in ('admin', 'super_admin')
  ) then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;
  if p_suspended is null then
    raise exception 'ANDREANI_OPERATIONS_INVALID' using errcode = 'P0001';
  end if;
  insert into public.site_settings (key, value) values ('andreani_operations', '{"suspended": false}'::jsonb)
  on conflict (key) do nothing;
  -- Espera a los claims en curso (for share) y bloquea a los siguientes.
  select value into v_before from public.site_settings where key = 'andreani_operations' for update;
  if v_before = v_after then
    return p_suspended;
  end if;
  update public.site_settings set value = v_after, updated_by = p_actor_id, updated_at = clock_timestamp() where key = 'andreani_operations';
  insert into public.audit_logs (table_name, action, record_id, actor_user_id, actor_email, before_data, after_data)
  values ('site_settings', 'UPDATE', 'andreani_operations', p_actor_id, (select email from public.profiles where id = p_actor_id), v_before, v_after);
  return p_suspended;
end;
$$;

revoke all on function public.andreani_operations_set(uuid, boolean) from public, anon, authenticated, service_role;
grant execute on function public.andreani_operations_set(uuid, boolean) to service_role;

create or replace function public.claim_andreani_shipment_creation(
  p_order_id bigint,
  p_claim_token uuid,
  p_environment text
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_attempts integer;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'No tenés permisos para generar este envío.';
  end if;

  if p_order_id is null or p_claim_token is null then
    raise exception 'ANDREANI_SHIPMENT_CLAIM_INVALID';
  end if;

  if p_environment is null or p_environment not in ('QA', 'PROD') then
    raise exception 'ANDREANI_SHIPMENT_CLAIM_INVALID_ENVIRONMENT';
  end if;

  -- Sólo la suspensión operativa bloquea: dejar de vender Andreani no impide
  -- despachar lo ya vendido. Ausente o inválida = bloqueado.
  perform 1 from public.site_settings
  where key = 'andreani_operations' and value -> 'suspended' = 'false'::jsonb
  for share;
  if not found then
    return null;
  end if;

  -- Un claim vencido es ambiguo aunque haya sido tomado en otro ambiente:
  -- no puede abrirse otro POST hasta conciliar el resultado externo. Misma
  -- semántica que antes, ahora factorizada en sweep_stale_andreani_claims()
  -- para que resolve_andreani_reconciliation() pueda reutilizarla sin
  -- duplicar el predicado.
  perform public.sweep_stale_andreani_claims();

  update public.ordenes
  set
    andreani_creation_status = 'claimed',
    andreani_creation_claim_token = p_claim_token,
    andreani_creation_claimed_at = now(),
    andreani_creation_environment = p_environment,
    andreani_creation_attempts = coalesce(andreani_creation_attempts, 0) + 1
  where id = p_order_id
    and nullif(btrim(coalesce(andreani_envio_id, '')), '') is null
    and (
      andreani_creation_status is null
      or andreani_creation_status = 'failed'
      -- Rechazo determinístico (400/422): Andreani no creó nada, así que
      -- es reclamable en cualquier ambiente, incluido el mismo que lo
      -- rechazó, sin esperar a que cambie QA<->PROD.
      or andreani_creation_status = 'rejected'
    )
    and lower(coalesce(estado, '')) in ('pendiente', 'pagado')
    and lower(coalesce(shipping_provider, envio_proveedor, '')) = 'andreani'
    and lower(coalesce(financial_status, '')) not in (
      'cancellation_requested',
      'cancelled',
      'refund_pending',
      'refunded'
    )
    and shipping_type in ('domicilio', 'sucursal')
    and (
      paid_at is not null
      or coalesce(payment_confirmed_amount, 0) > 0
      or lower(coalesce(payment_status, '')) in (
        'confirmado',
        'approved',
        'confirmed'
      )
      or lower(coalesce(financial_status, '')) = 'payment_confirmed'
    )
    and invoice_status = 'authorized'
    and nullif(btrim(coalesce(invoice_cae, '')), '') is not null
    and invoice_number is not null
    and invoice_point is not null
  returning andreani_creation_attempts into v_attempts;

  return v_attempts;
end;
$$;

comment on function public.claim_andreani_shipment_creation(bigint, uuid, text) is
  'Reclama atómicamente una creación Andreani para un pedido pagado, facturado y sin resultado externo ambiguo pendiente, en modalidad domicilio o sucursal. La bloquea la suspensión operativa (andreani_operations), no la venta (andreani_commercial). El barrido de claims vencidos vive en sweep_stale_andreani_claims().';

revoke all on function public.claim_andreani_shipment_creation(bigint, uuid, text) from public, anon, authenticated;
grant execute on function public.claim_andreani_shipment_creation(bigint, uuid, text) to service_role;

notify pgrst, 'reload schema';

commit;
