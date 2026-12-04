# Publicación: incidencias y conciliación financiera de Mercado Pago (13 migraciones)

Release `20261203-mercadopago-financiero`. Producción está en `20261125150000` (275 aplicadas).
Pendientes, en orden (275 → 288):

| # | Versión | Contenido |
|---|---|---|
| M0 | `20261126120000` | Compuerta de mantenimiento (inerte hasta activarla) |
| 1–9 | `20261127120000` … `20261203140000` | Incidencias, conciliación y cancelación verificada de Mercado Pago |
| 10 | `20261203150000` | Baja de cuenta con obligaciones financieras |
| 11 | `20261203155000` | Reintegros y contracargos de pagos confirmados sin webhook (conciliación + recuperación post-mantenimiento) |
| 12 | `20261203160000` | Cierre del lote: compuerta en tablas nuevas + `platform_release_readiness` |

**Nunca** se publica sin mantenimiento ni en horario de poco tráfico «como protección»: el
mantenimiento es el mecanismo.

## Mantenimiento (base de datos)

- `platform_maintenance` (fila única) activa ⇒ toda escritura que llega por PostgREST
  (`session_user = authenticator`: navegador, app, Admin, checkout, crons, webhooks; con `anon`,
  `authenticated` o `service_role`, también dentro de RPC `SECURITY DEFINER`) sobre las 27 tablas de
  pedidos, saldo, cargas, reservas, reclamos, notas de crédito, reintegros e incidencias falla con
  `PLATFORM_MAINTENANCE` y su transacción vuelve atrás entera (nunca queda nada a medias).
  También la baja de cuenta (borra en cascada movimientos de saldo).
- Las migraciones (CLI: `cli_login_postgres` → `postgres`) y el SQL del operador no pasan por
  PostgREST: no se bloquean. No hay pg_cron en producción.
- `platform_maintenance_start/_status/_end` sólo los ejecuta `postgres` (ni `service_role`).
  Cada cambio queda en `platform_maintenance_events` (inmutable).
- `platform_maintenance_end` **exige** `platform_release_readiness('20261203-mercadopago-financiero')`
  completa y sin fallos. Esa función la crea la ÚLTIMA migración: mientras la secuencia esté
  incompleta, o una verificación falle, el mantenimiento **no puede** levantarse.
- Las lecturas siguen funcionando (catálogo, cuenta, paneles). El cliente que intenta comprar
  recibe el error genérico de la app; la base informa «BEYONIX está en mantenimiento…».

## Piso de rollback (VPS)

`deploy/release/ROLLBACK_FLOOR` = `20261203160000`. `remote-rollback.sh` y la recuperación
automática de `remote-switch.sh` **se niegan** (código 6) a activar una release cuyo commit no
contenga esa migración: `4298a49` y anteriores quedan excluidas porque reintroducen cancelaciones
sin verificación financiera sobre el esquema migrado. Si la versión nueva falla al activarse y la
anterior está bajo el piso, el VPS **no** vuelve a ella: reintenta la nueva y devuelve
`FALLIDA_SIN_ROLLBACK_SEGURO`.

**No existe versión de rollback segura** para esta publicación. Contingencia única:
**mantenimiento activo + corrección hacia adelante** (fix, nuevo commit, `deploy-beyonix.ps1`).
El mecanismo anterior `release-rollback.sh --restore-original-pm2` (fuera del repo) tampoco se usa:
la versión original del VPS está por debajo del piso.

La base no se revierte: el cambio es aditivo y `financial_incident_events` es inmutable a propósito.

## Procedimiento

Todo el SQL de operador se ejecuta como `postgres` (`npx supabase db query --linked -f …` desde el
directorio aislado del CLI, ver memoria `supabase-cli-isolated-workdir`, o el SQL Editor).
Preflight y postflight son **una sola sentencia**: muestran todas las filas (`clave | valor |
esperado | ok`) y una última `zz_resumen`. Cualquier `ok = false` detiene el procedimiento.

1. **Código**: el commit a desplegar contiene exactamente las 13 migraciones y
   `deploy/release/ROLLBACK_FLOOR`. Build y tests completos en verde (los corre `deploy-beyonix.ps1`).
2. **Respaldo + restauración aislada** (Supabase no tiene backups propios), en
   `Documentos\BEYONIX-backups`:
   `bash _tools/run-backup.sh backup` y luego `bash _tools/run-backup.sh restore <dir>`
   (sin `| tail`; termina con `pg_restore exit=1` y 8 errores, todos de `vault`).
   Aceptar sólo si `diff rowcounts-prod.txt rowcounts-restored.txt` difiere únicamente en
   `vault.secrets|0` y `select count(*) from supabase_migrations.schema_migrations` = 275 en la
   copia. Detener (`run-backup.sh stop <restore_dir>`) y borrar el `restore-*`.
3. **Preflight** (`preflight.sql`, sólo lectura): `zz_resumen | diferencias=0`. En particular
   los 6 `ancla_*` = `anterior=1 nueva=0` y `compuerta_tablas_existentes` = 21.
4. **M0 sola**: directorio aislado del CLI con las migraciones **del commit** hasta
   `20261126120000` inclusive (sin las 12 siguientes) → `npx supabase db push --linked`.
   Es inerte (no cambia comportamiento). Tiene `lock_timeout` de 5 s: si falla por un lock,
   no dejó nada; reintentar.
5. **Activar el mantenimiento**:
   `select public.platform_maintenance_start('20261203-mercadopago-financiero', 'Publicación del lote financiero de Mercado Pago');`
6. **Esperar** a que `select * from public.platform_maintenance_status();` dé
   `inflight_transactions = 0` y `unknown_sessions = 0` (transacciones de PostgREST abiertas antes
   de activar; las nuevas escrituras ya fallan). Volver a consultar hasta cumplirlo.
7. **Las 12 restantes**: directorio aislado con **todas** las migraciones del commit →
   `npx supabase db push --linked` (cada archivo es una transacción).
8. **Postflight** (`postflight.sql`): `zz_resumen | diferencias=0` (288 migraciones, 27 tablas con
   compuerta, firmas, permisos, orden de locks, guardas, `mantenimiento_activo = true`).
9. **App** con el mantenimiento activo: `.\deploy-beyonix.ps1` (exige 288 = 288 migraciones).
   Si termina con código 6 (`FALLIDA_SIN_ROLLBACK_SEGURO`): **no** levantar el mantenimiento;
   corregir hacia adelante.
10. **No** forzar crons todavía: escriben por PostgREST y fallarían bajo mantenimiento. La
    recuperación se ejecuta en el paso 12, apenas se levanta.
11. **Condiciones objetivas para levantar** (todas):
    - Postflight `diferencias=0` (paso 8) y `platform_release_readiness` 12/12 `ok`.
    - `deploy-beyonix.ps1` terminó en «Actualización completada» (exit 0 o aviso de `pm2 save`) y
      `.\deploy-beyonix.ps1 -Estado` muestra el build nuevo.
    - Ninguna migración pendiente: `npx supabase migration list --linked` sin diferencias.
12. **Levantar**:
    `select public.platform_maintenance_end('20261203-mercadopago-financiero', 'Postflight sin diferencias, app nueva verificada');`
    La función vuelve a verificar todo y falla con `PLATFORM_RELEASE_NOT_READY: <verificación>` si
    algo no se cumple. Inmediatamente después, en el VPS:
    `sudo systemctl start beyonix-expire-mercadopago-orders.service beyonix-reconcile-mercadopago-refunds.service`
    y revisar `journalctl -u beyonix-expire-mercadopago-orders -n 50` (200/503, nunca 500).
    Al levantarse, la base reencola **toda** la cola de la conciliación de reversiones, sin importar
    la antigüedad del pago; los pagos confirmados que todavía no tienen fila (p. ej. los anteriores a
    esta publicación) también son candidatos. El timer de 5 minutos los reverifica por su
    `payment_id` (hasta 60 por corrida, de lo más reciente a lo más antiguo; ~720 por hora).
    `select * from public.mercadopago_payment_reversal_recovery_status();` informa, por separado:
    - `pending_verification`: pagos confirmados sin verificación concluyente desde el fin del
      mantenimiento (todavía en reintento normal);
    - `unverifiable`: más de 72 h sin verificación concluyente por fallas de Mercado Pago (cron 503;
      se resuelve sola cuando vuelve a responder);
    - `not_queryable`: Mercado Pago responde 404 a un pago confirmado (ya no deja consultarlo):
      **revisión manual** en el panel de Mercado Pago; se reintenta cada 7 días y se resuelve sola
      si vuelve a responder;
    - `reversals_detected` (informativo) y `open_reversal_incidents`: incidencias de reintegro externo
      o contracargo (incluida la evidencia que no corresponde al pedido) sin resolver en Admin.

    **Recuperación completa** sólo cuando `recovery_complete = true` (las cuatro condiciones en 0:
    pendientes, no verificables, no consultables e incidencias abiertas). Repetir la consulta; con
    503 en `journalctl -u beyonix-reconcile-mercadopago-refunds` revisar la conectividad con Mercado
    Pago. Con `pending_verification = 0` y `unverifiable = 0` pero incidencias abiertas, la
    verificación terminó pero quedan obligaciones financieras: **no** declarar la recuperación.
13. **Después**: cancelar desde Admin un pedido de prueba de Mercado Pago impago (verifica la
    constancia) y revisar la campana de Admin (incidencias de pago y de cargas).

## Migración fallida a mitad de la secuencia

Cada archivo es atómico: un fallo deja aplicadas sólo las anteriores y el CLI se detiene.
**El mantenimiento sigue activo** (nada lo desactiva salvo `platform_maintenance_end`, que lo
rechaza porque `platform_release_readiness` todavía no existe o falla). No desplegar la app.
Corregir la causa con un commit nuevo (sin editar migraciones ya aplicadas) y repetir desde el
paso 7; el `db push` retoma en la primera pendiente. El postflight con la secuencia incompleta
no aborta: muestra qué falta. Bajo mantenimiento no hay escrituras de la app, así que los
estados intermedios (deadlocks entre cancelaciones de las versiones 3–7) no pueden ocurrir.

## Webhooks y procesos durante la transición

- Un webhook de Mercado Pago que llega durante el mantenimiento falla al escribir
  (`PLATFORM_MAINTENANCE`), su transacción vuelve atrás entera y la ruta responde **500**
  (tanto `4298a49` como la versión nueva lanzan ante errores de persistencia; la nueva también en
  la reversión de un pago ya confirmado). Mercado Pago reintenta las notificaciones no 2xx, pero
  la recuperación **no depende** de esos reintentos.
- Recuperación sin webhook, por los crons del paso 12:
  - pedidos pendientes con pago aprobado sin confirmar → alerta durable
    (`mp_approved_payment_unconfirmed`) y el pedido queda protegido;
  - cargas de saldo → conciliación automática (acredita el aprobado);
  - pedidos cancelados con pago aprobado → conciliación de cancelados (incidencia);
  - intentos de reintegro propios inciertos → `reconcile-mercadopago-refunds`;
  - **reintegros externos (totales o parciales) y contracargos sobre pagos ya confirmados** →
    conciliación de reversiones (`20261203155000`, mismo cron `reconcile-mercadopago-refunds`).
    Consulta cada pago confirmado por su `payment_id` (GET) y lo procesa con la MISMA función que
    el webhook: verifica identidad, referencia, importe y moneda; contracargo o reintegro total →
    `payment_status` + auditoría en una transacción (idempotente) + incidencia; parcial →
    incidencia por su importe. Evidencia que no corresponde al pedido → incidencia visible, sin
    tocar el pedido. Nunca toca `financial_status`, stock, saldo, facturas ni envíos, ni genera
    reintegros. **Sin exclusión por antigüedad**: Mercado Pago documenta 180 días para
    *reintegrar*, pero no hay un plazo máximo verificable para los *contracargos*, así que ningún
    pago confirmado sale de la conciliación. La antigüedad sólo fija la frecuencia: cada 24 h el
    primer mes, cada 7 días hasta los 195 días (ventana de reintegros: 180 + 15 de margen) y después
    conciliación residual cada 30 días, sin fin. Sin verificación concluyente por 72 h →
    `unverifiable_at` y cron 503. Mercado Pago responde 404 → `not_queryable_at` (revisión manual,
    cron 503 en esa corrida, reintento cada 7 días).
- Checkout, Admin, cancelaciones, baja de cuenta y crons durante el mantenimiento: rechazados sin
  efectos parciales; el usuario vuelve a intentar al terminar.

## Verificación aislada (2026-12-03 y 2026-12-04, sin tocar producción)

- Esquema productivo real (`pg_dump --schema-only` de solo lectura, roles de Supabase,
  `postgres` sin superusuario y dueño de la base) en PostgreSQL 17 local:
  `verify-isolated.sh` 63/63 — publicación completa, transacción en curso al activar, bloqueo de
  PostgREST (service_role, authenticated, RPC `SECURITY DEFINER`), webhook rechazado sin estado
  parcial y registrado al reintentar, contracargo de un pago confirmado con el webhook perdido en
  el mantenimiento y recuperado al levantar (reencolado, reclamo, registro idempotente,
  `pending_verification` 1 → 0), fallo inyectado en `20261203130000` (mantenimiento sostenido,
  cierre rechazado, postflight informativo, cierre tras completar), verificación deshabilitada ⇒
  cierre rechazado, `lock_timeout` de M0 y controles negativos.
- Conciliación de reversiones con PostgreSQL real y la lógica TypeScript real:
  `lib/mercadopago/payment-reversal-reconciliation-db.test.mjs` (reintegro total, parcial,
  contracargo, propio, pago ajeno, importe distinto, proveedor caído y reintento, webhook y
  conciliación concurrentes, dos corridas concurrentes, sin duplicados, permisos; contracargos sin
  webhook a los 200, 400, 550 y 900 días, pago legado sin fila previa, recuperación de pagos
  antiguos al levantar el mantenimiento, pago que Mercado Pago ya no deja consultar, sin cierre
  por antigüedad, y `recovery_complete` falso mientras haya incidencias abiertas o pagos pendientes,
  no verificables o no consultables). Control negativo: con la exclusión de 195 días reintroducida
  en el reclamo, 8 de esos casos fallan.
- Restauración aislada del respaldo `20261125-120803` (SHA256 OK, 182/182 tablas con el mismo
  conteo; sólo `vault.secrets`, con 0 filas) y, sobre esos **datos reales**, las 4 migraciones
  intermedias + las 13 del lote (2026-12-04, con la conciliación de reversiones sin exclusión por
  antigüedad): preflight y postflight `diferencias=0`, `platform_release_readiness` 12/12,
  cierre del mantenimiento OK; los indicadores de reversiones informan 2 pagos confirmados (todos,
  sin límite de edad) pendientes de verificación y `recovery_complete = false` hasta verificarlos.
- Piso de rollback: `deploy/release/tests/run-rollback-floor-tests.sh` 17/17 (control negativo
  sin la verificación: 10 fallas).
