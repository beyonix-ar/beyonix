-- PREFLIGHT (sólo lectura) antes de aplicar las 13 migraciones del lote
-- 20261126120000..20261203160000. Sólo metadatos y conteos: ningún dato de clientes.
--
-- UNA sola sentencia SELECT: `supabase db query --linked -f preflight.sql` (y psql) muestran TODAS
-- las filas. Columnas: clave | valor | esperado | ok. La última fila (zz_resumen) cuenta las
-- diferencias: cualquier ok = false => NO continuar.
WITH pending(version) AS (VALUES ('20261126120000'), ('20261127120000'), ('20261202120000'), ('20261202130000'),
  ('20261202140000'), ('20261202150000'), ('20261202160000'), ('20261203120000'), ('20261203130000'),
  ('20261203140000'), ('20261203150000'), ('20261203155000'), ('20261203160000')),
anchors(name, signature, old_text, new_text) AS (VALUES
  ('150000_admin_lock', 'public.admin_cancel_order(bigint,uuid,text,text,text,text)',
   $old$v_action := lower(coalesce(p_action, ''));$old$,
   $new$perform pg_advisory_xact_lock(hashtext('order-credit-reversal:' || p_order_id::text)); v_action := lower(coalesce(p_action, ''));$new$),
  ('150000_admin_guard', 'public.admin_cancel_order(bigint,uuid,text,text,text,text)',
   $old$v_next_financial_status := case$old$,
   $new$perform public.assert_mercadopago_order_cancellation_verified(v_order, p_admin_id); v_next_financial_status := case$new$),
  ('130000_customer', 'public.request_customer_order_cancellation_with_claim(bigint,uuid,text)',
   $old$-- Mismo lock que hand_over_dispatch_batch: si el QR final se confirmó$old$,
   $new$perform pg_advisory_xact_lock(hashtext('order-credit-reversal:' || p_order_id::text)); -- Mismo lock que hand_over_dispatch_batch: si el QR final se confirmó$new$),
  ('130000_claim', 'public.mutate_admin_order_claim(bigint,uuid,timestamp with time zone,jsonb)',
   $old$select * into v_order from public.ordenes where id=(select order_id from public.order_claims where id=p_claim_id) for update;$old$,
   $new$perform pg_advisory_xact_lock(hashtext('order-credit-reversal:' || (select order_id from public.order_claims where id=p_claim_id)::text)); select * into v_order from public.ordenes where id=(select order_id from public.order_claims where id=p_claim_id) for update;$new$),
  ('130000_transfer', 'public.review_manual_transfer_payment(bigint,uuid,text,text,text)',
   $old$select * into v_order from public.ordenes where id = p_order_id for update;$old$,
   $new$perform pg_advisory_xact_lock(hashtext('order-credit-reversal:' || p_order_id::text)); select * into v_order from public.ordenes where id = p_order_id for update;$new$),
  ('130000_release', 'public.release_cancelled_order_customer_credit(bigint,uuid)',
   $old$select * into v_order from public.ordenes where id = p_order_id for update;$old$,
   $new$perform pg_advisory_xact_lock(hashtext('order-credit-reversal:' || p_order_id::text)); select * into v_order from public.ordenes where id = p_order_id for update;$new$)
),
anchor_defs AS (
  SELECT name, coalesce(pg_get_functiondef(to_regprocedure(signature)), '') d, old_text, new_text FROM anchors
),
gated(name) AS (VALUES ('ordenes'), ('orden_items'), ('stock_reservations'), ('customer_credit_movements'),
  ('customer_credit_topups'), ('customer_gift_cards'), ('customer_store_benefits'), ('order_audit_events'),
  ('order_audit_incident_resolutions'), ('order_cancellation_holds'), ('order_claims'), ('order_claim_financial_exceptions'),
  ('order_claim_item_resolutions'), ('order_claim_operations'), ('order_credit_notes'), ('order_credit_note_items'),
  ('order_credit_note_refund_allocations'), ('order_financial_resolutions'), ('order_refund_proofs'),
  ('mercadopago_order_refunds'), ('transfer_verification_payment_claims')),
checks(clave, valor, esperado) AS (
  SELECT 'migraciones_aplicadas', count(*)::text, '275' FROM supabase_migrations.schema_migrations
  UNION ALL SELECT 'ultima_migracion', max(version), '20261125150000' FROM supabase_migrations.schema_migrations
  UNION ALL SELECT 'pendientes_ya_aplicadas', count(*)::text, '0' FROM supabase_migrations.schema_migrations
    WHERE version IN (SELECT version FROM pending)
  -- Objetos nuevos: no deben existir (create ... if not exists no debe saltearse en silencio).
  UNION ALL SELECT 'tablas_nuevas_existentes', count(*)::text, '0' FROM pg_class
    WHERE relnamespace = 'public'::regnamespace AND relname IN ('customer_credit_topup_payment_incidents', 'financial_incident_events',
      'mercadopago_cancelled_order_reconciliation', 'mercadopago_expiration_scan_cursor', 'mercadopago_order_cancellation_checks',
      'platform_maintenance', 'platform_maintenance_events')
  UNION ALL SELECT 'funciones_nuevas_existentes', count(*)::text, '0' FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace AND proname IN ('assert_mercadopago_order_cancellation_verified',
      'cancel_mercadopago_checkout_with_restitution', 'claim_customer_credit_topup_reconciliation', 'claim_mercadopago_cancelled_order_reconciliation',
      'expire_customer_credit_topup_checkout', 'financial_incident_actor_role', 'financial_incident_note', 'finish_customer_credit_topup_reconciliation',
      'finish_mercadopago_cancelled_order_reconciliation', 'mercadopago_checkout_restitution_pending', 'open_unconfirmed_payment_incidents',
      'order_has_open_mercadopago_payment_evidence', 'prevent_financial_incident_event_changes', 'record_customer_credit_topup_payment_incident',
      'record_mercadopago_order_cancellation_check', 'record_mercadopago_unconfirmed_payment_incident', 'recover_mercadopago_checkout_restitutions',
      'resolve_customer_credit_topup_incident', 'review_cancelled_order_reconciliation', 'review_customer_credit_topup_incident',
      'delete_customer_account', 'customer_account_financial_hold', 'customer_credit_movement_annulled',
      'platform_maintenance_gate', 'platform_maintenance_start', 'platform_maintenance_end', 'platform_maintenance_status',
      'platform_release_readiness')
  UNION ALL SELECT 'columnas_topups_nuevas_existentes', count(*)::text, '0' FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'customer_credit_topups' AND column_name LIKE 'mercadopago_reconcil%'
  UNION ALL SELECT 'indice_unconfirmed_existente', count(*)::text, '0' FROM pg_class WHERE relname = 'order_audit_events_unconfirmed_payment_key_idx'
  -- Índice único nuevo: sin alertas previas con esa acción (si hubiera duplicados, la migración fallaría).
  UNION ALL SELECT 'alertas_unconfirmed_previas', count(*)::text, '0' FROM public.order_audit_events WHERE action = 'mp_approved_payment_unconfirmed'
  -- Funciones que las migraciones reemplazan: existen, dueño postgres (create or replace corre como postgres).
  UNION ALL SELECT 'funciones_modificadas_dueno_postgres', count(*)::text, '8' FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace AND pg_get_userbyid(proowner) = 'postgres' AND oid IN (
      'public.admin_cancel_order(bigint,uuid,text,text,text,text)'::regprocedure, 'public.super_admin_cancel_order(bigint,uuid,text,text)'::regprocedure,
      'public.mutate_admin_order_claim(bigint,uuid,timestamp with time zone,jsonb)'::regprocedure, 'public.order_archive_blockers(bigint)'::regprocedure,
      'public.release_cancelled_order_customer_credit(bigint,uuid)'::regprocedure, 'public.request_customer_order_cancellation_with_claim(bigint,uuid,text)'::regprocedure,
      'public.resolve_order_audit_incident(bigint,text,text,uuid)'::regprocedure, 'public.review_manual_transfer_payment(bigint,uuid,text,text,text)'::regprocedure)
  -- Compuerta de mantenimiento: las 21 tablas existen y ninguna tiene ya el trigger.
  UNION ALL SELECT 'compuerta_tablas_existentes', count(*)::text, '21' FROM gated WHERE to_regclass('public.' || name) IS NOT NULL
  UNION ALL SELECT 'compuerta_triggers_previos', count(*)::text, '0' FROM pg_trigger WHERE tgname = 'zz_platform_maintenance_gate'
  -- Baja de cuenta y evidencia de saldo: triggers del lote todavía ausentes.
  UNION ALL SELECT 'triggers_nuevos_existentes', count(*)::text, '0' FROM pg_trigger
    WHERE tgname IN ('guard_financial_hold_before_delete', 'guard_credit_topup_incident_evidence_movement')
  UNION ALL SELECT 'triggers_deshabilitados_public', count(*)::text, '0' FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
    WHERE NOT t.tgisinternal AND t.tgenabled = 'D' AND c.relnamespace = 'public'::regnamespace
  -- Parches textuales fail-closed sobre definiciones VIGENTES: anterior=1 y nueva=0.
  UNION ALL SELECT 'ancla_' || name,
    'anterior=' || ((length(d) - length(replace(d, old_text, ''))) / length(old_text)
                    - (length(d) - length(replace(d, new_text, ''))) / length(new_text))
    || ' nueva=' || ((length(d) - length(replace(d, new_text, ''))) / length(new_text)),
    'anterior=1 nueva=0'
    FROM anchor_defs
)
SELECT clave, valor, esperado, (valor = esperado) AS ok FROM checks
UNION ALL
SELECT 'info_pedidos_mp_cancelados_12m', count(*)::text, '-', true FROM public.ordenes
  WHERE payment_method_id = 'mercadopago' AND estado = 'cancelado' AND created_at > now() - interval '12 months'
UNION ALL
SELECT 'info_cargas_mp', count(*)::text, '-', true FROM public.customer_credit_topups WHERE payment_method = 'mercadopago'
UNION ALL
SELECT 'info_pedidos_mp_impagos_pendientes', count(*)::text, '-', true FROM public.ordenes
  WHERE payment_method_id = 'mercadopago' AND estado = 'pendiente' AND coalesce(financial_status, 'pending_payment') = 'pending_payment'
UNION ALL
SELECT 'zz_resumen', 'diferencias=' || count(*) FILTER (WHERE valor <> esperado), 'diferencias=0',
  count(*) FILTER (WHERE valor <> esperado) = 0 FROM checks
ORDER BY 1;
