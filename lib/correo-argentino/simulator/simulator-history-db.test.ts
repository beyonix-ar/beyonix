import assert from "node:assert/strict"
import test from "node:test"
import type { PGlite } from "@electric-sql/pglite"

import { calibrationMetrics, deviationBasisPoints, groupCalibrationPoints } from "./calibration.ts"
import { ADMIN, key, publishedTariff, setMode, setup, simulationPayload, type Row } from "./db.test-support.ts"
import { CORREO_SIM_MAX_AMOUNT_CENTS } from "./types.ts"

// CA-04: filtros, métricas y paginación en la base sobre el conjunto completo.
// CA-06: desvío porcentual sin desbordes, igual en TypeScript y PostgreSQL.

interface QueryResult {
  total: number
  metrics: ReturnType<typeof calibrationMetrics>
  groups: ReturnType<typeof groupCalibrationPoints>
  rows: Array<Row & { id: string; correo_sim_simulations: Row }>
  nextCursor: { observedOn: string; createdAt: string; id: string } | null
}

async function query(db: PGlite, filters: Row = {}, limit = 200, cursor: unknown = null): Promise<QueryResult> {
  const { rows } = await db.query<{ r: QueryResult }>("select public.correo_sim_query_observations($1::jsonb, $2, $3::jsonb) as r", [
    JSON.stringify(filters), limit, cursor === null ? null : JSON.stringify(cursor),
  ])
  return rows[0].r
}

/** Recorre todas las páginas y verifica que métricas y total no cambien entre páginas. */
async function allPages(db: PGlite, filters: Row = {}, limit = 200) {
  const first = await query(db, filters, limit)
  const ids: string[] = first.rows.map((row) => row.id)
  let cursor = first.nextCursor
  let pages = 1
  while (cursor) {
    const page = await query(db, filters, limit, cursor)
    assert.deepEqual(page.metrics, first.metrics, "la paginación no altera las métricas")
    assert.equal(page.total, first.total)
    ids.push(...page.rows.map((row) => row.id))
    cursor = page.nextCursor
    pages += 1
    assert.ok(pages < 1_000, "paginación sin fin")
  }
  return { first, ids, pages }
}

/** Cálculo independiente en TypeScript sobre las filas crudas de la base. */
async function independent(db: PGlite, where = "true") {
  const { rows } = await db.query<{ zone_code: string; service: "paqar_clasico" | "paqar_expreso"; delivery_mode: "home" | "branch"; difference_cents: string; deviation_bp: string }>(
    `select s.zone_code, s.service, s.delivery_mode, o.difference_cents::text, o.deviation_bp::text
     from correo_sim_observations o join correo_sim_simulations s on s.id = o.simulation_id where ${where}`,
  )
  const points = rows.map((row) => ({
    zoneCode: row.zone_code, service: row.service, deliveryMode: row.delivery_mode,
    differenceCents: Number(row.difference_cents), deviationBp: Number(row.deviation_bp),
  }))
  return { metrics: calibrationMetrics(points), groups: groupCalibrationPoints(points), count: points.length }
}

/**
 * Datos sintéticos (sin datos reales): N simulaciones con su observación,
 * insertadas en bloque como dueño de la base. Las fechas observadas se
 * repiten para ejercitar el desempate por alta e id.
 */
async function insertSynthetic(db: PGlite, tariffId: string, from: number, to: number) {
  if (to < from) return
  await db.query(
    `insert into correo_sim_simulations (tariff_version_id, kind, quote_date, engine_version, simulation_mode, service, delivery_mode,
       origin_code, destination_province, destination_postal_code, destination_locality, zone_code, rate_rule_id, real_weight_g,
       volumetric_weight_g, billable_weight_g, volume_cm3, declared_value_cents, subtotal_cents, carrier_cost_cents,
       logistic_cost_cents, bonus_cents, customer_amount_cents, input, result, idempotency_key, request_hash, created_by)
     select $1, 'original', date '2026-12-21', 2, 'automatic',
       case when g % 2 = 0 then 'paqar_clasico' else 'paqar_expreso' end,
       case when g % 3 = 0 then 'branch' else 'home' end,
       'ros-17', 'B', lpad((1000 + g % 50)::text, 4, '0'), 'La Plata', 'Z' || (g % 4 + 1), 'r1', 100 + g, null, 100 + g, 1000 + g,
       0, 0, 500000 + (g * 37) % 100000, 500000 + (g * 37) % 100000, 0, 500000 + (g * 37) % 100000, '{}', '{}',
       'bulk-sim-' || lpad(g::text, 8, '0'), 'x', $2
     from generate_series($3::int, $4::int) g`,
    [tariffId, ADMIN, from, to],
  )
  await db.query(
    `insert into correo_sim_observations (simulation_id, observed_amount_cents, observed_on, source, estimated_cost_cents,
       difference_cents, deviation_bp, absorbed_cents, scenario_key, idempotency_key, request_hash, created_by)
     select s.id, obs.observed, date '2026-12-21' - (g % 400), 'Sintético', s.carrier_cost_cents,
       s.carrier_cost_cents - obs.observed,
       (sign(s.carrier_cost_cents - obs.observed) * floor((abs(s.carrier_cost_cents - obs.observed)::numeric * 20000 + obs.observed) / (obs.observed::numeric * 2)))::bigint,
       greatest(0, obs.observed - s.customer_amount_cents), correo_sim_scenario_key(s),
       'bulk-obs-' || lpad(g::text, 8, '0'), 'x', $1
     from generate_series($2::int, $3::int) g
     join correo_sim_simulations s on s.idempotency_key = 'bulk-sim-' || lpad(g::text, 8, '0')
     cross join lateral (select s.carrier_cost_cents + ((g * 53) % 20001) - 10000 as observed) obs`,
    [ADMIN, from, to],
  )
}

async function checkDataset(db: PGlite, expected: number) {
  const { first, ids, pages } = await allPages(db)
  assert.equal(first.total, expected)
  assert.equal(ids.length, expected, "todas las filas aparecen")
  assert.equal(new Set(ids).size, expected, "sin duplicados entre páginas")
  const reference = await independent(db)
  assert.deepEqual(first.metrics, reference.metrics, "agregados = cálculo independiente")
  const sortGroups = (groups: QueryResult["groups"]) => [...groups].sort((a, b) => `${a.zoneCode}${a.service}${a.deliveryMode}`.localeCompare(`${b.zoneCode}${b.service}${b.deliveryMode}`))
  assert.deepEqual(sortGroups(first.groups), sortGroups(reference.groups))
  return { pages }
}

test("historial: 0, 999, 1.000, 1.001 y 2.500 observaciones; filtros con coincidencias después de la fila 1.000", async () => {
  const db = await setup()
  const tariff = await publishedTariff(db)
  const tariffId = tariff.id as string

  const empty = await query(db)
  assert.equal(empty.total, 0)
  assert.deepEqual(empty.rows, [])
  assert.equal(empty.nextCursor, null)
  assert.equal(empty.metrics.count, 0)
  assert.equal(empty.metrics.meanAbsoluteErrorCents, null)

  await insertSynthetic(db, tariffId, 1, 999)
  await checkDataset(db, 999)
  await insertSynthetic(db, tariffId, 1000, 1000)
  await checkDataset(db, 1000)
  await insertSynthetic(db, tariffId, 1001, 1001)
  await checkDataset(db, 1001)
  await insertSynthetic(db, tariffId, 1002, 2495)

  // 5 coincidencias con las fechas más antiguas: quedan después de la fila 2.000 del orden.
  await insertSynthetic(db, tariffId, 2496, 2500)
  // El historial es inmutable (trigger): las filas especiales se insertan aparte en vez de actualizarse.
  await assert.rejects(db.query(`update correo_sim_simulations set destination_postal_code = '9400'
    where idempotency_key between 'bulk-sim-00002496' and 'bulk-sim-00002500'`))
  const special = await db.query<{ n: number }>("select count(*)::int as n from correo_sim_simulations where destination_postal_code = '9400'")
  assert.equal(special.rows[0].n, 0, "el trigger impide modificar el historial")
  await db.query(
    `insert into correo_sim_simulations (tariff_version_id, kind, quote_date, engine_version, simulation_mode, service, delivery_mode,
       origin_code, destination_province, destination_postal_code, destination_locality, zone_code, rate_rule_id, real_weight_g,
       volumetric_weight_g, billable_weight_g, volume_cm3, declared_value_cents, subtotal_cents, carrier_cost_cents,
       logistic_cost_cents, bonus_cents, customer_amount_cents, input, result, idempotency_key, request_hash, created_by)
     select $1, 'original', date '2026-12-21', 2, 'automatic', 'paqar_clasico', 'home', 'ros-17', 'Z', '9400', 'Ñuñoa Viejá', 'Z9', 'r1',
       900, null, 900, 5000, 0, 0, 700000 + g, 700000 + g, 0, 700000 + g, '{}', '{}', 'late-sim-' || g, 'x', $2
     from generate_series(1, 5) g`,
    [tariffId, ADMIN],
  )
  await db.query(
    `insert into correo_sim_observations (simulation_id, observed_amount_cents, observed_on, source, estimated_cost_cents,
       difference_cents, deviation_bp, absorbed_cents, scenario_key, idempotency_key, request_hash, created_by)
     select s.id, 650000, date '2020-01-01', 'Sintético', s.carrier_cost_cents, s.carrier_cost_cents - 650000,
       (floor(((s.carrier_cost_cents - 650000)::numeric * 20000 + 650000) / 1300000))::bigint, 0, correo_sim_scenario_key(s), 'late-obs-' || s.idempotency_key, 'x', $1
     from correo_sim_simulations s where s.idempotency_key like 'late-sim-%'`,
    [ADMIN],
  )
  const { pages } = await checkDataset(db, 2505)
  assert.ok(pages >= 13)

  const ordered = await allPages(db)
  const lastFive = ordered.ids.slice(-5)
  const late = await db.query<{ id: string }>("select o.id from correo_sim_observations o where o.idempotency_key like 'late-obs-%'")
  assert.deepEqual(new Set(lastFive), new Set(late.rows.map((row) => row.id)), "las coincidencias están después de la fila 2.000")

  for (const filters of [{ postalCode: "9400" }, { provinceCode: "Z" }, { zoneCode: "Z9" }, { locality: "nunoa VIEJA" }, { locality: "Ñuñoa" }, { to: "2020-12-31" }]) {
    const result = await allPages(db, filters, 2)
    assert.equal(result.first.total, 5, JSON.stringify(filters))
    assert.equal(result.ids.length, 5)
    const reference = await independent(db, "s.destination_postal_code = '9400'")
    assert.deepEqual(result.first.metrics, reference.metrics)
  }

  // Cada filtro coincide con su cálculo independiente sobre las 2.505 filas.
  const cases: Array<[Row, string]> = [
    [{ service: "paqar_expreso" }, "s.service = 'paqar_expreso'"],
    [{ deliveryMode: "branch" }, "s.delivery_mode = 'branch'"],
    [{ zoneCode: "Z3" }, "s.zone_code = 'Z3'"],
    [{ postalCode: "1007" }, "s.destination_postal_code = '1007'"],
    [{ from: "2026-06-01", to: "2026-09-30" }, "o.observed_on between date '2026-06-01' and date '2026-09-30'"],
    [{ minWeightG: 500, maxWeightG: 1500 }, "s.billable_weight_g between 500 and 1500"],
    [{ minVolumeCm3: 2000, maxVolumeCm3: 2400 }, "s.volume_cm3 between 2000 and 2400"],
    [{ tariffVersionId: tariffId, service: "paqar_clasico", deliveryMode: "home" }, `s.tariff_version_id = '${tariffId}' and s.service = 'paqar_clasico' and s.delivery_mode = 'home'`],
  ]
  for (const [filters, where] of cases) {
    const result = await allPages(db, filters, 150)
    const reference = await independent(db, where)
    assert.equal(result.first.total, reference.count, JSON.stringify(filters))
    assert.equal(new Set(result.ids).size, reference.count)
    assert.deepEqual(result.first.metrics, reference.metrics, JSON.stringify(filters))
  }

  // Cursor estable aunque entre un registro nuevo entre páginas.
  const firstPage = await query(db, {}, 100)
  await insertSynthetic(db, tariffId, 3000, 3000)
  const second = await query(db, {}, 100, firstPage.nextCursor)
  const overlap = second.rows.filter((row) => firstPage.rows.some((other) => other.id === row.id))
  assert.equal(overlap.length, 0)

  await assert.rejects(query(db, {}, 10, { observedOn: "x", createdAt: "y", id: "z" }), /CORREO_SIM_INVALID/)
})

test("desvío porcentual: extremos, cero y negativos coinciden entre TypeScript y PostgreSQL; valores inválidos revierten todo", async () => {
  const db = await setup()
  const tariff = await publishedTariff(db)
  await setMode(db, "simulation", 1)
  const record = (carrier: number, observation: Row | null) => db.query<{ r: { simulation: Row; observation: Row | null } }>(
    "select public.correo_sim_record_simulation($1, $2, $3, null, $4::jsonb, $5::jsonb) as r",
    [ADMIN, key("num"), tariff.id, JSON.stringify(simulationPayload({ price: { carrierCostCents: carrier, logisticCostCents: carrier, bonusCents: 0, customerAmountCents: carrier } })),
      observation ? JSON.stringify(observation) : null],
  )
  // Fuente distinta por caso: misma simulación base, mismo importe y misma fuente sería una observación
  // equivalente (posible duplicado, H-04) y se rechazaría sin confirmación.
  let sequence = 0
  const observation = (observed: number) => ({ observedAmountCents: observed, observedOn: "2026-12-01", source: `Prueba ${(sequence += 1)}` })
  const MAX = CORREO_SIM_MAX_AMOUNT_CENTS

  const cases: Array<[number, number]> = [
    [MAX, 1],          // diferencia positiva extrema: ~10^14 pb (fuera de integer)
    [1, MAX],          // diferencia negativa extrema
    [1, 1],            // mínimos admitidos, diferencia cero
    [MAX, MAX],        // máximos admitidos
    [30_000_000, 100], // 2.999.900.000 pb: justo por encima del límite de integer (2.147.483.647)
    [1_250_000, 1_178_500],
    [1_178_500, 1_250_000],
    [3, 2],            // 5.000 pb exactos
    [5, 4],            // 2.500 pb
    [1, 3],            // −6.666,67 → −6.667 (mitad alejándose de cero)
  ]
  for (const [carrier, observed] of cases) {
    const saved = (await record(carrier, observation(observed))).rows[0].r
    const expected = deviationBasisPoints(carrier - observed, observed)
    assert.ok(Number.isSafeInteger(expected))
    assert.equal(Number(saved.observation!.deviation_bp), expected, `${carrier} vs ${observed}`)
    assert.equal(Number(saved.observation!.difference_cents), carrier - observed)
  }
  assert.equal(deviationBasisPoints(MAX - 1, 1), 99_999_999_990_000)
  // (9.999.999.999 × 20.000 + 10^10) / (2 × 10^10) = 10.000,4999… → 10.000
  assert.equal(deviationBasisPoints(-(MAX - 1), MAX), -10_000)

  const before = await db.query<{ s: number; o: number; a: number }>(
    "select (select count(*)::int from correo_sim_simulations) as s, (select count(*)::int from correo_sim_observations) as o, (select count(*)::int from audit_logs) as a",
  )
  // Observación cero, negativa o sobre el máximo; costo sobre el máximo: rechazados y la simulación tampoco queda.
  await assert.rejects(record(1_000_000, observation(0)), /CORREO_SIM_INVALID_OBSERVATION/)
  await assert.rejects(record(1_000_000, observation(-5)), /CORREO_SIM_INVALID_OBSERVATION/)
  await assert.rejects(record(1_000_000, observation(MAX + 1)), /CORREO_SIM_INVALID_OBSERVATION/)
  await assert.rejects(record(MAX + 1, observation(1)), /check constraint|violates/)
  const after = await db.query<{ s: number; o: number; a: number }>(
    "select (select count(*)::int from correo_sim_simulations) as s, (select count(*)::int from correo_sim_observations) as o, (select count(*)::int from audit_logs) as a",
  )
  assert.deepEqual(after.rows[0], before.rows[0], "rollback completo: sin simulación, observación ni auditoría")

  assert.throws(() => deviationBasisPoints(10, 0), RangeError)
  assert.throws(() => deviationBasisPoints(10, MAX + 1), RangeError)
  assert.throws(() => deviationBasisPoints(MAX + 1, 1), RangeError)

  const column = await db.query<{ data_type: string }>("select data_type from information_schema.columns where table_name = 'correo_sim_observations' and column_name = 'deviation_bp'")
  assert.equal(column.rows[0].data_type, "bigint")
})
