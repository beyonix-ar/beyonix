-- Conciliación de cargas de saldo: cierre prematuro (auditoría Codex).
--
-- HUECO: la conciliación (20261202140000) se cerraba para siempre con la
-- primera búsqueda completa sin pagos después de 24 horas. Un pago aprobado
-- que apareciera más tarde sin webhook ya no se verificaba nunca.
--
-- CORRECCIÓN (la lógica vive en lib/mercadopago/customer-credit-topup-reconciliation.ts):
-- la conciliación sólo se cierra en la última verificación posible dentro del
-- horizonte de /v1/payments/search; antes, cada verificación correcta deja la
-- carga en verificación periódica (ventana de aprobación) o residual.
-- Como una carga verificada puede seguir abierta durante meses, la alerta de
-- "verificación pendiente" ya no puede esperar al cierre para resolverse:
-- finish_customer_credit_topup_reconciliation recibe p_verified y la resuelve
-- cuando la verificación de esa pasada fue completa. Mismos permisos (sólo
-- service_role); llamado con los cuatro argumentos anteriores se comporta
-- exactamente igual que antes.

begin;

drop function if exists public.finish_customer_credit_topup_reconciliation(uuid, text, boolean, integer);

create function public.finish_customer_credit_topup_reconciliation(
  p_topup_id uuid,
  p_result text,
  p_reconciled boolean,
  p_retry_seconds integer,
  p_verified boolean default false
)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'FORBIDDEN';
  end if;

  update public.customer_credit_topups
  set mercadopago_reconcile_last_result = left(coalesce(p_result, ''), 80),
      mercadopago_reconciled_at = case when p_reconciled then now() else null end,
      mercadopago_reconcile_next_at = case when p_reconciled then null
        else now() + make_interval(secs => greatest(coalesce(p_retry_seconds, 900), 60)) end
  where id = p_topup_id
    and mercadopago_reconciled_at is null;

  if p_reconciled or coalesce(p_verified, false) then
    update public.customer_credit_topup_payment_incidents
    set resolved_at = now(), resolution = 'auto_reconciled'
    where topup_id = p_topup_id
      and reason = 'verification_pending'
      and resolved_at is null;
  end if;
end;
$$;

revoke all on function public.finish_customer_credit_topup_reconciliation(uuid, text, boolean, integer, boolean)
  from public, anon, authenticated;
grant execute on function public.finish_customer_credit_topup_reconciliation(uuid, text, boolean, integer, boolean)
  to service_role;

notify pgrst, 'reload schema';

commit;
