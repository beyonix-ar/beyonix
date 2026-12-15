import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import test from "node:test"
import { PGlite } from "@electric-sql/pglite"

// Migración 20261214130000 sobre una base aislada (PGlite): servicio y
// sucursal por pedido, y la importación MiCorreo idempotente. Una respuesta
// "ya fue importada" nunca se toma como éxito sin verificación.

const MIGRATION = readFileSync(
  new URL("../../supabase/migrations/20261214130000_correo_argentino_order_service_and_imports.sql", import.meta.url),
  "utf8",
)
const HASH_A = "a".repeat(64)
const HASH_B = "b".repeat(64)
const ADMIN = "30000000-0000-4000-8000-000000000001"

async function setup({ enabled = true } = {}) {
  const db = new PGlite()
  await db.exec(`
    create role anon; create role authenticated; create role service_role;
    create table public.site_settings (key text primary key, value jsonb not null, description text);
    create table public.ordenes (
      id bigint primary key,
      estado text, financial_status text, payment_status text, paid_at timestamptz,
      payment_confirmed_amount numeric, invoice_status text, invoice_cae text,
      invoice_number bigint, invoice_point integer,
      shipping_provider text, envio_proveedor text, shipping_type text, tracking_number text,
      created_at timestamptz not null default now(), test_order_at timestamptz
    );
    create table public.dispatch_blocks (id serial primary key, order_id bigint not null, reason text, resolved_at timestamptz);
    create table public.order_audit_events (
      id serial primary key, order_id bigint not null, actor_type text not null, actor_id uuid,
      action text not null, previous_status text, new_status text, metadata jsonb, created_at timestamptz default now()
    );
    grant all on public.ordenes to anon, authenticated;
    alter default privileges in schema public grant execute on functions to anon, authenticated;
  `)
  // Pedidos históricos (Andreani, BEYONIX, legacy sin proveedor) antes de la migración.
  await db.exec(`
    insert into public.ordenes (id, estado, shipping_provider, envio_proveedor, shipping_type) values
      (1, 'entregado', 'andreani', 'andreani', 'sucursal'),
      (2, 'entregado', 'beyonix', 'beyonix', 'domicilio'),
      (3, 'entregado', null, 'andreani', 'domicilio');
  `)
  await db.exec(MIGRATION)
  await db.query(
    "insert into public.site_settings(key, value) values ('shipping_carriers', $1::jsonb)",
    [JSON.stringify({ primaryCarrier: "andreani", correoArgentino: { enabled } })],
  )
  return db
}

const paidCorreoOrder = (id: number, extra: Record<string, unknown> = {}) => ({
  id, estado: "pagado", financial_status: "payment_confirmed", payment_status: "approved",
  paid_at: new Date().toISOString(), invoice_status: "authorized", invoice_cae: "71234567890123",
  invoice_number: 10, invoice_point: 3, shipping_provider: "correo_argentino", envio_proveedor: "correo_argentino",
  shipping_type: "domicilio", shipping_service: "clasico", shipping_branch: null, ...extra,
})

async function insertOrder(db: PGlite, row: Record<string, unknown>) {
  const columns = Object.keys(row)
  await db.query(
    `insert into public.ordenes (${columns.join(",")}) values (${columns.map((_, index) => `$${index + 1}`).join(",")})`,
    columns.map((column) => {
      const value = row[column]
      return value !== null && typeof value === "object" ? JSON.stringify(value) : value
    }),
  )
}

const claim = async (db: PGlite, orderId: number, token: string, hash = HASH_A, env = "TEST", ext = `BX-${orderId}`) =>
  (await db.query<{ outcome: string; shipment_status: string | null; shipment_attempts: number }>(
    "select * from public.claim_correo_argentino_import($1, $2, $3, $4, $5)",
    [orderId, token, env, ext, hash],
  )).rows[0]

const record = async (db: PGlite, orderId: number, token: string, result: string, importedAt: string | null = null) =>
  (await db.query<{ status: string }>(
    "select public.record_correo_argentino_import_result($1, $2, $3, $4, $5, $6) as status",
    [orderId, token, result, importedAt, result === "imported" ? null : "detalle", ADMIN],
  )).rows[0].status

const shipment = async (db: PGlite, orderId: number) =>
  (await db.query<{ status: string; ext_order_id: string; payload_hash: string; attempts: number; tracking_number: string | null }>(
    "select status, ext_order_id, payload_hash, attempts, tracking_number from public.correo_argentino_shipments where order_id = $1",
    [orderId],
  )).rows[0]

const auditActions = async (db: PGlite, orderId: number) =>
  (await db.query<{ action: string; new_status: string | null }>(
    "select action, new_status from public.order_audit_events where order_id = $1 order by id",
    [orderId],
  )).rows.map((row) => `${row.action}:${row.new_status ?? "-"}`)

test("pedidos históricos intactos; Correo exige servicio y sucursal coherentes; otros transportistas sin servicio", async () => {
  const db = await setup()
  const history = (await db.query("select id, shipping_service, shipping_branch from public.ordenes order by id")).rows
  assert.deepEqual(history, [
    { id: 1, shipping_service: null, shipping_branch: null },
    { id: 2, shipping_service: null, shipping_branch: null },
    { id: 3, shipping_service: null, shipping_branch: null },
  ])
  await insertOrder(db, paidCorreoOrder(10))
  await insertOrder(db, paidCorreoOrder(11, { shipping_type: "sucursal", shipping_service: "expreso", shipping_branch: { code: "B0107", name: "Monte Grande" } }))
  await assert.rejects(insertOrder(db, paidCorreoOrder(12, { shipping_service: null })), /ordenes_shipping_carrier_service_check/)
  await assert.rejects(insertOrder(db, paidCorreoOrder(13, { shipping_service: "urgente" })), /ordenes_shipping_service_check/)
  await assert.rejects(insertOrder(db, paidCorreoOrder(14, { shipping_type: "sucursal" })), /carrier_service_check/, "sucursal sin snapshot")
  await assert.rejects(insertOrder(db, paidCorreoOrder(15, { shipping_branch: { code: "B0107" } })), /carrier_service_check/, "domicilio con sucursal")
  await assert.rejects(insertOrder(db, paidCorreoOrder(16, { shipping_type: "sucursal", shipping_branch: { code: "<script>" } })), /carrier_service_check/)
  await assert.rejects(insertOrder(db, { id: 17, shipping_provider: "andreani", shipping_type: "domicilio", shipping_service: "clasico" }), /carrier_service_check/)
})

test("importación: reclamo único, éxito confirmado y sin reenvío posterior", async () => {
  const db = await setup()
  await insertOrder(db, paidCorreoOrder(20))
  const token = randomUUID()
  assert.deepEqual(await claim(db, 20, token), { outcome: "claimed", shipment_status: "claimed", shipment_attempts: 1 })
  assert.equal((await claim(db, 20, randomUUID())).outcome, "in_progress", "un segundo reclamo concurrente no envía")
  await assert.rejects(record(db, 20, randomUUID(), "imported", "2026-12-14T10:00:00-03:00"), /CLAIM_LOST/)
  assert.equal(await record(db, 20, token, "imported", "2026-12-14T10:00:00-03:00"), "imported")
  assert.equal((await claim(db, 20, randomUUID())).outcome, "already_imported")
})

test("'ya fue importada' sin intento propio previo = conflicto; tras un intento incierto = verificación; ninguno se reenvía", async () => {
  const db = await setup()
  await insertOrder(db, paidCorreoOrder(30))
  await insertOrder(db, paidCorreoOrder(31))

  const first = randomUUID()
  await claim(db, 30, first)
  assert.equal(await record(db, 30, first, "already_imported"), "conflict")
  assert.equal((await claim(db, 30, randomUUID())).outcome, "blocked")

  const uncertain = randomUUID()
  await claim(db, 31, uncertain)
  assert.equal(await record(db, 31, uncertain, "uncertain"), "uncertain")
  // Sin reconciliación no hay reenvío, ni siquiera idéntico.
  assert.deepEqual(await claim(db, 31, randomUUID()), { outcome: "blocked", shipment_status: "verification_required", shipment_attempts: 1 })
  assert.equal((await claim(db, 31, randomUUID())).outcome, "blocked")

  await assert.rejects(db.query("select public.confirm_correo_argentino_import(31, $1, 'corto')", [ADMIN]), /INVALID/)
  assert.equal(
    (await db.query<{ status: string }>(
      "select public.confirm_correo_argentino_import(31, $1, 'Verificado en MiCorreo: mismos datos.', '000500076393019A3G0C701') as status",
      [ADMIN],
    )).rows[0].status,
    "imported",
  )
  const row = (await db.query("select status, tracking_number, verified_by from public.correo_argentino_shipments where order_id = 31")).rows[0]
  assert.deepEqual(row, { status: "imported", tracking_number: "000500076393019A3G0C701", verified_by: ADMIN })
  assert.equal((await db.query<{ tracking_number: string }>("select tracking_number from public.ordenes where id = 31")).rows[0].tracking_number, "000500076393019A3G0C701")
  assert.deepEqual(await auditActions(db, 31), [
    "correo_argentino_import_attempt:uncertain",
    // Un solo evento: el segundo intento ya encuentra la verificación pendiente (sin cambio de estado).
    "correo_argentino_import_blocked:verification_required",
    "correo_argentino_import_confirmed:imported",
  ])
  // Un conflicto no se libera: la orden ya existe en MiCorreo sin intento propio.
  await assert.rejects(db.query("select public.release_correo_argentino_import(30, $1, 'No figura en MiCorreo.')", [ADMIN]), /NOT_PENDING_VERIFICATION/)
})

test("reconciliación: incierto → verificación → liberado por Admin → nuevo intento con el mismo identificador", async () => {
  const db = await setup()
  await insertOrder(db, paidCorreoOrder(32))
  const first = randomUUID()
  await claim(db, 32, first)
  await record(db, 32, first, "uncertain")
  assert.equal((await claim(db, 32, randomUUID())).outcome, "blocked")
  assert.equal((await shipment(db, 32)).status, "verification_required")
  await assert.rejects(db.query("select public.release_correo_argentino_import(32, $1, 'corto')", [ADMIN]), /INVALID/)
  await assert.rejects(db.query("select public.release_correo_argentino_import(32, null, 'No figura en MiCorreo.')"), /INVALID/)
  assert.equal((await db.query<{ s: string }>("select public.release_correo_argentino_import(32, $1, 'No figura en MiCorreo.') as s", [ADMIN])).rows[0].s, "rejected")
  // Otro identificador o ambiente siguen bloqueados; el original se puede volver a importar.
  assert.equal((await claim(db, 32, randomUUID(), HASH_A, "TEST", "BX-32-B")).outcome, "blocked")
  assert.equal((await claim(db, 32, randomUUID(), HASH_A, "PROD")).outcome, "blocked")
  const again = randomUUID()
  assert.deepEqual(await claim(db, 32, again), { outcome: "claimed", shipment_status: "claimed", shipment_attempts: 2 })
  // Si MiCorreo igual dice "ya importada", no es éxito: vuelve a verificación.
  assert.equal(await record(db, 32, again, "already_imported"), "verification_required")
  assert.deepEqual(await auditActions(db, 32), [
    "correo_argentino_import_attempt:uncertain",
    "correo_argentino_import_blocked:verification_required",
    "correo_argentino_import_released:rejected",
    "correo_argentino_import_attempt:verification_required",
  ])

  // También se reconcilia directamente un incierto (sin pasar por otro intento).
  await insertOrder(db, paidCorreoOrder(35))
  const lost = randomUUID()
  await claim(db, 35, lost)
  await record(db, 35, lost, "uncertain")
  assert.equal((await db.query<{ s: string }>("select public.release_correo_argentino_import(35, $1, 'No figura en MiCorreo.') as s", [ADMIN])).rows[0].s, "rejected")
  await assert.rejects(db.query("select public.confirm_correo_argentino_import(35, $1, 'Nota suficientemente larga.')", [ADMIN]), /NOT_PENDING_VERIFICATION/, "liberado ya no se confirma")
})

test("seguimiento: sólo sobre importación confirmada, una vez, y llega al pedido", async () => {
  const db = await setup()
  await insertOrder(db, paidCorreoOrder(33))
  const register = (orderId: number, tracking: string) =>
    db.query<{ t: string }>("select public.register_correo_argentino_tracking($1, $2, $3) as t", [orderId, ADMIN, tracking])
  await assert.rejects(register(33, "AB123"), /NOT_CONFIRMED/, "sin importación")
  const token = randomUUID()
  await claim(db, 33, token)
  await record(db, 33, token, "imported", "2026-12-14T10:00:00-03:00")
  await assert.rejects(register(33, "no válido!"), /INVALID/)
  assert.equal((await register(33, " ab123 ")).rows[0].t, "AB123")
  assert.equal((await register(33, "AB123")).rows[0].t, "AB123", "idempotente")
  await assert.rejects(register(33, "ZZ999"), /ALREADY_SET/, "no se pisa un número distinto")
  assert.equal((await shipment(db, 33)).tracking_number, "AB123")
  assert.equal((await db.query<{ tracking_number: string }>("select tracking_number from public.ordenes where id = 33")).rows[0].tracking_number, "AB123")
  assert.deepEqual(await auditActions(db, 33), ["correo_argentino_import_attempt:imported", "correo_argentino_tracking_registered:-"])
})

test("resultado incierto (timeout/429): contenido, identificador o ambiente distintos nunca eluden el bloqueo", async () => {
  const db = await setup()
  await insertOrder(db, paidCorreoOrder(40))
  const token = randomUUID()
  await claim(db, 40, token)
  await record(db, 40, token, "uncertain")
  assert.deepEqual(await claim(db, 40, randomUUID(), HASH_B), { outcome: "blocked", shipment_status: "verification_required", shipment_attempts: 1 })
  assert.equal((await claim(db, 40, randomUUID(), HASH_A, "PROD")).outcome, "blocked")
  assert.equal((await claim(db, 40, randomUUID(), HASH_A, "TEST", "BX-40-NUEVO")).outcome, "blocked")
  // Se conservan el identificador y el hash originales; no hubo otra fila ni otro intento.
  assert.deepEqual(await shipment(db, 40), { status: "verification_required", ext_order_id: "BX-40", payload_hash: HASH_A, attempts: 1, tracking_number: null })
  assert.equal((await db.query<{ n: number }>("select count(*)::int as n from public.correo_argentino_shipments")).rows[0].n, 1)
})

test("rechazo determinístico: se puede corregir y reenviar; un reclamo vencido queda en verificación", async () => {
  const db = await setup()
  await insertOrder(db, paidCorreoOrder(50))
  const token = randomUUID()
  await claim(db, 50, token)
  assert.equal(await record(db, 50, token, "rejected"), "rejected")
  assert.equal((await claim(db, 50, randomUUID(), HASH_B)).outcome, "claimed", "datos corregidos")

  // Reclamo vencido (el proceso murió durante la llamada): pudo haberse importado → verificación.
  await insertOrder(db, paidCorreoOrder(51))
  await claim(db, 51, randomUUID())
  await db.query("update public.correo_argentino_shipments set claimed_at = now() - interval '10 minutes' where order_id = 51")
  assert.deepEqual(await claim(db, 51, randomUUID()), { outcome: "blocked", shipment_status: "verification_required", shipment_attempts: 1 })
})

test("elegibilidad: Correo desactivado, pedido Andreani, sin pago o sin factura → no se reclama", async () => {
  const disabled = await setup({ enabled: false })
  await insertOrder(disabled, paidCorreoOrder(60))
  assert.equal((await claim(disabled, 60, randomUUID())).outcome, "not_eligible")

  const db = await setup()
  await insertOrder(db, paidCorreoOrder(61, { paid_at: null, payment_status: "pending", financial_status: "pending" }))
  await insertOrder(db, paidCorreoOrder(62, { invoice_status: "pending", invoice_cae: null }))
  await insertOrder(db, paidCorreoOrder(63, { financial_status: "refunded" }))
  await insertOrder(db, paidCorreoOrder(64))
  await db.query("insert into public.dispatch_blocks (order_id, reason) values (64, 'cancellation_requested')")
  for (const id of [1, 61, 62, 63, 64]) assert.equal((await claim(db, id, randomUUID())).outcome, "not_eligible", String(id))
  assert.equal((await db.query<{ n: number }>("select count(*)::int as n from public.correo_argentino_shipments")).rows[0].n, 0)
})

test("permisos: anon y authenticated no leen la tabla ni ejecutan las funciones", async () => {
  const db = await setup()
  for (const role of ["anon", "authenticated"]) {
    await db.exec(`set role ${role}`)
    await assert.rejects(db.query("select * from public.correo_argentino_shipments"), /permission denied/)
    await assert.rejects(db.query(`select * from public.claim_correo_argentino_import(1, '${randomUUID()}', 'TEST', 'BX-1', '${HASH_A}')`), /permission denied/)
    await assert.rejects(db.query(`select public.confirm_correo_argentino_import(1, '${ADMIN}', 'nota suficientemente larga')`), /permission denied/)
    await assert.rejects(db.query(`select public.release_correo_argentino_import(1, '${ADMIN}', 'nota suficientemente larga')`), /permission denied/)
    await assert.rejects(db.query(`select public.register_correo_argentino_tracking(1, '${ADMIN}', 'AB123')`), /permission denied/)
    await db.exec("reset role")
  }
})

const importOrder = async (db: PGlite, orderId: number) => {
  const token = randomUUID()
  await claim(db, orderId, token)
  await record(db, orderId, token, "imported", "2026-12-14T10:00:00-03:00")
}
const orderState = async (db: PGlite, orderId: number) =>
  (await db.query<{ estado: string; tracking_number: string | null }>("select estado, tracking_number from public.ordenes where id = $1", [orderId])).rows[0]

test("guarda de despacho: ningún UPDATE directo despacha Correo sin importación confirmada y seguimiento coherente", async () => {
  const db = await setup()
  await insertOrder(db, paidCorreoOrder(70))
  // Sin importación: ni estado de despacho ni seguimiento manual.
  await assert.rejects(db.query("update public.ordenes set estado = 'enviado' where id = 70"), /CORREO_ARGENTINO_DISPATCH_NOT_READY/)
  await assert.rejects(db.query("update public.ordenes set estado = 'entregado' where id = 70"), /DISPATCH_NOT_READY/)
  await assert.rejects(db.query("update public.ordenes set tracking_number = 'AB1' where id = 70"), /TRACKING_NOT_REGISTERED/)
  await assert.rejects(insertOrder(db, paidCorreoOrder(71, { estado: "enviado" })), /DISPATCH_NOT_READY/)
  // Importada sin seguimiento: todavía no.
  await importOrder(db, 70)
  await assert.rejects(db.query("update public.ordenes set estado = 'enviado' where id = 70"), /DISPATCH_NOT_READY/)
  // Con seguimiento registrado: despacha; el número no se cambia ni se borra a mano.
  await db.query("select public.register_correo_argentino_tracking(70, $1, 'ab70')", [ADMIN])
  await db.query("update public.ordenes set estado = 'enviado' where id = 70")
  assert.deepEqual(await orderState(db, 70), { estado: "enviado", tracking_number: "AB70" })
  await assert.rejects(db.query("update public.ordenes set tracking_number = 'ZZ9' where id = 70"), /TRACKING_NOT_REGISTERED/)
  await assert.rejects(db.query("update public.ordenes set tracking_number = 'ab70' where id = 70"), /TRACKING_NOT_REGISTERED/, "sólo el valor normalizado")
  await assert.rejects(db.query("update public.ordenes set tracking_number = null where id = 70"), /TRACKING_NOT_REGISTERED/)
  await assert.rejects(db.query("update public.ordenes set shipping_provider = 'andreani', envio_proveedor = 'andreani', shipping_service = null where id = 70"), /PROVIDER_LOCKED/)
  // Otros cambios del pedido despachado siguen permitidos.
  await db.query("update public.ordenes set estado = 'entregado' where id = 70")
  assert.equal((await orderState(db, 70)).estado, "entregado")
})

test("guarda de despacho: Andreani, Envío BEYONIX y transportista manual no se ven afectados", async () => {
  const db = await setup()
  await db.query("update public.ordenes set estado = 'enviado', tracking_number = 'LIBRE1' where id in (1, 2, 3)")
  await insertOrder(db, { id: 72, estado: "pagado", shipping_provider: null, envio_proveedor: "Otro", shipping_type: "domicilio" })
  await db.query("update public.ordenes set estado = 'enviado', tracking_number = 'x-1' where id = 72")
  assert.deepEqual(await orderState(db, 72), { estado: "enviado", tracking_number: "x-1" })
})

test("reconciliación: confirmar normaliza el seguimiento y rechaza, sin cambios parciales, uno distinto ya registrado", async () => {
  const db = await setup()
  const confirm = (orderId: number, tracking: string | null) =>
    db.query<{ s: string }>("select public.confirm_correo_argentino_import($1, $2, 'Verificado en MiCorreo: mismos datos.', $3) as s", [orderId, ADMIN, tracking])
  const pendingVerification = async (orderId: number) => {
    await insertOrder(db, paidCorreoOrder(orderId))
    const token = randomUUID()
    await claim(db, orderId, token)
    await record(db, orderId, token, "uncertain")
  }

  // Mismo criterio en ambas tablas: espacios y minúsculas.
  await pendingVerification(80)
  assert.equal((await confirm(80, "  ab80c ")).rows[0].s, "imported")
  assert.equal((await shipment(db, 80)).tracking_number, "AB80C")
  assert.equal((await orderState(db, 80)).tracking_number, "AB80C")

  // El pedido ya tiene otro seguimiento (dato heredado): se rechaza sin tocar nada.
  await pendingVerification(81)
  await db.exec("alter table public.ordenes disable trigger ordenes_correo_argentino_dispatch_guard")
  await db.query("update public.ordenes set tracking_number = 'OTRO81' where id = 81")
  await db.exec("alter table public.ordenes enable trigger ordenes_correo_argentino_dispatch_guard")
  const before = (await db.query("select * from public.correo_argentino_shipments where order_id = 81")).rows[0]
  const auditBefore = await auditActions(db, 81)
  await assert.rejects(confirm(81, "NUEVO81"), /TRACKING_ALREADY_SET/)
  await assert.rejects(confirm(81, null), /TRACKING_ALREADY_SET/, "sin número tampoco se confirma contra uno distinto")
  assert.deepEqual((await db.query("select * from public.correo_argentino_shipments where order_id = 81")).rows[0], before)
  assert.equal((await orderState(db, 81)).tracking_number, "OTRO81")
  assert.deepEqual(await auditActions(db, 81), auditBefore)
  // Coincide con el del pedido (con otro formato): se confirma y queda normalizado en ambos.
  assert.equal((await confirm(81, "otro81")).rows[0].s, "imported")
  assert.equal((await shipment(db, 81)).tracking_number, "OTRO81")

  // register: mismo criterio y el pedido termina igual que la importación.
  await insertOrder(db, paidCorreoOrder(82))
  await importOrder(db, 82)
  assert.equal((await db.query<{ t: string }>("select public.register_correo_argentino_tracking(82, $1, ' cd82 ') as t", [ADMIN])).rows[0].t, "CD82")
  assert.deepEqual([(await shipment(db, 82)).tracking_number, (await orderState(db, 82)).tracking_number], ["CD82", "CD82"])
})

test("concurrencia: dos registros o confirmaciones simultáneos con números distintos dejan uno solo, igual en ambas tablas", async () => {
  const db = await setup()
  await insertOrder(db, paidCorreoOrder(90))
  await importOrder(db, 90)
  const registers = await Promise.allSettled([
    db.query("select public.register_correo_argentino_tracking(90, $1, 'AA90')", [ADMIN]),
    db.query("select public.register_correo_argentino_tracking(90, $1, 'BB90')", [ADMIN]),
  ])
  assert.deepEqual(registers.map((result) => result.status).sort(), ["fulfilled", "rejected"])
  const winner = (await shipment(db, 90)).tracking_number
  assert.ok(winner === "AA90" || winner === "BB90")
  assert.equal((await orderState(db, 90)).tracking_number, winner)

  await insertOrder(db, paidCorreoOrder(91))
  const token = randomUUID()
  await claim(db, 91, token)
  await record(db, 91, token, "uncertain")
  const confirms = await Promise.allSettled([
    db.query("select public.confirm_correo_argentino_import(91, $1, 'Verificado en MiCorreo: mismos datos.', 'AA91')", [ADMIN]),
    db.query("select public.register_correo_argentino_tracking(91, $1, 'BB91')", [ADMIN]),
    db.query("select public.confirm_correo_argentino_import(91, $1, 'Verificado en MiCorreo: mismos datos.', 'CC91')", [ADMIN]),
  ])
  assert.equal(confirms.filter((result) => result.status === "fulfilled").length, 1)
  assert.deepEqual([(await shipment(db, 91)).tracking_number, (await orderState(db, 91)).tracking_number], ["AA91", "AA91"])
})

test("firma: la versión previa de cinco parámetros no sobrevive ni conserva EXECUTE; instalación limpia con una sola firma", async () => {
  const signatures = async (db: PGlite) =>
    (await db.query<{ proname: string; args: string }>(`
      select p.proname, pg_get_function_identity_arguments(p.oid) as args from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname like '%correo_argentino%' order by 1, 2`)).rows
  const clean = await setup()
  const cleanSignatures = await signatures(clean)
  assert.equal(cleanSignatures.filter((row) => row.proname === "record_correo_argentino_import_result").length, 1)
  assert.match(cleanSignatures.find((row) => row.proname === "record_correo_argentino_import_result")!.args, /p_actor uuid/)

  // Base aislada con la versión anterior aplicada (función de cinco parámetros con EXECUTE).
  const legacy = new PGlite()
  await legacy.exec(`
    create role anon; create role authenticated; create role service_role;
    create table public.site_settings (key text primary key, value jsonb not null, description text);
    create table public.ordenes (id bigint primary key, estado text, financial_status text, payment_status text, paid_at timestamptz,
      payment_confirmed_amount numeric, invoice_status text, invoice_cae text, invoice_number bigint, invoice_point integer,
      shipping_provider text, envio_proveedor text, shipping_type text, tracking_number text,
      created_at timestamptz not null default now(), test_order_at timestamptz);
    create table public.dispatch_blocks (id serial primary key, order_id bigint not null, reason text, resolved_at timestamptz);
    create table public.order_audit_events (id serial primary key, order_id bigint not null, actor_type text not null, actor_id uuid,
      action text not null, previous_status text, new_status text, metadata jsonb, created_at timestamptz default now());
    create function public.record_correo_argentino_import_result(p_order_id bigint, p_claim_token uuid, p_result text,
      p_imported_at timestamptz default null, p_error text default null) returns text language sql as $$ select 'legacy' $$;
    grant execute on function public.record_correo_argentino_import_result(bigint, uuid, text, timestamptz, text) to service_role, authenticated;
  `)
  await legacy.exec(MIGRATION)
  await legacy.exec(MIGRATION) // reaplicable
  assert.deepEqual(await signatures(legacy), cleanSignatures)
  const legacyLeft = await legacy.query("select 1 from pg_proc where proname = 'record_correo_argentino_import_result' and pronargs = 5")
  assert.equal(legacyLeft.rows.length, 0)
  // Llamada por nombre con cinco argumentos: ya no es ambigua (resuelve a la firma vigente).
  await legacy.exec("set role service_role")
  await assert.rejects(legacy.query(`select public.record_correo_argentino_import_result(p_order_id => 1, p_claim_token => '${randomUUID()}', p_result => 'uncertain', p_imported_at => null, p_error => null)`), /CLAIM_LOST/)
  await legacy.exec("reset role")

  // Una sobrecarga inesperada hace fallar la migración (no se deja con EXECUTE).
  const stray = await setup()
  await stray.exec("create function public.register_correo_argentino_tracking(p_order_id bigint, p_tracking_number text) returns text language sql as $$ select 'x' $$")
  await assert.rejects(stray.exec(MIGRATION), /CORREO_ARGENTINO_FUNCTION_OVERLOAD/)
})

test("permisos: anon y authenticated tampoco ejecutan la normalización ni la guarda", async () => {
  const db = await setup()
  for (const role of ["anon", "authenticated"]) {
    await db.exec(`set role ${role}`)
    await assert.rejects(db.query("select public.correo_argentino_normalize_tracking('ab')"), /permission denied/)
    await db.exec("reset role")
  }
  const grants = (await db.query<{ grantee: string; routine_name: string }>(`
    select grantee, routine_name from information_schema.routine_privileges
    where routine_schema = 'public' and routine_name like '%correo_argentino%' and privilege_type = 'EXECUTE'
      and grantee in ('anon', 'authenticated', 'PUBLIC') order by 1, 2`)).rows
  assert.deepEqual(grants, [])
})

test("excepciones: entregados inconsistentes listados por la base; el coherente y las pruebas no; sin cambiar estados", async () => {
  const db = await setup()
  const bypass = async (sql: string) => {
    await db.exec("alter table public.ordenes disable trigger ordenes_correo_argentino_dispatch_guard")
    await db.exec(sql)
    await db.exec("alter table public.ordenes enable trigger ordenes_correo_argentino_dispatch_guard")
  }
  for (const id of [100, 101, 102, 103, 104, 105, 106]) await insertOrder(db, paidCorreoOrder(id))
  // 100 coherente; 101 sin importación; 102 importada sin seguimiento; 103 seguimiento distinto;
  // 104 incierta; 105 inconsistente pero compra de prueba; 106 enviado inconsistente (cola, no excepción).
  await importOrder(db, 100)
  await db.query("select public.register_correo_argentino_tracking(100, $1, 'AB100')", [ADMIN])
  await importOrder(db, 102)
  await importOrder(db, 103)
  await db.query("select public.register_correo_argentino_tracking(103, $1, 'AB103')", [ADMIN])
  const token = randomUUID()
  await claim(db, 104, token)
  await record(db, 104, token, "uncertain")
  await db.exec("update public.ordenes set estado = 'entregado' where id = 100")
  await bypass("update public.ordenes set estado = 'entregado' where id in (101, 102, 104, 105); update public.ordenes set estado = 'entregado', tracking_number = 'OTRO103' where id = 103; update public.ordenes set test_order_at = now() where id = 105; update public.ordenes set estado = 'enviado' where id = 106")
  const listed = (await db.query<{ order_id: number }>("select order_id from public.list_correo_argentino_delivered_exceptions()")).rows.map((row) => Number(row.order_id))
  assert.deepEqual(listed, [101, 102, 103, 104])
  assert.equal((await db.query("select order_id from public.list_correo_argentino_delivered_exceptions(1, 0)")).rows.length, 1)
  // No modifica estados históricos.
  assert.deepEqual((await db.query<{ estado: string }>("select distinct estado from public.ordenes where id between 100 and 105")).rows, [{ estado: "entregado" }])

  // Reconciliación válida: liberar (habilitaría reimportar) se rechaza sobre un pedido entregado o enviado.
  await assert.rejects(db.query("select public.release_correo_argentino_import(104, $1, 'No figura en MiCorreo.')", [ADMIN]), /IMPORT_ORDER_DISPATCHED/)
  assert.equal((await shipment(db, 104)).status, "uncertain", "sin cambios parciales")
  assert.equal((await claim(db, 101, randomUUID())).outcome, "not_eligible", "un entregado sin importación nunca se importa")
  // Confirmar sí, con el seguimiento coherente; registrar sobre importada sin número, también.
  await db.query("select public.confirm_correo_argentino_import(104, $1, 'Verificado en MiCorreo: mismos datos.', 'AB104')", [ADMIN])
  await db.query("select public.register_correo_argentino_tracking(102, $1, 'AB102')", [ADMIN])
  // 103 (dos números distintos) sigue rechazando cualquier número que no sea el del pedido.
  await assert.rejects(db.query("select public.register_correo_argentino_tracking(103, $1, 'AB103')", [ADMIN]), /ALREADY_SET/)
  assert.deepEqual((await db.query<{ order_id: number }>("select order_id from public.list_correo_argentino_delivered_exceptions()")).rows.map((row) => Number(row.order_id)), [101, 103])
  assert.deepEqual((await db.query<{ estado: string }>("select distinct estado from public.ordenes where id between 100 and 105")).rows, [{ estado: "entregado" }])
})

test("permisos: el listado de excepciones sólo lo ejecuta service_role", async () => {
  const db = await setup()
  for (const role of ["anon", "authenticated"]) {
    await db.exec(`set role ${role}`)
    await assert.rejects(db.query("select * from public.list_correo_argentino_delivered_exceptions()"), /permission denied/)
    await db.exec("reset role")
  }
  await db.exec("set role service_role")
  await db.query("select * from public.list_correo_argentino_delivered_exceptions()")
  await db.exec("reset role")
})

test("excepciones paginadas: 0, 1, 100, 101 y 250 entregados inconsistentes; orden estable con empates, sin duplicados ni omisiones", async () => {
  const page = async (db: PGlite, size: number, offset: number) =>
    (await db.query<{ order_id: number | null; total_count: number }>(
      "select order_id, total_count from public.list_correo_argentino_delivered_exceptions($1, $2)", [size, offset],
    )).rows.map((row) => ({ id: row.order_id === null ? null : Number(row.order_id), total: Number(row.total_count) }))
  for (const total of [0, 1, 100, 101, 250]) {
    const db = await setup()
    await db.exec("alter table public.ordenes disable trigger ordenes_correo_argentino_dispatch_guard")
    // Ids insertados desordenados y created_at repetido de a 7: el desempate por id fija el orden.
    if (total > 0) {
      await db.query(`
        insert into public.ordenes (id, estado, shipping_provider, envio_proveedor, shipping_type, shipping_service, created_at)
        select 5000 + g, 'entregado', 'correo_argentino', 'correo_argentino', 'domicilio', 'clasico',
               timestamptz '2026-12-01' + ((g / 7) * interval '1 hour')
        from (select g from generate_series(0, $1 - 1) g order by (g * 37) % $1) t`, [total])
    }
    // Ruido que nunca es excepción: entregado coherente y compra de prueba.
    await insertOrder(db, paidCorreoOrder(4000))
    await importOrder(db, 4000)
    await db.query("select public.register_correo_argentino_tracking(4000, $1, 'OK4000')", [ADMIN])
    await db.exec("update public.ordenes set estado = 'entregado' where id = 4000")
    await insertOrder(db, paidCorreoOrder(4001, { estado: "entregado", test_order_at: new Date().toISOString() }))
    await db.exec("alter table public.ordenes enable trigger ordenes_correo_argentino_dispatch_guard")

    const seen: number[] = []
    for (let offset = 0; offset < Math.max(total, 1); offset += 50) {
      const rows = await page(db, 50, offset)
      assert.ok(rows.every((row) => row.total === total), `total en cada fila (${total})`)
      seen.push(...rows.flatMap((row) => (row.id === null ? [] : [row.id])))
    }
    assert.deepEqual(seen, Array.from({ length: total }, (_, index) => 5000 + index), `todas, en orden estable (${total})`)
    // Fuera de rango: una fila con order_id null y el total; tamaños acotados a 1..100.
    assert.deepEqual(await page(db, 50, total + 50), [{ id: null, total }])
    assert.equal((await page(db, 1000, 0)).filter((row) => row.id !== null).length, Math.min(total, 100))
    assert.equal((await page(db, 0, 0)).filter((row) => row.id !== null).length, Math.min(total, 1))
    assert.deepEqual(await page(db, 50, -10), await page(db, 50, 0))
  }
})

test("excepciones: límites de integer de PostgreSQL en p_offset (último desplazamiento de la página máxima, máximo y desborde)", async () => {
  const db = await setup()
  const call = (offset: number) => db.query("select * from public.list_correo_argentino_delivered_exceptions(50, $1)", [offset])
  // Página máxima que admite el cliente (42949673): offset 2147483600; y el máximo de integer.
  for (const offset of [2_147_483_600, 2_147_483_647]) assert.deepEqual((await call(offset)).rows, [{ order_id: null, total_count: 0 }])
  // Un desplazamiento mayor no es integer: el cliente lo impide acotando la página antes.
  await assert.rejects(call(2_147_483_650), /out of range|integer/)
})
