-- Etapa 1B — Configuración del motor de embalaje 3D (sólo administración).
--
-- Migración aditiva: una tabla de fila única y una función. No modifica
-- productos, pedidos, tarifas del simulador (20261221120000) ni ningún objeto
-- existente. Guarda cajas, reglas, correcciones logísticas del simulador y
-- parámetros en un documento validado por la API; las correcciones NO se
-- escriben en el catálogo.
--
-- Sin aplicar, el simulador funciona igual y guarda la configuración en el
-- navegador del administrador.
--
-- Ajustes del 22/12/2026, antes de aplicarla en ningún entorno: el documento
-- pasa al esquema 2 (perfiles de embalaje y pesos medidos) y volver a guardar
-- un documento idéntico no crea otra versión ni otro registro de auditoría,
-- para que una importación reintentada sea idempotente.
--
-- Reversión:
--   drop function public.packing_sim_save_config(uuid, integer, jsonb);
--   drop table public.packing_sim_config;

begin;

create table public.packing_sim_config (
  id smallint primary key default 1,
  -- {} = sin personalizar: la API usa los valores iniciales del motor.
  document jsonb not null default '{}'::jsonb,
  row_version integer not null default 1,
  updated_by uuid,
  updated_at timestamptz not null default clock_timestamp(),
  constraint packing_sim_config_singleton_check check (id = 1),
  constraint packing_sim_config_row_version_check check (row_version >= 1),
  constraint packing_sim_config_document_check check (
    jsonb_typeof(document) = 'object'
    and (document = '{}'::jsonb or coalesce(
      document ->> 'schemaVersion' = '2'
      and jsonb_typeof(document -> 'boxes') = 'array' and jsonb_array_length(document -> 'boxes') <= 60
      and jsonb_typeof(document -> 'rules') = 'array' and jsonb_array_length(document -> 'rules') <= 1000
      and jsonb_typeof(document -> 'corrections') = 'array' and jsonb_array_length(document -> 'corrections') <= 1000
      and jsonb_typeof(document -> 'profiles') = 'array' and jsonb_array_length(document -> 'profiles') <= 10
      and jsonb_typeof(document -> 'measurements') = 'array' and jsonb_array_length(document -> 'measurements') <= 500
      and jsonb_typeof(document -> 'params') = 'object', false))
  )
);

insert into public.packing_sim_config (id) values (1);

alter table public.packing_sim_config enable row level security;
revoke all on public.packing_sim_config from public, anon, authenticated, service_role;
grant select on public.packing_sim_config to service_role;

-- Única escritura: revalida al Admin, controla la versión y audita en la misma transacción.
create function public.packing_sim_save_config(p_actor_id uuid, p_expected_row_version integer, p_document jsonb)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_before public.packing_sim_config%rowtype;
  v_after public.packing_sim_config%rowtype;
begin
  if auth.role() is distinct from 'service_role' or p_actor_id is null or not exists (
    select 1 from public.profiles where id = p_actor_id and rol in ('admin', 'super_admin')
  ) then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;
  select * into strict v_before from public.packing_sim_config where id = 1 for update;
  -- Reintento de un guardado que ya se había aplicado: mismo contenido, nada que hacer.
  if v_before.document = p_document then
    return v_before.row_version;
  end if;
  if p_expected_row_version is distinct from v_before.row_version then
    raise exception 'PACKING_VERSION_CONFLICT' using errcode = 'P0001';
  end if;
  update public.packing_sim_config set
    document = p_document,
    row_version = row_version + 1,
    updated_by = p_actor_id,
    updated_at = clock_timestamp()
  where id = 1
  returning * into v_after;
  insert into public.audit_logs (table_name, action, record_id, actor_user_id, actor_email, before_data, after_data)
  values ('packing_sim_config', 'UPDATE', '1', p_actor_id,
    (select email from public.profiles where id = p_actor_id), to_jsonb(v_before), to_jsonb(v_after));
  return v_after.row_version;
end;
$$;

revoke all on function public.packing_sim_save_config(uuid, integer, jsonb) from public, anon, authenticated, service_role;
grant execute on function public.packing_sim_save_config(uuid, integer, jsonb) to service_role;

notify pgrst, 'reload schema';

commit;
