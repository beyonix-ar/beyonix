import assert from "node:assert/strict"
import test from "node:test"

import { CORREO_ARGENTINO_EXCEPTIONS_MAX_PAGE, CORREO_ARGENTINO_EXCEPTIONS_PAGE_SIZE, loadCorreoArgentinoDispatch, parseCorreoArgentinoExceptionsPage } from "./dispatch.ts"

// Tablero Correo Argentino: la cola operativa excluye entregados y
// cancelados; los entregados inconsistentes (que la base lista con
// list_correo_argentino_delivered_exceptions) aparecen como excepción, con su
// motivo y sólo las acciones de reconciliación válidas. Nunca se reimporta.

type Row = Record<string, unknown>

/**
 * `exceptionIds`: excepciones en el orden estable de la base. El RPC pagina
 * como list_correo_argentino_delivered_exceptions (página fuera de rango: una
 * fila con order_id null y el total).
 */
function fakeAdmin({ queue, delivered, exceptionIds, shipments }: { queue: Row[]; delivered: Row[]; exceptionIds: number[]; shipments: Row[] }) {
  const calls: string[] = []
  const admin = {
    rpc(name: string, args: { p_page_size: number; p_offset: number }) {
      calls.push(`rpc:${name}:${args.p_offset}`)
      const page = exceptionIds.slice(args.p_offset, args.p_offset + args.p_page_size)
      const total = exceptionIds.length
      return Promise.resolve({ data: page.length ? page.map((order_id) => ({ order_id, total_count: total })) : [{ order_id: null, total_count: total }], error: null })
    },
    from(table: string) {
      let byId = false
      let ids: number[] = []
      const builder = {
        select: () => builder,
        eq: () => builder,
        is: () => builder,
        not: () => builder,
        order: () => builder,
        limit: () => builder,
        in: (column: string, values: number[]) => {
          if (table === "ordenes" && column === "id") { byId = true; ids = values }
          return builder
        },
        then: (resolve: (value: { data: unknown; error: null }) => unknown) => {
          calls.push(`${table}${byId ? ":byId" : ""}`)
          const data = table === "ordenes" ? (byId ? delivered.filter((row) => ids.includes(row.id as number)) : queue) : table === "correo_argentino_shipments" ? shipments : []
          return resolve({ data, error: null })
        },
      }
      return builder
    },
  } as unknown as Parameters<typeof loadCorreoArgentinoDispatch>[0]
  return { admin, calls }
}

const order = (id: number, estado: string, tracking: string | null) => ({
  id, estado, created_at: "2026-12-14T10:00:00Z", paid_at: "2026-12-14T10:00:00Z", payment_status: "approved",
  financial_status: "payment_confirmed", payment_confirmed_amount: 1000, invoice_status: "authorized",
  cliente_nombre: "Cliente", cliente_email: null, cliente_telefono: null, cliente_direccion: "Calle 1",
  localidad: "Córdoba", provincia: "Córdoba", cp_destino: "5000", shipping_type: "domicilio",
  shipping_service: "clasico", shipping_branch: null, shipping_estimate: null, tracking_number: tracking,
})
const shipment = (orderId: number, status: string, tracking: string | null) => ({
  order_id: orderId, environment: "TEST", ext_order_id: `BX-${orderId}`, status, attempts: 1,
  imported_at: status === "imported" ? "2026-12-14T11:00:00Z" : null, last_error: null, tracking_number: tracking,
})

test("enviados: coherente en la cola; inconsistentes con motivo y sólo reconciliación válida", async () => {
  const { admin } = fakeAdmin({
    queue: [
      order(1, "enviado", "AB1"),
      order(2, "enviado", null),
      order(3, "en_camino", null),
      order(4, "enviado", null),
      order(5, "enviado", "OTRO5"),
      order(6, "enviado", "AB6"),
      order(7, "enviado", null),
      order(8, "enviado", null),
      order(9, "pagado", null),
    ],
    delivered: [],
    exceptionIds: [],
    shipments: [
      shipment(1, "imported", "AB1"),
      shipment(3, "uncertain", null),
      shipment(4, "imported", null),
      shipment(5, "imported", "AB5"),
      shipment(6, "imported", null),
      shipment(7, "rejected", null),
      shipment(8, "imported", "AB8"),
    ],
  })
  const { orders: rows } = await loadCorreoArgentinoDispatch(admin)
  const byId = Object.fromEntries(rows.map((row) => [row.orderId, row]))
  assert.deepEqual(rows.map((row) => row.orderId), [1, 2, 3, 4, 5, 6, 7, 8, 9])
  const view = (id: number) => [byId[id].stage, byId[id].inconsistency, byId[id].actions, byId[id].delivered]
  assert.deepEqual(view(1), ["tracking_registered", null, [], false])
  assert.deepEqual(view(2), ["inconsistent", "no_import", [], false], "sin importación: nunca importar")
  assert.deepEqual(view(3), ["inconsistent", "import_not_confirmed", ["confirm"], false], "incierta: confirmar, nunca liberar")
  assert.deepEqual(view(4), ["inconsistent", "missing_tracking", ["tracking"], false])
  assert.deepEqual(view(5), ["inconsistent", "tracking_mismatch", [], false], "dos números distintos: sin acción automática")
  assert.deepEqual(view(6), ["inconsistent", "tracking_mismatch", ["tracking"], false], "sólo el pedido tiene número: registrarlo")
  assert.deepEqual(view(7), ["inconsistent", "import_not_confirmed", [], false], "rechazada: no se reimporta")
  assert.deepEqual(view(8), ["inconsistent", "tracking_mismatch", ["tracking"], false], "sólo la importación tiene número")
  assert.deepEqual(view(9), ["ready", null, ["import"], false])
  assert.ok(rows.every((row) => row.stage !== "inconsistent" || !row.actions.includes("import") && !row.actions.includes("release")))
})

test("entregados: el coherente no aparece; los inconsistentes, como excepción con su motivo", async () => {
  const { admin, calls } = fakeAdmin({
    queue: [order(20, "pagado", null)],
    // La base devuelve sólo los entregados inconsistentes (21, 22, 23); el 24 es coherente.
    exceptionIds: [21, 22, 23],
    delivered: [order(21, "entregado", null), order(22, "entregado", "AB22"), order(23, "entregado", "OTRO23")],
    shipments: [shipment(22, "conflict", null), shipment(23, "imported", "AB23"), shipment(24, "imported", "AB24")],
  })
  const { orders: rows } = await loadCorreoArgentinoDispatch(admin)
  const byId = Object.fromEntries(rows.map((row) => [row.orderId, row]))
  assert.deepEqual(rows.map((row) => row.orderId), [20, 21, 22, 23])
  assert.equal(byId[20].delivered, false)
  const view = (id: number) => [byId[id].stage, byId[id].inconsistency, byId[id].actions, byId[id].delivered]
  assert.deepEqual(view(21), ["inconsistent", "no_import", [], true])
  assert.deepEqual(view(22), ["inconsistent", "import_not_confirmed", ["confirm"], true])
  assert.deepEqual(view(23), ["inconsistent", "tracking_mismatch", [], true])
  assert.ok(calls.includes("rpc:list_correo_argentino_delivered_exceptions:0"))
  assert.ok(calls.includes("ordenes:byId"))
})

test("sin entregados inconsistentes no se consulta el historial de entregas", async () => {
  const { admin, calls } = fakeAdmin({ queue: [], delivered: [order(30, "entregado", "AB30")], exceptionIds: [], shipments: [] })
  assert.deepEqual(await loadCorreoArgentinoDispatch(admin), { orders: [], exceptions: { page: 1, pageSize: CORREO_ARGENTINO_EXCEPTIONS_PAGE_SIZE, pageCount: 1, total: 0 } })
  assert.equal(calls.includes("ordenes:byId"), false)
})

test("paginación de excepciones: 0, 1, 100, 101 y 250 entregados inconsistentes, todos accesibles sin duplicados ni omisiones", async () => {
  for (const total of [0, 1, 100, 101, 250]) {
    const ids = Array.from({ length: total }, (_, index) => 1000 + index)
    const { admin } = fakeAdmin({ queue: [], delivered: ids.map((id) => order(id, "entregado", null)), exceptionIds: ids, shipments: [] })
    const first = await loadCorreoArgentinoDispatch(admin, 1)
    const expectedPages = Math.max(1, Math.ceil(total / CORREO_ARGENTINO_EXCEPTIONS_PAGE_SIZE))
    assert.deepEqual([first.exceptions.total, first.exceptions.pageCount], [total, expectedPages], `total ${total}`)
    const seen: number[] = []
    for (let page = 1; page <= first.exceptions.pageCount; page += 1) {
      const view = await loadCorreoArgentinoDispatch(admin, page)
      assert.equal(view.exceptions.page, page)
      assert.ok(view.orders.length <= CORREO_ARGENTINO_EXCEPTIONS_PAGE_SIZE)
      assert.ok(view.orders.every((row) => row.delivered && row.stage === "inconsistent" && row.actions.length === 0))
      seen.push(...view.orders.map((row) => row.orderId))
    }
    assert.deepEqual(seen, ids, `todas las excepciones en orden, sin duplicados (${total})`)
  }
})

test("paginación: página fuera de rango se corrige a la última; parámetro inválido es la primera", async () => {
  const ids = Array.from({ length: 101 }, (_, index) => 2000 + index)
  const { admin } = fakeAdmin({ queue: [], delivered: ids.map((id) => order(id, "entregado", null)), exceptionIds: ids, shipments: [] })
  const view = await loadCorreoArgentinoDispatch(admin, 9)
  assert.deepEqual([view.exceptions.page, view.exceptions.pageCount, view.orders.map((row) => row.orderId)], [3, 3, [2100]])
  assert.equal(parseCorreoArgentinoExceptionsPage("3"), 3)
})

test("orden definitivo = orden SQL (created_at, id) aunque la segunda consulta devuelva las filas en otro orden", async () => {
  // Mismo created_at para todas; la base de la segunda consulta las devuelve
  // en otro orden (el fake no reordena: entrega las filas tal como se las dan).
  const ids = [3001, 3002, 3003, 3004, 3005]
  const { admin } = fakeAdmin({
    queue: [],
    delivered: [3004, 3001, 3005, 3003, 3002].map((id) => order(id, "entregado", null)),
    exceptionIds: ids,
    shipments: [],
  })
  const view = await loadCorreoArgentinoDispatch(admin, 1)
  assert.deepEqual(view.orders.map((row) => row.orderId), ids)
})

test("página: validación y acotado al máximo de integer de PostgreSQL antes de calcular el desplazamiento", () => {
  const maxOffset = 2_147_483_647
  assert.equal(CORREO_ARGENTINO_EXCEPTIONS_MAX_PAGE, 42_949_673)
  assert.ok((CORREO_ARGENTINO_EXCEPTIONS_MAX_PAGE - 1) * CORREO_ARGENTINO_EXCEPTIONS_PAGE_SIZE <= maxOffset)
  assert.ok(CORREO_ARGENTINO_EXCEPTIONS_MAX_PAGE * CORREO_ARGENTINO_EXCEPTIONS_PAGE_SIZE > maxOffset)
  const cases: Array<[string | null | undefined, number]> = [
    [null, 1], [undefined, 1], ["", 1], ["  ", 1], ["abc", 1], ["1e3", 1], ["0x10", 1], ["Infinity", 1], ["NaN", 1],
    ["-1", 1], ["-42949674", 1], ["1.5", 1], ["2.0", 1], ["0", 1],
    ["1", 1], [" 7 ", 7],
    ["42949673", 42_949_673],
    ["42949674", 42_949_673],
    [String(Number.MAX_SAFE_INTEGER), 42_949_673],
    ["2147483647", 42_949_673], ["2147483648", 42_949_673], ["99999999999999999999999", 42_949_673],
  ]
  for (const [value, expected] of cases) assert.equal(parseCorreoArgentinoExceptionsPage(value), expected, String(value))
})

test("páginas enormes o inválidas: offset siempre dentro de integer y resueltas como la última página válida", async () => {
  for (const total of [0, 1, 101]) {
    const ids = Array.from({ length: total }, (_, index) => 6000 + index)
    const { admin, calls } = fakeAdmin({ queue: [], delivered: ids.map((id) => order(id, "entregado", null)), exceptionIds: ids, shipments: [] })
    const lastPage = Math.max(1, Math.ceil(total / CORREO_ARGENTINO_EXCEPTIONS_PAGE_SIZE))
    for (const requested of [42_949_674, Number.MAX_SAFE_INTEGER, Number.MAX_VALUE, Infinity, -5, 1.5, Number.NaN, parseCorreoArgentinoExceptionsPage("42949674")]) {
      const view = await loadCorreoArgentinoDispatch(admin, requested)
      const expectedPage = Number.isInteger(requested) && requested >= 1 ? lastPage : 1
      assert.deepEqual([view.exceptions.page, view.exceptions.total], [expectedPage, total], `${requested} con ${total}`)
      assert.deepEqual(view.orders.map((row) => row.orderId), ids.slice((expectedPage - 1) * CORREO_ARGENTINO_EXCEPTIONS_PAGE_SIZE, expectedPage * CORREO_ARGENTINO_EXCEPTIONS_PAGE_SIZE))
    }
    const offsets = calls.filter((call) => call.startsWith("rpc:")).map((call) => Number(call.split(":")[2]))
    assert.ok(offsets.every((offset) => Number.isInteger(offset) && offset >= 0 && offset <= 2_147_483_647), `offsets ${offsets.join(",")}`)
  }
})
