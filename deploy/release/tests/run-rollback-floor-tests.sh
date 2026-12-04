#!/usr/bin/env bash
# Pruebas del piso de rollback (ROLLBACK_FLOOR) en remote-switch.sh / remote-rollback.sh, en un
# sandbox AISLADO (/tmp/beyonix-deploy-sandbox.*): releases git falsas, pm2/curl/flock falsos.
# No usa red, SSH ni el VPS. Corre en la PC (Git Bash) y en Linux.
# Uso: bash deploy/release/tests/run-rollback-floor-tests.sh
set -uo pipefail
export MSYS="${MSYS:+$MSYS }winsymlinks:lnk"

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO="$(cd "$SRC/../.." && pwd)"
SB="$(mktemp -d /tmp/beyonix-deploy-sandbox.XXXXXX)"
case "$SB" in /tmp/beyonix-deploy-sandbox.*) ;; *) echo "sandbox inesperado: $SB"; exit 1 ;; esac
export BEYONIX_DEPLOY_SANDBOX=1 BEYONIX_SANDBOX_ROOT="$SB" BEYONIX_SANDBOX_HEALTH_TRIES=2 BEYONIX_SANDBOX_STABILITY=0
APPS="$SB/apps"; RR="$APPS/beyonix-releases"; CUR="$APPS/beyonix-current"; ST="$SB/state"
PASS=0; FAIL=0
cleanup() { case "$SB" in /tmp/beyonix-deploy-sandbox.*) rm -rf -- "$SB" ;; esac; }
trap cleanup EXIT

ok() { PASS=$((PASS + 1)); echo "  ✔ $*"; }
ko() { FAIL=$((FAIL + 1)); echo "  ✘ $*"; }
check() {
  if eval "$2"; then ok "$1"; else
    ko "$1  [condición: $2]"
    printf '%s\n' "${out:-}" | tail -n 8 | sed 's/^/      | /'
  fi
}

mkdir -p "$APPS/beyonix" "$RR" "$SB/bin" "$SB/pm2" "$SB/rollback" "$ST"
printf 'NEXT_PUBLIC_SITE_URL=https://sandbox.invalid\n' > "$APPS/beyonix/.env.local"
: > "$SB/pm2/beyonix-error.log"; echo '[]' > "$SB/pm2/dump.pm2"

cat > "$SB/bin/pm2" <<'PM2'
#!/usr/bin/env bash
ST="$BEYONIX_SANDBOX_ROOT/state"; F="$ST/flags"; mkdir -p "$F"
CUR="$BEYONIX_SANDBOX_ROOT/apps/beyonix-current"
echo "$*" >> "$ST/pm2-calls"
case "$1" in
  jlist) printf '[{"name":"beyonix","pm2_env":{"status":"%s","restart_time":%s,"pm_cwd":"%s"}}]\n' \
           "$(cat "$ST/status" 2>/dev/null || echo online)" "$(cat "$ST/restarts" 2>/dev/null || echo 0)" "$CUR" ;;
  restart)
    if [ -f "$F/fail_restart" ]; then n="$(cat "$F/fail_restart")"
      if [ "$n" -gt 0 ]; then echo $((n - 1)) > "$F/fail_restart"; echo errored > "$ST/status"; exit 1; fi
    fi
    readlink -f "$CUR" > "$ST/running"; echo online > "$ST/status"
    echo $(( $(cat "$ST/restarts" 2>/dev/null || echo 0) + 1 )) > "$ST/restarts" ;;
  save) touch "$ST/saved" ;;
  *) exit 2 ;;
esac
PM2
cat > "$SB/bin/curl" <<'CURL'
#!/usr/bin/env bash
ST="$BEYONIX_SANDBOX_ROOT/state"; out=""; fmt=""; url=""
while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift 2 ;; -w) fmt="$2"; shift 2 ;; --max-time) shift 2 ;; -s) shift ;; *) url="$1"; shift ;; esac; done
run="$(cat "$ST/running" 2>/dev/null)"; healthy=1
[ -n "$run" ] && [ "$(cat "$ST/status" 2>/dev/null)" = online ] && [ ! -f "$run/.sandbox-unhealthy" ] || healthy=0
body="<html>$(cat "$run/.next/BUILD_ID" 2>/dev/null)</html>"
case "$url" in
  http://sandbox.invalid/) [ "$healthy" = 1 ] && printf '%s' "$body"; exit 0 ;;
  http://sandbox.invalid:3000/*)
    if [ "$healthy" = 1 ]; then [ -n "$out" ] && printf '%s' "$body" > "$out"; code=200; else code=503; fi
    [ -n "$fmt" ] && printf '%s' "$code"; exit 0 ;;
  *) exit 7 ;;
esac
CURL
if ! command -v flock >/dev/null 2>&1; then
  cat > "$SB/bin/flock" <<'FLOCK'
#!/usr/bin/env bash
while [ $# -gt 0 ]; do case "$1" in -n|-s|-x) shift ;; *) break ;; esac; done
shift; [ $# -gt 0 ] && exec "$@"; exit 0
FLOCK
  export BEYONIX_SANDBOX_FLOCK="$SB/bin/flock"
fi
case "$(uname -s)" in
  MINGW*|MSYS*) # Git Bash no puede aplicar `mkdir -m 700`: se ignora el modo sólo en este sandbox.
    REAL_MKDIR="$(command -v mkdir)"
    printf '#!/usr/bin/env bash\na=(); while [ $# -gt 0 ]; do case "$1" in -m) shift 2 ;; *) a+=("$1"); shift ;; esac; done\nexec "%s" "${a[@]}"\n' \
      "$REAL_MKDIR" > "$SB/bin/mkdir"
    export PATH="$SB/bin:$PATH" ;;
esac
chmod +x "$SB/bin/"*

# make_release <nombre> <build> <floor|-|invalido> <migración>...
make_release() {
  local r="$RR/$1" build="$2" floor="$3" m; shift 3
  mkdir -p "$r/.next/static" "$r/node_modules/next" "$r/node_modules/sharp" "$r/supabase/migrations" "$r/deploy/release"
  echo '{"name":"next","version":"0.0.0"}' > "$r/node_modules/next/package.json"
  echo 'module.exports = {}' > "$r/node_modules/sharp/index.js"
  echo '{"name":"sharp","main":"index.js"}' > "$r/node_modules/sharp/package.json"
  printf '%s' "$build" > "$r/.next/BUILD_ID"
  echo "console.log('$build')" > "$r/.next/static/app.js"
  for m in "$@"; do echo "select 1;" > "$r/supabase/migrations/${m}_m.sql"; done
  case "$floor" in -) ;; invalido) echo "no-es-una-version" > "$r/deploy/release/ROLLBACK_FLOOR" ;; *) printf '%s\r\n' "$floor" > "$r/deploy/release/ROLLBACK_FLOOR" ;; esac
  git -C "$r" init -q && git -C "$r" add supabase deploy \
    && git -C "$r" -c user.email=t@t -c user.name=t commit -q -m "$1"
  ln -s "$APPS/beyonix/.env.local" "$r/.env.local"
  (cd "$r" && find .next -type f -print0 | sort -z | xargs -0 sha256sum) > "$r/.next-files.sha256"
  printf 'sha=%s\nbuild_id=%s\n' "$(git -C "$r" rev-parse HEAD)" "$build" > "$r/.release-info"
}
OLD=4298a49-20261202-120000; OLD2=0000001-20261201-120000
NEW=aaaaaaa-20261203-120000; NEW2=bbbbbbb-20261204-120000; BAD=ccccccc-20261204-130000
make_release "$OLD2" B-OLD2 - 20261125140000
make_release "$OLD"  B-OLD  - 20261125140000 20261125150000
make_release "$NEW"  B-NEW  20261203160000 20261125150000 20261126120000 20261203160000
make_release "$NEW2" B-NEW2 20261203160000 20261125150000 20261126120000 20261203160000 20261210120000
make_release "$BAD"  B-BAD  invalido 20261125150000 20261203160000

reset_state() { # reset_state <release activa>
  rm -rf "$ST"; mkdir -p "$ST/flags"
  rm -f "$CUR"; ln -s "$RR/$1" "$CUR"
  echo "$RR/$1" > "$ST/running"; echo online > "$ST/status"; echo 0 > "$ST/restarts"
  rm -f "$RR/.deploy-history" "$RR/.last-switch" "$RR"/*/.sandbox-unhealthy
}
sw() { cat "$SRC/remote-lib.sh" "$SRC/remote-switch.sh" | tr -d '\r' | bash -s -- "$@" 2>&1; }
rb() { cat "$SRC/remote-lib.sh" "$SRC/remote-rollback.sh" | tr -d '\r' | bash -s -- "$@" 2>&1; }
active() { readlink -f "$CUR"; }
result() { sed -E 's/^id=[^ ]+ result=([^ ]+) .*/\1/' "$RR/.last-switch" 2>/dev/null; }
ID=20261203-120000-aaaaaaa1

echo "1. Rollback manual a una versión sin el piso (4298a49) desde una que lo declara"
reset_state "$NEW"; out="$(rb "$ID" - "$RR/$OLD")"; rc=$?
check "exit 6, rechazado" '[ $rc = 6 ] && [ "$(result)" = ROLLBACK_RECHAZADO_PISO ]'
check "enlace intacto en NEW y sin pm2 restart" '[ "$(active)" = "$RR/$NEW" ] && ! grep -q restart "$ST/pm2-calls" 2>/dev/null'
check "motivo con la migración faltante" 'grep -q "SIN ROLLBACK SEGURO: $OLD no contiene la migración 20261203160000" <<< "$out"'

echo "2. Rollback automático por historial (destino '-') a la previa sin piso"
reset_state "$NEW"; echo "2026-12-03T12:00:00 prev=$RR/$OLD new=$RR/$NEW build=B-NEW id=$ID" > "$RR/.deploy-history"
out="$(rb "$ID" "$RR/$NEW" -)"; rc=$?
check "exit 6 y enlace intacto" '[ $rc = 6 ] && [ "$(active)" = "$RR/$NEW" ]'

echo "3. Rollback a una versión que contiene el piso: permitido"
reset_state "$NEW2"; out="$(rb "$ID" - "$RR/$NEW")"; rc=$?
check "exit 0, enlace y proceso en NEW" '[ $rc = 0 ] && [ "$(active)" = "$RR/$NEW" ] && [ "$(cat "$ST/running")" = "$RR/$NEW" ]'

echo "4. Activación normal OLD -> NEW (el piso sólo restringe la vuelta)"
reset_state "$OLD"; out="$(sw "$RR/$NEW" "$RR/$OLD" "$ID")"; rc=$?
check "exit 0 ACTIVADA" '[ $rc = 0 ] && [ "$(result)" = ACTIVADA ] && [ "$(active)" = "$RR/$NEW" ]'

echo "5. Activación OLD -> NEW falla (pm2 restart): NO vuelve a OLD"
reset_state "$OLD"; echo 1 > "$ST/flags/fail_restart"; out="$(sw "$RR/$NEW" "$RR/$OLD" "$ID")"; rc=$?
check "exit 6 FALLIDA_SIN_ROLLBACK_SEGURO" '[ $rc = 6 ] && [ "$(result)" = FALLIDA_SIN_ROLLBACK_SEGURO ]'
check "enlace y proceso en NEW (reintento), nunca OLD" '[ "$(active)" = "$RR/$NEW" ] && [ "$(cat "$ST/running")" = "$RR/$NEW" ]'
check "sin historial de activación" '[ ! -s "$RR/.deploy-history" ]'
check "indica mantenimiento + corrección hacia adelante" 'grep -q "corregir hacia adelante" <<< "$out"'

echo "6. Activación OLD -> NEW: la nueva nunca responde"
reset_state "$OLD"; touch "$RR/$NEW/.sandbox-unhealthy"; out="$(sw "$RR/$NEW" "$RR/$OLD" "$ID")"; rc=$?
check "exit 6, queda NEW (caída) y alerta" '[ $rc = 6 ] && [ "$(active)" = "$RR/$NEW" ] && grep -q "^ALERTA: la versión nueva no responde" <<< "$out"'
rm -f "$RR/$NEW/.sandbox-unhealthy"

echo "7. Activación NEW -> NEW2 falla: la anterior SÍ es segura y se recupera"
reset_state "$NEW"; echo 1 > "$ST/flags/fail_restart"; out="$(sw "$RR/$NEW2" "$RR/$NEW" "$ID")"; rc=$?
check "exit 3 ROLLBACK_OK a NEW" '[ $rc = 3 ] && [ "$(result)" = ROLLBACK_OK ] && [ "$(active)" = "$RR/$NEW" ]'

echo "8. Sin piso en ninguna de las dos (versiones anteriores al lote): comportamiento previo"
reset_state "$OLD2"; echo 1 > "$ST/flags/fail_restart"; out="$(sw "$RR/$OLD" "$RR/$OLD2" "$ID")"; rc=$?
check "exit 3, vuelve a OLD2" '[ $rc = 3 ] && [ "$(active)" = "$RR/$OLD2" ]'

echo "9. ROLLBACK_FLOOR ilegible: falla cerrado"
reset_state "$BAD"; out="$(rb "$ID" - "$RR/$NEW")"; rc=$?
check "exit 6 y enlace intacto" '[ $rc = 6 ] && [ "$(active)" = "$RR/$BAD" ] && grep -q "ROLLBACK_FLOOR inválido" <<< "$out"'

echo "10. Repositorio real: el piso existe y bloquea 4298a49"
floor="$(tr -d '\r\n' < "$SRC/ROLLBACK_FLOOR")"
check "ROLLBACK_FLOOR apunta a una migración existente" 'ls "$REPO/supabase/migrations/${floor}_"*.sql >/dev/null 2>&1'
check "4298a49 no contiene esa migración (rollback bloqueado)" \
  '! git -C "$REPO" ls-tree --name-only 4298a49 supabase/migrations/ | grep -q "^supabase/migrations/${floor}_"'
check "el piso es la última migración del lote" '[ "$floor" = 20261203160000 ]'

echo
echo "Resultado: $PASS OK, $FAIL fallidas"
[ "$FAIL" = 0 ]
