# ARCA — procedimiento de activación productiva

Este procedimiento NO declara a ARCA apto para producción: cada paso marcado
**[externo]** requiere una verificación en ARCA o con el contador que el código
no puede hacer por sí solo. La **facturación automática permanece apagada**
durante todo el procedimiento; activarla es una decisión posterior y separada.

El detalle del guard de configuración y el tratamiento de los comprobantes de
homologación existentes están en [`produccion.md`](./produccion.md).

## 0. Requisitos previos [externo]

1. **Condición fiscal del emisor: monotributista.** BEYONIX emite
   exclusivamente Factura C (11) y Nota de Crédito C (13) asociada a una
   Factura C, sin IVA discriminado. No hay Factura A ni B: `wsfe.ts` rechaza
   cualquier otro tipo antes de contactar a ARCA. El CUIT y la condición frente
   al IVA del receptor sólo lo identifican; nunca cambian el tipo de
   comprobante (un Responsable Inscripto también recibe Factura C).
2. **CUIT emisor** = el del certificado = `ARCA_CUIT`.
3. **Catálogo de condición frente al IVA del receptor.** Confirmar con
   `FEParamGetCondicionIvaReceptor` (producción) que los códigos admitidos para
   clase C incluyen los de `CLASS_C_RECEIVER_VAT_CONDITIONS`
   (`lib/arca/fiscal-receiver.ts`) y `arca_fiscal_receiver_error`
   (migración `20261205120000`): 1, 4, 5, 6, 7, 10, 13, 15 y 16. Se excluyen
   8 y 9 (exterior): la tienda sólo factura operaciones nacionales. Si ARCA
   informa otro catálogo, corregir ambos lados antes de emitir.
4. **Identificación del consumidor final (RG 5866/2026, vigente desde
   01/07/2026; deroga la RG 5824).** Desde $10.000.000 el consumidor final se
   identifica con DNI, CUIL o CDI (CUIT también es válido); por debajo puede
   quedar sin identificar (99/0). El CUIT se pide además, sin importar el
   monto, cuando el comprador lo requiere (p. ej. deducción en Ganancias). El
   checkout ya captura DNI (consumidor final) o CUIT, así que una venta del
   checkout no se bloquea por el tope; sólo las ventas sin captura (anteriores
   o de Admin) quedan en "Faltan datos fiscales". Confirmar el valor vigente con
   el contador; si cambia, actualizar `CONSUMER_FINAL_IDENTIFICATION_THRESHOLD`
   y `arca_consumer_final_identification_threshold()` con una migración nueva.
5. **Datos de facturación en el checkout.** "Consumidor final" (por defecto: el
   nombre y DNI del comprador) o "Factura con CUIT" (CUIT, nombre o razón social
   y condición frente al IVA). Se validan en el servidor al crear el pedido, antes
   de cualquier pago, y quedan inmutables (`ORDER_BILLING_IMMUTABLE`). El
   worker emite con esos datos y nunca los reemplaza; sólo una corrección
   explícita de Admin ("Datos fiscales", con motivo) tiene prioridad. Ninguna
   opción cambia el total ni el tipo de comprobante (siempre Factura C).

## 1. Certificado de producción y relación WSAA ↔ WSFE [externo]

1. Generar clave privada y CSR **nuevos** (nunca reutilizar los de
   homologación): `CN=BEYONIX`, `serialNumber=CUIT <CUIT emisor>`.
2. "Administración de Certificados Digitales" (producción): alta del computador
   fiscal y descarga del certificado. El emisor debe ser `Computadores` (no
   `Computadores Test`).
3. "Administrador de Relaciones de Clave Fiscal": asociar ese computador al
   servicio **Facturación Electrónica (wsfe)**. Sin esta relación WSAA no
   autoriza al computador para el servicio `wsfe` y el diagnóstico falla en el
   paso WSAA.
4. Registrar la fecha de vencimiento: Admin → Facturación avisa a 30, 15 y 7
   días (y "Vencido" / "Error de configuración"). La renovación es manual:
   repetir los pasos 1 a 3 y reemplazar `ARCA_CERT`/`ARCA_PRIVATE_KEY`.

## 2. Punto de venta exclusivo de BEYONIX [externo]

Crear en "Administración de puntos de venta y domicilios" un punto de venta
**Web Services** (Factura Electrónica – Monotributo – Web Services) **usado
únicamente por BEYONIX**. No compartirlo con "Comprobantes en línea", otro
software de facturación ni facturadores de marketplaces.

Por qué es obligatorio: ARCA numera de forma correlativa por punto de venta y
tipo. BEYONIX reserva el número siguiente en la base **antes** de pedir el
CAE y, ante un corte, concilia consultando ese número en ARCA. Si otro sistema
emite en el mismo punto, puede ocupar el número reservado: BEYONIX no lo
adopta (los datos no coinciden), bloquea la obligación como "Revisión de
conciliación" y requiere intervención manual. Con un punto exclusivo esa
situación no ocurre.

Si aun así ocurre, Admin → Facturación → "Resolver conflicto" consulta ARCA en
ese momento (sólo lectura) y habilita únicamente lo que la evidencia permite:
**adoptar** el CAE si ARCA autorizó ese número con los mismos datos de la venta,
o **liberar** el número si ARCA confirma que no se autorizó o que es de otro
comprobante. Exige motivo, queda auditado (`order_audit_events`) y la base
vuelve a validar la evidencia. Ante cualquier duda (otro ambiente, ARCA sin
datos, respuesta contradictoria) el bloqueo se conserva. No editar la base a
mano.

## 3. Variables de entorno (VPS, `.env.local`, permisos 600)

| Variable | Valor |
|---|---|
| `ARCA_ENV` | `production` |
| `ARCA_CERT` / `ARCA_PRIVATE_KEY` | certificado y clave de producción (paso 1) |
| `ARCA_PRIVATE_KEY_PASSPHRASE` | sólo si la clave está cifrada |
| `ARCA_CUIT` | CUIT del certificado (11 dígitos) |
| `ARCA_PTO_VTA` | punto de venta exclusivo (paso 2) |
| `ARCA_AUTO_INVOICING_ENABLED` | **`false`** (o sin definir) |
| `ARCA_VOUCHER_EMAIL_ENABLED` | **`false`** hasta el paso 7 |
| `RESEND_API_KEY`, `STORE_EMAIL_FROM` | ya usados por los correos de pedidos |
| `NEXT_PUBLIC_SITE_URL` | URL pública (botón "Ver mi pedido" del correo) |
| `CRON_SECRET` | ya configurado (archivo curl privado de los timers) |

Nunca mezclar certificado/CUIT/punto de venta de homologación con producción.

## 4. Migraciones y despliegue (en la misma ventana)

### 4.0 Antes de migrar: apagar la facturación automática persistente

En producción el control persistente está **activo**
(`arca_auto_invoicing_control.enabled = true`, preflight del 2026-12-05). Con
el control activo, entre la migración y el deploy el cron anterior seguiría
reclamando Facturas C y fallaría al registrar el número (firma de 7 parámetros
inexistente): sin CAE ni riesgo fiscal, pero con intentos fallidos. Se apaga
**antes** de migrar y se vuelve a encender recién en el §9, después de la
primera emisión manual verificada del §6.

1. Lectura previa (sólo lectura). Anotar `cutoff_at`:

   ```sql
   begin read only;
   select enabled, cutoff_at, updated_at, updated_by from public.arca_auto_invoicing_control;
   select count(*) filter (where invoice_status = 'processing') as processing,
          count(*) filter (where invoice_requested_number is not null and invoice_cae is null) as requested_without_cae
   from public.ordenes;
   rollback;
   ```

   Si `processing > 0`, esperar a que termine la corrida del timer (lease de 10
   minutos) y repetir la lectura.
2. Admin → Facturación → **Desactivar automático**
   (`POST /api/admin/arca/auto-invoicing` con `enabled: false`). Queda auditado
   con el administrador en `arca_auto_invoicing_events` y no exige
   configuración ARCA válida. Repetirlo es idempotente.

   Sólo si Admin no está disponible, el mismo cambio por SQL (como `postgres`
   la función exige los claims de `service_role`; sin ellos responde
   `FORBIDDEN`):

   ```sql
   begin;
   set local request.jwt.claims = '{"role":"service_role"}';
   select enabled, cutoff_at
   from public.set_arca_auto_invoicing(false, '<uuid del administrador>');
   commit;
   ```

3. Verificar: `enabled = false`, `cutoff_at` **sin cambios** y un evento nuevo
   en `arca_auto_invoicing_events`. Recién entonces aplicar las migraciones.

Con el control apagado no se reclaman Facturas C automáticas (código anterior
o nuevo) ni cancelaciones que necesitan emitir NC C; las que ya tienen la NC C
automática autorizada siguen avanzando.

**Reactivación (§9):** `set_arca_auto_invoicing(true)` mueve `cutoff_at` al
momento de reactivar. Las ventas encoladas mientras estuvo apagado **no** se
facturan automáticamente: quedan en "Obligaciones fiscales pendientes" y se
emiten de forma manual. Mantener la ventana lo más corta posible y revisarlas
antes de reactivar:

```sql
begin read only;
select id, invoice_status, invoice_queued_at, invoice_block_reason
from public.ordenes
where invoice_status in ('pending', 'error') and invoice_cae is null
  and invoice_queued_at > '<cutoff_at anotado en el paso 1>'
order by invoice_queued_at;
rollback;
```

### 4.1 Migraciones

`20261205120000` y `20261205125000` usan `lock_timeout = '5s'`: si esperan más
de 5 s un lock (transacción larga sobre `ordenes` o sobre
`claim_auto_cancellation`), fallan enteras, sin cambios ni versión
registrada. Reintentar el mismo `db push`: aplica sólo las pendientes.

Aplicar, en orden y con el flujo habitual (`supabase db push` desde un
directorio aislado):

1. `20261205120000_arca_invoice_fiscal_receiver.sql` — receptor fiscal, captura
   inmutable, bloqueo recuperable. **Cambia la firma de
   `record_arca_invoice_request` (7 → 12 parámetros).**
2. `20261205121000_arca_credit_note_fiscal_receiver.sql` — la NC copia el
   receptor de su factura.
3. `20261205122000_arca_pending_fiscal_obligations.sql` — panel de obligaciones
   (incluye ventas canceladas o en reintegro).
4. `20261205123000_arca_voucher_email_deliveries.sql` — cola de correos con
   idempotencia por generación, revisión manual de envíos inciertos y
   reconciliación de comprobantes sin fila (7 días, sin reenvíos históricos).
5. `20261205124000_arca_invoice_conflict_resolution.sql` — resolución
   auditada de "Revisión de conciliación".
6. `20261205125000_auto_cancellation_without_arca.sql` — **cambia la firma de
   `claim_auto_cancellation` (agrega `p_arca_available`)**. Las
   cancelaciones con NC C ya autorizada avanzan aunque ARCA o el control estén
   apagados; las que necesitan emitir la NC siguen esperando ARCA.

Desplegar el código **inmediatamente después**. Entre la migración y el deploy
la versión anterior no puede emitir Facturas C: su llamada de 7 parámetros
falla **antes** de pedir el CAE (no hay riesgo fiscal, sólo un reintento). No
emitir comprobantes manuales en esa ventana. El checkout nuevo envía los datos
de facturación; el anterior no, y sus pedidos quedan sin captura (99/0 o DNI
del perfil, como antes). Aplicar las migraciones **antes** del código: el
worker nuevo llama `claim_auto_cancellation` con `p_arca_available`.

Ninguna migración hace backfill: las facturas anteriores quedan sin captura y
se tratan como 99/0/Consumidor Final, que es lo que efectivamente se envió.

## 5. Servicios

Sólo `beyonix-arca-invoices.timer` (ver `deploy/systemd/README.md`). Ejecuta
correos de comprobantes → cola de facturas → worker de cancelaciones. No existe
un timer de cancelaciones separado; si estuviera instalado, deshabilitarlo.

Cancelaciones con ARCA apagado, mal configurado o el control inactivo:

- sin comprobante fiscal (canceladas antes de encolar la Factura C): las
  resuelve Admin, como siempre; no dependen de ARCA;
- con NC C automática ya autorizada: el worker la finaliza y reintegra (Mercado
  Pago con sus protecciones; transferencia queda para comprobante manual);
- que necesitan emitir la NC C (o falta la Factura C): no se tocan; quedan
  visibles en Admin hasta que ARCA y el control estén activos.

## 6. Verificación sin emitir y primera emisión controlada

1. `pm2 restart beyonix`. Admin → Facturación: Ambiente **Producción**, punto
   de venta, Certificado **Producción · Vigente**, Facturación automática
   **Inactiva**.
2. "Verificar conexión con ARCA (sin emitir)": debe terminar en "Listo para
   emitir la primera Factura C fiscal (manual)".
3. Elegir **una** venta real de bajo importe ya cobrada. Antes de emitir,
   revisar en el panel su receptor: si corresponde facturar a un CUIT,
   "Datos fiscales" → informar CUIT, razón social y condición frente al IVA.
4. Emitir manualmente. Verificar:
   - CAE y vencimiento en Admin;
   - PDF: "DATOS DEL RECEPTOR" con el mismo documento y condición enviados;
   - QR: abre la constatación de ARCA con el mismo tipo/número de documento;
   - **[externo]** "Mis Comprobantes" en ARCA: punto de venta, número, importe,
     DocTipo/DocNro y condición frente al IVA idénticos.
5. Si algo no coincide, detenerse: no emitir más hasta entender la diferencia.

## 7. Correo automático de comprobantes

Con la primera emisión verificada, configurar `ARCA_VOUCHER_EMAIL_ENABLED=true`
y reiniciar PM2. Sólo se encolan comprobantes de **producción** autorizados
después de la migración `20261205123000` (los anteriores no se reenvían). Un
correo fallido nunca dispara otra emisión; queda en Admin → Facturación →
"Envío de comprobantes por correo" para reintentar (con otro email si hace
falta). El comprobante sigue descargable desde la cuenta del cliente.

- El PDF es determinista (mismos bytes en cada reintento) y cada envío usa una
  clave de idempotencia de Resend persistida en la base.
- Respuesta ambigua (timeout, 5xx, 409 concurrente): se reintenta con la misma
  clave dentro de las 23 h; pasado ese plazo **no** se reenvía solo: queda en
  "Revisar envío". Un 409 por contenido distinto también va a revisión.
- "Revisar envío": verificar en Resend si salió. "Marcar como enviado" o
  "Reenviar" (nueva generación de clave), ambos con motivo y auditados.
- Un comprobante autorizado sin fila de correo se vuelve a encolar solo
  (ventana de 7 días desde la activación); nunca hay reenvío masivo.

## 8. Obligaciones históricas sin duplicados

1. Admin → Facturación → Pendientes lista **todas** las obligaciones sin CAE,
   incluidas ventas canceladas o en reintegro, con su estado comercial y el
   motivo de bloqueo. El contador del menú y la campana usan la misma fuente.
2. Emitirlas manualmente, una por vez. El servicio es idempotente: reserva el
   número antes del CAE y, si una respuesta se pierde, concilia en lugar de
   pedir otro.
3. "Revisión de conciliación": ARCA tiene autorizado el número reservado con
   otros datos o no informa lo suficiente. No se adopta ni se pide otro CAE
   automáticamente. Usar "Resolver conflicto" (paso 2) después de revisar el
   comprobante en "Mis Comprobantes".
4. "Faltan datos fiscales": completar DNI/CUIL/CDI/CUIT desde "Completar datos
   fiscales"; la obligación vuelve sola a la cola.
5. Comprobantes de homologación de ventas reales: no se refacturan
   automáticamente (ver `produccion.md`).

Consulta de control (sólo lectura):

```sql
select id, estado, financial_status, invoice_status, invoice_block_reason,
       invoice_requested_number, invoice_queued_at
from public.ordenes
where invoice_cae is null
  and (invoice_status in ('pending', 'processing', 'error') or invoice_requested_number is not null)
order by id;
```

## 9. Facturación automática (decisión posterior)

Sigue el orden de `deploy/systemd/README.md` ("Facturación automática ARCA"):
flag del servidor y luego activación en Admin, que registra el corte. Con el
receptor fiscal resuelto en el servidor, el automático bloquea (en lugar de
emitir) toda venta desde el tope sin DNI/CUIL/CDI/CUIT.

La campana de Admin avisa "Configuración ARCA con errores" sólo cuando ARCA se
espera operativo (variables cargadas, kill switch o control activo), y suma las
obligaciones fiscales que quedan fuera de los pedidos recientes (misma fuente
que el listado y el contador, sin tope de 500).
