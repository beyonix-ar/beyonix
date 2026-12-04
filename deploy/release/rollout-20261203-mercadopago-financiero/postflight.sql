-- POSTFLIGHT (sólo lectura) después de aplicar las 13 migraciones, CON EL MANTENIMIENTO ACTIVO.
-- Sólo metadatos. UNA sola sentencia SELECT (todas las filas visibles con `db query` o psql).
-- No referencia directamente objetos que podrían faltar: con la secuencia incompleta también
-- informa qué falta en lugar de abortar. Columnas: clave | valor | esperado | ok; zz_resumen al final.
-- Cualquier ok = false => NO levantar el mantenimiento NI activar la app; ver README.
WITH lote(version) AS (VALUES ('20261126120000'), ('20261127120000'), ('20261202120000'), ('20261202130000'),
  ('20261202140000'), ('20261202150000'), ('20261202160000'), ('20261203120000'), ('20261203130000'),
  ('20261203140000'), ('20261203150000'), ('20261203155000'), ('20261203160000')),
rpc(name) AS (VALUES ('assert_mercadopago_order_cancellation_verified'), ('cancel_mercadopago_checkout_with_restitution'),
  ('claim_customer_credit_topup_reconciliation'), ('claim_mercadopago_cancelled_order_reconciliation'), ('expire_customer_credit_topup_checkout'),
  ('financial_incident_actor_role'), ('financial_incident_note'), ('finish_customer_credit_topup_reconciliation'),
  ('finish_mercadopago_cancelled_order_reconciliation'), ('mercadopago_checkout_restitution_pending'), ('open_unconfirmed_payment_incidents'),
  ('order_has_open_mercadopago_payment_evidence'), ('record_customer_credit_topup_payment_incident'), ('record_mercadopago_order_cancellation_check'),
  ('record_mercadopago_unconfirmed_payment_incident'), ('recover_mercadopago_checkout_restitutions'), ('resolve_customer_credit_topup_incident'),
  ('review_cancelled_order_reconciliation'), ('review_customer_credit_topup_incident'), ('admin_cancel_order'), ('mutate_admin_order_claim'),
  ('order_archive_blockers'), ('release_cancelled_order_customer_credit'), ('request_customer_order_cancellation_with_claim'),
  ('resolve_order_audit_incident'), ('review_manual_transfer_payment'), ('super_admin_cancel_order'), ('delete_customer_account'),
  ('record_mercadopago_payment_reversal'), ('claim_mercadopago_payment_reversal_reconciliation'),
  ('finish_mercadopago_payment_reversal_reconciliation'), ('mercadopago_payment_reversal_recovery_status')),
fns AS (SELECT p.oid, p.proname, p.prosecdef FROM pg_proc p JOIN rpc ON rpc.name = p.proname
  WHERE p.pronamespace = 'public'::regnamespace AND p.prorettype <> 'trigger'::regtype),
platform(name) AS (VALUES ('platform_maintenance_start'), ('platform_maintenance_end'), ('platform_maintenance_status'),
  ('platform_release_readiness'), ('platform_maintenance_attach_gate'), ('platform_maintenance_gate'),
  ('customer_account_financial_hold'), ('customer_credit_movement_annulled'),
  ('requeue_mercadopago_payment_reversals_after_maintenance')),
locks AS (SELECT proname, lower(pg_get_functiondef(oid)) def FROM pg_proc
  WHERE pronamespace = 'public'::regnamespace AND proname IN ('admin_cancel_order', 'super_admin_cancel_order',
    'request_customer_order_cancellation_with_claim', 'mutate_admin_order_claim', 'review_manual_transfer_payment',
    'release_cancelled_order_customer_credit', 'cancel_mercadopago_checkout_with_restitution', 'recover_mercadopago_checkout_restitutions')),
firmas(name, expected) AS (VALUES
  ('claim_mercadopago_cancelled_order_reconciliation', 'p_limit integer, p_lease_seconds integer'),
  ('finish_mercadopago_cancelled_order_reconciliation', 'p_order_id bigint, p_result text, p_outcome text, p_retry_seconds integer, p_verified boolean'),
  ('claim_customer_credit_topup_reconciliation', 'p_limit integer, p_lease_seconds integer, p_min_age_seconds integer'),
  ('finish_customer_credit_topup_reconciliation', 'p_topup_id uuid, p_result text, p_reconciled boolean, p_retry_seconds integer, p_verified boolean'),
  ('claim_mercadopago_payment_reversal_reconciliation', 'p_limit integer, p_lease_seconds integer'),
  ('mercadopago_payment_reversal_recovery_status', ''),
  ('finish_mercadopago_payment_reversal_reconciliation', 'p_order_id bigint, p_payment_id text, p_result text, p_outcome text, p_retry_seconds integer, p_verified boolean'),
  ('record_mercadopago_payment_reversal', 'p_order_id bigint, p_payment_id text, p_payment_status text, p_metadata jsonb')),
checks(clave, valor, esperado) AS (
  SELECT 'migraciones_aplicadas', count(*)::text, '288' FROM supabase_migrations.schema_migrations
  UNION ALL SELECT 'ultima_migracion', max(version), '20261203160000' FROM supabase_migrations.schema_migrations
  UNION ALL SELECT 'lote_aplicado', count(*)::text, '13' FROM supabase_migrations.schema_migrations WHERE version IN (SELECT version FROM lote)
  UNION ALL SELECT 'tablas_nuevas_con_rls', count(*)::text, '8' FROM pg_class
    WHERE relnamespace = 'public'::regnamespace AND relrowsecurity AND relname IN ('customer_credit_topup_payment_incidents',
      'financial_incident_events', 'mercadopago_cancelled_order_reconciliation', 'mercadopago_expiration_scan_cursor',
      'mercadopago_order_cancellation_checks', 'mercadopago_payment_reversal_reconciliation', 'platform_maintenance', 'platform_maintenance_events')
  UNION ALL SELECT 'politicas_lectura_admin', count(*)::text, '4' FROM pg_policies WHERE schemaname = 'public' AND policyname IN (
    'Admins can read credit topup incidents', 'Admins can read cancelled order reconciliation', 'Admins can read financial incident events',
    'Admins can read payment reversal reconciliation')
  -- Firmas finales de las RPC de conciliación (sin overloads: PostgREST no puede quedar ambiguo).
  UNION ALL SELECT 'firma_' || f.name, coalesce((SELECT string_agg(pg_get_function_identity_arguments(p.oid), ' || ')
      FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = f.name), 'ausente'), f.expected FROM firmas f
  -- Conciliación de reversiones sin exclusión por antigüedad: sin columna de cierre, con «no consultable».
  UNION ALL SELECT 'cola_reversiones_no_consultable_y_sin_cierre',
    count(*) FILTER (WHERE column_name = 'not_queryable_at') || '/' || count(*) FILTER (WHERE column_name = 'closed_at'), '1/0'
    FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'mercadopago_payment_reversal_reconciliation'
  -- Permisos: ninguna RPC del lote ejecutable por anon/authenticated; todas por service_role.
  UNION ALL SELECT 'rpc_del_lote', count(*)::text, '32' FROM fns
  UNION ALL SELECT 'rpc_ejecutables_por_anon_o_authenticated', count(*)::text, '0' FROM fns
    WHERE has_function_privilege('anon', oid, 'EXECUTE') OR has_function_privilege('authenticated', oid, 'EXECUTE')
  UNION ALL SELECT 'rpc_sin_execute_service_role', count(*)::text, '0' FROM fns WHERE NOT has_function_privilege('service_role', oid, 'EXECUTE')
  -- (la única sin security definer es financial_incident_note: helper puro, sin acceso a datos)
  UNION ALL SELECT 'rpc_sin_security_definer', count(*)::text, '1' FROM fns WHERE NOT prosecdef
  -- Mantenimiento y guardas internas: nadie salvo postgres (ni service_role).
  UNION ALL SELECT 'funciones_internas_ejecutables_por_api', count(*)::text, '0' FROM pg_proc p JOIN platform ON platform.name = p.proname
    WHERE p.pronamespace = 'public'::regnamespace AND (has_function_privilege('anon', p.oid, 'EXECUTE')
      OR has_function_privilege('authenticated', p.oid, 'EXECUTE') OR has_function_privilege('service_role', p.oid, 'EXECUTE'))
  UNION ALL SELECT 'funciones_internas_presentes', count(*)::text, '9' FROM pg_proc p JOIN platform ON platform.name = p.proname
    WHERE p.pronamespace = 'public'::regnamespace
  -- Orden de locks: advisory 'order-credit-reversal' antes del primer FOR UPDATE del pedido; guarda de constancia.
  UNION ALL SELECT 'advisory_antes_de_la_fila', count(*) FILTER (WHERE position('order-credit-reversal' IN def) > 0
    AND position('order-credit-reversal' IN def) < position('for update' IN def))::text, '8' FROM locks
  UNION ALL SELECT 'guarda_constancia_admin_y_super_admin', count(*) FILTER (WHERE def LIKE '%assert_mercadopago_order_cancellation_verified(v_order,%')::text, '2'
    FROM locks WHERE proname IN ('admin_cancel_order', 'super_admin_cancel_order')
  -- Historial e integridad.
  UNION ALL SELECT 'triggers_historial_inmutable', count(*)::text, '2' FROM pg_trigger
    WHERE tgrelid = to_regclass('public.financial_incident_events') AND NOT tgisinternal AND tgenabled = 'O'
      AND tgname LIKE 'financial_incident_events_%'
  UNION ALL SELECT 'service_role_update_delete_historial', coalesce((SELECT (has_table_privilege('service_role', c.oid, 'UPDATE')
      OR has_table_privilege('service_role', c.oid, 'DELETE'))::text FROM pg_class c WHERE c.oid = to_regclass('public.financial_incident_events')), 'ausente'), 'false'
  UNION ALL SELECT 'constraint_evidencia_obligaciones', count(*)::text, '1' FROM pg_constraint WHERE conname = 'credit_topup_incidents_obligation_evidence_check'
  UNION ALL SELECT 'fk_evidencia_movimiento', count(*)::text, '0' FROM pg_constraint c JOIN pg_attribute a
    ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
    WHERE c.conrelid = to_regclass('public.customer_credit_topup_payment_incidents') AND c.contype = 'f' AND a.attname = 'evidence_movement_id'
  UNION ALL SELECT 'columna_review_pending_generada', count(*)::text, '1' FROM pg_attribute
    WHERE attrelid = to_regclass('public.mercadopago_cancelled_order_reconciliation') AND attname = 'review_pending' AND attgenerated = 's'
  UNION ALL SELECT 'guardas_baja_incidencias_evidencia', count(*)::text, '3' FROM pg_trigger WHERE tgenabled = 'O' AND tgname IN
    ('guard_financial_hold_before_delete', 'credit_topup_incidents_open_undeletable', 'guard_credit_topup_incident_evidence_movement')
  UNION ALL SELECT 'compuerta_tablas_activas', count(*)::text, '27' FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
    WHERE t.tgname = 'zz_platform_maintenance_gate' AND t.tgenabled = 'O' AND c.relnamespace = 'public'::regnamespace
  UNION ALL SELECT 'triggers_deshabilitados_public', count(*)::text, '0' FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
    WHERE NOT t.tgisinternal AND t.tgenabled = 'D' AND c.relnamespace = 'public'::regnamespace
  -- Recuperación de reversiones de Mercado Pago al levantar el mantenimiento (20261203155000).
  UNION ALL SELECT 'reversiones_reencoladas_al_levantar', count(*)::text, '1' FROM pg_trigger
    WHERE tgrelid = to_regclass('public.platform_maintenance') AND tgname = 'requeue_mercadopago_payment_reversals' AND tgenabled = 'O'
  UNION ALL SELECT 'verificacion_de_cierre_presente', (to_regprocedure('public.platform_release_readiness(text)') IS NOT NULL)::text, 'true'
  -- (platform_maintenance existe: 20261126120000 se aplica antes de activar el mantenimiento)
  UNION ALL SELECT 'mantenimiento_activo', (active AND release = '20261203-mercadopago-financiero')::text, 'true'
    FROM public.platform_maintenance WHERE id = 1
)
SELECT clave, valor, esperado, (valor = esperado) AS ok FROM checks
UNION ALL
SELECT 'zz_resumen', 'diferencias=' || count(*) FILTER (WHERE valor <> esperado), 'diferencias=0',
  count(*) FILTER (WHERE valor <> esperado) = 0 FROM checks
ORDER BY 1;
