import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createIsolatedPostgres, stopIsolatedPostgres } from '../fixtures/isolated-postgres.mjs'

// Transición del despliegue de ARCA, caso Mercado Pago INVITADO: sin usuario
// no hay índice `customer_checkout_fingerprint`, y como billing_* entra en la
// huella de reintento, el mismo intento reenviado después del despliegue crea
// una SEGUNDA orden con la misma sesión de reserva. La única barrera es el
// compromiso atómico de la reserva (versión vigente, 20261029120000): la sesión
// ya quedó ligada a la primera orden, así que la segunda no reserva nada, no
// llega a crear preferencia y su borrado no libera la reserva de la primera.
// PostgreSQL real, dos conexiones concurrentes.

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const extract = (path, pattern) => {
  const match = read(path).match(pattern)?.[0]
  assert.ok(match, `no se encontró la función en ${path}`)
  return match
}
const available = extract('../../supabase/migrations/20260903150000_checkout_stock_reservation_window.sql',
  /create or replace function public\.available_stock_for_session\([\s\S]*?\n\$\$;/)
const decrement = extract('../inventory/fixtures/inventory-hardening-functions.sql',
  /create or replace function public\.decrement_checkout_inventory\([\s\S]*?\$function\$;/)
const consumes = extract('../../supabase/migrations/20260918110000_inventory_refresh_reproducibility.sql',
  /create or replace function public\.inventory_order_consumes_stock\([\s\S]*?\$function\$;/)
const release = extract('../../supabase/migrations/20260801095000_stock_reservations.sql',
  /create or replace function public\.release_order_stock_reservation\([\s\S]*?\n\$\$;/)
const currentCommit = extract('../../supabase/migrations/20261029120000_remove_fixed_checkout_quantity_cap.sql',
  /create or replace function public\.commit_mercadopago_checkout_reservation\([\s\S]*?\n\$\$;/)

test('MP invitado: reintento post-despliegue con otra huella no duplica pedido, reserva ni preferencia', { timeout: 180000 }, async (t) => {
  const { server, databaseDir } = await createIsolatedPostgres('beyonix-billing-transition')
  const clients = []
  const connect = async () => {
    const client = server.getPgClient('postgres', '127.0.0.1')
    await client.connect(); clients.push(client)
    await client.query("set request.jwt.claim.role = 'service_role'")
    await client.query("set statement_timeout = '10s'")
    return client
  }
  try {
    await server.initialise(); await server.start()
    const db = await connect()
    await db.query(read('../inventory/fixtures/inventory-hardening-schema.sql'))
    await db.query('alter table ordenes add column payment_method_id text, add column payment_confirmed_at timestamptz')
    await db.query("create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$")
    await db.query(available); await db.query(decrement)
    await db.query('create function public.complete_cart_stock_reservation(text,bigint) returns void language sql as $$ select $$')
    await db.query("create function public.validate_checkout_inventory_reservation(jsonb,text,bigint) returns jsonb language sql as $$ select '{}'::jsonb $$")
    await db.query(read('../../supabase/migrations/20260925120000_checkout_step_stock_reservations.sql'))
    await db.query(read('../../supabase/migrations/20260925130000_mercadopago_checkout_reservation_commit.sql'))
    await db.query(currentCommit)
    await db.query(consumes); await db.query(release)
    await db.query('create trigger release_order_stock_reservation after update of estado, payment_status or delete on ordenes for each row execute function public.release_order_stock_reservation()')
    const a = await connect(); const b = await connect()

    const session = 'billing-transition-guest-aaaaaaaa'
    const product = (await db.query('insert into productos(stock) values(2) returning id')).rows[0].id
    const items = [{ product_id: product, quantity: 2, variant_id: null, conditioned_stock_id: null }]
    const newOrder = async () => {
      const id = (await db.query(
        "insert into ordenes(usuario_id,payment_method_id,mercadopago_reservation_session_id) values(null,'mercadopago',$1) returning id",
        [session])).rows[0].id
      await db.query('insert into orden_items(orden_id,producto_id,cantidad) values($1,$2,2)', [id, product])
      return id
    }
    const commit = (client, order) => client.query(
      'select commit_mercadopago_checkout_reservation($1,$2,$3) as expiry', [JSON.stringify(items), session, order])
    const reservations = async () => (await db.query(
      'select order_id, sum(quantity)::int as quantity from stock_reservations where session_id=$1 group by order_id order by order_id',
      [session])).rows.map((row) => [Number(row.order_id), row.quantity])

    await db.query('select reserve_cart_stock($1,$2)', [session, JSON.stringify([{ productId: product, quantity: 2 }])])
    const before = await newOrder()
    await commit(a, before)
    assert.deepEqual(await reservations(), [[Number(before), 2]])

    await t.test('dos reintentos concurrentes con la huella nueva: ninguno compromete la reserva', async () => {
      const retries = [await newOrder(), await newOrder()]
      const outcomes = await Promise.allSettled([commit(a, retries[0]), commit(b, retries[1])])
      for (const outcome of outcomes) {
        assert.equal(outcome.status, 'rejected')
        assert.match(outcome.reason.message, /RESERVATION_LOCKED_TO_ORDER/)
      }
      assert.deepEqual(await reservations(), [[Number(before), 2]])

      // deleteIncompleteCheckoutOrder: borra ítems y orden; el trigger sólo
      // libera reservas de ESA orden, nunca la de la orden original.
      for (const id of retries) {
        await db.query('delete from orden_items where orden_id=$1', [id])
        await db.query("delete from ordenes where id=$1 and estado='pendiente'", [id])
      }
      assert.deepEqual(await reservations(), [[Number(before), 2]])
      const active = (await db.query(
        "select count(*)::int as n from ordenes where mercadopago_reservation_session_id=$1 and estado='pendiente'", [session])).rows[0].n
      assert.equal(active, 1)
    })

    await t.test('el stock sigue reservado una sola vez: otra compra no lo obtiene', async () => {
      await assert.rejects(
        b.query('select reserve_cart_stock($1,$2)', ['billing-transition-other-aaaaaaaa', JSON.stringify([{ productId: product, quantity: 1 }])]),
        /OUT_OF_STOCK/)
      // El intento original sigue siendo comprometible (idempotente) por su propia orden.
      const again = await commit(a, before)
      assert.ok(again.rows[0].expiry)
      assert.deepEqual(await reservations(), [[Number(before), 2]])
    })
  } finally {
    await Promise.allSettled(clients.map((client) => client.end()))
    await stopIsolatedPostgres(server, databaseDir)
  }
})
