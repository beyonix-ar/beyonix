import assert from "node:assert/strict"
import test from "node:test"

import {
  EMPTY_MANUAL,
  EMPTY_POLICY,
  initialSession,
  planSession,
  POLICY_LOSS,
  initialScenario,
  observationIsStale,
  planScenario,
  REFERENCE_CASE,
  referenceScenario,
  scenarioKind,
  type CatalogProductLike,
  type ScenarioAction,
  type ScenarioState,
} from "./scenario-state.ts"

const TODAY = "2026-12-21"

const lamp: CatalogProductLike = { id: 7, name: "Lámpara Ñandú", priceCents: 4_500_000, weightG: 900, lengthCm: 30, widthCm: 20, heightCm: 15, variants: [] }
const shirt: CatalogProductLike = {
  id: 9, name: "Remera", priceCents: 1_500_000, weightG: 200, lengthCm: 30, widthCm: 25, heightCm: 3,
  variants: [{ id: 91, name: "M", weightG: 210, lengthCm: 30, widthCm: 25, heightCm: 3 }, { id: 92, name: "XL", weightG: 260, lengthCm: 32, widthCm: 27, heightCm: 3 }],
}

/** Aplica acciones confirmando siempre (como si el administrador aceptara el diálogo). */
function run(state: ScenarioState, ...actions: ScenarioAction[]) {
  let current = state
  const losses: string[][] = []
  for (const action of actions) {
    const transition = planScenario(current, action, TODAY)
    losses.push(transition.losses)
    current = transition.state
  }
  return { state: current, losses }
}

const measured = () => run(initialScenario(TODAY),
  { type: "set_mode", mode: "manual" },
  { type: "set_destination", patch: { postalCode: "5000", provinceCode: "X" } },
  { type: "set_manual", field: "lengthCm", value: "40" },
  { type: "set_manual", field: "widthCm", value: "30" },
  { type: "set_manual", field: "heightCm", value: "20" },
  { type: "set_manual", field: "weightG", value: "2500" },
  { type: "set_manual", field: "declaredValue", value: "80000" },
  { type: "set_observation", patch: { amount: "15000" } },
).state

test("paquete medido → catálogo: se limpian medidas, peso y valor declarado manuales y la cotización observada; se pide confirmación", () => {
  const before = measured()
  assert.equal(scenarioKind(before), "physical_package")
  const transition = planScenario(before, { type: "add_item", product: lamp, variantId: null }, TODAY)
  assert.equal(transition.losses.length, 2, "medidas del paquete + cotización observada")
  const after = transition.state
  assert.equal(scenarioKind(after), "catalog")
  assert.equal(after.simulationMode, "automatic")
  assert.deepEqual(after.manual, EMPTY_MANUAL, "el valor declarado vuelve a salir del catálogo")
  assert.equal(after.observation.amount, "")
  // Se conserva lo compatible: destino.
  assert.equal(after.destination.postalCode, "5000")
  assert.equal(after.items.length, 1)
  // Cancelar = no aplicar: el estado original sigue intacto.
  assert.equal(before.manual.lengthCm, "40")
})

test("catálogo → paquete medido: quitar el último producto descarta lo hecho para ese contenido", () => {
  const catalog = run(initialScenario(TODAY), { type: "add_item", product: lamp, variantId: null }, { type: "set_mode", mode: "manual" }, { type: "set_manual", field: "weightG", value: "1500" }).state
  assert.equal(scenarioKind(catalog), "catalog_with_corrections")
  const transition = planScenario(catalog, { type: "remove_item", key: "7:-" }, TODAY)
  assert.equal(transition.losses.length, 1)
  assert.equal(transition.state.items.length, 0)
  assert.deepEqual(transition.state.manual, EMPTY_MANUAL, "una corrección de 1.500 g de la lámpara no es un paquete medido")
  assert.equal(scenarioKind(transition.state), "empty")
  assert.equal(transition.state.simulationMode, "manual", "queda en manual para cargar el paquete medido")
})

test("automática → manual no pierde nada; manual → automática descarta correcciones con confirmación", () => {
  const catalog = run(initialScenario(TODAY), { type: "add_item", product: lamp, variantId: null }).state
  const toManual = planScenario(catalog, { type: "set_mode", mode: "manual" }, TODAY)
  assert.deepEqual(toManual.losses, [])
  assert.equal(toManual.state.items.length, 1)

  const corrected = run(toManual.state, { type: "set_manual", field: "heightCm", value: "25" }).state
  const toAutomatic = planScenario(corrected, { type: "set_mode", mode: "automatic" }, TODAY)
  assert.equal(toAutomatic.losses.length, 1)
  assert.deepEqual(toAutomatic.state.manual, EMPTY_MANUAL)
  assert.equal(toAutomatic.state.items.length, 1, "los productos son compatibles y se conservan")
  // Manual sin datos → automática: sin confirmación.
  assert.deepEqual(planScenario(toManual.state, { type: "set_mode", mode: "automatic" }, TODAY).losses, [])
})

test("cualquier escenario → caso de referencia: reemplazo completo, sin acumulación; repetido no cambia nada", () => {
  const sources = [
    initialScenario(TODAY),
    measured(),
    run(initialScenario(TODAY), { type: "add_item", product: lamp, variantId: null }, { type: "add_item", product: shirt, variantId: 91 }).state,
    run(initialScenario(TODAY), { type: "add_item", product: lamp, variantId: null }, { type: "set_mode", mode: "manual" }, { type: "set_manual", field: "parcels", value: "2" }).state,
  ]
  const expected = referenceScenario(TODAY, "paqar_clasico")
  for (const source of sources) {
    const transition = planScenario(source, { type: "load_reference" }, TODAY)
    assert.deepEqual(transition.state, expected)
    assert.equal(transition.state.items.length, 0)
    assert.deepEqual(transition.state.manual, REFERENCE_CASE.manual)
    assert.equal(transition.state.observation.amount, "11785")
    assert.equal(observationIsStale(transition.state), false)
    assert.equal(transition.losses.length > 0, source !== sources[0], "sólo pregunta si había datos del administrador")
  }
  // Repetido: misma referencia, sin cambios ni confirmación.
  const again = planScenario(expected, { type: "load_reference" }, TODAY)
  assert.equal(again.state, expected)
  assert.deepEqual(again.losses, [])
  // Cambiar el servicio dentro del caso de referencia recarga los valores observados de ese servicio.
  const expreso = planScenario(expected, { type: "set_service", service: "paqar_expreso" }, TODAY).state
  assert.equal(expreso.observation.amount, "16211")
  assert.equal(expreso.observation.minDays, "1")
  assert.deepEqual(expreso, referenceScenario(TODAY, "paqar_expreso"))
})

test("cambio de variante y de cantidades: contenido nuevo, correcciones anteriores descartadas", () => {
  const base = run(initialScenario(TODAY), { type: "add_item", product: shirt, variantId: 91 }, { type: "set_mode", mode: "manual" }, { type: "set_manual", field: "weightG", value: "400" }).state
  const variant = planScenario(base, { type: "add_item", product: shirt, variantId: 92 }, TODAY)
  assert.equal(variant.losses.length, 1)
  assert.deepEqual(variant.state.items.map((item) => [item.key, item.weightG]), [["9:91", 210], ["9:92", 260]])
  assert.deepEqual(variant.state.manual, EMPTY_MANUAL)

  const more = planScenario(base, { type: "set_quantity", key: "9:91", quantity: 3 }, TODAY)
  assert.equal(more.state.items[0].quantity, 3)
  assert.deepEqual(more.state.manual, EMPTY_MANUAL)
  // Sumar el mismo producto aumenta la cantidad (sin duplicar filas); límites respetados.
  const twice = run(initialScenario(TODAY), { type: "add_item", product: lamp, variantId: null }, { type: "add_item", product: lamp, variantId: null }).state
  assert.deepEqual(twice.items.map((item) => item.quantity), [2])
  assert.equal(planScenario(twice, { type: "set_quantity", key: "7:-", quantity: 0 }, TODAY).state, twice)
  assert.equal(planScenario(twice, { type: "set_quantity", key: "7:-", quantity: 1000 }, TODAY).state, twice)
  // Variante inexistente: no hace nada.
  assert.equal(planScenario(twice, { type: "add_item", product: shirt, variantId: 999 }, TODAY).state, twice)
  // Costo unitario: no cambia el escenario de Correo ni pide confirmación.
  const cost = planScenario(base, { type: "set_unit_cost", key: "9:91", value: "1000" }, TODAY)
  assert.deepEqual(cost.losses, [])
  assert.equal(cost.state.manual.weightG, "400")
})

test("restablecer: vuelve al estado inicial (conserva el servicio) y pide confirmación sólo con datos", () => {
  const initial = initialScenario(TODAY)
  assert.equal(planScenario(initial, { type: "reset" }, TODAY).state, initial)
  const reset = planScenario(measured(), { type: "reset" }, TODAY)
  assert.equal(reset.losses.length, 1)
  assert.deepEqual(reset.state, initial)
  const expreso = run(initial, { type: "set_service", service: "paqar_expreso" }, { type: "add_item", product: lamp, variantId: null }, { type: "reset" }).state
  assert.equal(expreso.service, "paqar_expreso")
  assert.equal(expreso.items.length, 0)
})

test("cotización observada: sólo se compara y guarda en el escenario en que se cargó", () => {
  const withAmount = run(initialScenario(TODAY), { type: "add_item", product: lamp, variantId: null }, { type: "set_destination", patch: { postalCode: "1193" } }, { type: "set_observation", patch: { amount: "12000" } }).state
  assert.equal(observationIsStale(withAmount), false)
  const otherDestination = run(withAmount, { type: "set_destination", patch: { postalCode: "5000" } }).state
  assert.equal(observationIsStale(otherDestination), true, "otro destino: el importe observado ya no corresponde")
  const confirmed = run(otherDestination, { type: "confirm_observation_scenario" }).state
  assert.equal(observationIsStale(confirmed), false)
  const otherService = run(confirmed, { type: "set_service", service: "paqar_expreso" }).state
  assert.equal(observationIsStale(otherService), true)
  // Vaciar el importe quita la asociación.
  assert.equal(observationIsStale(run(otherService, { type: "set_observation", patch: { amount: "" } }).state), false)
})

test("F-01: cargar el caso de referencia o Nueva simulación restablece escenario y política experimental juntos", () => {
  const today = "2026-12-21"
  const clean = planSession(initialSession(today), { type: "load_reference" }, today)
  assert.deepEqual(clean.losses, [])
  assert.equal(clean.fresh, true)
  assert.deepEqual(clean.session.policy, EMPTY_POLICY)

  for (const field of Object.keys(EMPTY_POLICY) as Array<keyof typeof EMPTY_POLICY>) {
    // Desde una sesión limpia o desde el mismo caso de referencia ya cargado.
    for (const start of [initialSession(today), clean.session]) {
      const withPolicy = planSession(start, { type: "set_policy", field, value: "12" }, today).session
      assert.equal(withPolicy.policy[field], "12")
      const reference = planSession(withPolicy, { type: "load_reference" }, today)
      assert.ok(reference.losses.includes(POLICY_LOSS), `${field}: se avisa la pérdida de la política`)
      assert.deepEqual(reference.session, clean.session, `${field}: idéntico a una sesión limpia`)
      assert.equal(reference.fresh, true)
      const reset = planSession(withPolicy, { type: "reset" }, today)
      assert.deepEqual(reset.session.policy, EMPTY_POLICY)
    }
  }
  // Después de una simulación manual con política: escenario y política se reemplazan juntos.
  let manual = planSession(initialSession(today), { type: "set_mode", mode: "manual" }, today).session
  manual = planSession(manual, { type: "set_manual", field: "weightG", value: "8000" }, today).session
  manual = planSession(manual, { type: "set_policy", field: "freeThreshold", value: "50000" }, today).session
  const fromManual = planSession(manual, { type: "load_reference" }, today)
  assert.deepEqual(fromManual.session, clean.session)
  // Repetido sobre una sesión de referencia limpia: sin cambios ni confirmación.
  const again = planSession(clean.session, { type: "load_reference" }, today)
  assert.equal(again.session, clean.session)
  assert.deepEqual(again.losses, [])
  // set_policy idéntico: misma sesión (sin renders ni transiciones).
  assert.equal(planSession(clean.session, { type: "set_policy", field: "fixedBonus", value: "" }, today).session, clean.session)
})

test("traer el armado: reemplaza sin acumular, avisa sólo si se pierde algo cargado a mano y no arrastra el importe observado", () => {
  const draft = {
    tariffId: "t1", service: "paqar_clasico" as const, deliveryMode: "home" as const, destination: { provinceCode: "S", postalCode: "2000", locality: "ROSARIO" },
    items: [{ key: "7:-", productId: 7, variantId: null, name: lamp.name, priceCents: lamp.priceCents, weightG: 900, lengthCm: 30, widthCm: 20, heightCm: 15, quantity: 2, unitCost: "" }], dims: [32.5, 24, 30], weightG: 2100,
  }
  const first = planScenario(initialScenario(TODAY), { type: "load_package", draft }, TODAY)
  assert.deepEqual(first.losses, [])
  assert.equal(scenarioKind(first.state), "catalog_with_corrections")
  assert.deepEqual([first.state.manual.lengthCm, first.state.manual.weightG, first.state.destination.postalCode], ["32,5", "2100", "2000"])

  const again = planScenario(first.state, { type: "load_package", draft }, TODAY)
  assert.equal(again.state, first.state, "el mismo armado no cambia nada")
  const updated = planScenario(first.state, { type: "load_package", draft: { ...draft, weightG: 2500 } }, TODAY)
  assert.deepEqual(updated.losses, [], "un armado sin tocar se reemplaza sin preguntar")
  assert.equal(updated.state.items.length, 1)

  const { state: observed } = run(first.state, { type: "set_observation", patch: { amount: "9.041" } })
  const replaced = planScenario(observed, { type: "load_package", draft: { ...draft, weightG: 2500 } }, TODAY)
  assert.equal(replaced.losses.length, 1)
  assert.equal(replaced.state.observation.amount, "")
  const { state: edited } = run(first.state, { type: "set_quantity", key: "7:-", quantity: 3 })
  assert.equal(planScenario(edited, { type: "load_package", draft }, TODAY).losses.length, 1)
})

test("la página lee ?seccion= con definiciones que no son de cliente y no acepta valores inventados", async () => {
  const { readFile } = await import("node:fs/promises")
  const page = await readFile("app/admin/logistica/correo-argentino/page.tsx", "utf8")
  const source = /import \{ parsePlace \} from "@\/(.+)"/.exec(page)?.[1]
  assert.ok(source, "la página importa parsePlace")
  assert.doesNotMatch(await readFile(`${source}.ts`, "utf8"), /^\s*"use client"/m, "llamarla desde el servidor rompería la página")
  const { parsePlace } = await import("../../../app/admin/sections/logistica/correo-argentino/places.ts")
  assert.deepEqual(parsePlace("inventada"), parsePlace(undefined))
  assert.notDeepEqual(parsePlace("tarifas"), parsePlace(undefined))
})
