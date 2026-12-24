import type { CarrierIssue } from "./carrier-issues.ts"
import { invalidConfig, strictBoolean, strictRecord } from "./parse.ts"

/**
 * Modalidades por transportista. Sólo guarda lo que no existía: el
 * interruptor general de Andreani sigue en `andreani_commercial`, el de Envío
 * BEYONIX en `local_delivery` y el comercial de Correo Argentino en
 * `shipping_carriers` (que hoy no se puede activar). `preview` habilita a
 * Correo únicamente en la vista previa administrativa.
 */
export interface CarrierModalities { home: boolean; branch: boolean }
export interface CarrierRules {
  schemaVersion: 1
  andreani: CarrierModalities
  correoArgentino: CarrierModalities & { preview: boolean }
}

export const DEFAULT_CARRIER_RULES: CarrierRules = {
  schemaVersion: 1,
  andreani: { home: true, branch: true },
  correoArgentino: { preview: false, home: true, branch: false },
}

export function parseCarrierRules(value: unknown): CarrierRules {
  const source = strictRecord(value, ["schemaVersion", "andreani", "correoArgentino"], "Transportistas")
  if (source.schemaVersion !== 1) invalidConfig("Transportistas: versión de datos desconocida.")
  const andreani = strictRecord(source.andreani, ["home", "branch"], "Andreani")
  const correo = strictRecord(source.correoArgentino, ["preview", "home", "branch"], "Correo Argentino")
  return {
    schemaVersion: 1,
    andreani: { home: strictBoolean(andreani.home, "Andreani"), branch: strictBoolean(andreani.branch, "Andreani") },
    correoArgentino: {
      preview: strictBoolean(correo.preview, "Correo Argentino"),
      home: strictBoolean(correo.home, "Correo Argentino"),
      branch: strictBoolean(correo.branch, "Correo Argentino"),
    },
  }
}

export type ShippingModality = "domicilio" | "sucursal"

/** ¿Esa modalidad del transportista está habilitada? Envío BEYONIX nunca tiene sucursal. */
export function isModalityEnabled(rules: CarrierRules, provider: "andreani" | "correo_argentino" | "beyonix", modality: ShippingModality) {
  if (provider === "beyonix") return modality === "domicilio"
  const carrier = provider === "andreani" ? rules.andreani : rules.correoArgentino
  return modality === "domicilio" ? carrier.home : carrier.branch
}

/** Lo que cada operador puede vender hoy; base de los estados y de la advertencia "sin modalidades". */
export interface CarrierFacts {
  andreaniEnabled: boolean
  andreaniConfigured: boolean
  localEnabled: boolean
  localHasPostalCodes: boolean
  localSuspended: boolean
  /** Correo Argentino habilitado comercialmente en el servidor (hoy, nunca fuera del laboratorio). */
  correoCommercial: boolean
  /** Hay un tarifario propio utilizable para la vista previa. */
  correoTariff: boolean
  /** Qué falta para que el simulador de Correo Argentino cotice; null si está listo. */
  correoIssue?: Extract<CarrierIssue, "simulator_disabled" | "no_tariff" | "invalid_tariff"> | null
}

export type CarrierStatus = "active" | "disabled" | "incomplete" | "simulation" | "unavailable" | "pending"
export const CARRIER_STATUS_LABELS: Record<CarrierStatus, string> = {
  active: "Activo",
  disabled: "Desactivado",
  incomplete: "Configuración incompleta",
  simulation: "Simulación administrativa",
  unavailable: "Temporalmente indisponible",
  pending: "Pendiente de integración",
}

export interface CarrierState { status: CarrierStatus; detail: string; issue?: CarrierIssue }

/** Que un interruptor esté encendido no alcanza para mostrar "Activo". */
export function describeCarriers(rules: CarrierRules, facts: CarrierFacts): Record<"andreani" | "correo_argentino" | "beyonix", CarrierState> {
  const state = (status: CarrierStatus, detail: string): CarrierState => ({ status, detail })
  const andreani = !facts.andreaniEnabled
    ? state("disabled", "No se ofrece en la tienda. Conserva credenciales, contrato y modalidades.")
    : !facts.andreaniConfigured
      ? state("incomplete", "Faltan datos de la integración: revisá la tarjeta Andreani en Configuración.")
      : !rules.andreani.home && !rules.andreani.branch
        ? state("incomplete", "Está activo pero sin ninguna modalidad habilitada.")
        : state("active", "Cotiza con su API y se vende en la tienda.")
  const correo = facts.correoCommercial
    ? state("active", "Habilitado en el laboratorio autorizado.")
    : !rules.correoArgentino.preview
      ? state("disabled", "No participa de la vista previa. No se vende en la tienda.")
      : !rules.correoArgentino.home
        ? state("pending", "La sucursal todavía no tiene tarifa verificada.")
        : !facts.correoTariff || facts.correoIssue === "no_tariff"
          ? { ...state("incomplete", "Falta elegir un tarifario vigente. No se vende en la tienda."), issue: "no_tariff" as const }
          : facts.correoIssue === "simulator_disabled"
            ? { ...state("incomplete", "El simulador está desactivado: no muestra precios en la vista previa."), issue: "simulator_disabled" as const }
            : facts.correoIssue === "invalid_tariff"
              ? { ...state("incomplete", "El tarifario vigente tiene errores que impiden cotizar."), issue: "invalid_tariff" as const }
              : state("simulation", "Listo para simular en la vista previa, con el tarifario experimental. No se vende.")
  const beyonix = !facts.localEnabled
    ? state("disabled", "No se ofrece en la tienda. Conserva cobertura, precio y calendario.")
    : !facts.localHasPostalCodes
      ? state("incomplete", "Falta cargar al menos un código postal.")
      : facts.localSuspended
        ? state("unavailable", "La cadetería está suspendida por ahora.")
        : state("active", "Se ofrece sólo en los códigos postales habilitados.")
  return { andreani, correo_argentino: correo, beyonix }
}

/** Modalidades que un cliente podría comprar con esa configuración (según cobertura). */
export function sellableModalities(rules: CarrierRules, facts: CarrierFacts): string[] {
  const states = describeCarriers(rules, facts)
  return [
    ...(states.andreani.status === "active" && rules.andreani.home ? ["Andreani a domicilio"] : []),
    ...(states.andreani.status === "active" && rules.andreani.branch ? ["Andreani en sucursal"] : []),
    ...(states.correo_argentino.status === "active" ? ["Correo Argentino"] : []),
    ...(states.beyonix.status === "active" ? ["Envío BEYONIX"] : []),
  ]
}
