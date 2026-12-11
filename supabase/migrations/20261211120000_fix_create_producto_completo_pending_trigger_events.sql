-- create_producto_completo sin DDL dentro de la transacción (SQLSTATE 55006).
--
-- create_producto_completo() fallaba SIEMPRE con SQLSTATE 55006
-- ("cannot ALTER TABLE "productos" because it has pending trigger events").
--
-- Causa: la función deshabilitaba los triggers de auditoría con
-- ALTER TABLE ... DISABLE TRIGGER, insertaba el producto y volvía a
-- habilitarlos con ALTER TABLE ... ENABLE TRIGGER dentro de la misma
-- transacción. Desde 20260808210000_product_activation_requirements.sql,
-- productos tiene el CONSTRAINT TRIGGER validate_product_commercial_state
-- DEFERRABLE INITIALLY DEFERRED: cada INSERT deja un evento AFTER pendiente
-- hasta el COMMIT, y PostgreSQL rechaza cualquier ALTER TABLE sobre una
-- tabla con eventos pendientes (CheckTableNotInUse).
--
-- Corrección: misma semántica de auditoría sin DDL. audit_log_change()
-- (la función de los tres triggers que se deshabilitaban) ya respeta la
-- variable app.audit_skip; se activa LOCAL a la transacción durante los
-- INSERT y se restaura antes del registro consolidado. No se deshabilita ni
-- se elimina ningún trigger ni restricción: validate_*_commercial_state
-- sigue ejecutándose al COMMIT. Además se elimina el ACCESS EXCLUSIVE lock
-- sobre productos/variantes/imágenes/especificaciones que tomaba el ALTER.
-- Un error dentro de la función revierte la variable junto con la
-- (sub)transacción, por eso el bloque EXCEPTION ya no es necesario.

CREATE OR REPLACE FUNCTION public.create_producto_completo(p_producto jsonb, p_imagenes jsonb DEFAULT '[]'::jsonb, p_variantes jsonb DEFAULT '[]'::jsonb, p_especificaciones jsonb DEFAULT '[]'::jsonb)
 RETURNS productos
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_actor_user_id uuid := auth.uid();
  v_actor_email text := coalesce(auth.jwt() ->> 'email', current_setting('request.jwt.claim.email', true));
  v_producto public.productos%rowtype;
  v_imagen jsonb;
  v_variante jsonb;
  v_especificacion jsonb;
  v_previous_audit_skip text := current_setting('app.audit_skip', true);
  v_legacy_cuotas_sin_interes boolean := coalesce((p_producto ->> 'cuotas_sin_interes')::boolean, false);
  v_legacy_cuotas_maximas text := p_producto ->> 'cuotas_maximas';
begin
  if v_actor_user_id is null then
    raise exception 'Tenés que iniciar sesión para crear productos.';
  end if;

  if not exists (
    select 1
    from public.profiles
    where id = v_actor_user_id
      and rol in ('admin', 'super_admin')
  ) then
    raise exception 'Solo un administrador puede crear productos.';
  end if;

  p_imagenes := coalesce(p_imagenes, '[]'::jsonb);
  p_variantes := coalesce(p_variantes, '[]'::jsonb);
  p_especificaciones := coalesce(p_especificaciones, '[]'::jsonb);

  -- Supresión de la auditoría por fila mientras se arma el producto: el
  -- resumen consolidado se registra al final. Variable LOCAL de la
  -- transacción (no ALTER TABLE): no deja eventos pendientes en conflicto
  -- con los constraint triggers diferidos y no toma ACCESS EXCLUSIVE.
  perform set_config('app.audit_skip', 'true', true);

  insert into public.productos (
    nombre,
    slug,
    descripcion,
    video_url,
    precio,
    precio_anterior,
    descuento,
    cuotas_2_habilitadas,
    cuotas_3_habilitadas,
    cuotas_6_habilitadas,
    stock,
    categoria_id,
    destacado,
    activo,
    imagen_principal
  )
  values (
    trim(p_producto ->> 'nombre'),
    trim(p_producto ->> 'slug'),
    nullif(trim(coalesce(p_producto ->> 'descripcion', '')), ''),
    nullif(trim(coalesce(p_producto ->> 'video_url', '')), ''),
    (p_producto ->> 'precio')::numeric,
    nullif(p_producto ->> 'precio_anterior', '')::numeric,
    nullif(p_producto ->> 'descuento', '')::integer,
    coalesce((p_producto ->> 'cuotas_2_habilitadas')::boolean, false),
    coalesce(
      (p_producto ->> 'cuotas_3_habilitadas')::boolean,
      v_legacy_cuotas_sin_interes and v_legacy_cuotas_maximas = '3'
    ),
    coalesce(
      (p_producto ->> 'cuotas_6_habilitadas')::boolean,
      v_legacy_cuotas_sin_interes and v_legacy_cuotas_maximas = '6'
    ),
    coalesce((p_producto ->> 'stock')::integer, 0),
    nullif(p_producto ->> 'categoria_id', '')::integer,
    coalesce((p_producto ->> 'destacado')::boolean, false),
    coalesce((p_producto ->> 'activo')::boolean, false),
    nullif(trim(coalesce(p_producto ->> 'imagen_principal', '')), '')
  )
  returning *
  into v_producto;

  for v_imagen in
    select value
    from jsonb_array_elements(p_imagenes)
  loop
    if nullif(trim(coalesce(v_imagen ->> 'url', '')), '') is not null then
      insert into public.imagenes_producto (
        producto_id,
        url,
        orden
      )
      values (
        v_producto.id,
        trim(v_imagen ->> 'url'),
        coalesce((v_imagen ->> 'orden')::integer, 1)
      );
    end if;
  end loop;

  for v_variante in
    select value
    from jsonb_array_elements(p_variantes)
  loop
    insert into public.producto_variantes (
      producto_id,
      nombre,
      color_hex,
      stock,
      imagenes,
      activo,
      orden
    )
    values (
      v_producto.id,
      trim(v_variante ->> 'nombre'),
      trim(v_variante ->> 'color_hex'),
      coalesce((v_variante ->> 'stock')::integer, 0),
      coalesce(v_variante -> 'imagenes', '[]'::jsonb),
      coalesce((v_variante ->> 'activo')::boolean, true),
      coalesce((v_variante ->> 'orden')::integer, 1)
    );
  end loop;

  for v_especificacion in
    select value
    from jsonb_array_elements(p_especificaciones)
  loop
    if
      nullif(trim(coalesce(v_especificacion ->> 'icono', '')), '') is not null
      and nullif(trim(coalesce(v_especificacion ->> 'texto', '')), '') is not null
    then
      insert into public.producto_especificaciones (
        producto_id,
        icono,
        texto,
        orden,
        activo
      )
      values (
        v_producto.id,
        trim(v_especificacion ->> 'icono'),
        trim(v_especificacion ->> 'texto'),
        coalesce((v_especificacion ->> 'orden')::integer, 1),
        coalesce((v_especificacion ->> 'activo')::boolean, true)
      );
    end if;
  end loop;

  select *
  into v_producto
  from public.productos
  where id = v_producto.id;

  -- Restaura el valor previo: lo que siga en la transacción (p. ej. el
  -- UPDATE de create_producto_completo_v2) se audita como antes.
  perform set_config('app.audit_skip', coalesce(v_previous_audit_skip, ''), true);

  insert into public.audit_logs (
    table_name,
    action,
    record_id,
    actor_user_id,
    actor_email,
    before_data,
    after_data
  )
  values (
    'productos',
    'INSERT',
    v_producto.id::text,
    v_actor_user_id,
    v_actor_email,
    null,
    to_jsonb(v_producto) ||
      jsonb_build_object(
        'imagenes_cargadas', jsonb_array_length(p_imagenes),
        'variantes_cargadas', jsonb_array_length(p_variantes),
        'especificaciones_cargadas', jsonb_array_length(p_especificaciones)
      )
  );

  return v_producto;
end;
$function$;

-- Permisos sin cambios (CREATE OR REPLACE los conserva): authenticated y service_role.
