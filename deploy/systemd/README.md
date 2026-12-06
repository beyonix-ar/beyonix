# Cron de conciliación de transferencias (VPS DonWeb / systemd)

## Hallazgo de la auditoría original

BEYONIX no corre en Vercel: producción es una VPS DonWeb (`~/apps/beyonix`, proceso
PM2 `beyonix`, `npm start`). El repo **no contiene** ningún archivo `.service`/`.timer`,
script de deploy, ni documentación de un cron real ya funcionando. Lo único que existe
en el código es `app/api/cron/reconcile-mercadopago-refunds/route.ts`, cuyo propio
comentario dice: *"Todavía sin programar (ni Vercel cron ni systemd timer) a
propósito"*. Si ese cron ya corre hoy en la VPS, esa configuración vive **fuera de
este repositorio** -- no la encontré, no la inventé.

## Hallazgo de esta auditoría (corregido en esta misma tarea)

La primera versión de `beyonix-verify-transfer-orders.service` pasaba el secreto así:

```
ExecStart=/usr/bin/curl -H "Authorization: Bearer ${CRON_SECRET}" ...
```

`systemd` expande `${CRON_SECRET}` **antes** de ejecutar `curl`: el valor real queda
en el argv del proceso mientras corre, visible por `ps aux` o `/proc/<pid>/cmdline`
para cualquier usuario del sistema con permiso de lectura sobre ese proceso. Se
corrigió: el secreto ahora vive **exclusivamente** en un archivo de configuración de
curl fuera del repo, con permisos `600`, que curl lee internamente vía `--config`
-- nunca aparece en argv, nunca en journalctl, nunca en git.

## Archivos preparados en este commit (no instalados, no ejecutados)

- `deploy/systemd/beyonix-verify-transfer-orders.service`
- `deploy/systemd/beyonix-verify-transfer-orders.timer`

Ninguno de los dos contiene el secreto ni ninguna otra credencial.

## Requisito previo en la VPS: archivo de configuración de curl

Crear (una sola vez, manualmente, **nunca commiteado**)
`/etc/beyonix/curl-verify-transfer-orders.conf` con el **mismo** `CRON_SECRET` que ya
usa el proceso PM2 de la app:

```bash
sudo install -d -m 700 -o root -g root /etc/beyonix
sudo tee /etc/beyonix/curl-verify-transfer-orders.conf > /dev/null <<'EOF'
header = "Authorization: Bearer REEMPLAZAR_CON_EL_CRON_SECRET_REAL"
EOF
sudo chmod 600 /etc/beyonix/curl-verify-transfer-orders.conf
sudo chown root:root /etc/beyonix/curl-verify-transfer-orders.conf
```

Reemplazá `REEMPLAZAR_CON_EL_CRON_SECRET_REAL` por el valor real de `CRON_SECRET` del
entorno de producción de la app (el mismo que usa PM2, no uno nuevo). El comando de
arriba nunca queda en el historial de la shell con el secreto real si lo editás con
`sudoedit` en vez de pegarlo en la terminal; cualquiera de las dos formas es válida,
`sudoedit` es simplemente más prolija.

## Por qué este mecanismo y no variables de entorno en el `.service`

`EnvironmentFile=` + `${VAR}` dentro de `ExecStart=` sigue el mismo problema: aunque
el archivo de entorno esté protegido, `systemd` igual expande la variable en el
argv del proceso hijo antes de ejecutarlo. El archivo de configuración de curl
(`--config`) es la alternativa estándar documentada por curl para este caso
exacto: el valor sensible se queda dentro del proceso `curl`, nunca en su línea de
comandos.

## Comandos para instalar el timer (ejecutar vos en la VPS, después de aprobar)

```bash
sudo cp deploy/systemd/beyonix-verify-transfer-orders.service /etc/systemd/system/
sudo cp deploy/systemd/beyonix-verify-transfer-orders.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now beyonix-verify-transfer-orders.timer
```

## Verificación posterior

Estado del timer y próxima corrida programada:

```bash
systemctl list-timers | grep beyonix-verify-transfer-orders
sudo systemctl status beyonix-verify-transfer-orders.timer
```

Resultado SUCCESS/FAILURE de la última corrida (sin secretos: el cuerpo de la
respuesta se descarta con `-o /dev/null`, y `--silent` evita el progress meter de
curl; sólo se ve el resultado y, si falló, el mensaje corto de `--show-error`):

```bash
sudo systemctl status beyonix-verify-transfer-orders.service
journalctl -u beyonix-verify-transfer-orders.service -n 50 --no-pager
```

## Confirmar que el secreto NO es visible en el proceso en ejecución

Mientras el servicio está corriendo (podés lanzarlo manualmente en otra terminal
con el comando de la sección siguiente y correr esto en paralelo):

```bash
ps -eo pid,cmd | grep -i curl
cat /proc/$(pgrep -f 'curl.*verify-transfer-orders')/cmdline | tr '\0' ' '; echo
```

Ambos comandos deben mostrar únicamente:
`curl --fail --silent --show-error --max-time 120 --config /etc/beyonix/curl-verify-transfer-orders.conf -o /dev/null http://127.0.0.1:3000/api/cron/verify-transfer-orders`
-- sin ningún rastro del valor de `CRON_SECRET`.

## Una corrida manual de prueba (sin esperar al timer)

```bash
sudo systemctl start beyonix-verify-transfer-orders.service
journalctl -u beyonix-verify-transfer-orders.service -n 20 --no-pager
```

## Comportamiento ante ejecuciones solapadas / caídas

- **Ejecuciones simultáneas del mismo `.service`**: systemd no permite dos
  instancias concurrentes de una misma unidad no templada -- un `start` sobre una
  unidad ya `activating` se fusiona con el job existente, nunca lanza un segundo
  proceso.
- **La corrida anterior sigue activa cuando el timer vuelve a disparar** (lote
  grande, Mercado Pago lento): `OnUnitActiveSec=15min` se cuenta desde que el
  servicio se activó la última vez, no desde que terminó -- si una corrida tarda
  más de 15 minutos, el próximo disparo podría intentar arrancar mientras la
  anterior sigue viva. Por eso `ExecStart=` usa `flock -n` sobre
  `/run/lock/beyonix-verify-transfer-orders.lock`: si el lock ya está tomado, esa
  corrida se cancela de inmediato (queda como "failed" en journalctl, sin
  reintento agresivo) en vez de superponerse. La próxima corrida útil llega con el
  siguiente tick.
- **VPS apagada durante el horario de una corrida**: `Persistent=true` hace que,
  al reiniciar, se ejecute una única corrida de recuperación (no una por cada
  intervalo perdido) y luego el timer sigue su cadencia normal.
- **Reintentos**: `curl` no usa `--retry` -- una falla (401, 500, timeout) no
  reintenta agresivamente; el siguiente tick del timer (~15 min) es el único
  reintento. La app misma también reintenta de forma acotada por pedido
  (`transfer_verification_attempts`, ver la migración).

## Por qué loopback y no el dominio público

El endpoint corre en el mismo proceso Next.js (`npm start` vía PM2) escuchando en
`127.0.0.1:3000`. Usar `http://127.0.0.1:3000/...` evita depender de DNS, TLS, el
reverse proxy público y cualquier firewall/WAF externo para una llamada que de
todos modos sólo debe originarse desde la propia VPS. El secreto sigue siendo
obligatorio (header `Authorization: Bearer`) aunque el tráfico sea local: la app no
distingue loopback de tráfico externo, así que sin el header sigue respondiendo 401
(`GET`, el único método que expone `/api/cron/verify-transfer-orders`).

## Nada de esto se ejecutó

Esta tarea sólo dejó los archivos preparados y los comandos documentados. No se
instaló ningún timer, no se conectó a la VPS, no se llamó al endpoint contra
producción.

---

# Sincronización de cuotas sin interés de Mercado Pago (systemd)

`/api/cron/sync-mercadopago-installments` consulta a Mercado Pago (sin caché) desde
qué total confirma 2, 3 y 6 cuotas sin interés y guarda la referencia que usa la
comunicación pública ("Hasta N cuotas sin interés a partir de $X") y Admin →
Financiación. La comunicación pública se apaga sola si la última sincronización
exitosa tiene más de 2 horas o si el último intento falló, así que **sin este timer
la tienda deja de comunicar la promoción** ~2 h después del último "Comprobar ahora"
manual. El checkout no depende de esto: consulta a Mercado Pago en vivo y la
preferencia revalida fresco.

Es el **único** scheduler de esta tarea: no hay cron de Vercel (producción no corre
en Vercel; la entrada se quitó de `vercel.json`).

Archivos (no instalados, no ejecutados):

- `deploy/systemd/beyonix-sync-mercadopago-installments.service`
- `deploy/systemd/beyonix-sync-mercadopago-installments.timer` (cada ~15 min,
  `Persistent=true`)

Reutiliza el **mismo** archivo de curl con el secreto
(`/etc/beyonix/curl-verify-transfer-orders.conf`). Si todavía no existe, crearlo
primero con el comando de la sección "Requisito previo en la VPS" de arriba.

## Instalación (ejecutar en la VPS, desde `~/apps/beyonix`, después del deploy del código)

```bash
sudo cp deploy/systemd/beyonix-sync-mercadopago-installments.service /etc/systemd/system/
sudo cp deploy/systemd/beyonix-sync-mercadopago-installments.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now beyonix-sync-mercadopago-installments.timer
```

## Verificación

```bash
# Primera corrida manual (no espera al timer)
sudo systemctl start beyonix-sync-mercadopago-installments.service
sudo systemctl status beyonix-sync-mercadopago-installments.service --no-pager
journalctl -u beyonix-sync-mercadopago-installments.service -n 20 --no-pager

# Próxima corrida programada
systemctl list-timers | grep beyonix-sync-mercadopago-installments
```

Después, en Admin → Financiación el estado "Sincronización MP" debe mostrar la hora
de esa corrida. Un servicio en `failed` con `curl: (22) ... 502` significa que
Mercado Pago no respondió de forma confiable (Admin muestra el motivo resumido);
`401` significa que el secreto del archivo de curl no coincide con `CRON_SECRET`
de PM2.

---

# Eventos comerciales programados (systemd)

`/api/cron/run-commercial-events` ejecuta los eventos de Admin → Eventos que
vencieron: primero restaura los que terminan (precios exactos del snapshot o la
política de financiación anterior) y después aplica los que empiezan ("Cambio
programado de precios" y "Financiación promocional").

Antes de este timer los eventos sólo se activaban a mano: **no existía ningún
scheduler de eventos** (ni Vercel cron ni systemd), así que este es el único.

- Cada minuto, al segundo 0 (`OnCalendar=*-*-* *:*:00`): un evento de las 03:00
  hora Argentina se ejecuta a las 03:00 (los instantes se guardan en UTC).
- Cada fase es una transacción SQL idempotente: si el timer corre dos veces o la
  VPS se reinicia en medio, no se duplica nada.
- Un evento que falla queda en **Error** en Admin con el motivo y **no se
  reintenta solo**: se reintenta desde Admin → Eventos (reintento seguro).
- Requiere aplicar antes la migración
  `supabase/migrations/20261002100000_scheduled_commercial_events.sql`.

Archivos (no instalados, no ejecutados):

- `deploy/systemd/beyonix-run-commercial-events.service`
- `deploy/systemd/beyonix-run-commercial-events.timer`

Reutiliza el mismo archivo de curl con el secreto
(`/etc/beyonix/curl-verify-transfer-orders.conf`).

## Instalación (en la VPS, desde `~/apps/beyonix`, después del deploy y de la migración)

```bash
sudo cp deploy/systemd/beyonix-run-commercial-events.service /etc/systemd/system/
sudo cp deploy/systemd/beyonix-run-commercial-events.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now beyonix-run-commercial-events.timer
```

## Verificación

```bash
sudo systemctl start beyonix-run-commercial-events.service
journalctl -u beyonix-run-commercial-events.service -n 20 --no-pager
systemctl list-timers | grep beyonix-run-commercial-events
```

`502` en journalctl = algún evento quedó en Error (ver Admin → Eventos).

---

# Tracking automático Andreani (systemd, instalado)

Producción es la VPS (PM2 `beyonix` en `127.0.0.1:3000`); ya no hay ningún scheduler
de Netlify. `/api/cron/andreani-sync-tracking` consulta en Andreani el estado de los
pedidos y de las operaciones de reclamos ya creados (sólo GET) y avanza los estados.

- `deploy/systemd/beyonix-andreani-sync-tracking.service`: `flock -n`, loopback,
  `--fail`, secreto vía el archivo privado de curl
  (`/etc/beyonix/curl-verify-transfer-orders.conf`), nunca en argv.
- `deploy/systemd/beyonix-andreani-sync-tracking.timer`: `OnCalendar=*:0/15`,
  `Persistent=true`.

Estado al 2026-10-06: la unidad anterior de la VPS pasaba `Bearer ${CRON_SECRET}`
desde `~/.config/beyonix/cron.env` (secreto en argv) y fallaba con **401 desde el
2026-09-27** porque ese archivo tenía un `CRON_SECRET` distinto al de la app. Se
reemplazó por estos archivos (backup de las unidades previas en `/root/*.bak-*`).

Reinstalar o actualizar (en la VPS, desde `~/apps/beyonix`):

```bash
sudo cp deploy/systemd/beyonix-andreani-sync-tracking.service /etc/systemd/system/
sudo cp deploy/systemd/beyonix-andreani-sync-tracking.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now beyonix-andreani-sync-tracking.timer
sudo systemctl start beyonix-andreani-sync-tracking.service
systemctl show beyonix-andreani-sync-tracking.service -p Result
```

`Result=success` es una corrida correcta; el resumen (`checked`, `updated`,
`statusChanged`, `errors`, `unknownEvents`, `deferred` y `claimShipments`) queda en
`pm2 logs beyonix` como `ANDREANI_TRACKING_SYNC_BATCH_FINISHED`. `401` = el archivo
de curl no coincide con el `CRON_SECRET` de la app.

Otros logs del job: `ANDREANI_TRACKING_SYNC_BATCH_ITEM_ERROR` (un envío falló; el
resto del lote sigue y ese envío se reintenta en el próximo tick),
`ANDREANI_TRACKING_UNKNOWN_EVENT` (evento fuera del maestro: queda en
`andreani_tracking_events` con `review_required` y el pedido marcado en
`andreani_tracking_review_event`), `ANDREANI_TRACKING_HISTORY_ERROR` (no se pudo
guardar el historial; el tracking se aplicó igual). `deferred > 0` = la corrida agotó
su presupuesto de tiempo (60 s pedidos / 95 s total) y lo pendiente pasa al próximo tick.

---

# Jobs de vencimiento, conciliación y limpieza (systemd, instalados)

| Unidad | Frecuencia | Endpoint |
|---|---|---|
| `beyonix-expire-mercadopago-orders` | cada 15 min (`*:0/15`) | `/api/cron/expire-mercadopago-orders` |
| `beyonix-expire-transfer-orders` | cada 15 min (`*:0/15`) | `/api/cron/expire-transfer-orders` |
| `beyonix-reconcile-mercadopago-refunds` | cada 5 min (`*:0/5`) | `/api/cron/reconcile-mercadopago-refunds` |
| `beyonix-cleanup-claim-uploads` | diario 04:15 | `/api/cron/cleanup-claim-uploads` |

Mismo patrón seguro que el resto (`flock -n`, loopback, `--fail`, `-o /dev/null` y el
secreto en `/etc/beyonix/curl-verify-transfer-orders.conf` vía `--config`; corren como
root). Hasta el 2026-10-06 estas unidades vivían sólo en la VPS, pasaban
`Bearer ${CRON_SECRET}` desde `~/.config/beyonix/cron.env` (secreto en argv) y
fallaban con 401 desde el 2026-09-27 por un `CRON_SECRET` desactualizado. Se migraron
a estos archivos (backups de las unidades previas en `/root/*.bak-*`); ya ninguna
unidad usa `cron.env`. `lib/security/systemd-cron-units.test.ts` exige el patrón en
todas las unidades del repo.

Respuesta de `/api/cron/expire-mercadopago-orders` (`curl --fail` sólo distingue 2xx de
error; el cuerpo JSON trae `status`, `stopReason`, `pendingProcessing` y las métricas
`expired`, `examined`, `protectedOrders`, `incompletePaymentSearches`, `incidentsRecorded`,
`incidentFailures`, `orderErrors`, `progressPersisted`):

| HTTP | `status` | Significado |
|---|---|---|
| 200 | `complete` | Recorrido completo, todo verificado. |
| 200 | `partial` | Todo lo examinado se verificó; se cortó por tope de pedidos/tiempo y la próxima corrida continúa desde el cursor. |
| 503 | `degraded` | Algún pedido quedó sin verificar (búsqueda de pagos incompleta o inválida) o una alerta de pago aprobado no se registró. Nada se canceló sin evidencia; esos pedidos se reintentan en la próxima vuelta. |
| 500 | `failed` | Corrida interrumpida por la base (al listar o al cancelar) o avance del cursor sin confirmar. |

`topups` informa la conciliación de cargas de saldo (`status` con los mismos valores,
`examined`, `credited`, `expired`, `reconciled`, `protectedTopups`,
`incompletePaymentSearches`, `unverifiableTopups`, `incidentsRecorded`, `errors`). Una
carga sólo se cancela con una búsqueda completa en Mercado Pago sin pagos aprobados ni en
curso; las cargas sin conciliar se reintentan con backoff y las incidencias quedan en
`customer_credit_topup_payment_incidents` (campana de Admin). El código HTTP refleja el
peor estado entre pedidos y cargas.

Un 503/500 repetido en `journalctl -u beyonix-expire-mercadopago-orders` indica una
conciliación financiera que no se está completando y requiere revisión.

Reinstalar (en la VPS, desde `~/apps/beyonix`):

```bash
for job in expire-mercadopago-orders expire-transfer-orders reconcile-mercadopago-refunds cleanup-claim-uploads; do
  sudo cp deploy/systemd/beyonix-$job.service deploy/systemd/beyonix-$job.timer /etc/systemd/system/
done
sudo systemctl daemon-reload
for job in expire-mercadopago-orders expire-transfer-orders reconcile-mercadopago-refunds cleanup-claim-uploads; do
  sudo systemctl enable --now beyonix-$job.timer
done
```

---

# Efectos pendientes de Envío BEYONIX (preparado, no instalado)

`beyonix-local-delivery-effects` (cada 15 min, `*:5/15`) llama a
`/api/cron/local-delivery-effects`: completa solo el historial, la garantía y el
email que quedaron pendientes al pasar un pedido Envío BEYONIX a En camino o
Entregado (misma lógica y mismo candado por pedido que Despachos y el cadete; un
email nunca sale dos veces). Tras 6 fallos de un mismo efecto deja de intentarlo y
queda marcado en Despachos → Entregas locales, con reintento manual.

Orden: primero la migración `20261106100000_order_audit_events_courier_actor.sql`
y el deploy del código; después instalar el timer (en la VPS, desde `~/apps/beyonix`):

```bash
sudo cp deploy/systemd/beyonix-local-delivery-effects.service deploy/systemd/beyonix-local-delivery-effects.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now beyonix-local-delivery-effects.timer
systemctl list-timers | grep beyonix-local-delivery-effects
```

---

# Facturación automática ARCA (preparada, todavía apagada)

El scheduler de ARCA en producción es `beyonix-arca-invoices.timer` (cada minuto);
su entrada se retiró de `vercel.json`. El servicio usa loopback, `flock -n`, timeout
y el archivo privado de curl `/etc/beyonix/curl-verify-transfer-orders.conf` descrito
arriba. El secreto no va en argumentos ni en estos archivos del repositorio.

**Orden de activación, después de aprobar el despliegue:**

1. Aplicar `20261003120000_arca_auto_invoicing_activation.sql` mediante el flujo de
   migraciones del proyecto. La tabla nace con `enabled=false`; no cambia pedidos
   existentes ni emite comprobantes.
2. Con `ARCA_AUTO_INVOICING_ENABLED=false`, emitir **una** Factura C real desde Admin
   → Facturación. Comprobar CAE y PDF, y verificarla en ARCA.
3. Instalar **solamente** `beyonix-arca-invoices.service` y `.timer` en
   `/etc/systemd/system/`, ejecutar `sudo systemctl daemon-reload` y
   `sudo systemctl enable --now beyonix-arca-invoices.timer`. El servicio corre
   como root para leer el archivo curl privado (600, root:root), con directorio `/`.
   El flag del servidor sigue apagado, por lo que el timer no toma pedidos.
   Ese único timer ejecuta, en este orden: el envío por correo de comprobantes ya
   autorizados (sólo con `ARCA_VOUCHER_EMAIL_ENABLED=true`), la cola de Facturas C
   y el worker de cancelaciones (NC C y reintegro). **No existe un timer de
   cancelaciones aparte** (ver más abajo).

   ```bash
   sudo test -r /etc/beyonix/curl-verify-transfer-orders.conf
   sudo cp deploy/systemd/beyonix-arca-invoices.service /etc/systemd/system/
   sudo cp deploy/systemd/beyonix-arca-invoices.timer /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now beyonix-arca-invoices.timer
   systemctl list-timers | grep beyonix-arca-invoices
   # Debe responder "not-found" o "inactive": no puede haber un segundo runner.
   systemctl is-active beyonix-automatic-cancellations.timer || true
   ```
4. Poner `ARCA_AUTO_INVOICING_ENABLED=true` en el entorno de PM2 y reiniciar la app.
   El runner todavía queda bloqueado por el control persistente apagado.
5. En Admin → Facturación, revisar la advertencia y activar. La base guarda la
   hora exacta de activación. Solo se tomarán pedidos con `invoice_queued_at`
   **posterior** a esa hora; el backlog anterior permanece manual.

Al desactivar desde Admin, las nuevas tomas se detienen. Una reactivación crea un
cutoff nuevo; no recupera automáticamente pedidos del período apagado. El control
requiere una Factura C de producción emitida manualmente antes de permitir activar.

**El worker de cancelaciones corre únicamente dentro de
`beyonix-arca-invoices.timer`** (`/api/cron/arca-invoices`, después de la cola de
facturas), desde 2026-10-15. Las unidades `beyonix-automatic-cancellations.service`
y `.timer` se retiraron del repositorio (2026-12-05): nunca se instalaron en
producción (por eso BX-1005 quedó con la NC pendiente) y tenerlas disponibles
invitaba a instalar un segundo runner del mismo worker. Si apareciera instalado en
algún servidor, deshabilitarlo — el lease + `SKIP LOCKED` evita la doble emisión,
pero dos runners duplican consultas a ARCA y ruido operativo:

```bash
sudo systemctl disable --now beyonix-automatic-cancellations.timer
sudo rm -f /etc/systemd/system/beyonix-automatic-cancellations.{service,timer}
sudo systemctl daemon-reload
```

La ruta `/api/cron/automatic-cancellations` se conserva sólo para diagnóstico manual
(mismo secreto y mismos controles). El worker requiere aplicar antes
`20261015190000_automatic_cancellation_recovery.sql` (sin ella, la reserva de la NC del
worker falla con `CREDIT_NOTE_ACTOR_FORBIDDEN` y el pedido queda en "Requiere acción").

El worker de cancelaciones requiere también la migración
`20261014140000_automatic_cancellation_fiscal_refund.sql`. Toma sólo pedidos
cancelados, facturados y posteriores al mismo corte, emite la NC y recién
después ejecuta el reintegro MP o cierra la restauración del saldo. Una
transferencia bancaria externa exige confirmar el pago saliente por el flujo
de comprobantes; no se marca como reintegrada sin esa prueba.

Para comprobar el timer sin emitir: primero verificar que el control Admin y el
flag de PM2 siguen apagados; luego consultar `systemctl list-timers | grep
beyonix-arca-invoices` y `journalctl -u beyonix-arca-invoices.service`.
