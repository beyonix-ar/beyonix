-- Correo Argentino PAQ.AR — Etapa 1: tarifario configurable y simulador
-- logístico ADMINISTRATIVO.
--
-- Migración aditiva y aislada: crea sólo objetos nuevos con prefijo
-- correo_sim_. No modifica pedidos, checkout, Andreani, Envío BEYONIX,
-- despachos ni las guardas existentes de Correo Argentino (MiCorreo).
-- Nada de lo que se guarda acá cambia lo que ve o paga un cliente.
--
-- Modelo:
--   * correo_sim_settings: fila única con el modo del simulador. En esta
--     etapa la restricción sólo admite 'disabled' y 'simulation'; 'manual' y
--     'api' quedan bloqueados en la base además de en el servidor.
--   * correo_sim_tariff_versions: cada versión guarda un documento completo
--     (zonas, reglas geográficas, rangos tarifarios, embalaje y seguro). Los
--     borradores se editan con control de versión; publicada o archivada, la
--     versión es inmutable. Nunca se borran.
--   * correo_sim_simulations / correo_sim_observations: historial
--     inmutable (sin UPDATE ni DELETE). Sin datos personales: sólo datos
--     geográficos y logísticos.
-- Toda escritura pasa por RPC SECURITY DEFINER sólo para service_role que
-- revalidan al Admin y escriben audit_logs EN LA MISMA TRANSACCIÓN: si la
-- auditoría falla, no se persiste el cambio.

begin;

-- ---------------------------------------------------------------------------
-- 1. Validación estructural del documento de tarifa
-- ---------------------------------------------------------------------------

create or replace function public.correo_sim_nonneg_int(p_value jsonb, p_max numeric default 10000000000000)
returns boolean
language sql
immutable
set search_path = pg_catalog, public
as $$
  select coalesce(
    jsonb_typeof(p_value) = 'number'
      and (p_value #>> '{}')::numeric >= 0
      and (p_value #>> '{}')::numeric <= p_max
      and (p_value #>> '{}')::numeric = trunc((p_value #>> '{}')::numeric),
    false);
$$;

create or replace function public.correo_sim_optional_nonneg_int(p_value jsonb, p_max numeric default 10000000000000)
returns boolean
language sql
immutable
set search_path = pg_catalog, public
as $$
  select p_value is null or p_value = 'null'::jsonb or public.correo_sim_nonneg_int(p_value, p_max);
$$;

-- p_strict (publicación): además exige tarifas activas con base > 0 y rangos
-- de peso válidos. Un borrador puede estar incompleto, nunca con importes
-- negativos o tipos inválidos.
create or replace function public.correo_sim_document_is_valid(p_doc jsonb, p_strict boolean)
returns boolean
language sql
immutable
set search_path = pg_catalog, public
as $$
  select coalesce(
    jsonb_typeof(p_doc) = 'object'
    and p_doc ->> 'schemaVersion' = '1'
    and p_doc ->> 'multiParcelPolicy' = 'unsupported'
    and jsonb_typeof(p_doc -> 'origin') = 'object'
    and jsonb_typeof(p_doc -> 'zones') = 'array' and jsonb_array_length(p_doc -> 'zones') <= 60
    and jsonb_typeof(p_doc -> 'geoRules') = 'array' and jsonb_array_length(p_doc -> 'geoRules') <= 3000
    and jsonb_typeof(p_doc -> 'rates') = 'array' and jsonb_array_length(p_doc -> 'rates') <= 3000
    and jsonb_typeof(p_doc -> 'packaging') = 'object'
    and jsonb_typeof(p_doc -> 'insurance') = 'object'
    and (
      p_doc -> 'packaging' -> 'volumetricDivisor' = 'null'::jsonb
      or (public.correo_sim_nonneg_int(p_doc -> 'packaging' -> 'volumetricDivisor', 20000)
        and (p_doc -> 'packaging' ->> 'volumetricDivisor')::numeric >= 100)
    )
    and public.correo_sim_nonneg_int(p_doc -> 'packaging' -> 'maxWeightG', 1000000)
    and (p_doc -> 'packaging' ->> 'maxWeightG')::numeric > 0
    and public.correo_sim_nonneg_int(p_doc -> 'packaging' -> 'maxSideCm', 1000)
    and public.correo_sim_nonneg_int(p_doc -> 'packaging' -> 'maxSidesSumCm', 3000)
    and public.correo_sim_nonneg_int(p_doc -> 'packaging' -> 'extraPackagingWeightG', 100000)
    and public.correo_sim_nonneg_int(p_doc -> 'packaging' -> 'minBillableWeightG', 1000000)
    and public.correo_sim_nonneg_int(p_doc -> 'packaging' -> 'roundingStepG', 10000)
    and public.correo_sim_nonneg_int(p_doc -> 'insurance' -> 'percentBp', 10000)
    and public.correo_sim_nonneg_int(p_doc -> 'insurance' -> 'minCents')
    and public.correo_sim_optional_nonneg_int(p_doc -> 'insurance' -> 'maxCents')
    and not exists (
      select 1
      from jsonb_array_elements(p_doc -> 'rates') as rate(value)
      where jsonb_typeof(rate.value) <> 'object'
        or not public.correo_sim_nonneg_int(rate.value -> 'baseCents')
        or not public.correo_sim_nonneg_int(rate.value -> 'extraPerKgCents')
        or not public.correo_sim_nonneg_int(rate.value -> 'fixedSurchargeCents')
        or not public.correo_sim_nonneg_int(rate.value -> 'percentSurchargeBp', 100000)
        or not public.correo_sim_nonneg_int(rate.value -> 'additionalCostCents')
        or not public.correo_sim_nonneg_int(rate.value -> 'minWeightG', 1000000)
        or not public.correo_sim_nonneg_int(rate.value -> 'maxWeightG', 1000000)
        or not public.correo_sim_optional_nonneg_int(rate.value -> 'minVolumeCm3')
        or not public.correo_sim_optional_nonneg_int(rate.value -> 'maxVolumeCm3')
        or not public.correo_sim_optional_nonneg_int(rate.value -> 'extraFromWeightG', 1000000)
        or jsonb_typeof(rate.value -> 'active') <> 'boolean'
        or (rate.value ->> 'service') not in ('paqar_clasico', 'paqar_expreso')
        or (rate.value ->> 'deliveryMode') not in ('home', 'branch')
    )
    and (
      not p_strict
      or (
        exists (
          select 1 from jsonb_array_elements(p_doc -> 'rates') as rate(value)
          where (rate.value ->> 'active')::boolean
        )
        and not exists (
          select 1 from jsonb_array_elements(p_doc -> 'rates') as rate(value)
          where (rate.value ->> 'active')::boolean
            and ((rate.value ->> 'baseCents')::numeric <= 0
              or (rate.value ->> 'minWeightG')::numeric >= (rate.value ->> 'maxWeightG')::numeric)
        )
        and jsonb_array_length(p_doc -> 'zones') > 0
      )
    ),
    false);
$$;

-- ---------------------------------------------------------------------------
-- 2. Tablas
-- ---------------------------------------------------------------------------

create table public.correo_sim_tariff_versions (
  id uuid primary key default gen_random_uuid(),
  family_id uuid not null,
  version_number integer not null,
  name text not null,
  status text not null default 'draft',
  valid_from date not null,
  valid_until date,
  source text,
  verified_on date,
  notes text,
  document jsonb not null,
  based_on_version_id uuid references public.correo_sim_tariff_versions(id) on delete restrict,
  restored_from_version_id uuid references public.correo_sim_tariff_versions(id) on delete restrict,
  creation_idempotency_key text not null,
  creation_request_hash text not null,
  row_version integer not null default 1,
  created_by uuid not null,
  created_at timestamptz not null default clock_timestamp(),
  updated_by uuid not null,
  updated_at timestamptz not null default clock_timestamp(),
  published_by uuid,
  published_at timestamptz,
  constraint correo_sim_tariff_versions_family_number_unique unique (family_id, version_number),
  constraint correo_sim_tariff_versions_idempotency_unique unique (creation_idempotency_key),
  constraint correo_sim_tariff_versions_number_check check (version_number between 1 and 100000),
  constraint correo_sim_tariff_versions_name_check check (char_length(btrim(name)) between 1 and 120),
  constraint correo_sim_tariff_versions_status_check check (status in ('draft', 'published', 'archived')),
  constraint correo_sim_tariff_versions_validity_check check (valid_until is null or valid_until >= valid_from),
  constraint correo_sim_tariff_versions_source_check check (source is null or char_length(source) <= 200),
  constraint correo_sim_tariff_versions_notes_check check (notes is null or char_length(notes) <= 1000),
  constraint correo_sim_tariff_versions_key_check check (char_length(creation_idempotency_key) between 8 and 120),
  constraint correo_sim_tariff_versions_row_version_check check (row_version >= 1),
  constraint correo_sim_tariff_versions_published_check check ((status = 'draft' and published_at is null and published_by is null) or (status <> 'draft')),
  constraint correo_sim_tariff_versions_document_check check (public.correo_sim_document_is_valid(document, status = 'published'))
);

create index correo_sim_tariff_versions_family_idx on public.correo_sim_tariff_versions (family_id, version_number desc);
create index correo_sim_tariff_versions_status_idx on public.correo_sim_tariff_versions (status, updated_at desc);

create table public.correo_sim_settings (
  id smallint primary key default 1,
  mode text not null default 'disabled',
  active_tariff_version_id uuid references public.correo_sim_tariff_versions(id) on delete restrict,
  row_version integer not null default 1,
  updated_by uuid,
  updated_at timestamptz not null default clock_timestamp(),
  constraint correo_sim_settings_singleton_check check (id = 1),
  -- Etapa 1: sólo desactivado o simulación administrativa. 'manual' y 'api'
  -- requieren una migración futura revisada.
  constraint correo_sim_settings_mode_check check (mode in ('disabled', 'simulation')),
  constraint correo_sim_settings_row_version_check check (row_version >= 1)
);

insert into public.correo_sim_settings (id, mode) values (1, 'disabled') on conflict (id) do nothing;

create table public.correo_sim_simulations (
  id uuid primary key default gen_random_uuid(),
  tariff_version_id uuid not null references public.correo_sim_tariff_versions(id) on delete restrict,
  rerun_of_simulation_id uuid references public.correo_sim_simulations(id) on delete restrict,
  -- original: simulación cotizada en su fecha. comparison: recálculo del mismo
  -- escenario con otra versión, fecha u origen, enlazado a la original.
  kind text not null,
  -- Fecha civil argentina de cálculo y versión de las reglas del motor: sin
  -- ellas no se puede reproducir una simulación histórica.
  quote_date date not null,
  engine_version integer not null,
  comparison jsonb,
  simulation_mode text not null,
  service text not null,
  delivery_mode text not null,
  origin_code text not null,
  destination_province text not null,
  destination_postal_code text not null,
  destination_locality text,
  zone_code text not null,
  rate_rule_id text not null,
  real_weight_g integer not null,
  volumetric_weight_g integer,
  billable_weight_g integer not null,
  volume_cm3 numeric(16, 2) not null,
  declared_value_cents bigint not null,
  subtotal_cents bigint not null,
  carrier_cost_cents bigint not null,
  logistic_cost_cents bigint not null,
  bonus_cents bigint not null,
  customer_amount_cents bigint not null,
  input jsonb not null,
  result jsonb not null,
  idempotency_key text not null,
  request_hash text not null,
  created_by uuid not null,
  created_at timestamptz not null default clock_timestamp(),
  constraint correo_sim_simulations_idempotency_unique unique (idempotency_key),
  constraint correo_sim_simulations_mode_check check (simulation_mode in ('automatic', 'manual')),
  constraint correo_sim_simulations_kind_check check (
    (kind = 'original' and rerun_of_simulation_id is null and comparison is null)
    or (kind = 'comparison' and rerun_of_simulation_id is not null and jsonb_typeof(comparison) = 'object')
  ),
  constraint correo_sim_simulations_engine_check check (engine_version between 1 and 1000),
  constraint correo_sim_simulations_service_check check (service in ('paqar_clasico', 'paqar_expreso')),
  constraint correo_sim_simulations_delivery_check check (delivery_mode in ('home', 'branch')),
  constraint correo_sim_simulations_province_check check (destination_province ~ '^[A-HJ-NP-Z]$'),
  constraint correo_sim_simulations_postal_check check (destination_postal_code ~ '^[0-9]{4}$'),
  constraint correo_sim_simulations_locality_check check (destination_locality is null or char_length(destination_locality) <= 120),
  constraint correo_sim_simulations_weights_check check (
    real_weight_g > 0 and billable_weight_g > 0 and (volumetric_weight_g is null or volumetric_weight_g >= 0)
    and real_weight_g <= 1000000 and billable_weight_g <= 1000000 and volume_cm3 >= 0
  ),
  constraint correo_sim_simulations_amounts_check check (
    declared_value_cents >= 0 and subtotal_cents >= 0 and carrier_cost_cents > 0
    and logistic_cost_cents >= carrier_cost_cents and bonus_cents >= 0 and customer_amount_cents >= 0
    -- Mismo tope que CORREO_SIM_MAX_AMOUNT_CENTS ($ 100.000.000).
    and declared_value_cents <= 10000000000 and logistic_cost_cents <= 10000000000
    and bonus_cents + customer_amount_cents = logistic_cost_cents
  ),
  constraint correo_sim_simulations_json_check check (jsonb_typeof(input) = 'object' and jsonb_typeof(result) = 'object'),
  constraint correo_sim_simulations_key_check check (char_length(idempotency_key) between 8 and 120)
);

create index correo_sim_simulations_created_idx on public.correo_sim_simulations (created_at desc);
create index correo_sim_simulations_tariff_idx on public.correo_sim_simulations (tariff_version_id);
create index correo_sim_simulations_rerun_idx on public.correo_sim_simulations (rerun_of_simulation_id) where rerun_of_simulation_id is not null;

create table public.correo_sim_observations (
  id uuid primary key default gen_random_uuid(),
  simulation_id uuid not null references public.correo_sim_simulations(id) on delete restrict,
  observed_amount_cents bigint not null,
  observed_on date not null,
  source text not null,
  notes text,
  observed_min_days smallint,
  observed_max_days smallint,
  estimated_cost_cents bigint not null,
  difference_cents bigint not null,
  -- bigint: con observado mínimo (1 centavo) y diferencia máxima el desvío
  -- llega a ~10^14 puntos básicos, fuera de integer.
  deviation_bp bigint not null,
  absorbed_cents bigint not null,
  -- Escenario comparable de la simulación observada (correo_sim_scenario_key):
  -- tarifa, origen, destino, modalidad, servicio, peso, medidas y valor declarado.
  scenario_key text not null,
  -- Repetición CONFIRMADA por el administrador de una observación equivalente
  -- (mismo escenario, fecha, fuente e importe): apunta a la primera de la serie.
  -- La original nunca se modifica ni se borra.
  repeat_of_observation_id uuid references public.correo_sim_observations(id) on delete restrict,
  idempotency_key text not null,
  request_hash text not null,
  created_by uuid not null,
  created_at timestamptz not null default clock_timestamp(),
  constraint correo_sim_observations_idempotency_unique unique (idempotency_key),
  constraint correo_sim_observations_scenario_check check (scenario_key ~ '^[0-9a-f]{32}$'),
  constraint correo_sim_observations_repeat_check check (repeat_of_observation_id is null or repeat_of_observation_id <> id),
  constraint correo_sim_observations_amount_check check (
    observed_amount_cents > 0 and observed_amount_cents <= 10000000000
    and estimated_cost_cents > 0 and estimated_cost_cents <= 10000000000
  ),
  constraint correo_sim_observations_source_check check (char_length(btrim(source)) between 1 and 200),
  constraint correo_sim_observations_notes_check check (notes is null or char_length(notes) <= 1000),
  constraint correo_sim_observations_days_check check (
    (observed_min_days is null or observed_min_days between 0 and 365)
    and (observed_max_days is null or observed_max_days between 0 and 365)
    and (observed_min_days is null or observed_max_days is null or observed_min_days <= observed_max_days)
  ),
  constraint correo_sim_observations_difference_check check (difference_cents = estimated_cost_cents - observed_amount_cents),
  constraint correo_sim_observations_absorbed_check check (absorbed_cents >= 0),
  constraint correo_sim_observations_key_check check (char_length(idempotency_key) between 8 and 130)
);

create index correo_sim_observations_simulation_idx on public.correo_sim_observations (simulation_id);
-- Detección de observaciones equivalentes y métricas por escenario.
create index correo_sim_observations_scenario_idx on public.correo_sim_observations (scenario_key, observed_on, observed_amount_cents);
create index correo_sim_observations_repeat_idx on public.correo_sim_observations (repeat_of_observation_id) where repeat_of_observation_id is not null;
-- Orden determinista del historial (y cursor de paginación): fecha observada,
-- alta y id, todos descendentes.
create index correo_sim_observations_order_idx on public.correo_sim_observations (observed_on desc, created_at desc, id desc);
create index correo_sim_simulations_destination_idx on public.correo_sim_simulations (destination_province, destination_postal_code);
create index correo_sim_simulations_group_idx on public.correo_sim_simulations (zone_code, service, delivery_mode);

-- Sin acceso público: RLS activo y sin políticas; sólo la API de Admin
-- (service_role) lee. Toda escritura pasa por las RPC de abajo.
alter table public.correo_sim_settings enable row level security;
alter table public.correo_sim_tariff_versions enable row level security;
alter table public.correo_sim_simulations enable row level security;
alter table public.correo_sim_observations enable row level security;
revoke all on public.correo_sim_settings, public.correo_sim_tariff_versions,
  public.correo_sim_simulations, public.correo_sim_observations
  from public, anon, authenticated, service_role;
grant select on public.correo_sim_settings, public.correo_sim_tariff_versions,
  public.correo_sim_simulations, public.correo_sim_observations to service_role;

-- ---------------------------------------------------------------------------
-- 3. Inmutabilidad
-- ---------------------------------------------------------------------------

create or replace function public.guard_correo_sim_tariff_version()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'CORREO_SIM_TARIFF_DELETE_FORBIDDEN' using errcode = '42501';
  end if;
  if new.family_id <> old.family_id or new.version_number <> old.version_number
    or new.created_by <> old.created_by or new.created_at <> old.created_at
    or new.creation_idempotency_key <> old.creation_idempotency_key
    or new.based_on_version_id is distinct from old.based_on_version_id
    or new.restored_from_version_id is distinct from old.restored_from_version_id then
    raise exception 'CORREO_SIM_TARIFF_IDENTITY_IMMUTABLE' using errcode = '42501';
  end if;
  if old.status <> 'draft' then
    -- Publicada o archivada: sólo puede pasar de publicada a archivada.
    if not (old.status = 'published' and new.status = 'archived')
      or new.name <> old.name or new.valid_from <> old.valid_from
      or new.valid_until is distinct from old.valid_until
      or new.source is distinct from old.source or new.verified_on is distinct from old.verified_on
      or new.notes is distinct from old.notes or new.document <> old.document
      or new.published_at is distinct from old.published_at or new.published_by is distinct from old.published_by then
      raise exception 'CORREO_SIM_TARIFF_IMMUTABLE' using errcode = '42501';
    end if;
  end if;
  if new.row_version <> old.row_version + 1 then
    raise exception 'CORREO_SIM_ROW_VERSION_REQUIRED' using errcode = '42501';
  end if;
  return new;
end;
$$;

create trigger correo_sim_tariff_versions_guard
before update or delete on public.correo_sim_tariff_versions
for each row execute function public.guard_correo_sim_tariff_version();

create or replace function public.guard_correo_sim_history()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
begin
  raise exception 'CORREO_SIM_HISTORY_IMMUTABLE' using errcode = '42501';
end;
$$;

create trigger correo_sim_simulations_guard
before update or delete on public.correo_sim_simulations
for each row execute function public.guard_correo_sim_history();

create trigger correo_sim_observations_guard
before update or delete on public.correo_sim_observations
for each row execute function public.guard_correo_sim_history();

create or replace function public.guard_correo_sim_settings()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'CORREO_SIM_SETTINGS_DELETE_FORBIDDEN' using errcode = '42501';
  end if;
  if new.active_tariff_version_id is not null and not exists (
    select 1 from public.correo_sim_tariff_versions
    where id = new.active_tariff_version_id and status = 'published'
  ) then
    raise exception 'CORREO_SIM_ACTIVE_TARIFF_NOT_PUBLISHED' using errcode = '23514';
  end if;
  return new;
end;
$$;

create trigger correo_sim_settings_guard
before update or delete on public.correo_sim_settings
for each row execute function public.guard_correo_sim_settings();

-- ---------------------------------------------------------------------------
-- 4. Auxiliares
-- ---------------------------------------------------------------------------

create or replace function public.correo_sim_require_admin(p_actor_id uuid)
returns void
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $$
begin
  if auth.role() is distinct from 'service_role' or p_actor_id is null or not exists (
    select 1 from public.profiles where id = p_actor_id and rol in ('admin', 'super_admin')
  ) then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;
end;
$$;

create or replace function public.correo_sim_audit(
  p_table text, p_action text, p_record_id text, p_actor_id uuid, p_before jsonb, p_after jsonb
)
returns void
language sql
security definer
set search_path = pg_catalog, public
as $$
  insert into public.audit_logs (table_name, action, record_id, actor_user_id, actor_email, before_data, after_data)
  values (p_table, p_action, p_record_id, p_actor_id,
    (select profiles.email from public.profiles where profiles.id = p_actor_id),
    p_before, p_after);
$$;

create or replace function public.correo_sim_text(p_value text, p_max integer)
returns text
language sql
immutable
set search_path = pg_catalog, public
as $$
  select left(nullif(regexp_replace(btrim(coalesce(p_value, '')), '\s+', ' ', 'g'), ''), p_max);
$$;

create or replace function public.correo_sim_date(p_value text)
returns date
language plpgsql
immutable
set search_path = pg_catalog, public
as $$
declare
  v_date date;
begin
  if p_value is null or p_value = '' then return null; end if;
  if p_value !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then raise exception 'CORREO_SIM_INVALID_DATE' using errcode = '22007'; end if;
  -- Fecha civil real: 2026-02-30 o 2026-99-99 son un error controlado, no un
  -- error de cast; el ida y vuelta descarta años fuera del calendario (0000).
  begin
    v_date := p_value::date;
  exception when others then
    raise exception 'CORREO_SIM_INVALID_DATE' using errcode = '22007';
  end;
  if to_char(v_date, 'YYYY-MM-DD') <> p_value then raise exception 'CORREO_SIM_INVALID_DATE' using errcode = '22007'; end if;
  return v_date;
end;
$$;

-- ---------------------------------------------------------------------------
-- 5. Configuración
-- ---------------------------------------------------------------------------

create or replace function public.correo_sim_update_settings(
  p_actor_id uuid, p_expected_row_version integer, p_mode text, p_active_tariff_version_id uuid
)
returns public.correo_sim_settings
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_before public.correo_sim_settings%rowtype;
  v_after public.correo_sim_settings%rowtype;
begin
  perform public.correo_sim_require_admin(p_actor_id);
  if p_mode is null or p_mode not in ('disabled', 'simulation') then
    raise exception 'CORREO_SIM_MODE_LOCKED' using errcode = '42501';
  end if;
  select * into v_before from public.correo_sim_settings where id = 1 for update;
  if not found then raise exception 'CORREO_SIM_SETTINGS_MISSING'; end if;
  if p_expected_row_version is distinct from v_before.row_version then
    raise exception 'CORREO_SIM_VERSION_CONFLICT' using errcode = '40001';
  end if;
  if p_active_tariff_version_id is not null then
    perform 1 from public.correo_sim_tariff_versions where id = p_active_tariff_version_id and status = 'published' for share;
    if not found then raise exception 'CORREO_SIM_ACTIVE_TARIFF_NOT_PUBLISHED' using errcode = '23514'; end if;
  end if;
  update public.correo_sim_settings set
    mode = p_mode,
    active_tariff_version_id = p_active_tariff_version_id,
    row_version = row_version + 1,
    updated_by = p_actor_id,
    updated_at = clock_timestamp()
  where id = 1
  returning * into v_after;
  perform public.correo_sim_audit('correo_sim_settings', 'UPDATE', '1', p_actor_id, to_jsonb(v_before), to_jsonb(v_after));
  return v_after;
end;
$$;

-- ---------------------------------------------------------------------------
-- 6. Versiones de tarifa
-- ---------------------------------------------------------------------------

-- p_kind:
--   'new'         familia nueva, v1, documento recibido (validado por la API).
--   'duplicate'   familia nueva, v1, copia el documento de p_source_id.
--   'new_version' misma familia, número siguiente, copia el documento de p_source_id.
--   'restore'     misma familia, número siguiente, copia el documento de una
--                 versión anterior (nunca reescribe la versión restaurada).
-- El documento de las copias lo toma la base, no el navegador.
create or replace function public.correo_sim_create_tariff_version(
  p_actor_id uuid, p_kind text, p_source_id uuid, p_metadata jsonb, p_document jsonb, p_idempotency_key text
)
returns public.correo_sim_tariff_versions
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_existing public.correo_sim_tariff_versions%rowtype;
  v_source public.correo_sim_tariff_versions%rowtype;
  v_row public.correo_sim_tariff_versions%rowtype;
  v_family uuid;
  v_number integer;
  v_document jsonb;
  v_hash text := md5(coalesce(p_kind, '') || '|' || coalesce(p_source_id::text, '') || '|' ||
    coalesce(p_metadata, 'null'::jsonb)::text || '|' || coalesce(p_document, 'null'::jsonb)::text);
begin
  perform public.correo_sim_require_admin(p_actor_id);
  if p_idempotency_key is null or char_length(p_idempotency_key) not between 8 and 120 then
    raise exception 'IDEMPOTENCY_KEY_INVALID' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtext('correo-sim-tariff-create'), hashtext(p_idempotency_key));
  select * into v_existing from public.correo_sim_tariff_versions where creation_idempotency_key = p_idempotency_key;
  if found then
    if v_existing.creation_request_hash <> v_hash or v_existing.created_by <> p_actor_id then
      raise exception 'IDEMPOTENCY_PAYLOAD_MISMATCH' using errcode = '22023';
    end if;
    return v_existing;
  end if;
  if jsonb_typeof(p_metadata) is distinct from 'object' then raise exception 'CORREO_SIM_INVALID_METADATA' using errcode = '22023'; end if;

  if p_kind = 'new' then
    if p_source_id is not null then raise exception 'CORREO_SIM_INVALID_KIND' using errcode = '22023'; end if;
    v_family := gen_random_uuid();
    v_number := 1;
    v_document := p_document;
  elsif p_kind in ('duplicate', 'new_version', 'restore') then
    select * into v_source from public.correo_sim_tariff_versions where id = p_source_id;
    if not found then raise exception 'CORREO_SIM_TARIFF_NOT_FOUND' using errcode = 'P0002'; end if;
    v_document := v_source.document;
    if p_kind = 'duplicate' then
      v_family := gen_random_uuid();
      v_number := 1;
    else
      if p_kind = 'restore' and v_source.status = 'draft' then
        raise exception 'CORREO_SIM_RESTORE_REQUIRES_PUBLISHED' using errcode = '22023';
      end if;
      v_family := v_source.family_id;
      perform pg_advisory_xact_lock(hashtext('correo-sim-tariff-family'), hashtext(v_family::text));
      select coalesce(max(version_number), 0) + 1 into v_number
      from public.correo_sim_tariff_versions where family_id = v_family;
    end if;
  else
    raise exception 'CORREO_SIM_INVALID_KIND' using errcode = '22023';
  end if;

  insert into public.correo_sim_tariff_versions (
    family_id, version_number, name, status, valid_from, valid_until, source, verified_on, notes, document,
    based_on_version_id, restored_from_version_id, creation_idempotency_key, creation_request_hash,
    created_by, updated_by
  ) values (
    v_family, v_number,
    public.correo_sim_text(p_metadata ->> 'name', 120),
    'draft',
    public.correo_sim_date(p_metadata ->> 'validFrom'),
    public.correo_sim_date(p_metadata ->> 'validUntil'),
    public.correo_sim_text(p_metadata ->> 'source', 200),
    public.correo_sim_date(p_metadata ->> 'verifiedOn'),
    public.correo_sim_text(p_metadata ->> 'notes', 1000),
    v_document,
    case when p_kind in ('duplicate', 'new_version') then p_source_id end,
    case when p_kind = 'restore' then p_source_id end,
    p_idempotency_key, v_hash, p_actor_id, p_actor_id
  ) returning * into v_row;

  perform public.correo_sim_audit('correo_sim_tariff_versions', 'INSERT', v_row.id::text, p_actor_id, null,
    to_jsonb(v_row) || jsonb_build_object('scope', 'correo_sim_tariff_' || p_kind));
  return v_row;
end;
$$;

create or replace function public.correo_sim_update_tariff_draft(
  p_actor_id uuid, p_id uuid, p_expected_row_version integer, p_metadata jsonb, p_document jsonb
)
returns public.correo_sim_tariff_versions
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_before public.correo_sim_tariff_versions%rowtype;
  v_after public.correo_sim_tariff_versions%rowtype;
begin
  perform public.correo_sim_require_admin(p_actor_id);
  if jsonb_typeof(p_metadata) is distinct from 'object' then raise exception 'CORREO_SIM_INVALID_METADATA' using errcode = '22023'; end if;
  select * into v_before from public.correo_sim_tariff_versions where id = p_id for update;
  if not found then raise exception 'CORREO_SIM_TARIFF_NOT_FOUND' using errcode = 'P0002'; end if;
  if v_before.status <> 'draft' then raise exception 'CORREO_SIM_TARIFF_NOT_DRAFT' using errcode = '42501'; end if;
  if p_expected_row_version is distinct from v_before.row_version then
    raise exception 'CORREO_SIM_VERSION_CONFLICT' using errcode = '40001';
  end if;
  update public.correo_sim_tariff_versions set
    name = public.correo_sim_text(p_metadata ->> 'name', 120),
    valid_from = public.correo_sim_date(p_metadata ->> 'validFrom'),
    valid_until = public.correo_sim_date(p_metadata ->> 'validUntil'),
    source = public.correo_sim_text(p_metadata ->> 'source', 200),
    verified_on = public.correo_sim_date(p_metadata ->> 'verifiedOn'),
    notes = public.correo_sim_text(p_metadata ->> 'notes', 1000),
    document = p_document,
    row_version = row_version + 1,
    updated_by = p_actor_id,
    updated_at = clock_timestamp()
  where id = p_id
  returning * into v_after;
  perform public.correo_sim_audit('correo_sim_tariff_versions', 'UPDATE', p_id::text, p_actor_id, to_jsonb(v_before), to_jsonb(v_after));
  return v_after;
end;
$$;

create or replace function public.correo_sim_set_tariff_status(
  p_actor_id uuid, p_id uuid, p_expected_row_version integer, p_status text
)
returns public.correo_sim_tariff_versions
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_before public.correo_sim_tariff_versions%rowtype;
  v_after public.correo_sim_tariff_versions%rowtype;
begin
  perform public.correo_sim_require_admin(p_actor_id);
  select * into v_before from public.correo_sim_tariff_versions where id = p_id for update;
  if not found then raise exception 'CORREO_SIM_TARIFF_NOT_FOUND' using errcode = 'P0002'; end if;
  if p_expected_row_version is distinct from v_before.row_version then
    raise exception 'CORREO_SIM_VERSION_CONFLICT' using errcode = '40001';
  end if;
  if not ((v_before.status = 'draft' and p_status in ('published', 'archived'))
    or (v_before.status = 'published' and p_status = 'archived')) then
    raise exception 'CORREO_SIM_INVALID_TRANSITION' using errcode = '22023';
  end if;
  if p_status = 'archived' and exists (
    select 1 from public.correo_sim_settings where active_tariff_version_id = p_id
  ) then
    raise exception 'CORREO_SIM_TARIFF_ACTIVE' using errcode = '23514';
  end if;
  update public.correo_sim_tariff_versions set
    status = p_status,
    published_at = case when p_status = 'published' then clock_timestamp() else published_at end,
    published_by = case when p_status = 'published' then p_actor_id else published_by end,
    row_version = row_version + 1,
    updated_by = p_actor_id,
    updated_at = clock_timestamp()
  where id = p_id
  returning * into v_after;
  perform public.correo_sim_audit('correo_sim_tariff_versions', 'UPDATE', p_id::text, p_actor_id,
    jsonb_build_object('status', v_before.status, 'rowVersion', v_before.row_version),
    jsonb_build_object('status', v_after.status, 'rowVersion', v_after.row_version, 'scope', 'correo_sim_tariff_status'));
  return v_after;
end;
$$;

-- ---------------------------------------------------------------------------
-- 7. Simulaciones y observaciones (historial inmutable)
-- ---------------------------------------------------------------------------

-- Escenario comparable de una simulación (H-04): versión de tarifa, origen,
-- destino (localidad sin mayúsculas ni tildes), modalidad, servicio, pesos,
-- medidas finales y valor declarado. Dos observaciones del mismo escenario,
-- fecha, fuente e importe son equivalentes (posible duplicado accidental).
create or replace function public.correo_sim_scenario_key(p_simulation public.correo_sim_simulations)
returns text
language sql
immutable
set search_path = pg_catalog, public
as $$
  select md5(concat_ws('|',
    p_simulation.tariff_version_id::text,
    p_simulation.origin_code,
    p_simulation.destination_province,
    p_simulation.destination_postal_code,
    lower(translate(coalesce(btrim(p_simulation.destination_locality), ''), 'ÁÉÍÓÚÜÑáéíóúüñ', 'AEIOUUNaeiouun')),
    p_simulation.simulation_mode,
    p_simulation.service,
    p_simulation.delivery_mode,
    p_simulation.real_weight_g::text,
    p_simulation.billable_weight_g::text,
    p_simulation.volume_cm3::text,
    coalesce((p_simulation.result -> 'parcel' -> 'dims')::text, ''),
    p_simulation.declared_value_cents::text
  ));
$$;

create or replace function public.correo_sim_insert_observation(
  p_actor_id uuid, p_simulation public.correo_sim_simulations, p_observation jsonb, p_idempotency_key text
)
returns public.correo_sim_observations
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_row public.correo_sim_observations%rowtype;
  v_equivalent public.correo_sim_observations%rowtype;
  v_observed bigint;
  v_difference bigint;
  v_observed_on date;
  v_source text;
  v_scenario text;
  v_confirm boolean;
begin
  if jsonb_typeof(p_observation) is distinct from 'object'
    or not public.correo_sim_nonneg_int(p_observation -> 'observedAmountCents', 10000000000)
    or (p_observation ->> 'observedAmountCents')::bigint <= 0
    or jsonb_typeof(coalesce(p_observation -> 'confirmRepeat', 'false'::jsonb)) <> 'boolean' then
    raise exception 'CORREO_SIM_INVALID_OBSERVATION' using errcode = '22023';
  end if;
  v_observed := (p_observation ->> 'observedAmountCents')::bigint;
  v_difference := p_simulation.carrier_cost_cents - v_observed;
  v_observed_on := public.correo_sim_date(p_observation ->> 'observedOn');
  -- Margen de un día por husos horarios entre el servidor y Argentina.
  if v_observed_on is null or v_observed_on > current_date + 1 then
    raise exception 'CORREO_SIM_INVALID_OBSERVATION_DATE' using errcode = '22023';
  end if;
  v_source := public.correo_sim_text(p_observation ->> 'source', 200);
  v_scenario := public.correo_sim_scenario_key(p_simulation);
  v_confirm := coalesce((p_observation ->> 'confirmRepeat')::boolean, false);

  -- Política de repetidas (H-04). La misma clave de idempotencia ya se resolvió
  -- antes (reintento técnico). Con otra clave, una observación EQUIVALENTE
  -- (mismo escenario, fecha observada, fuente e importe) se rechaza como posible
  -- duplicado salvo que el administrador confirme que es una nueva medición;
  -- otra fecha, fuente, importe o paquete es una cotización distinta y se
  -- guarda sin preguntar. El candado por escenario serializa dos altas
  -- concurrentes equivalentes: la segunda ve a la primera.
  perform pg_advisory_xact_lock(hashtext('correo-sim-observation-scenario'), hashtext(v_scenario));
  select * into v_equivalent
  from public.correo_sim_observations
  where scenario_key = v_scenario and observed_on = v_observed_on and observed_amount_cents = v_observed
    and lower(source) = lower(v_source)
  order by (repeat_of_observation_id is null) desc, created_at, id
  limit 1;
  if found and not v_confirm then
    raise exception 'CORREO_SIM_OBSERVATION_POSSIBLE_DUPLICATE' using errcode = 'P0001',
      detail = jsonb_build_object('observationId', v_equivalent.id, 'simulationId', v_equivalent.simulation_id,
        'observedOn', v_equivalent.observed_on, 'createdAt', v_equivalent.created_at)::text;
  end if;

  insert into public.correo_sim_observations (
    simulation_id, observed_amount_cents, observed_on, source, notes, observed_min_days, observed_max_days,
    estimated_cost_cents, difference_cents, deviation_bp, absorbed_cents, scenario_key, repeat_of_observation_id,
    idempotency_key, request_hash, created_by
  ) values (
    p_simulation.id, v_observed,
    v_observed_on,
    v_source,
    public.correo_sim_text(p_observation ->> 'notes', 1000),
    (p_observation ->> 'observedMinDays')::smallint,
    (p_observation ->> 'observedMaxDays')::smallint,
    p_simulation.carrier_cost_cents,
    v_difference,
    -- Misma fórmula que deviationBasisPoints() (calibration.ts): mitad alejándose
    -- de cero, en numeric (exacto) y guardada en bigint. v_observed > 0 ya se validó.
    (sign(v_difference) * floor((abs(v_difference)::numeric * 20000 + v_observed) / (v_observed::numeric * 2)))::bigint,
    greatest(0, v_observed - p_simulation.customer_amount_cents),
    v_scenario,
    case when v_equivalent.id is null then null else coalesce(v_equivalent.repeat_of_observation_id, v_equivalent.id) end,
    p_idempotency_key, md5(p_observation::text), p_actor_id
  ) returning * into v_row;
  perform public.correo_sim_audit('correo_sim_observations', 'INSERT', v_row.id::text, p_actor_id, null, to_jsonb(v_row));
  return v_row;
end;
$$;

-- La API ejecutó el motor en el servidor con la versión leída de la base; la
-- base exige una versión publicada o archivada (inmutable) y revalida la
-- coherencia de los importes por restricciones.
create or replace function public.correo_sim_record_simulation(
  p_actor_id uuid, p_idempotency_key text, p_tariff_version_id uuid, p_rerun_of uuid,
  p_simulation jsonb, p_observation jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_existing public.correo_sim_simulations%rowtype;
  v_tariff public.correo_sim_tariff_versions%rowtype;
  v_row public.correo_sim_simulations%rowtype;
  v_observation public.correo_sim_observations%rowtype;
  v_quote_date date;
  v_hash text := md5(coalesce(p_tariff_version_id::text, '') || '|' || coalesce(p_rerun_of::text, '') || '|' ||
    coalesce(p_simulation, 'null'::jsonb)::text || '|' || coalesce(p_observation, 'null'::jsonb)::text);
begin
  perform public.correo_sim_require_admin(p_actor_id);
  if p_idempotency_key is null or char_length(p_idempotency_key) not between 8 and 120 then
    raise exception 'IDEMPOTENCY_KEY_INVALID' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtext('correo-sim-simulation'), hashtext(p_idempotency_key));
  select * into v_existing from public.correo_sim_simulations where idempotency_key = p_idempotency_key;
  if found then
    if v_existing.request_hash <> v_hash or v_existing.created_by <> p_actor_id then
      raise exception 'IDEMPOTENCY_PAYLOAD_MISMATCH' using errcode = '22023';
    end if;
    select * into v_observation from public.correo_sim_observations where idempotency_key = p_idempotency_key || ':obs';
    return jsonb_build_object('simulation', to_jsonb(v_existing), 'observation', case when found then to_jsonb(v_observation) end, 'replayed', true);
  end if;
  if (select mode from public.correo_sim_settings where id = 1) is distinct from 'simulation' then
    raise exception 'CORREO_SIM_DISABLED' using errcode = '42501';
  end if;
  v_quote_date := public.correo_sim_date(p_simulation -> 'input' ->> 'quoteDate');
  -- Una simulación original se calcula hoy (±1 día por husos horarios); una
  -- comparación puede evaluarse en una fecha pasada, nunca futura.
  if v_quote_date is null or v_quote_date > current_date + 1
    or (p_rerun_of is null and v_quote_date < current_date - 1) then
    raise exception 'CORREO_SIM_INVALID_QUOTE_DATE' using errcode = '22023';
  end if;
  if jsonb_typeof(p_simulation -> 'input' -> 'engineVersion') is distinct from 'number' then
    raise exception 'CORREO_SIM_ENGINE_VERSION_REQUIRED' using errcode = '22023';
  end if;
  if (p_rerun_of is null) <> (p_simulation -> 'comparison' is null or p_simulation -> 'comparison' = 'null'::jsonb) then
    raise exception 'CORREO_SIM_COMPARISON_MISMATCH' using errcode = '22023';
  end if;
  select * into v_tariff from public.correo_sim_tariff_versions where id = p_tariff_version_id for share;
  if not found then raise exception 'CORREO_SIM_TARIFF_NOT_FOUND' using errcode = 'P0002'; end if;
  if v_tariff.status = 'draft' then raise exception 'CORREO_SIM_TARIFF_NOT_PUBLISHED' using errcode = '22023'; end if;
  if p_rerun_of is not null and not exists (select 1 from public.correo_sim_simulations where id = p_rerun_of) then
    raise exception 'CORREO_SIM_SIMULATION_NOT_FOUND' using errcode = 'P0002';
  end if;
  if jsonb_typeof(p_simulation) is distinct from 'object' or p_simulation ->> 'status' is distinct from 'quoted' then
    raise exception 'CORREO_SIM_ONLY_QUOTED' using errcode = '22023';
  end if;

  insert into public.correo_sim_simulations (
    tariff_version_id, rerun_of_simulation_id, kind, quote_date, engine_version, comparison, simulation_mode, service, delivery_mode, origin_code,
    destination_province, destination_postal_code, destination_locality, zone_code, rate_rule_id,
    real_weight_g, volumetric_weight_g, billable_weight_g, volume_cm3, declared_value_cents, subtotal_cents,
    carrier_cost_cents, logistic_cost_cents, bonus_cents, customer_amount_cents, input, result,
    idempotency_key, request_hash, created_by
  ) values (
    p_tariff_version_id, p_rerun_of,
    case when p_rerun_of is null then 'original' else 'comparison' end,
    v_quote_date,
    (p_simulation -> 'input' ->> 'engineVersion')::integer,
    case when p_rerun_of is null then null else p_simulation -> 'comparison' end,
    p_simulation -> 'input' ->> 'simulationMode',
    p_simulation ->> 'service',
    p_simulation ->> 'deliveryMode',
    p_simulation -> 'input' ->> 'originCode',
    p_simulation -> 'input' -> 'destination' ->> 'provinceCode',
    p_simulation -> 'input' -> 'destination' ->> 'postalCode',
    public.correo_sim_text(p_simulation -> 'input' -> 'destination' ->> 'locality', 120),
    p_simulation -> 'zone' ->> 'code',
    p_simulation ->> 'rateRuleId',
    (p_simulation -> 'parcel' ->> 'realWeightG')::integer,
    (p_simulation -> 'parcel' ->> 'volumetricWeightG')::integer,
    (p_simulation -> 'parcel' ->> 'billableWeightG')::integer,
    (p_simulation -> 'parcel' ->> 'volumeCm3')::numeric,
    (p_simulation ->> 'declaredValueCents')::bigint,
    (p_simulation ->> 'subtotalCents')::bigint,
    (p_simulation -> 'price' ->> 'carrierCostCents')::bigint,
    (p_simulation -> 'price' ->> 'logisticCostCents')::bigint,
    (p_simulation -> 'price' ->> 'bonusCents')::bigint,
    (p_simulation -> 'price' ->> 'customerAmountCents')::bigint,
    p_simulation -> 'input',
    p_simulation - 'input' - 'comparison',
    p_idempotency_key, v_hash, p_actor_id
  ) returning * into v_row;
  perform public.correo_sim_audit('correo_sim_simulations', 'INSERT', v_row.id::text, p_actor_id, null,
    jsonb_build_object('tariffVersionId', v_row.tariff_version_id, 'rerunOf', v_row.rerun_of_simulation_id,
      'service', v_row.service, 'deliveryMode', v_row.delivery_mode, 'postalCode', v_row.destination_postal_code,
      'carrierCostCents', v_row.carrier_cost_cents, 'customerAmountCents', v_row.customer_amount_cents));

  if p_observation is not null and p_observation <> 'null'::jsonb then
    v_observation := public.correo_sim_insert_observation(p_actor_id, v_row, p_observation, p_idempotency_key || ':obs');
    return jsonb_build_object('simulation', to_jsonb(v_row), 'observation', to_jsonb(v_observation), 'replayed', false);
  end if;
  return jsonb_build_object('simulation', to_jsonb(v_row), 'observation', null, 'replayed', false);
end;
$$;

create or replace function public.correo_sim_record_observation(
  p_actor_id uuid, p_idempotency_key text, p_simulation_id uuid, p_observation jsonb
)
returns public.correo_sim_observations
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_existing public.correo_sim_observations%rowtype;
  v_simulation public.correo_sim_simulations%rowtype;
begin
  perform public.correo_sim_require_admin(p_actor_id);
  if p_idempotency_key is null or char_length(p_idempotency_key) not between 8 and 120 then
    raise exception 'IDEMPOTENCY_KEY_INVALID' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtext('correo-sim-observation'), hashtext(p_idempotency_key));
  select * into v_existing from public.correo_sim_observations where idempotency_key = p_idempotency_key;
  if found then
    if v_existing.request_hash <> md5(coalesce(p_observation, 'null'::jsonb)::text)
      or v_existing.created_by <> p_actor_id or v_existing.simulation_id <> p_simulation_id then
      raise exception 'IDEMPOTENCY_PAYLOAD_MISMATCH' using errcode = '22023';
    end if;
    return v_existing;
  end if;
  if (select mode from public.correo_sim_settings where id = 1) is distinct from 'simulation' then
    raise exception 'CORREO_SIM_DISABLED' using errcode = '42501';
  end if;
  select * into v_simulation from public.correo_sim_simulations where id = p_simulation_id;
  if not found then raise exception 'CORREO_SIM_SIMULATION_NOT_FOUND' using errcode = 'P0002'; end if;
  return public.correo_sim_insert_observation(p_actor_id, v_simulation, p_observation, p_idempotency_key);
end;
$$;

-- ---------------------------------------------------------------------------
-- 7 bis. Historial de calibración: filtros, métricas y paginación en la base
-- ---------------------------------------------------------------------------

-- Filtra en la base, calcula las métricas y los grupos para sugerencias sobre
-- TODO el conjunto filtrado (nunca sobre la página) y devuelve una página por
-- cursor (observed_on, created_at, id) estable aunque entren registros nuevos.
-- Redondeo de promedios: round(numeric), mitad alejándose de cero, igual que
-- roundHalfAwayFromZero() en calibration.ts. Sólo lectura; sólo service_role.
create or replace function public.correo_sim_query_observations(p_filters jsonb, p_limit integer, p_cursor jsonb)
returns jsonb
language plpgsql
stable
security invoker
set search_path = pg_catalog, public
as $$
declare
  v_filters jsonb := coalesce(p_filters, '{}'::jsonb);
  v_limit integer := least(greatest(coalesce(p_limit, 50), 1), 200);
  v_uuid constant text := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$';
  v_from date;
  v_to date;
  v_province text;
  v_locality text;
  v_postal text;
  v_zone text;
  v_service text;
  v_delivery text;
  v_tariff uuid;
  v_min_weight integer;
  v_max_weight integer;
  v_min_volume numeric;
  v_max_volume numeric;
  v_cursor_on date;
  v_cursor_at timestamptz;
  v_cursor_id uuid;
  v_summary jsonb;
  v_repetitions jsonb;
  v_weighted jsonb;
  v_groups jsonb;
  v_rows jsonb;
  v_count integer;
  v_last jsonb;
  v_key text;
begin
  -- Toda entrada se valida ANTES de cualquier cast: un valor inválido es un
  -- error controlado (22023), nunca un error interno de conversión.
  if jsonb_typeof(v_filters) <> 'object' then
    raise exception 'CORREO_SIM_INVALID_FILTERS' using errcode = '22023';
  end if;
  for v_key in select jsonb_object_keys(v_filters) loop
    if v_key not in ('from', 'to', 'provinceCode', 'locality', 'postalCode', 'zoneCode', 'service', 'deliveryMode',
      'tariffVersionId', 'minWeightG', 'maxWeightG', 'minVolumeCm3', 'maxVolumeCm3')
      or jsonb_typeof(v_filters -> v_key) not in ('string', 'number') then
      raise exception 'CORREO_SIM_INVALID_FILTERS' using errcode = '22023';
    end if;
  end loop;
  v_from := public.correo_sim_date(v_filters ->> 'from');
  v_to := public.correo_sim_date(v_filters ->> 'to');
  v_province := nullif(v_filters ->> 'provinceCode', '');
  -- Localidad: contiene, sin distinguir mayúsculas ni tildes.
  v_locality := nullif(lower(translate(btrim(coalesce(v_filters ->> 'locality', '')), 'ÁÉÍÓÚÜÑáéíóúüñ', 'AEIOUUNaeiouun')), '');
  v_postal := nullif(v_filters ->> 'postalCode', '');
  v_zone := nullif(v_filters ->> 'zoneCode', '');
  v_service := nullif(v_filters ->> 'service', '');
  v_delivery := nullif(v_filters ->> 'deliveryMode', '');
  if nullif(v_filters ->> 'tariffVersionId', '') !~ v_uuid
    or (v_province is not null and v_province !~ '^[A-HJ-NP-Z]$')
    or (v_postal is not null and v_postal !~ '^[0-9]{4}$')
    or (v_service is not null and v_service not in ('paqar_clasico', 'paqar_expreso'))
    or (v_delivery is not null and v_delivery not in ('home', 'branch'))
    or char_length(coalesce(v_locality, '')) > 120
    or nullif(v_filters ->> 'minWeightG', '') !~ '^[0-9]{1,9}$'
    or nullif(v_filters ->> 'maxWeightG', '') !~ '^[0-9]{1,9}$'
    or nullif(v_filters ->> 'minVolumeCm3', '') !~ '^[0-9]{1,10}$'
    or nullif(v_filters ->> 'maxVolumeCm3', '') !~ '^[0-9]{1,10}$' then
    raise exception 'CORREO_SIM_INVALID_FILTERS' using errcode = '22023';
  end if;
  v_tariff := nullif(v_filters ->> 'tariffVersionId', '')::uuid;
  v_min_weight := nullif(v_filters ->> 'minWeightG', '')::integer;
  v_max_weight := nullif(v_filters ->> 'maxWeightG', '')::integer;
  v_min_volume := nullif(v_filters ->> 'minVolumeCm3', '')::numeric;
  v_max_volume := nullif(v_filters ->> 'maxVolumeCm3', '')::numeric;
  if v_from > v_to or v_min_weight > v_max_weight or v_min_volume > v_max_volume then
    raise exception 'CORREO_SIM_INVALID_FILTERS' using errcode = '22023';
  end if;
  if p_cursor is not null and p_cursor <> 'null'::jsonb then
    if jsonb_typeof(p_cursor) <> 'object' or coalesce(p_cursor ->> 'id', '') !~ v_uuid
      or coalesce(p_cursor ->> 'createdAt', '') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?(Z|[+-][0-9]{2}(:?[0-9]{2})?)$' then
      raise exception 'CORREO_SIM_INVALID_CURSOR' using errcode = '22023';
    end if;
    begin
      v_cursor_on := public.correo_sim_date(p_cursor ->> 'observedOn');
      v_cursor_at := (p_cursor ->> 'createdAt')::timestamptz;
    exception when others then
      raise exception 'CORREO_SIM_INVALID_CURSOR' using errcode = '22023';
    end;
    v_cursor_id := (p_cursor ->> 'id')::uuid;
    if v_cursor_on is null then
      raise exception 'CORREO_SIM_INVALID_CURSOR' using errcode = '22023';
    end if;
  end if;

  with filtered as materialized (
    select o.id, o.observed_on, o.created_at, o.difference_cents, o.deviation_bp, o.scenario_key,
      o.repeat_of_observation_id is not null as confirmed_repeat,
      -- Posible duplicado: sin confirmar como repetición y con una observación
      -- anterior del mismo escenario, fecha e importe (aunque la fuente difiera).
      (o.repeat_of_observation_id is null and exists (
        select 1 from public.correo_sim_observations e
        where e.scenario_key = o.scenario_key and e.observed_on = o.observed_on
          and e.observed_amount_cents = o.observed_amount_cents
          and (e.created_at, e.id) < (o.created_at, o.id)
      )) as possible_duplicate,
      s.zone_code, s.service, s.delivery_mode
    from public.correo_sim_observations o
    join public.correo_sim_simulations s on s.id = o.simulation_id
    where (v_from is null or o.observed_on >= v_from)
      and (v_to is null or o.observed_on <= v_to)
      and (v_province is null or s.destination_province = v_province)
      and (v_postal is null or s.destination_postal_code = v_postal)
      and (v_locality is null or lower(translate(coalesce(s.destination_locality, ''), 'ÁÉÍÓÚÜÑáéíóúüñ', 'AEIOUUNaeiouun'))
        like '%' || replace(replace(replace(v_locality, '\', '\\'), '%', '\%'), '_', '\_') || '%' escape '\')
      and (v_zone is null or s.zone_code = v_zone)
      and (v_service is null or s.service = v_service)
      and (v_delivery is null or s.delivery_mode = v_delivery)
      and (v_tariff is null or s.tariff_version_id = v_tariff)
      and (v_min_weight is null or s.billable_weight_g >= v_min_weight)
      and (v_max_weight is null or s.billable_weight_g <= v_max_weight)
      and (v_min_volume is null or s.volume_cm3 >= v_min_volume)
      and (v_max_volume is null or s.volume_cm3 <= v_max_volume)
  ),
  summary as (
    select jsonb_build_object(
      'count', count(*),
      'meanAbsoluteErrorCents', round(avg(abs(difference_cents)))::bigint,
      'meanAbsolutePercentErrorBp', round(avg(abs(deviation_bp)))::bigint,
      'maxAbsoluteDifferenceCents', max(abs(difference_cents)),
      'meanDeviationBp', round(avg(deviation_bp))::bigint,
      'underestimates', count(*) filter (where difference_cents < 0),
      'overestimates', count(*) filter (where difference_cents > 0),
      'exact', count(*) filter (where difference_cents = 0)
    ) as j,
    jsonb_build_object(
      'total', count(*),
      'originals', count(*) filter (where not confirmed_repeat),
      'confirmedRepeats', count(*) filter (where confirmed_repeat),
      'possibleDuplicates', count(*) filter (where possible_duplicate),
      'scenarios', count(distinct scenario_key)
    ) as r
    from filtered
  ),
  -- Métricas ponderadas por escenario comparable: cada escenario pesa 1 sin
  -- importar cuántas veces se observó. Promedio (redondeado) por escenario y
  -- luego promedio (redondeado) de esos promedios; mismo criterio que
  -- weightedCalibrationMetrics() en calibration.ts.
  by_scenario as (
    select round(avg(abs(difference_cents))) as mae, round(avg(abs(deviation_bp))) as mape, round(avg(deviation_bp)) as md
    from filtered
    group by scenario_key
  ),
  weighted as (
    select jsonb_build_object(
      'scenarioCount', count(*),
      'meanAbsoluteErrorCents', round(avg(mae))::bigint,
      'meanAbsolutePercentErrorBp', round(avg(mape))::bigint,
      'meanDeviationBp', round(avg(md))::bigint
    ) as j
    from by_scenario
  ),
  grouped as (
    select coalesce(jsonb_agg(g order by g ->> 'zoneCode', g ->> 'service', g ->> 'deliveryMode'), '[]'::jsonb) as j
    from (
      select jsonb_build_object(
        'zoneCode', zone_code, 'service', service, 'deliveryMode', delivery_mode,
        'count', count(*),
        'overCount', count(*) filter (where difference_cents > 0),
        'underCount', count(*) filter (where difference_cents < 0),
        'meanDeviationBp', round(avg(deviation_bp))::bigint
      ) as g
      from filtered
      group by zone_code, service, delivery_mode
    ) by_group
  ),
  page as (
    select f.id, f.observed_on, f.created_at,
      (to_jsonb(o) - 'idempotency_key' - 'request_hash' - 'created_by')
        || jsonb_build_object('possible_duplicate', f.possible_duplicate)
        || jsonb_build_object('correo_sim_simulations',
          to_jsonb(s) - 'input' - 'result' - 'comparison' - 'idempotency_key' - 'request_hash' - 'created_by') as row_json
    from filtered f
    join public.correo_sim_observations o on o.id = f.id
    join public.correo_sim_simulations s on s.id = o.simulation_id
    where v_cursor_id is null or (f.observed_on, f.created_at, f.id) < (v_cursor_on, v_cursor_at, v_cursor_id)
    order by f.observed_on desc, f.created_at desc, f.id desc
    limit v_limit + 1
  )
  select summary.j, summary.r, weighted.j, grouped.j,
    (select coalesce(jsonb_agg(row_json order by observed_on desc, created_at desc, id desc), '[]'::jsonb) from page),
    (select count(*)::integer from page)
  into v_summary, v_repetitions, v_weighted, v_groups, v_rows, v_count
  from summary, weighted, grouped;

  -- Se pidió una fila de más para saber si hay otra página.
  if v_count > v_limit then
    v_rows := v_rows - v_limit;
    v_last := v_rows -> (v_limit - 1);
  end if;

  return jsonb_build_object(
    'total', (v_summary ->> 'count')::integer,
    'metrics', v_summary,
    'repetitions', v_repetitions,
    'weighted', v_weighted,
    'groups', v_groups,
    'rows', v_rows,
    'nextCursor', case when v_last is null then null else jsonb_build_object(
      'observedOn', v_last ->> 'observed_on', 'createdAt', v_last ->> 'created_at', 'id', v_last ->> 'id') end
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- 8. Privilegios mínimos
-- ---------------------------------------------------------------------------

revoke all on function public.correo_sim_nonneg_int(jsonb, numeric) from public, anon, authenticated;
revoke all on function public.correo_sim_optional_nonneg_int(jsonb, numeric) from public, anon, authenticated;
revoke all on function public.correo_sim_document_is_valid(jsonb, boolean) from public, anon, authenticated;
revoke all on function public.guard_correo_sim_tariff_version() from public, anon, authenticated;
revoke all on function public.guard_correo_sim_history() from public, anon, authenticated;
revoke all on function public.guard_correo_sim_settings() from public, anon, authenticated;
revoke all on function public.correo_sim_require_admin(uuid) from public, anon, authenticated, service_role;
revoke all on function public.correo_sim_audit(text, text, text, uuid, jsonb, jsonb) from public, anon, authenticated, service_role;
revoke all on function public.correo_sim_text(text, integer) from public, anon, authenticated;
revoke all on function public.correo_sim_date(text) from public, anon, authenticated;
revoke all on function public.correo_sim_scenario_key(public.correo_sim_simulations) from public, anon, authenticated, service_role;
revoke all on function public.correo_sim_insert_observation(uuid, public.correo_sim_simulations, jsonb, text) from public, anon, authenticated, service_role;
revoke all on function public.correo_sim_update_settings(uuid, integer, text, uuid) from public, anon, authenticated, service_role;
revoke all on function public.correo_sim_create_tariff_version(uuid, text, uuid, jsonb, jsonb, text) from public, anon, authenticated, service_role;
revoke all on function public.correo_sim_update_tariff_draft(uuid, uuid, integer, jsonb, jsonb) from public, anon, authenticated, service_role;
revoke all on function public.correo_sim_set_tariff_status(uuid, uuid, integer, text) from public, anon, authenticated, service_role;
revoke all on function public.correo_sim_record_simulation(uuid, text, uuid, uuid, jsonb, jsonb) from public, anon, authenticated, service_role;
revoke all on function public.correo_sim_record_observation(uuid, text, uuid, jsonb) from public, anon, authenticated, service_role;
revoke all on function public.correo_sim_query_observations(jsonb, integer, jsonb) from public, anon, authenticated, service_role;

grant execute on function public.correo_sim_update_settings(uuid, integer, text, uuid) to service_role;
grant execute on function public.correo_sim_create_tariff_version(uuid, text, uuid, jsonb, jsonb, text) to service_role;
grant execute on function public.correo_sim_update_tariff_draft(uuid, uuid, integer, jsonb, jsonb) to service_role;
grant execute on function public.correo_sim_set_tariff_status(uuid, uuid, integer, text) to service_role;
grant execute on function public.correo_sim_record_simulation(uuid, text, uuid, uuid, jsonb, jsonb) to service_role;
grant execute on function public.correo_sim_record_observation(uuid, text, uuid, jsonb) to service_role;
grant execute on function public.correo_sim_query_observations(jsonb, integer, jsonb) to service_role;

notify pgrst, 'reload schema';

commit;
