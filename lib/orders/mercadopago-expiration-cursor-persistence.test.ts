import assert from "node:assert/strict"
import test from "node:test"

import {
  createMercadoPagoExpirationCursorMemory,
  runMercadoPagoExpirationScan,
  type MercadoPagoExpirationCursorMemory,
} from "./mercadopago-expiration.ts"

// Persistencia del cursor del cron de vencimiento de Mercado Pago. Antes, un
// fallo al guardar el cursor se registraba y se daba igual por guardado: con
// 201 pedidos protegidos y la tabla del cursor caída, cada corrida revisaba
// los mismos 200 y el 201 nunca llegaba. Ahora sólo cuenta lo que la base
// confirmó, hay un reintento inmediato acotado, un respaldo en memoria del
// proceso y el informe dice explícitamente cuándo el avance no quedó guardado.

const originalToken = process.env.MERCADOPAGO_ACCESS_TOKEN
const originalFetch = globalThis.fetch
const originalWarn = console.warn
const originalError = console.error
const errors: string[] = []

test.before(() => {
  process.env.MERCADOPAGO_ACCESS_TOKEN = "TEST-secret-token-never-logged"
  console.warn = () => undefined
  console.error = (...args: unknown[]) => { errors.push(String(args[0])) }
})
test.after(() => {
  if (originalToken === undefined) delete process.env.MERCADOPAGO_ACCESS_TOKEN
  else process.env.MERCADOPAGO_ACCESS_TOKEN = originalToken
  globalThis.fetch = originalFetch
  console.warn = originalWarn
  console.error = originalError
})

const NOW = new Date("2026-11-27T12:00:00.000Z")
const BASE_EXPIRES = Date.parse("2026-11-20T12:00:00.000Z")

interface Row {
  id: number
  created_at: string
  estado: string
  financial_status: string
  payment_status: string
  payment_method_id: string
  total: number
  external_amount_due: number
  credit_balance_used: number
  store_benefit_id: string | null
  mercadopago_reference: string
  mercadopago_reference_assigned_at: string | null
  mercadopago_checkout_fingerprint: string | null
  mercadopago_preference_expires_at: string
  andreani_creation_status: string | null
  andreani_envio_id: string | null
  payment_id: string | null
  payment_confirmed_at: string | null
}

const referenceFor = (id: number) => `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`

function makeOrders(count: number): Row[] {
  return Array.from({ length: count }, (_, index) => {
    const id = 1001 + index
    return {
      id,
      created_at: "2026-11-19T12:00:00.000Z",
      estado: "pendiente",
      financial_status: "pending_payment",
      payment_status: "pending",
      payment_method_id: "mercadopago",
      total: 1000,
      external_amount_due: 1000,
      credit_balance_used: 0,
      store_benefit_id: null,
      mercadopago_reference: referenceFor(id),
      mercadopago_reference_assigned_at: null,
      mercadopago_checkout_fingerprint: null,
      mercadopago_preference_expires_at: new Date(BASE_EXPIRES + index * 60_000).toISOString(),
      andreani_creation_status: null,
      andreani_envio_id: null,
      payment_id: null,
      payment_confirmed_at: null,
    }
  })
}

/** Todos los pedidos tienen un pago aprobado (protegidos): nunca se cancelan. */
function stubApprovedPayments() {
  const searched: number[] = []
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input))
    const reference = url.searchParams.get("external_reference") ?? ""
    const orderId = Number(reference.slice(-12))
    searched.push(orderId)
    const results = [{ id: 900000000 + orderId, status: "approved", external_reference: reference, transaction_amount: 1000, currency_id: "ARS", date_created: "2026-11-20T12:30:00.000Z" }]
    return Response.json({ results, paging: { total: 1, limit: 50, offset: 0 } })
  }) as typeof fetch
  return searched
}

interface CursorTable {
  row: Record<string, unknown> | null
  /** "error": la lectura falla; "invalid": devuelve una fila ilegible. */
  read: "ok" | "error" | "invalid"
  /** Cantidad de escrituras que van a fallar ("always" = todas). */
  failWrites: number | "always"
  writeAttempts: number
  confirmedWrites: number
}

function createFakeAdmin(rows: Row[], cursor: CursorTable) {
  const state = { pageQueries: 0, incidents: new Map<string, number>() }

  function selectOrders() {
    let keyset: { expiresAt: string; id: number } | null = null
    const chain = {
      eq: () => chain,
      lte: () => chain,
      or(raw: string) {
        const match = /^mercadopago_preference_expires_at\.gt\.("[^"]+"),and\(mercadopago_preference_expires_at\.eq\.("[^"]+"),id\.gt\.(\d+)\)$/.exec(raw)
        assert.ok(match, `filtro de cursor inesperado: ${raw}`)
        keyset = { expiresAt: JSON.parse(match[1]) as string, id: Number(match[3]) }
        return chain
      },
      order: () => chain,
      async limit(count: number) {
        state.pageQueries += 1
        const data = rows
          .filter((row) => row.estado === "pendiente")
          .filter((row) => {
            if (!keyset) return true
            const left = Date.parse(row.mercadopago_preference_expires_at)
            const right = Date.parse(keyset.expiresAt)
            return left > right || (left === right && row.id > keyset.id)
          })
          .sort((left, right) => Date.parse(left.mercadopago_preference_expires_at) - Date.parse(right.mercadopago_preference_expires_at) || left.id - right.id)
          .slice(0, count)
          .map((row) => ({ ...row }))
        return { data, error: null }
      },
    }
    return chain
  }

  const admin = {
    from(table: string) {
      if (table === "ordenes") {
        return {
          select: () => selectOrders(),
          update: () => { throw new Error("ningún pedido protegido puede cancelarse") },
        }
      }
      if (table === "mercadopago_expiration_scan_cursor") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => {
                if (cursor.read === "error") return { data: null, error: { code: "57P01", message: "terminating connection" } }
                if (cursor.read === "invalid") return { data: { last_expires_at: "no-es-fecha", last_order_id: "x" }, error: null }
                return { data: cursor.row, error: null }
              },
            }),
          }),
          upsert: async (row: Record<string, unknown>) => {
            cursor.writeAttempts += 1
            if (cursor.failWrites === "always" || cursor.failWrites > 0) {
              if (cursor.failWrites !== "always") cursor.failWrites -= 1
              return { error: { code: "57P01", message: "terminating connection" } }
            }
            cursor.row = { ...row }
            cursor.confirmedWrites += 1
            return { error: null }
          },
        }
      }
      throw new Error(`tabla inesperada: ${table}`)
    },
    async rpc(name: string, args: Record<string, unknown>) {
      if (name === "open_unconfirmed_payment_incidents") return { data: [], error: null }
      if (name === "recover_mercadopago_checkout_restitutions") return { data: [], error: null }
      assert.notEqual(name, "cancel_mercadopago_checkout_with_restitution", "ningún pedido protegido puede cancelarse")
      assert.equal(name, "record_mercadopago_unconfirmed_payment_incident")
      const key = String(args.p_incident_key)
      state.incidents.set(key, (state.incidents.get(key) ?? 0) + 1)
      return { data: state.incidents.get(key) === 1 ? "recorded" : "duplicate", error: null }
    },
  }
  return { admin: admin as never, state }
}

const healthyCursor = (): CursorTable => ({ row: null, read: "ok", failWrites: 0, writeAttempts: 0, confirmedWrites: 0 })
const brokenCursor = (): CursorTable => ({ row: null, read: "error", failWrites: "always", writeAttempts: 0, confirmedWrites: 0 })

function scan(admin: never, memory: MercadoPagoExpirationCursorMemory, options: { clock?: () => number; maxOrdersPerRun?: number } = {}) {
  return runMercadoPagoExpirationScan(admin, NOW, { cursorMemory: memory, ...options })
}

test("lectura correcta: retoma después del cursor guardado y confirma la nueva posición", async () => {
  const rows = makeOrders(250)
  const cursor = healthyCursor()
  cursor.row = { id: 1, last_expires_at: rows[99].mercadopago_preference_expires_at, last_order_id: rows[99].id }
  const searched = stubApprovedPayments()
  const { admin } = createFakeAdmin(rows, cursor)
  const report = await scan(admin, createMercadoPagoExpirationCursorMemory())
  assert.equal(searched[0], 1101, "empieza después del pedido 1100")
  assert.deepEqual(report.cursor, { load: "found", source: "database", persisted: true })
  assert.equal(report.progressPersisted, true)
  // 1101-1250 y, en la segunda vuelta, 1001-1050 (200 por corrida).
  assert.deepEqual([searched.at(149), searched.at(150), searched.at(-1)], [1250, 1001, 1050])
  assert.equal(cursor.row?.last_order_id, 1050)
})

test("cursor inexistente (sin fila o fila vacía): empieza por el principio sin informarlo como error", async () => {
  for (const row of [null, { id: 1, last_expires_at: null, last_order_id: null }]) {
    const cursor = healthyCursor()
    cursor.row = row
    const searched = stubApprovedPayments()
    const { admin } = createFakeAdmin(makeOrders(5), cursor)
    const report = await scan(admin, createMercadoPagoExpirationCursorMemory())
    assert.equal(searched[0], 1001)
    assert.equal(report.cursor.load, "empty")
    assert.equal(report.progressPersisted, true)
  }
})

test("fallo de lectura o fila ilegible: recorre acotado desde el principio y NO informa progreso garantizado", async () => {
  for (const read of ["error", "invalid"] as const) {
    const cursor = healthyCursor()
    cursor.read = read
    const searched = stubApprovedPayments()
    const { admin } = createFakeAdmin(makeOrders(250), cursor)
    errors.length = 0
    const report = await scan(admin, createMercadoPagoExpirationCursorMemory())
    assert.equal(searched[0], 1001)
    assert.equal(report.examined, 200, "sigue acotado")
    assert.equal(report.cursor.load, "error")
    assert.equal(report.cursor.source, "start")
    assert.equal(report.cursor.persisted, true, "la escritura sí se confirmó")
    assert.equal(report.progressPersisted, false, "pero sin lectura confiable no hay progreso garantizado")
    assert.ok(errors.includes("MERCADOPAGO_EXPIRATION_PROGRESS_NOT_PERSISTED"))
  }
})

test("fallo de escritura: nunca se da por guardado, se informa y los reintentos son acotados", async () => {
  const cursor = healthyCursor()
  cursor.failWrites = "always"
  stubApprovedPayments()
  const { admin } = createFakeAdmin(makeOrders(201), cursor)
  errors.length = 0
  const report = await scan(admin, createMercadoPagoExpirationCursorMemory())
  assert.equal(report.cursor.persisted, false)
  assert.equal(report.progressPersisted, false)
  assert.equal(cursor.row, null, "la base sigue sin cursor")
  assert.ok(errors.includes("MERCADOPAGO_EXPIRATION_PROGRESS_NOT_PERSISTED"))
  assert.ok(cursor.writeAttempts <= 4, `intentos acotados: ${cursor.writeAttempts}`)
})

test("fallo transitorio de escritura: el reintento inmediato lo confirma", async () => {
  const cursor = healthyCursor()
  cursor.failWrites = 1
  stubApprovedPayments()
  const { admin } = createFakeAdmin(makeOrders(201), cursor)
  const report = await scan(admin, createMercadoPagoExpirationCursorMemory())
  assert.equal(report.progressPersisted, true)
  assert.equal(cursor.row?.last_order_id, 1200)
})

test("Codex: 201 protegidos y la tabla del cursor caída en dos corridas -> la segunda llega al 201", async () => {
  const rows = makeOrders(201)
  const cursor = brokenCursor()
  const searched = stubApprovedPayments()
  const { admin } = createFakeAdmin(rows, cursor)
  const memory = createMercadoPagoExpirationCursorMemory()
  const first = await scan(admin, memory)
  assert.deepEqual(searched, rows.slice(0, 200).map((row) => row.id))
  assert.equal(first.progressPersisted, false)
  const second = await scan(admin, memory)
  assert.equal(searched[200], 1201, "la segunda corrida continúa en el pedido 201")
  assert.equal(second.cursor.source, "memory")
  assert.equal(second.progressPersisted, false, "y lo informa: el avance vive sólo en memoria")
  assert.equal(new Set(searched.slice(0, 201)).size, 201, "ninguno omitido ni repetido antes de la vuelta")
})

test("fallo persistente en varias corridas: recorre todo por vueltas, siempre acotado y siempre informado", async () => {
  const rows = makeOrders(450)
  const cursor = brokenCursor()
  const searched = stubApprovedPayments()
  const { admin, state } = createFakeAdmin(rows, cursor)
  const memory = createMercadoPagoExpirationCursorMemory()
  for (let run = 0; run < 3; run += 1) {
    const before = state.pageQueries
    const report = await scan(admin, memory)
    assert.equal(report.progressPersisted, false)
    assert.ok(state.pageQueries - before <= 6, `consultas acotadas: ${state.pageQueries - before}`)
  }
  assert.deepEqual([...new Set(searched)].sort((a, b) => a - b), rows.map((row) => row.id), "los 450 revisados en 3 corridas")
  assert.ok(cursor.writeAttempts <= 3 * 4, `escrituras acotadas: ${cursor.writeAttempts}`)
  // 600 revisiones: 1001-1450 y, en la segunda vuelta, 1001-1150 otra vez.
  assert.equal(state.incidents.size, 450, "una alerta por pedido, sin duplicados")
  assert.deepEqual(searched.slice(450), rows.slice(0, 150).map((row) => row.id))
})

test("reinicio del proceso con la tabla caída: vuelve al principio (sin memoria) y lo informa, sin efectos duplicados", async () => {
  const rows = makeOrders(201)
  const cursor = brokenCursor()
  const searched = stubApprovedPayments()
  const { admin, state } = createFakeAdmin(rows, cursor)
  await scan(admin, createMercadoPagoExpirationCursorMemory())
  const afterRestart = await scan(admin, createMercadoPagoExpirationCursorMemory())
  assert.equal(searched[200], 1001, "sin memoria ni base no hay forma de retomar")
  assert.equal(afterRestart.cursor.source, "start")
  assert.equal(afterRestart.progressPersisted, false)
  assert.ok([...state.incidents.keys()].every((key) => state.incidents.get(key)! >= 1))
  assert.equal(state.incidents.size, 200, "re-revisar es idempotente: no hay alertas nuevas duplicadas")
})

test("recuperación: la tabla vuelve a funcionar y la posición en memoria se guarda; la siguiente corrida sigue desde la base", async () => {
  const rows = makeOrders(450)
  const cursor = brokenCursor()
  const searched = stubApprovedPayments()
  const { admin } = createFakeAdmin(rows, cursor)
  const memory = createMercadoPagoExpirationCursorMemory()
  await scan(admin, memory)
  // Se restablece la tabla (vacía o con un valor viejo).
  cursor.read = "ok"
  cursor.failWrites = 0
  cursor.row = { id: 1, last_expires_at: rows[9].mercadopago_preference_expires_at, last_order_id: rows[9].id }
  const recovered = await scan(admin, memory)
  assert.equal(searched[200], 1201, "la memoria es más nueva que el valor viejo de la base")
  assert.equal(recovered.cursor.source, "memory")
  assert.equal(recovered.progressPersisted, true)
  assert.equal(cursor.row?.last_order_id, 1400)
  // Reinicio del proceso después de recuperar: la base ya tiene la posición correcta.
  const afterRestart = await scan(admin, createMercadoPagoExpirationCursorMemory())
  assert.equal(searched[400], 1401)
  assert.equal(afterRestart.cursor.source, "database")
  assert.equal(afterRestart.progressPersisted, true)
})

test("presupuesto de tiempo intacto con la tabla caída: no empieza pedidos nuevos y no hay bucles", async () => {
  const cursor = brokenCursor()
  stubApprovedPayments()
  const { admin } = createFakeAdmin(makeOrders(20), cursor)
  let fakeNow = 0
  const clock = () => { fakeNow += 25_000; return fakeNow }
  const memory = createMercadoPagoExpirationCursorMemory()
  const report = await scan(admin, memory, { clock })
  assert.equal(report.examined, 2, "60 s de presupuesto, 25 s por pedido")
  assert.equal(report.progressPersisted, false)
  fakeNow = 0
  const next = await scan(admin, memory, { clock })
  assert.equal(next.examined, 2)
})

test("sin pedidos y con la tabla caída: termina enseguida e informa que no pudo guardar", async () => {
  const cursor = brokenCursor()
  stubApprovedPayments()
  const { admin, state } = createFakeAdmin([], cursor)
  const report = await scan(admin, createMercadoPagoExpirationCursorMemory())
  assert.equal(report.examined, 0)
  assert.equal(state.pageQueries, 1)
  assert.equal(report.progressPersisted, false)
  assert.ok(cursor.writeAttempts <= 2)
})
