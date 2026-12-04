#!/usr/bin/env bash
# Verificación AISLADA del lote 20261203-mercadopago-financiero sobre el esquema productivo
# (pg_dump --schema-only, sin datos) en un cluster PG17 LOCAL ya preparado (ver README, «Verificación
# aislada»): base plantilla prod_base, roles de Supabase, postgres sin superusuario, dueño de la base.
# Nada toca producción. Uso: PGPORT=55437 BEYONIX_PG_BIN=<bin> bash verify-isolated.sh
set -uo pipefail
BIN="${BEYONIX_PG_BIN:?ruta a los binarios de PostgreSQL 17}"
export PGCLIENTENCODING=UTF8 PATH="$BIN:$PATH" PGHOST=127.0.0.1 PGPORT="${PGPORT:-55437}"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"; MIG="$REPO/supabase/migrations"; RO="$REPO/deploy/release/rollout-20261203-mercadopago-financiero"
W="$(mktemp -d)"; trap 'rm -rf -- "${W:?}"' EXIT
REL=20261203-mercadopago-financiero
LOT=(20261126120000 20261127120000 20261202120000 20261202130000 20261202140000 20261202150000 20261202160000
     20261203120000 20261203130000 20261203140000 20261203150000 20261203155000 20261203160000)
PASS=0; FAIL=0
ok() { PASS=$((PASS + 1)); echo "  ✔ $*"; }
ko() { FAIL=$((FAIL + 1)); echo "  ✘ $*"; }
check() { if eval "$2"; then ok "$1"; else ko "$1  [$2]"; printf '%s\n' "${out:-}" | tail -n 6 | sed 's/^/      | /'; fi; }
# Los -c se escriben a un archivo UTF-8 (psql de Windows recibe los argumentos en ANSI).
q() {
  local u="$1" d="$2" a=() f; shift 2
  f="$(mktemp "$W/q.XXXXXX.sql")"
  while [ $# -gt 0 ]; do
    case "$1" in -c) printf '%s;\n' "$2" >> "$f"; shift 2 ;; *) a+=("$1"); shift ;; esac
  done
  if [ -s "$f" ]; then psql -X -q -At -v ON_ERROR_STOP=1 -U "$u" -d "$d" "${a[@]}" -f "$f" 2>&1
  else psql -X -q -At -v ON_ERROR_STOP=1 -U "$u" -d "$d" "${a[@]}" 2>&1; fi
  local rc=$?; rm -f "$f"; return $rc
}
api() { q authenticator "$1" -c "set role service_role; set request.jwt.claims = '{\"role\":\"service_role\"}'; $2"; }   # como PostgREST (service_role)
apply() { # apply <db> <versión> [archivo]: como el CLI (postgres) y registra la versión si no falla
  local f="${3:-$(ls "$MIG/$2"_*.sql)}"
  q postgres "$1" -f "$f" >"$W/apply-$1-$2.log" || return 1
  q postgres "$1" -c "insert into supabase_migrations.schema_migrations(version, name) values ('$2', 'x')" >/dev/null
}
fresh() { q supabase_admin postgres -c "drop database if exists $1" >/dev/null; q supabase_admin postgres -c "create database $1 template prod_base owner postgres" >/dev/null; }
show() { q postgres "$1" -F ' | ' -f "$2" > "$W/$3.txt"; sed 's/^/      /' "$W/$3.txt"; }
summary_ok() { grep -q '^zz_resumen | diferencias=0 | diferencias=0 | t$' "$W/$1.txt"; }

echo "0. Plantilla prod_base: esquema productivo + 275 versiones aplicadas"
if [ "$(q supabase_admin prod_base -c 'select count(*) from supabase_migrations.schema_migrations')" = 0 ]; then
  ls "$MIG" | sed -nE 's/^([0-9]{14})_.*/\1/p' | awk '$1 <= 20261125150000' \
    | sed "s/.*/insert into supabase_migrations.schema_migrations(version, name) values ('&', 'prod');/" \
    | q supabase_admin prod_base >/dev/null
fi
out="$(q supabase_admin prod_base -c 'select count(*) || chr(32) || max(version) from supabase_migrations.schema_migrations')"
check "275 versiones, última 20261125150000" '[ "$out" = "275 20261125150000" ]'
for f in "${LOT[@]}"; do [ -f "$(ls "$MIG/$f"_*.sql 2>/dev/null)" ] || ko "falta archivo $f"; done
check "13 archivos del lote presentes y son las únicas pendientes" '[ "$(ls "$MIG" | sed -nE "s/^([0-9]{14})_.*/\1/p" | awk "\$1 > 20261125150000" | tr "\n" " ")" = "${LOT[*]} " ]'

# ═════════════════════════ A. Publicación completa ═════════════════════════
echo "A1. Preflight (todas las filas)"
fresh fulldb; show fulldb "$RO/preflight.sql" pre-fulldb
check "preflight sin diferencias" 'summary_ok pre-fulldb'

echo "A2. M0 (compuerta, inerte) y transacción de PostgREST en curso al activar"
apply fulldb 20261126120000; check "M0 aplicada" '[ $? = 0 ]'
out="$(api fulldb "update public.ordenes set estado = estado where false")"
check "compuerta inactiva: PostgREST escribe" '[ -z "$out" ]'
( q authenticator fulldb -c "set role service_role" -c "begin" -c "select pg_sleep(5)" \
    -c "update public.ordenes set estado = estado where false" -c "commit" > "$W/inflight.log" 2>&1 ) &
INF=$!; sleep 2
out="$(q postgres fulldb -c "select public.platform_maintenance_start('$REL', 'Publicación del lote financiero de Mercado Pago')")"
check "mantenimiento activado" 'grep -q "\"active\": true" <<< "$out"'
out="$(q postgres fulldb -c "select inflight_transactions from public.platform_maintenance_status()")"
check "status informa 1 transacción en curso (no aplicar todavía)" '[ "$out" = 1 ]'
wait $INF
check "esa transacción, al escribir después de activar, fue rechazada" 'grep -q PLATFORM_MAINTENANCE "$W/inflight.log"'
out="$(q postgres fulldb -c "select inflight_transactions || ' ' || unknown_sessions from public.platform_maintenance_status()")"
check "status: 0 en curso, 0 sin visibilidad => se puede migrar" '[ "$out" = "0 0" ]'

echo "A3. Operaciones durante el mantenimiento"
q postgres fulldb -c "insert into public.ordenes (id, total, payment_method_id, estado, financial_status) overriding system value values (900001, 1000, 'mercadopago', 'pendiente', 'pending_payment')" >/dev/null
check "operador/migración (postgres) sigue escribiendo" '[ $? = 0 ]'
for t in ordenes customer_credit_movements customer_credit_topups stock_reservations order_claims mercadopago_order_refunds; do
  out="$(api fulldb "delete from public.$t where false")"
  check "PostgREST (service_role) bloqueado en $t" 'grep -q PLATFORM_MAINTENANCE <<< "$out"'
done
out="$(api fulldb "update public.ordenes set payment_status = 'approved', payment_id = '777' where id = 900001")"
check "webhook: aprobado rechazado con PLATFORM_MAINTENANCE (500 => MP reintenta)" 'grep -q PLATFORM_MAINTENANCE <<< "$out"'
check "mensaje al usuario en español, sin detalle técnico" 'grep -q "BEYONIX está en mantenimiento" <<< "$out"'
out="$(q postgres fulldb -c "select coalesce(payment_status, 'null') from public.ordenes where id = 900001")"
check "nada parcial: el pedido sigue sin pago" '[ "$out" = null ]'
q postgres fulldb -c "create function public.zz_probe() returns void language sql security definer set search_path = public as \$\$ update public.ordenes set estado = estado where false \$\$; grant execute on function public.zz_probe() to service_role, authenticated" >/dev/null
out="$(api fulldb "select public.zz_probe()")"
check "RPC SECURITY DEFINER desde PostgREST también bloqueada" 'grep -q PLATFORM_MAINTENANCE <<< "$out"'
out="$(q authenticator fulldb -c "set role authenticated; select public.zz_probe()")"
check "rol authenticated (cliente/Admin) bloqueado" 'grep -q PLATFORM_MAINTENANCE <<< "$out"'
q postgres fulldb -c "drop function public.zz_probe()" >/dev/null
out="$(api fulldb "select public.platform_maintenance_end('$REL', 'intento desde la API')")"
check "service_role no puede levantar el mantenimiento" 'grep -q "permission denied" <<< "$out"'
out="$(api fulldb "update public.platform_maintenance set active = false")"
check "service_role no puede tocar el estado" 'grep -q "permission denied" <<< "$out"'
out="$(q postgres fulldb -c "select public.platform_maintenance_start('otro-lote', 'otra publicación cualquiera')")"
check "no se mezcla con otra publicación" 'grep -q PLATFORM_MAINTENANCE_OTHER_RELEASE_ACTIVE <<< "$out"'
out="$(q postgres fulldb -c "select public.platform_maintenance_end('$REL', 'antes de terminar la secuencia')")"
check "no se levanta con la secuencia incompleta" 'grep -q "PLATFORM_RELEASE_NOT_READY: falta platform_release_readiness" <<< "$out"'

echo "A4. Las 12 migraciones restantes, juntas, como postgres (no superusuario)"
for v in "${LOT[@]:1}"; do apply fulldb "$v" || { ko "falló $v"; sed 's/^/      | /' "$W/apply-fulldb-$v.log" | tail -5; }; done
out="$(q postgres fulldb -c "select count(*) from supabase_migrations.schema_migrations")"
check "288 versiones" '[ "$out" = 288 ]'
echo "A5. Postflight (todas las filas)"
show fulldb "$RO/postflight.sql" post-fulldb
check "postflight sin diferencias" 'summary_ok post-fulldb'
out="$(q postgres fulldb -c "select count(*) filter (where ok) || '/' || count(*) from public.platform_release_readiness('$REL')")"
check "platform_release_readiness: 12/12" '[ "$out" = 12/12 ]'

echo "A6. Condición objetiva: una verificación falla => no se levanta"
q postgres fulldb -c "alter table public.customer_credit_movements disable trigger guard_credit_topup_incident_evidence_movement" >/dev/null
out="$(q postgres fulldb -c "select public.platform_maintenance_end('$REL', 'con una guarda deshabilitada')")"
check "rechazado y nombra la verificación" 'grep -q "PLATFORM_RELEASE_NOT_READY: .*guarda_evidencia_de_saldo" <<< "$out"'
q postgres fulldb -c "alter table public.customer_credit_movements enable trigger guard_credit_topup_incident_evidence_movement" >/dev/null
out="$(q postgres fulldb -c "select public.platform_maintenance_end('$REL', 'x')")"
check "motivo obligatorio" 'grep -q PLATFORM_MAINTENANCE_REASON_REQUIRED <<< "$out"'

echo "A6b. Reintegro/contracargo de un pago confirmado con el webhook perdido en el mantenimiento"
q postgres fulldb -c "insert into public.ordenes (id, total, payment_method_id, estado, financial_status, payment_id, payment_status, paid_at, payment_confirmed_at, payment_confirmed_amount) overriding system value values (900002, 1000, 'mercadopago', 'pagado', 'payment_confirmed', '880002', 'approved', now() - interval '2 days', now() - interval '2 days', 1000)" \
  -c "insert into public.mercadopago_payment_reversal_reconciliation (order_id, payment_id, attempts, next_attempt_at, last_verified_at) values (900002, '880002', 1, now() + interval '1 day', now() - interval '1 hour')" >/dev/null
check "pago confirmado verificado antes del mantenimiento" '[ $? = 0 ]'
out="$(api fulldb "select public.record_mercadopago_payment_reversal(900002, '880002', 'charged_back', '{}'::jsonb)")"
check "webhook del contracargo rechazado en mantenimiento (500 => sin efectos)" 'grep -q PLATFORM_MAINTENANCE <<< "$out"'
out="$(api fulldb "select count(*) from public.claim_mercadopago_payment_reversal_reconciliation(10, 600)")"
check "la conciliación tampoco escribe en mantenimiento" 'grep -q PLATFORM_MAINTENANCE <<< "$out"'
out="$(q postgres fulldb -c "select payment_status from public.ordenes where id = 900002")"
check "el pedido sigue sin la reversión" '[ "$out" = approved ]'

echo "A7. Reactivación segura y recuperación del webhook"
out="$(q postgres fulldb -c "select public.platform_maintenance_end('$REL', 'Postflight sin diferencias, app nueva verificada, conciliaciones ejecutadas')")"
check "mantenimiento levantado" 'grep -q "\"active\": false" <<< "$out"'
out="$(q postgres fulldb -c "select (next_attempt_at <= now())::text from public.mercadopago_payment_reversal_reconciliation where order_id = 900002")"
check "al levantar, el pago confirmado vuelve a verificarse de inmediato" '[ "$out" = true ]'
out="$(api fulldb "select pending_verification from public.mercadopago_payment_reversal_recovery_status()")"
check "recuperación pendiente informada (1 pago sin verificar desde el fin)" '[ "$out" = 1 ]'
out="$(api fulldb "select string_agg((order_row->>'id'), ',') from public.claim_mercadopago_payment_reversal_reconciliation(10, 600)")"
check "la conciliación (sin webhook) lo reclama" '[ "$out" = 900002 ]'
out="$(api fulldb "select public.record_mercadopago_payment_reversal(900002, '880002', 'charged_back', '{\"detectedBy\":\"mercadopago_payment_reversal_reconciliation\"}'::jsonb)")"
check "contracargo registrado (estado + auditoría atómicos)" '[ "$out" = recorded ]'
out="$(api fulldb "select public.record_mercadopago_payment_reversal(900002, '880002', 'charged_back', '{}'::jsonb)")"
check "webhook reintentado después: idempotente" '[ "$out" = already_recorded ]'
out="$(api fulldb "select public.finish_mercadopago_payment_reversal_reconciliation(900002, '880002', 'chargeback', 'retry', 86400, true)")"
check "verificación concluyente guardada" '[ "$out" = t ]'
out="$(q postgres fulldb -c "select payment_status || chr(32) || financial_status || chr(32) || (select count(*) from public.order_audit_events where order_id = 900002 and action = 'payment_charged_back') || chr(32) || (select pending_verification from public.mercadopago_payment_reversal_recovery_status()) from public.ordenes where id = 900002")"
check "charged_back, financial_status intacto, 1 auditoría, verificación al día" '[ "$out" = "charged_back payment_confirmed 1 0" ]'
RS="select pending_verification || ' ' || unverifiable || ' ' || not_queryable || ' ' || reversals_detected || ' ' || open_reversal_incidents || ' ' || recovery_complete from public.mercadopago_payment_reversal_recovery_status()"
out="$(api fulldb "$RS")"
check "indicadores: 0 pendientes, 0 no verificables, 0 no consultables, 1 reversión, 0 incidencias => completa" '[ "$out" = "0 0 0 1 0 true" ]'
out="$(api fulldb "select public.record_mercadopago_payment_incident(900002, 'mp_chargeback_detected', 'mp_chargeback:880002', '{\"paymentId\":\"880002\"}'::jsonb)")"
out="$(api fulldb "$RS")"
check "incidencia del contracargo sin resolver => recuperación NO completa" '[ "$out" = "0 0 0 1 1 false" ]'
out="$(api fulldb "update public.ordenes set payment_status = 'approved', payment_id = '777' where id = 900001 returning payment_status")"
check "reintento del webhook (MP) se registra" '[ "$out" = approved ]'
out="$(api fulldb "select public.record_mercadopago_unconfirmed_payment_incident(900001, 'mp_unconfirmed:777', '{\"paymentId\":\"777\"}'::jsonb)")"
check "camino de conciliación (cron) disponible para service_role" '! grep -qi error <<< "$out"'
out="$(q postgres fulldb -c "select string_agg(action, ',' order by id) from public.platform_maintenance_events")"
check "auditoría: started,ended" '[ "$out" = started,ended ]'
out="$(q postgres fulldb -c "delete from public.platform_maintenance_events")"
check "historial inmutable" 'grep -q PLATFORM_MAINTENANCE_HISTORY_IMMUTABLE <<< "$out"'
out="$(q postgres fulldb -c "select public.platform_maintenance_end('$REL', 'levantar dos veces seguidas')")"
check "levantar dos veces: rechazado" 'grep -q PLATFORM_MAINTENANCE_NOT_ACTIVE <<< "$out"'

# ═════════════════════════ B. Migración fallida a mitad ═════════════════════════
echo "B1. Falla 20261203130000 en medio de la secuencia"
fresh partial; show partial "$RO/preflight.sql" pre-partial >/dev/null
apply partial 20261126120000
q postgres partial -c "select public.platform_maintenance_start('$REL', 'Publicación del lote financiero de Mercado Pago')" >/dev/null
for v in "${LOT[@]:1:7}"; do apply partial "$v" || ko "falló $v"; done
sed 's/^commit;\r\?$/select 1\/0;\ncommit;/' "$(ls "$MIG"/20261203130000_*.sql)" > "$W/broken-130000.sql"
check "copia con fallo inyectado" 'grep -q "select 1/0;" "$W/broken-130000.sql"'
apply partial 20261203130000 "$W/broken-130000.sql"; rc=$?
check "la migración falla" '[ $rc != 0 ]'
out="$(q postgres partial -c "select count(*) from supabase_migrations.schema_migrations where version >= '20261203130000'")"
check "no quedó registrada ni nada posterior" '[ "$out" = 0 ]'
out="$(q postgres partial -c "select active from public.platform_maintenance")"
check "el mantenimiento sigue activo" '[ "$out" = t ]'
out="$(api partial "delete from public.ordenes where false")"
check "PostgREST sigue bloqueado" 'grep -q PLATFORM_MAINTENANCE <<< "$out"'
out="$(q postgres partial -c "select public.platform_maintenance_end('$REL', 'intento con la secuencia incompleta')")"
check "no se puede levantar" 'grep -q PLATFORM_RELEASE_NOT_READY <<< "$out"'
echo "B2. Postflight con la secuencia incompleta (informa, no aborta)"
show partial "$RO/postflight.sql" post-partial
check "postflight marca diferencias" 'grep -q "^zz_resumen | diferencias=[1-9]" "$W/post-partial.txt"'
echo "B3. Se completa la secuencia (archivo real) y se verifica"
for v in "${LOT[@]:8}"; do apply partial "$v" || ko "falló $v"; done
show partial "$RO/postflight.sql" post-partial2 >/dev/null
check "postflight sin diferencias tras completar" 'summary_ok post-partial2'
out="$(q postgres partial -c "select (public.platform_maintenance_end('$REL', 'Secuencia completada y verificada tras la falla'))->>'active'")"
check "recién ahora se levanta" '[ "$out" = false ]'

# ═════════════════════════ C. Controles negativos ═════════════════════════
echo "C1. Sin la compuerta (control): PostgREST escribiría durante el mantenimiento"
fresh neg; apply neg 20261126120000
q postgres neg -c "select public.platform_maintenance_start('$REL', 'Publicación del lote financiero de Mercado Pago')" >/dev/null
q postgres neg -c "drop trigger zz_platform_maintenance_gate on public.ordenes" >/dev/null
out="$(api neg "update public.ordenes set estado = estado where false")"
check "sin trigger la escritura pasa (el test detecta su ausencia)" '[ -z "$out" ]'
out="$(q postgres neg -F ' | ' -f "$RO/preflight.sql" | grep '^compuerta')"
check "el preflight lo nota (compuerta_triggers_previos <> 0)" 'grep -q "compuerta_triggers_previos | 20 | 0 | f" <<< "$out"'

echo "C2. M0 con una transacción larga que bloquea ordenes: falla entera por lock_timeout y se reintenta"
fresh lockdb
( q postgres lockdb -c "begin" -c "lock table public.ordenes in share mode" -c "select pg_sleep(9)" -c "commit" >/dev/null ) &
LK=$!; sleep 2
t0=$SECONDS; apply lockdb 20261126120000; rc=$?; dt=$((SECONDS - t0))
check "M0 falla (lock_timeout) en ~5 s sin encolar" '[ $rc != 0 ] && [ $dt -le 8 ] && grep -q "lock timeout" "$W/apply-lockdb-20261126120000.log"'
out="$(q postgres lockdb -c "select (select count(*) from pg_trigger where tgname = 'zz_platform_maintenance_gate') || chr(32) || (to_regclass('public.platform_maintenance') is null)")"
check "atómica: sin triggers ni tablas a medias" '[ "$out" = "0 true" ]'
wait $LK
apply lockdb 20261126120000; check "reintento OK" '[ $? = 0 ]'

for d in fulldb partial neg lockdb; do q supabase_admin postgres -c "drop database $d" >/dev/null; done
echo
echo "Resultado: $PASS OK, $FAIL fallidas"
[ "$FAIL" = 0 ]
