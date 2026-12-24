/**
 * Estado del escenario del simulador (pestaña Simulador), con transiciones
 * explícitas entre las modalidades:
 *
 *   - "empty": sin productos ni paquete medido.
 *   - "catalog": productos del catálogo, cálculo automático.
 *   - "catalog_with_corrections": productos del catálogo + correcciones manuales.
 *   - "physical_package": paquete físico medido (modo manual, sin productos).
 *   - Caso de referencia Rosario → CABA: un paquete físico medido con datos fijos.
 *
 * Reglas (H-01):
 *   - Toda transición devuelve el estado nuevo y la lista de datos cargados por
 *     el administrador que se pierden; la interfaz pide confirmación si no está vacía.
 *   - Cambiar el contenido (agregar, quitar, cantidad, variante) descarta las
 *     correcciones manuales: fueron hechas para otro contenido.
 *   - Pasar de paquete medido a catálogo descarta medidas, peso y valor declarado
 *     manuales: el valor declarado vuelve a salir del catálogo.
 *   - El caso de referencia reemplaza el escenario completo (nunca acumula).
 *   - La cotización observada queda asociada a la firma del escenario en que se
 *     cargó; si el escenario cambia, deja de poder guardarse hasta reconfirmarla.
 *   - El caso de referencia y "Nueva simulación" también restablecen la política
 *     comercial experimental (F-01): ver planSession.
 *
 * Módulo puro (sin React) para poder probar cada transición.
 */

import type { CorreoSimDeliveryMode, CorreoSimService } from "./types.ts"

export interface ScenarioItem {
  key: string
  productId: number
  variantId: number | null
  name: string
  priceCents: number
  weightG: number | null
  lengthCm: number | null
  widthCm: number | null
  heightCm: number | null
  quantity: number
  unitCost: string
}

export interface CatalogProductLike {
  id: number
  name: string
  priceCents: number
  weightG: number | null
  lengthCm: number | null
  widthCm: number | null
  heightCm: number | null
  variants: Array<{ id: number; name: string; weightG: number | null; lengthCm: number | null; widthCm: number | null; heightCm: number | null }>
}

export interface ManualFields {
  lengthCm: string
  widthCm: string
  heightCm: string
  weightG: string
  declaredValue: string
  parcels: string
}

export interface ObservationDraft {
  amount: string
  observedOn: string
  source: string
  notes: string
  minDays: string
  maxDays: string
  /** Firma del escenario en el que se cargó el importe observado (null: sin importe). */
  scenarioSignature: string | null
}

export interface ScenarioState {
  simulationMode: "automatic" | "manual"
  service: CorreoSimService
  deliveryMode: CorreoSimDeliveryMode
  destination: { provinceCode: string; postalCode: string; locality: string }
  items: ScenarioItem[]
  manual: ManualFields
  observation: ObservationDraft
  referenceCase: boolean
  /** Firma del escenario tal como se trajo del armado automático: mientras no cambie, reemplazarlo no pierde nada. */
  packageSignature?: string
}

/** Paquete ya calculado por el armado automático, con lo necesario para guardarlo o compararlo. */
export interface PackageDraft {
  tariffId: string
  service: CorreoSimService
  deliveryMode: CorreoSimDeliveryMode
  destination: ScenarioState["destination"]
  items: ScenarioItem[]
  dims: readonly number[]
  weightG: number
}

export type ScenarioKind = "empty" | "catalog" | "catalog_with_corrections" | "physical_package"

export const EMPTY_MANUAL: ManualFields = { lengthCm: "", widthCm: "", heightCm: "", weightG: "", declaredValue: "", parcels: "1" }
export const DEFAULT_SOURCE = "Cotizador MiCorreo"
export const MAX_ITEM_QUANTITY = 999

/** Caso real observado en MiCorreo el 21/12/2026 (Sucursal Rosario 17 → CABA 1193, domicilio). */
export const REFERENCE_CASE = {
  destination: { provinceCode: "C", postalCode: "1193", locality: "Ciudad Autónoma de Buenos Aires" },
  manual: { lengthCm: "30", widthCm: "30", heightCm: "16", weightG: "1800", declaredValue: "59000", parcels: "1" } satisfies ManualFields,
  observedOn: "2026-12-21",
  source: "Cotizador MiCorreo — Sucursal Rosario 17, sin retiro en origen",
  byService: {
    paqar_clasico: { amount: "11785", minDays: "2", maxDays: "5" },
    paqar_expreso: { amount: "16211", minDays: "1", maxDays: "3" },
  } satisfies Record<CorreoSimService, { amount: string; minDays: string; maxDays: string }>,
}

export type ScenarioAction =
  | { type: "add_item"; product: CatalogProductLike; variantId: number | null }
  | { type: "set_quantity"; key: string; quantity: number }
  | { type: "remove_item"; key: string }
  | { type: "set_unit_cost"; key: string; value: string }
  | { type: "set_mode"; mode: "automatic" | "manual" }
  | { type: "set_manual"; field: keyof ManualFields; value: string }
  | { type: "reset_manual" }
  | { type: "set_destination"; patch: Partial<ScenarioState["destination"]> }
  | { type: "set_service"; service: CorreoSimService }
  | { type: "set_delivery_mode"; deliveryMode: CorreoSimDeliveryMode }
  | { type: "set_observation"; patch: Partial<Omit<ObservationDraft, "scenarioSignature">> }
  | { type: "confirm_observation_scenario" }
  | { type: "load_reference" }
  | { type: "load_package"; draft: PackageDraft }
  | { type: "reset" }

export interface ScenarioTransition {
  state: ScenarioState
  /** Datos cargados por el administrador que la transición descarta. Vacío: aplicar sin preguntar. */
  losses: string[]
}

export function emptyObservation(today: string): ObservationDraft {
  return { amount: "", observedOn: today, source: DEFAULT_SOURCE, notes: "", minDays: "", maxDays: "", scenarioSignature: null }
}

export function initialScenario(today: string): ScenarioState {
  return {
    simulationMode: "automatic",
    service: "paqar_clasico",
    deliveryMode: "home",
    destination: { provinceCode: "C", postalCode: "", locality: "" },
    items: [],
    manual: { ...EMPTY_MANUAL },
    observation: emptyObservation(today),
    referenceCase: false,
  }
}

export function referenceScenario(today: string, service: CorreoSimService): ScenarioState {
  const base = initialScenario(today)
  const byService = REFERENCE_CASE.byService[service]
  const state: ScenarioState = {
    ...base,
    service,
    simulationMode: "manual",
    deliveryMode: "home",
    destination: { ...REFERENCE_CASE.destination },
    manual: { ...REFERENCE_CASE.manual },
    referenceCase: true,
    observation: {
      ...base.observation,
      amount: byService.amount,
      observedOn: REFERENCE_CASE.observedOn,
      source: REFERENCE_CASE.source,
      minDays: byService.minDays,
      maxDays: byService.maxDays,
    },
  }
  state.observation.scenarioSignature = scenarioSignature(state)
  return state
}

export const manualFilled = (manual: ManualFields) =>
  Boolean(manual.lengthCm.trim() || manual.widthCm.trim() || manual.heightCm.trim() || manual.weightG.trim() || manual.declaredValue.trim()) ||
  manual.parcels.trim() !== EMPTY_MANUAL.parcels

export const observationFilled = (observation: ObservationDraft) =>
  Boolean(observation.amount.trim() || observation.notes.trim() || observation.minDays.trim() || observation.maxDays.trim())

export function scenarioKind(state: Pick<ScenarioState, "simulationMode" | "items" | "manual">): ScenarioKind {
  if (state.items.length > 0) return state.simulationMode === "manual" && manualFilled(state.manual) ? "catalog_with_corrections" : "catalog"
  return state.simulationMode === "manual" && manualFilled(state.manual) ? "physical_package" : "empty"
}

/**
 * Firma de lo que define la cotización de Correo (no incluye costos unitarios
 * ni política comercial, que no cambian el importe de MiCorreo).
 */
export function scenarioSignature(state: ScenarioState): string {
  return JSON.stringify([
    state.simulationMode,
    state.service,
    state.deliveryMode,
    state.destination.provinceCode,
    state.destination.postalCode.trim().toUpperCase(),
    state.destination.locality.trim().toLowerCase(),
    state.items.map((item) => [item.key, item.quantity]),
    state.simulationMode === "manual" ? [state.manual.lengthCm, state.manual.widthCm, state.manual.heightCm, state.manual.weightG, state.manual.declaredValue, state.manual.parcels].map((value) => value.trim()) : null,
  ])
}

/** El importe observado se cargó para otro escenario. */
export function observationIsStale(state: ScenarioState): boolean {
  return Boolean(state.observation.amount.trim()) && state.observation.scenarioSignature !== scenarioSignature(state)
}

function isUserScenario(state: ScenarioState, today: string): boolean {
  const initial = initialScenario(today)
  return state.items.length > 0 || manualFilled(state.manual) || observationFilled(state.observation) ||
    state.destination.postalCode.trim() !== "" || state.destination.locality.trim() !== "" ||
    state.destination.provinceCode !== initial.destination.provinceCode
}

/** Contenido nuevo: descarta correcciones manuales y la cotización observada del contenido anterior. */
function withContent(state: ScenarioState, items: ScenarioItem[], today: string): ScenarioTransition {
  const losses: string[] = []
  const kind = scenarioKind(state)
  let next: ScenarioState = { ...state, items, referenceCase: false }
  if (kind === "physical_package") {
    losses.push("las medidas, el peso y el valor declarado del paquete físico medido (el valor declarado vuelve a salir del catálogo)")
    next = { ...next, simulationMode: "automatic", manual: { ...EMPTY_MANUAL } }
  } else if (kind === "catalog_with_corrections") {
    losses.push("las correcciones manuales de peso, medidas y valor declarado (eran para el contenido anterior)")
    next = { ...next, manual: { ...EMPTY_MANUAL } }
  } else if (manualFilled(state.manual)) {
    next = { ...next, manual: { ...EMPTY_MANUAL } }
  }
  if (observationFilled(state.observation)) {
    losses.push("la cotización observada cargada para el escenario anterior")
    next = { ...next, observation: emptyObservation(today) }
  }
  return { state: next, losses }
}

function itemFrom(product: CatalogProductLike, variantId: number | null): ScenarioItem | null {
  const variant = variantId == null ? null : product.variants.find((item) => item.id === variantId) ?? null
  if (variantId != null && !variant) return null
  const source = variant ?? product
  return {
    key: `${product.id}:${variantId ?? "-"}`,
    productId: product.id,
    variantId,
    name: variant ? `${product.name} — ${variant.name}` : product.name,
    priceCents: product.priceCents,
    weightG: source.weightG,
    lengthCm: source.lengthCm,
    widthCm: source.widthCm,
    heightCm: source.heightCm,
    quantity: 1,
    unitCost: "",
  }
}

export function planScenario(state: ScenarioState, action: ScenarioAction, today: string): ScenarioTransition {
  const same = { state, losses: [] }
  switch (action.type) {
    case "add_item": {
      const created = itemFrom(action.product, action.variantId)
      if (!created) return same
      const existing = state.items.find((item) => item.key === created.key)
      if (existing && existing.quantity >= MAX_ITEM_QUANTITY) return same
      const items = existing
        ? state.items.map((item) => (item.key === created.key ? { ...item, quantity: item.quantity + 1 } : item))
        : [...state.items, created]
      return withContent(state, items, today)
    }
    case "set_quantity": {
      const quantity = Math.trunc(action.quantity)
      const current = state.items.find((item) => item.key === action.key)
      if (!current || quantity === current.quantity || quantity < 1 || quantity > MAX_ITEM_QUANTITY) return same
      return withContent(state, state.items.map((item) => (item.key === action.key ? { ...item, quantity } : item)), today)
    }
    case "remove_item": {
      if (!state.items.some((item) => item.key === action.key)) return same
      return withContent(state, state.items.filter((item) => item.key !== action.key), today)
    }
    case "set_unit_cost":
      return { state: { ...state, items: state.items.map((item) => (item.key === action.key ? { ...item, unitCost: action.value } : item)) }, losses: [] }
    case "set_mode": {
      if (action.mode === state.simulationMode) return same
      if (action.mode === "manual") return { state: { ...state, simulationMode: "manual", referenceCase: false }, losses: [] }
      const losses: string[] = []
      let next: ScenarioState = { ...state, simulationMode: "automatic", manual: { ...EMPTY_MANUAL }, referenceCase: false }
      if (manualFilled(state.manual)) {
        losses.push(state.items.length === 0 ? "las medidas, el peso y el valor declarado del paquete físico medido" : "las correcciones manuales de peso, medidas y valor declarado")
        if (observationFilled(state.observation)) {
          losses.push("la cotización observada cargada para el escenario anterior")
          next = { ...next, observation: emptyObservation(today) }
        }
      }
      return { state: next, losses }
    }
    case "set_manual":
      return { state: { ...state, manual: { ...state.manual, [action.field]: action.value }, referenceCase: false }, losses: [] }
    case "reset_manual":
      return manualFilled(state.manual)
        ? { state: { ...state, manual: { ...EMPTY_MANUAL }, referenceCase: false }, losses: [state.items.length === 0 ? "las medidas y el peso del paquete físico medido" : "las correcciones manuales"] }
        : same
    case "set_destination":
      return { state: { ...state, destination: { ...state.destination, ...action.patch }, referenceCase: false }, losses: [] }
    case "set_service": {
      if (action.service === state.service) return same
      if (state.referenceCase) return { state: referenceScenario(today, action.service), losses: [] }
      return { state: { ...state, service: action.service }, losses: [] }
    }
    case "set_delivery_mode":
      return action.deliveryMode === state.deliveryMode ? same : { state: { ...state, deliveryMode: action.deliveryMode, referenceCase: false }, losses: [] }
    case "set_observation": {
      const observation = { ...state.observation, ...action.patch }
      // El importe queda asociado al escenario en que se escribe; vacío, sin asociación.
      if (action.patch.amount !== undefined) observation.scenarioSignature = action.patch.amount.trim() ? scenarioSignature(state) : null
      return { state: { ...state, observation }, losses: [] }
    }
    case "confirm_observation_scenario":
      return state.observation.amount.trim() ? { state: { ...state, observation: { ...state.observation, scenarioSignature: scenarioSignature(state) } }, losses: [] } : same
    case "load_reference": {
      const next = referenceScenario(today, state.service)
      if (JSON.stringify(next) === JSON.stringify(state)) return same
      return { state: next, losses: isUserScenario(state, today) ? ["el escenario actual (productos, medidas, destino y cotización observada)"] : [] }
    }
    case "load_package": {
      const { draft } = action
      const [lengthCm, widthCm, heightCm] = draft.dims.map((side) => String(side).replace(".", ","))
      const next: ScenarioState = {
        ...initialScenario(today), simulationMode: "manual", service: draft.service, deliveryMode: draft.deliveryMode, destination: { ...draft.destination },
        items: draft.items.map((item) => ({ ...item })), manual: { ...EMPTY_MANUAL, lengthCm, widthCm, heightCm, weightG: String(draft.weightG) },
      }
      next.packageSignature = scenarioSignature(next)
      const untouched = state.packageSignature === scenarioSignature(state)
      if (untouched && state.packageSignature === next.packageSignature) return same
      return { state: next, losses: observationFilled(state.observation) || (isUserScenario(state, today) && !untouched) ? ["el escenario actual (productos, medidas, destino y cotización observada)"] : [] }
    }
    case "reset": {
      const next = { ...initialScenario(today), service: state.service }
      if (JSON.stringify(next) === JSON.stringify(state)) return same
      return { state: next, losses: isUserScenario(state, today) ? ["todos los datos de la simulación actual (productos, medidas, destino y cotización observada)"] : [] }
    }
  }
}

/**
 * Política comercial experimental de la simulación (bonificaciones, umbral de
 * gratuidad, márgenes, mínimos, comisiones, costos y rentabilidad). Es sólo un
 * parámetro de esta simulación: no toca ninguna política real.
 */
export const EMPTY_POLICY = {
  fixedBonus: "", percentBonus: "", maxBonus: "", freeThreshold: "", safetyMargin: "",
  minCharge: "", maxProfitShare: "", commissions: "", packagingCost: "", discounts: "",
}
export type PolicyState = typeof EMPTY_POLICY
export type PolicyField = keyof PolicyState

/** Escenario + política experimental: se cambian juntos para evitar actualizaciones parciales (F-01). */
export interface SimulationSession {
  scenario: ScenarioState
  policy: PolicyState
}

export type SessionAction = ScenarioAction | { type: "set_policy"; field: PolicyField; value: string }

export interface SessionTransition {
  session: SimulationSession
  losses: string[]
  /** La transición inicia un escenario limpio: resultados, avisos y guardados anteriores dejan de valer. */
  fresh: boolean
}

export const POLICY_LOSS = "los parámetros de la política comercial experimental (bonificaciones, umbral de envío gratis, márgenes, mínimos, comisiones, costos y rentabilidad)"

export const policyFilled = (policy: PolicyState) => Object.values(policy).some((value) => value.trim() !== "")

export function initialSession(today: string): SimulationSession {
  return { scenario: initialScenario(today), policy: EMPTY_POLICY }
}

/**
 * Transición única de la pestaña Simulador. El caso de referencia y "Nueva
 * simulación" reemplazan el escenario Y la política experimental: el
 * resultado es idéntico al de una sesión limpia, sin importar lo hecho antes.
 * Devuelve la misma sesión si no cambia nada.
 */
export function planSession(session: SimulationSession, action: SessionAction, today: string): SessionTransition {
  if (action.type === "set_policy") {
    if (session.policy[action.field] === action.value) return { session, losses: [], fresh: false }
    return { session: { ...session, policy: { ...session.policy, [action.field]: action.value } }, losses: [], fresh: false }
  }
  const scenario = planScenario(session.scenario, action, today)
  if (action.type === "load_reference" || action.type === "reset") {
    const clearsPolicy = policyFilled(session.policy)
    if (scenario.state === session.scenario && !clearsPolicy) return { session, losses: [], fresh: false }
    // planScenario devuelve el mismo estado si ya era el de referencia/limpio; aun así se limpia la política.
    const losses = clearsPolicy ? [...scenario.losses, POLICY_LOSS] : scenario.losses
    return { session: { scenario: scenario.state, policy: EMPTY_POLICY }, losses, fresh: true }
  }
  if (scenario.state === session.scenario) return { session, losses: [], fresh: false }
  return { session: { ...session, scenario: scenario.state }, losses: scenario.losses, fresh: false }
}
