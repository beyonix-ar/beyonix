-- Cierre del lote 20261203-mercadopago-financiero (ÚLTIMA migración del lote).
--
-- * Extiende la compuerta de mantenimiento (20261126120000) a las tablas que crea
--   el lote: sus escrituras desde PostgREST también quedan bloqueadas hasta
--   levantar el mantenimiento.
-- * platform_release_readiness('20261203-mercadopago-financiero'): verificación
--   objetiva que exige platform_maintenance_end. Mientras esta migración no esté
--   aplicada (secuencia incompleta) o alguna verificación falle, el
--   mantenimiento no puede levantarse.
-- Sólo postgres la ejecuta.

begin;

select public.platform_maintenance_attach_gate(array[
  'customer_credit_topup_payment_incidents', 'financial_incident_events',
  'mercadopago_cancelled_order_reconciliation', 'mercadopago_expiration_scan_cursor',
  'mercadopago_order_cancellation_checks', 'mercadopago_payment_reversal_reconciliation']);

create or replace function public.platform_release_readiness(p_release text)
returns table (check_name text, value text, expected text, ok boolean)
language plpgsql
volatile
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_versions text[] := array['20261126120000', '20261127120000', '20261202120000', '20261202130000',
    '20261202140000', '20261202150000', '20261202160000', '20261203120000', '20261203130000',
    '20261203140000', '20261203150000', '20261203155000', '20261203160000'];
  v_lot text[] := array['assert_mercadopago_order_cancellation_verified', 'cancel_mercadopago_checkout_with_restitution',
    'claim_customer_credit_topup_reconciliation', 'claim_mercadopago_cancelled_order_reconciliation',
    'expire_customer_credit_topup_checkout', 'financial_incident_actor_role', 'financial_incident_note',
    'finish_customer_credit_topup_reconciliation', 'finish_mercadopago_cancelled_order_reconciliation',
    'mercadopago_checkout_restitution_pending', 'open_unconfirmed_payment_incidents',
    'order_has_open_mercadopago_payment_evidence', 'record_customer_credit_topup_payment_incident',
    'record_mercadopago_order_cancellation_check', 'record_mercadopago_unconfirmed_payment_incident',
    'recover_mercadopago_checkout_restitutions', 'resolve_customer_credit_topup_incident',
    'review_cancelled_order_reconciliation', 'review_customer_credit_topup_incident', 'admin_cancel_order',
    'mutate_admin_order_claim', 'order_archive_blockers', 'release_cancelled_order_customer_credit',
    'request_customer_order_cancellation_with_claim', 'resolve_order_audit_incident',
    'review_manual_transfer_payment', 'super_admin_cancel_order', 'delete_customer_account',
    'customer_account_financial_hold', 'customer_credit_movement_annulled',
    'platform_maintenance_start', 'platform_maintenance_end', 'platform_maintenance_status',
    'record_mercadopago_payment_reversal', 'claim_mercadopago_payment_reversal_reconciliation',
    'finish_mercadopago_payment_reversal_reconciliation', 'mercadopago_payment_reversal_recovery_status',
    'requeue_mercadopago_payment_reversals_after_maintenance'];
begin
  if p_release is distinct from '20261203-mercadopago-financiero' then
    raise exception 'PLATFORM_RELEASE_UNKNOWN: %', p_release;
  end if;

  return query
  with checks(check_name, value, expected) as (
    select 'migraciones_del_lote', count(*)::text, cardinality(v_versions)::text
    from supabase_migrations.schema_migrations where version = any(v_versions)
    union all
    select 'compuerta_tablas_activas', count(*)::text, '27'
    from pg_trigger t join pg_class c on c.oid = t.tgrelid
    where t.tgname = 'zz_platform_maintenance_gate' and t.tgenabled = 'O' and c.relnamespace = 'public'::regnamespace
    union all
    select 'triggers_deshabilitados_public', count(*)::text, '0'
    from pg_trigger t join pg_class c on c.oid = t.tgrelid
    where not t.tgisinternal and t.tgenabled = 'D' and c.relnamespace = 'public'::regnamespace
    union all
    select 'guarda_constancia_admin_y_super_admin',
      count(*) filter (where lower(pg_get_functiondef(p.oid)) like '%assert_mercadopago_order_cancellation_verified(v_order,%')::text, '2'
    from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in ('admin_cancel_order', 'super_admin_cancel_order')
    union all
    select 'advisory_antes_de_la_fila',
      count(*) filter (where position('order-credit-reversal' in d.def) > 0
        and position('order-credit-reversal' in d.def) < position('for update' in d.def))::text, '8'
    from (select lower(pg_get_functiondef(p.oid)) def from pg_proc p
          where p.pronamespace = 'public'::regnamespace and p.proname in ('admin_cancel_order', 'super_admin_cancel_order',
            'request_customer_order_cancellation_with_claim', 'mutate_admin_order_claim', 'review_manual_transfer_payment',
            'release_cancelled_order_customer_credit', 'cancel_mercadopago_checkout_with_restitution',
            'recover_mercadopago_checkout_restitutions')) d
    union all
    select 'rpc_ejecutables_por_anon_o_authenticated', count(*)::text, '0'
    from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = any(v_lot)
      and (has_function_privilege('anon', p.oid, 'EXECUTE') or has_function_privilege('authenticated', p.oid, 'EXECUTE'))
    union all
    select 'historial_incidencias_inmutable', count(*)::text, '2'
    from pg_trigger where tgrelid = 'public.financial_incident_events'::regclass and not tgisinternal and tgenabled = 'O'
      and tgname like 'financial_incident_events_%'
    union all
    select 'guarda_baja_de_cuenta', count(*)::text, '1'
    from pg_trigger where tgrelid = 'auth.users'::regclass and tgname = 'guard_financial_hold_before_delete' and tgenabled = 'O'
    union all
    select 'guarda_incidencias_abiertas', count(*)::text, '1'
    from pg_trigger where tgrelid = 'public.customer_credit_topup_payment_incidents'::regclass
      and tgname = 'credit_topup_incidents_open_undeletable' and tgenabled = 'O'
    union all
    select 'guarda_evidencia_de_saldo', count(*)::text, '1'
    from pg_trigger where tgrelid = 'public.customer_credit_movements'::regclass
      and tgname = 'guard_credit_topup_incident_evidence_movement' and tgenabled = 'O'
    union all
    select 'reversiones_reencoladas_al_levantar', count(*)::text, '1'
    from pg_trigger where tgrelid = 'public.platform_maintenance'::regclass
      and tgname = 'requeue_mercadopago_payment_reversals' and tgenabled = 'O'
    union all
    select 'mantenimiento_activo_de_este_lote', (active and release = p_release)::text, 'true'
    from public.platform_maintenance where id = 1
  )
  select c.check_name, c.value, c.expected, c.value = c.expected from checks c;
end;
$$;

revoke all on function public.platform_release_readiness(text) from public, anon, authenticated, service_role;

commit;
