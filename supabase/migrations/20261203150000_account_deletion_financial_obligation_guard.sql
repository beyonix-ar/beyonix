-- Baja de cuenta: protección de obligaciones financieras pendientes.
--
-- HUECO (reproducido en PostgreSQL real):
-- * customer_credit_topups.user_id -> auth.users ON DELETE CASCADE y
--   customer_credit_topup_payment_incidents.topup_id -> customer_credit_topups
--   ON DELETE CASCADE: borrar el usuario (baja desde /api/account/delete,
--   Admin API de Auth, panel de Supabase o SQL directo) eliminaba en cascada
--   incidencias abiertas (pagos cobrados y no acreditados), aun revisadas, y
--   cargas todavía en conciliación (una aprobación tardía ya no se detectaba).
-- * customer_credit_movements.user_id -> auth.users ON DELETE CASCADE: un
--   cliente con saldo disponible positivo perdía ese dinero al darse de baja.
-- * La ruta borraba el perfil y desvinculaba los pedidos antes de borrar el
--   usuario: si ese último paso fallaba, la cuenta quedaba a medio eliminar.
--
-- CORRECCIÓN (sólo funciones y triggers nuevos; ninguna tabla ni función
-- existente cambia):
-- * customer_account_financial_hold(user): única definición de lo que impide
--   la baja ('financial_operation' | 'credit_balance' | NULL):
--     - incidencia de carga de saldo sin resolver (resolved_at NULL), revisada
--       o no: sólo la resolución financiera (o la conciliación automática de
--       una verificación) la cierra;
--     - carga por transferencia en revisión (comprobante enviado, sin acreditar);
--     - carga de Mercado Pago que la conciliación todavía verifica: sin
--       conciliar (mercadopago_reconciled_at NULL, mismo criterio que
--       claim_customer_credit_topup_reconciliation) y dentro del horizonte de
--       /v1/payments/search (12 meses menos 7 días,
--       getMercadoPagoPaymentSearchHorizonStart en
--       lib/mercadopago/customer-credit-topups.ts). Es el período completo en
--       que una aprobación tardía puede aparecer: la conciliación se cierra en
--       la última verificación posible (~351 días); fuera del horizonte ya
--       nada puede detectarla, así que una conciliación trabada no bloquea la
--       baja para siempre;
--     - saldo disponible positivo (misma fórmula que get_customer_credit_balance):
--       el cliente debe usarlo o pedir su devolución antes de la baja.
-- * Trigger BEFORE DELETE en auth.users: ningún camino de borrado (ruta, Admin
--   API, panel, SQL) elimina un usuario con obligaciones pendientes.
-- * Trigger BEFORE DELETE/TRUNCATE en customer_credit_topup_payment_incidents:
--   una incidencia abierta no se borra por ningún camino (directo o en cascada).
-- * delete_customer_account(user): baja atómica (una sola transacción) para la
--   ruta: verifica, desvincula pedidos y borra el usuario (el perfil cae por
--   profiles_id_fkey ON DELETE CASCADE). Si algo falla, nada cambia.
-- Concurrencia: la baja bloquea la fila de auth.users (FOR UPDATE: una carga o
-- un movimiento de saldo nuevo del usuario espera su FK y luego falla; uno en
-- curso hace esperar a la baja) y las cargas del usuario (FOR UPDATE: espera a
-- record_customer_credit_topup_payment_incident, que toma FOR SHARE, y a una
-- acreditación en curso) antes de decidir con una lectura nueva. Lo confirmado
-- antes de la decisión bloquea la baja; lo posterior ya no encuentra la carga
-- (que, por la regla anterior, ya estaba conciliada). Si igualmente quedara una
-- incidencia abierta en la cascada, su trigger aborta toda la baja.
-- El historial financiero inmutable (financial_incident_events) no tiene FK
-- al usuario y se conserva siempre.

begin;

-- 1. Definición única de obligación pendiente -----------------------------------

drop function if exists public.customer_account_financial_hold(uuid);
create function public.customer_account_financial_hold(p_user_id uuid)
returns text
language sql
volatile
security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select case
    when exists (
      select 1
      from public.customer_credit_topup_payment_incidents i
      where i.resolved_at is null
        and (i.user_id = p_user_id
          or i.topup_id in (select t.id from public.customer_credit_topups t where t.user_id = p_user_id))
    )
    or exists (
      select 1
      from public.customer_credit_topups t
      where t.user_id = p_user_id
        and (
          t.status = 'en_revision'
          or (t.payment_method = 'mercadopago'
            and t.mercadopago_reconciled_at is null
            and t.status in ('pendiente_pago', 'cancelado', 'rechazado', 'acreditado')
            and t.external_reference like 'credit-topup:%'
            -- Horizonte de búsqueda de Mercado Pago (getMercadoPagoPaymentSearchHorizonStart).
            and t.created_at >= ((now() at time zone 'UTC') - interval '12 months' + interval '7 days') at time zone 'UTC')
        )
    ) then 'financial_operation'
    when (
      select coalesce(sum(m.amount * public.customer_credit_movement_effect(m.movement_type)) filter (
          where m.movement_type in ('debit', 'expiration') or m.expires_at is null or m.expires_at > now()), 0)
      from public.customer_credit_movements m
      where m.user_id = p_user_id
    ) > 0 then 'credit_balance'
  end;
$$;

comment on function public.customer_account_financial_hold(uuid) is
  'Motivo que impide la baja de cuenta: financial_operation (incidencia de carga sin resolver, transferencia en revisión o carga de Mercado Pago en conciliación dentro del horizonte de búsqueda), credit_balance (saldo disponible positivo) o NULL.';

revoke all on function public.customer_account_financial_hold(uuid) from public, anon, authenticated, service_role;

-- 2. Ningún camino borra un usuario con obligaciones -----------------------------

create or replace function public.guard_auth_user_delete_financial_hold()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  -- Espera a registros/acreditaciones en curso de sus cargas y decide con una
  -- lectura nueva (READ COMMITTED: cada sentencia toma su propia instantánea).
  perform 1 from public.customer_credit_topups where user_id = old.id for update;
  if public.customer_account_financial_hold(old.id) is not null then
    raise exception 'ACCOUNT_HAS_PENDING_FINANCIAL_OBLIGATIONS'
      using errcode = 'P0001',
            hint = 'La cuenta tiene una operación financiera pendiente; resolverla antes de eliminar el usuario.';
  end if;
  return old;
end;
$$;

revoke all on function public.guard_auth_user_delete_financial_hold() from public, anon, authenticated, service_role;

drop trigger if exists guard_financial_hold_before_delete on auth.users;
create trigger guard_financial_hold_before_delete
  before delete on auth.users
  for each row execute function public.guard_auth_user_delete_financial_hold();

-- 3. Una incidencia abierta no se borra (directo ni en cascada) ------------------

create or replace function public.prevent_open_credit_topup_incident_delete()
returns trigger
language plpgsql
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if tg_op = 'TRUNCATE' or old.resolved_at is null then
    raise exception 'FINANCIAL_INCIDENT_OPEN_UNDELETABLE'
      using errcode = 'P0001';
  end if;
  return old;
end;
$$;

revoke all on function public.prevent_open_credit_topup_incident_delete() from public, anon, authenticated, service_role;

drop trigger if exists credit_topup_incidents_open_undeletable on public.customer_credit_topup_payment_incidents;
create trigger credit_topup_incidents_open_undeletable
  before delete on public.customer_credit_topup_payment_incidents
  for each row execute function public.prevent_open_credit_topup_incident_delete();
drop trigger if exists credit_topup_incidents_no_truncate on public.customer_credit_topup_payment_incidents;
create trigger credit_topup_incidents_no_truncate
  before truncate on public.customer_credit_topup_payment_incidents
  for each statement execute function public.prevent_open_credit_topup_incident_delete();

-- 4. Baja atómica para /api/account/delete ----------------------------------------

create or replace function public.delete_customer_account(p_user_id uuid)
returns text
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_role text;
  v_hold text;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'FORBIDDEN';
  end if;

  perform 1 from auth.users where id = p_user_id for update;
  if not found then
    return 'not_found';
  end if;

  select rol into v_role from public.profiles where id = p_user_id;
  if v_role is not null and v_role <> 'cliente' then
    return 'internal_account';
  end if;

  perform 1 from public.customer_credit_topups where user_id = p_user_id for update;
  v_hold := public.customer_account_financial_hold(p_user_id);
  if v_hold is not null then
    return v_hold;
  end if;

  -- Historial de compras: los pedidos se conservan sin vínculo a la cuenta.
  update public.ordenes set usuario_id = null where usuario_id = p_user_id;
  -- El perfil y los datos de cuenta caen por las FK del usuario; el trigger de
  -- auth.users vuelve a verificar las obligaciones dentro de esta transacción.
  delete from auth.users where id = p_user_id;
  return 'deleted';
end;
$$;

comment on function public.delete_customer_account(uuid) is
  'Baja de cuenta de cliente en una sola transacción: financial_operation o credit_balance (nada cambia) si hay obligaciones pendientes; si no, desvincula pedidos y borra el usuario. Sólo service_role.';

revoke all on function public.delete_customer_account(uuid) from public, anon, authenticated;
grant execute on function public.delete_customer_account(uuid) to service_role;

notify pgrst, 'reload schema';

commit;
