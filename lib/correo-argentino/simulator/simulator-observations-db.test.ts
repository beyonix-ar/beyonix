/**
 * H-03 y H-04 contra el SQL real de la migración (PGlite):
 *   - Observaciones repetidas: reintento técnico, duplicado accidental,
 *     repetición confirmada y cotizaciones legítimas distintas; métricas sobre
 *     todas las observaciones y ponderadas por escenario; historial intacto.
 *   - Validación previa a los casts de la RPC de historial (fechas de
 *     calendario, UUID, números, rangos y cursor): error controlado, nunca un
 *     error interno de conversión.
 */

import assert from "node:assert/strict"
import test from "node:test"

import type { PGlite } from "@electric-sql/pglite"

import { calibrationMetrics, weightedCalibrationMetrics } from "./calibration.ts"
import { ADMIN, key, publishedTariff, type Row, setMode, setup, simulationPayload, TODAY } from "./db.test-support.ts"

type Saved = { simulation: Row; observation: Row | null; replayed: boolean }

const YESTERDAY = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)

async function ready() {
  const db = await setup()
  const tariff = await publishedTariff(db)
  await setMode(db, "simulation", 1)
  return { db, tariffId: tariff.id as string }
}

function recordSimulation(db: PGlite, tariffId: string, idempotencyKey: string, simulation: Row, observation: Row | null) {
  return db.query<{ r: Saved }>(
    "select public.correo_sim_record_simulation($1, $2, $3, null, $4::jsonb, $5::jsonb) as r",
    [ADMIN, idempotencyKey, tariffId, JSON.stringify(simulation), observation ? JSON.stringify(observation) : null],
  ).then((result) => result.rows[0].r)
}

function recordObservation(db: PGlite, idempotencyKey: string, simulationId: string, observation: Row) {
  return db.query<{ r: Row }>(
    "select to_jsonb(public.correo_sim_record_observation($1, $2, $3, $4::jsonb)) as r",
    [ADMIN, idempotencyKey, simulationId, JSON.stringify(observation)],
  ).then((result) => result.rows[0].r)
}

const observation = (overrides: Row = {}): Row => ({ observedAmountCents: 1_178_500, observedOn: TODAY, source: "Cotizador MiCorreo", ...overrides })

/** Otro paquete con el mismo importe observado: otro escenario. */
const heavier = () => simulationPayload({ parcel: { realWeightG: 2500, volumetricWeightG: 2880, billableWeightG: 2880, volumeCm3: 14400 } })
const otherDestination = () => simulationPayload({ input: { ...(simulationPayload().input as Row), destination: { provinceCode: "X", postalCode: "5000", locality: "Córdoba" } } })

async function counts(db: PGlite) {
  const result = await db.query<{ s: number; o: number; a: number }>(
    "select (select count(*)::int from correo_sim_simulations) as s, (select count(*)::int from correo_sim_observations) as o, (select count(*)::int from audit_logs) as a",
  )
  return result.rows[0]
}

async function query(db: PGlite, filters: Row = {}, cursor: Row | null = null) {
  const result = await db.query<{ r: { total: number; metrics: Row; repetitions: Row; weighted: Row; rows: Row[] } }>(
    "select public.correo_sim_query_observations($1::jsonb, 200, $2::jsonb) as r",
    [JSON.stringify(filters), cursor ? JSON.stringify(cursor) : null],
  )
  return result.rows[0].r
}

test("observaciones repetidas: reintento, duplicado accidental, repetición confirmada y cotizaciones legítimas", async () => {
  const { db, tariffId } = await ready()

  // A) Reintento técnico / doble clic / reintento de red: misma clave → una sola fila.
  const firstKey = key("sim")
  const first = await recordSimulation(db, tariffId, firstKey, simulationPayload(), observation())
  const retry = await recordSimulation(db, tariffId, firstKey, simulationPayload(), observation())
  assert.equal(retry.replayed, true)
  assert.equal(retry.observation?.id, first.observation?.id)
  const original = first.observation as Row
  assert.equal(original.repeat_of_observation_id, null)
  assert.match(String(original.scenario_key), /^[0-9a-f]{32}$/)
  const afterRetry = await counts(db)
  assert.deepEqual([afterRetry.s, afterRetry.o], [1, 1])

  // B) Duplicado accidental: otra clave, misma cotización equivalente → advertencia; no se guarda NADA (ni la simulación).
  await assert.rejects(recordSimulation(db, tariffId, key("sim"), simulationPayload(), observation()), (error: Error & { detail?: string }) => {
    assert.match(error.message, /CORREO_SIM_OBSERVATION_POSSIBLE_DUPLICATE/)
    const detail = JSON.parse(error.detail ?? "{}") as Row
    assert.equal(detail.observationId, original.id)
    assert.equal(detail.observedOn, TODAY)
    return true
  })
  // Fuente con otras mayúsculas: sigue siendo la misma fuente.
  await assert.rejects(recordSimulation(db, tariffId, key("sim"), simulationPayload(), observation({ source: "cotizador micorreo" })), /POSSIBLE_DUPLICATE/)
  // Agregar la misma observación a la simulación guardada, con otra clave: también se advierte.
  await assert.rejects(recordObservation(db, key("obs"), first.simulation.id as string, observation()), /POSSIBLE_DUPLICATE/)
  assert.deepEqual(await counts(db), afterRetry, "la advertencia no deja simulación, observación ni auditoría")

  // Repetición confirmada: se guarda, apunta a la original y la original no cambia.
  const confirmed = await recordSimulation(db, tariffId, key("sim"), simulationPayload(), observation({ confirmRepeat: true }))
  assert.equal(confirmed.observation?.repeat_of_observation_id, original.id)
  const secondConfirmed = await recordObservation(db, key("obs"), first.simulation.id as string, observation({ confirmRepeat: true }))
  assert.equal(secondConfirmed.repeat_of_observation_id, original.id, "toda la serie apunta a la primera")
  // confirmRepeat sin equivalente: es una observación original.
  const lonely = await recordSimulation(db, tariffId, key("sim"), otherDestination(), observation({ confirmRepeat: true, observedAmountCents: 999_999 }))
  assert.equal(lonely.observation?.repeat_of_observation_id, null)
  // confirmRepeat inválido: rechazo controlado.
  await assert.rejects(recordObservation(db, key("obs"), first.simulation.id as string, observation({ confirmRepeat: "sí" })), /CORREO_SIM_INVALID_OBSERVATION/)

  // C) Cotizaciones legítimas distintas: se guardan sin preguntar.
  const otherDate = await recordSimulation(db, tariffId, key("sim"), simulationPayload(), observation({ observedOn: YESTERDAY }))
  assert.equal(otherDate.observation?.repeat_of_observation_id, null)
  const otherPlace = await recordSimulation(db, tariffId, key("sim"), otherDestination(), observation())
  assert.equal(otherPlace.observation?.repeat_of_observation_id, null)
  const samePriceOtherPackage = await recordSimulation(db, tariffId, key("sim"), heavier(), observation())
  assert.notEqual(samePriceOtherPackage.observation?.scenario_key, original.scenario_key, "mismo importe, otro paquete: otro escenario")
  const otherAmount = await recordSimulation(db, tariffId, key("sim"), simulationPayload(), observation({ observedAmountCents: 1_200_000 }))
  assert.equal(otherAmount.observation?.repeat_of_observation_id, null)
  const otherSource = await recordSimulation(db, tariffId, key("sim"), simulationPayload(), observation({ source: "Sucursal Rosario 17 (mostrador)" }))
  assert.equal(otherSource.observation?.repeat_of_observation_id, null)

  // Conteos e historial: nada se modificó ni borró.
  const result = await query(db)
  assert.equal(result.total, 9)
  assert.deepEqual(result.repetitions, {
    total: 9,
    originals: 7,
    confirmedRepeats: 2,
    // Otra fuente con el mismo escenario, fecha e importe: se guarda, pero se señala como posible duplicado.
    possibleDuplicates: 1,
    scenarios: 3,
  })
  const flagged = result.rows.filter((row) => row.possible_duplicate === true)
  assert.deepEqual(flagged.map((row) => row.id), [otherSource.observation?.id])
  const stored = await db.query<{ r: Row }>("select to_jsonb(o) as r from correo_sim_observations o where id = $1", [original.id])
  assert.deepEqual(stored.rows[0].r, original, "la original queda intacta")
  await assert.rejects(db.query("update correo_sim_observations set repeat_of_observation_id = null where repeat_of_observation_id is not null"))
  await assert.rejects(db.query("delete from correo_sim_observations where id = $1", [original.id]))
})

test("métricas sobre todas las observaciones y ponderadas por escenario, sobre más de 2.000 registros", async () => {
  const { db, tariffId } = await ready()
  // 2.150 observaciones en 7 escenarios desbalanceados (un escenario concentra 2.000).
  await db.query(
    `insert into correo_sim_simulations (tariff_version_id, kind, quote_date, engine_version, simulation_mode, service, delivery_mode,
       origin_code, destination_province, destination_postal_code, destination_locality, zone_code, rate_rule_id, real_weight_g,
       volumetric_weight_g, billable_weight_g, volume_cm3, declared_value_cents, subtotal_cents, carrier_cost_cents,
       logistic_cost_cents, bonus_cents, customer_amount_cents, input, result, idempotency_key, request_hash, created_by)
     select $1, 'original', date '2026-12-21', 2, 'manual', 'paqar_clasico', 'home', 'ros-17', 'B',
       lpad((1900 + case when g <= 2000 then 0 else (g % 6) + 1 end)::text, 4, '0'), null, 'Z2', 'r2', 1000, null, 1000, 1000,
       0, 0, 1000000, 1000000, 0, 1000000, '{}', '{}', 'metric-sim-' || lpad(g::text, 6, '0'), 'x', $2
     from generate_series(1, 2150) g`,
    [tariffId, ADMIN],
  )
  await db.query(
    `insert into correo_sim_observations (simulation_id, observed_amount_cents, observed_on, source, estimated_cost_cents,
       difference_cents, deviation_bp, absorbed_cents, scenario_key, idempotency_key, request_hash, created_by)
     select s.id, obs.v, date '2026-12-01' - (g % 300), 'Sintético', s.carrier_cost_cents, s.carrier_cost_cents - obs.v,
       (sign(s.carrier_cost_cents - obs.v) * floor((abs(s.carrier_cost_cents - obs.v)::numeric * 20000 + obs.v) / (obs.v::numeric * 2)))::bigint,
       greatest(0, obs.v - s.customer_amount_cents), correo_sim_scenario_key(s), 'metric-obs-' || lpad(g::text, 6, '0'), 'x', $1
     from generate_series(1, 2150) g
     join correo_sim_simulations s on s.idempotency_key = 'metric-sim-' || lpad(g::text, 6, '0')
     cross join lateral (select 1000000 + case when g <= 2000 then 1000 else ((g * 7919) % 400001) - 200000 end as v) obs`,
    [ADMIN],
  )
  const rows = await db.query<{ scenario_key: string; difference_cents: string; deviation_bp: string }>(
    "select scenario_key, difference_cents, deviation_bp from correo_sim_observations",
  )
  assert.equal(rows.rows.length, 2150)
  const points = rows.rows.map((row) => ({ scenarioKey: row.scenario_key, differenceCents: Number(row.difference_cents), deviationBp: Number(row.deviation_bp), zoneCode: "Z2", service: "paqar_clasico" as const, deliveryMode: "home" as const }))

  const result = await query(db)
  assert.equal(result.total, 2150)
  assert.equal(result.rows.length, 200, "la página es acotada; las métricas no")
  assert.deepEqual(result.metrics, calibrationMetrics(points), "todas las observaciones")
  assert.deepEqual(result.weighted, weightedCalibrationMetrics(points), "ponderadas por escenario")
  assert.equal(result.weighted.scenarioCount, 7)
  assert.equal(result.repetitions.scenarios, 7)
  // El escenario de 2.000 observaciones domina la métrica simple y pesa 1/7 en la ponderada.
  assert.equal(result.metrics.meanAbsoluteErrorCents, calibrationMetrics(points).meanAbsoluteErrorCents)
  assert.notEqual(result.weighted.meanAbsoluteErrorCents, result.metrics.meanAbsoluteErrorCents)

  // Con filtro: ambas métricas sobre todo el subconjunto filtrado.
  const filtered = await query(db, { postalCode: "1900" })
  const subset = points.filter((_, index) => index < 2000)
  assert.equal(filtered.total, 2000)
  assert.deepEqual(filtered.weighted, weightedCalibrationMetrics(subset))
  assert.equal(filtered.weighted.scenarioCount, 1)
})

test("redondeo de métricas ponderadas: empates exactos y negativos coinciden con PostgreSQL", () => {
  const point = (scenarioKey: string, differenceCents: number, deviationBp: number) => ({ scenarioKey, differenceCents, deviationBp })
  // Escenario a: media 1,5 → 2; escenario b: media −2,5 → −3 (mitad alejándose de cero).
  const metrics = weightedCalibrationMetrics([point("a", 1, 1), point("a", 2, 2), point("b", -2, -2), point("b", -3, -3)])
  assert.deepEqual(metrics, { scenarioCount: 2, meanAbsoluteErrorCents: 3, meanAbsolutePercentErrorBp: 3, meanDeviationBp: -1 })
  assert.deepEqual(weightedCalibrationMetrics([]), { scenarioCount: 0, meanAbsoluteErrorCents: null, meanAbsolutePercentErrorBp: null, meanDeviationBp: null })
  // Importes extremos: aritmética exacta, sin pérdida de precisión.
  const huge = weightedCalibrationMetrics([point("a", 9_999_999_999, 99_999_999_990_000), point("a", 9_999_999_998, 99_999_999_980_000)])
  assert.equal(huge.meanAbsolutePercentErrorBp, 99_999_999_985_000)
})

test("historial (H-03): la RPC rechaza fechas, UUID, números, rangos y cursores inválidos antes de convertirlos", async () => {
  const { db } = await ready()
  const date = (value: string) => db.query<{ d: string | null }>("select public.correo_sim_date($1)::text as d", [value]).then((result) => result.rows[0].d)
  assert.equal(await date("2024-02-29"), "2024-02-29")
  for (const invalid of ["2026-99-99", "2026-02-30", "2025-02-29", "2026-13-01", "2026-00-10", "0000-01-01", "2026-1-01", "26-12-21"]) {
    await assert.rejects(date(invalid), /CORREO_SIM_INVALID_DATE/, invalid)
  }

  const invalidFilters: Row[] = [
    { from: "2026-99-99" },
    { to: "2026-02-30" },
    { from: "2026-12-21", to: "2026-12-01" },
    { tariffVersionId: "------------------------------------" },
    { tariffVersionId: "10000000-0000-4000-8000-00000000000" },
    { tariffVersionId: "1000000000004000800000000000000001" },
    { minWeightG: "abc" },
    { minWeightG: "-1" },
    { minWeightG: "99999999999999999999" },
    { minWeightG: 500, maxWeightG: 100 },
    { minVolumeCm3: "1e5" },
    { postalCode: "12345" },
    { provinceCode: "I" },
    { service: "otro" },
    { deliveryMode: "drone" },
    { desconocido: "x" },
    { locality: { nested: true } },
  ]
  for (const filters of invalidFilters) {
    await assert.rejects(query(db, filters), /CORREO_SIM_INVALID_(FILTERS|DATE)/, JSON.stringify(filters))
  }
  const invalidCursors: Row[] = [
    { observedOn: "2026-99-99", createdAt: "2026-12-21T10:00:00+00:00", id: ADMIN },
    { observedOn: "2026-12-21", createdAt: "2026-13-01T10:00:00+00:00", id: ADMIN },
    { observedOn: "2026-12-21", createdAt: "ayer", id: ADMIN },
    { observedOn: "2026-12-21", createdAt: "2026-12-21T10:00:00+00:00", id: ADMIN.slice(0, 30) },
    { observedOn: "2026-12-21", createdAt: "2026-12-21T10:00:00+00:00" },
    { observedOn: "2026-12-21", id: ADMIN },
  ]
  for (const cursor of invalidCursors) {
    await assert.rejects(query(db, {}, cursor), /CORREO_SIM_INVALID_(CURSOR|DATE)/, JSON.stringify(cursor))
  }

  // Válidos: siguen funcionando.
  const valid = await query(db, { from: "2024-02-29", to: "2026-12-31", minWeightG: 0, maxWeightG: 5000, tariffVersionId: ADMIN, locality: "Ñuñoa" }, { observedOn: "2026-12-21", createdAt: "2026-12-21T10:00:00.123456+00:00", id: ADMIN })
  assert.equal(valid.total, 0)
})
