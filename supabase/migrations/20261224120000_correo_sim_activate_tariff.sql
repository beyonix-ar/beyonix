-- «Generar y activar en simulador»: publicar un tarifario, elegirlo como
-- vigente y activar el simulador administrativo en UNA transacción. Si algo
-- falla no cambia nada: sigue la vigente anterior y el borrador se conserva.
--
-- Aditiva: no modifica tablas, datos ni funciones existentes. Sólo afecta al
-- simulador; no habilita ninguna modalidad comercial.
--
-- Repetir la misma activación (doble clic, respuesta perdida) devuelve la
-- configuración vigente sin escribir. El orden de bloqueo (configuración y
-- después tarifa) es el mismo que usa correo_sim_update_settings.

begin;

create function public.correo_sim_activate_tariff(
  p_actor_id uuid, p_tariff_id uuid, p_expected_tariff_row_version integer, p_expected_settings_row_version integer
)
returns public.correo_sim_settings
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_settings public.correo_sim_settings%rowtype;
  v_tariff public.correo_sim_tariff_versions%rowtype;
begin
  perform public.correo_sim_require_admin(p_actor_id);
  select * into v_settings from public.correo_sim_settings where id = 1 for update;
  if not found then raise exception 'CORREO_SIM_SETTINGS_MISSING'; end if;
  select * into v_tariff from public.correo_sim_tariff_versions where id = p_tariff_id for update;
  if not found then raise exception 'CORREO_SIM_TARIFF_NOT_FOUND' using errcode = 'P0002'; end if;

  if v_tariff.status = 'published' and v_settings.active_tariff_version_id = p_tariff_id and v_settings.mode = 'simulation' then
    return v_settings;
  end if;
  if p_expected_settings_row_version is distinct from v_settings.row_version
    or p_expected_tariff_row_version is distinct from v_tariff.row_version then
    raise exception 'CORREO_SIM_VERSION_CONFLICT' using errcode = '40001';
  end if;

  -- Una versión ya publicada es inmutable: sólo se la elige.
  if v_tariff.status <> 'published' then
    perform public.correo_sim_set_tariff_status(p_actor_id, p_tariff_id, v_tariff.row_version, 'published');
  end if;
  return public.correo_sim_update_settings(p_actor_id, v_settings.row_version, 'simulation', p_tariff_id);
end;
$$;

comment on function public.correo_sim_activate_tariff(uuid, uuid, integer, integer) is
  'Publica, elige como vigente y activa el simulador administrativo de Correo Argentino en una transacción. Idempotente.';

revoke all on function public.correo_sim_activate_tariff(uuid, uuid, integer, integer) from public, anon, authenticated, service_role;
grant execute on function public.correo_sim_activate_tariff(uuid, uuid, integer, integer) to service_role;

notify pgrst, 'reload schema';

commit;
