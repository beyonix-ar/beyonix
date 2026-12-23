import { adminJson, RequestError } from "@/app/admin/sections/facturacion-manual/manual-invoice-client"
import type { OverviewResponse } from "@/lib/correo-argentino/simulator/api-types"
import { normalizePostalCode } from "@/lib/correo-argentino/simulator/zones"
import { parseMoneyAmount } from "@/lib/customer-credit"

export const SIM_API = "/api/admin/logistics/correo-argentino-simulator"

export { adminJson, RequestError }

/** Claves de idempotencia: única fuente en lib/correo-argentino/simulator/ids.ts (UUID v4, también en HTTP local). */
export { newIdempotencyKey } from "@/lib/correo-argentino/simulator/ids"

/** Tarifa con la que arrancan las pantallas: la vigente, la generada más reciente o la última modificada. */
export function defaultTariffId({ settings, tariffs }: OverviewResponse): string | null {
  const usable = tariffs.filter((tariff) => tariff.status !== "archived")
  return settings.activeTariffVersionId ?? (usable.find((tariff) => tariff.automatic) ?? usable[0] ?? tariffs[0])?.id ?? null
}

/** Provincia de un código postal que la tarifa asigna expresamente; null si no está o es ambiguo. */
export function provinceFromTariff({ tariffs }: OverviewResponse, tariffId: string, postalCode: string): string | null {
  const postal = normalizePostalCode(postalCode)
  const found = new Set(postal ? tariffs.find((tariff) => tariff.id === tariffId)?.postalCodes.filter((item) => item.postalCode === postal.postalCode).map((item) => item.provinceCode) : [])
  return found.size === 1 ? [...found][0] : null
}

export function errorMessage(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? error.message : fallback
}

const ARS = new Intl.NumberFormat("es-AR", { style: "currency", currency: "ARS", minimumFractionDigits: 0, maximumFractionDigits: 2 })
const NUMBER = new Intl.NumberFormat("es-AR", { maximumFractionDigits: 2 })

export const formatCents = (cents: number | null | undefined) => (cents == null ? "—" : ARS.format(cents / 100))
export const formatSignedCents = (cents: number) => `${cents > 0 ? "+" : cents < 0 ? "−" : ""}${ARS.format(Math.abs(cents) / 100)}`
export const formatNumber = (value: number | null | undefined) => (value == null ? "—" : NUMBER.format(value))
export const formatGrams = (grams: number | null | undefined) => (grams == null ? "—" : `${NUMBER.format(grams)} g`)
export const formatKg = (grams: number | null | undefined) => (grams == null ? "—" : `${NUMBER.format(grams / 1000)} kg`)
export const formatBp = (bp: number | null | undefined) => (bp == null ? "—" : `${NUMBER.format(bp / 100)} %`)
export const formatDate = (value: string | null | undefined) => {
  if (!value) return "—"
  const [year, month, day] = value.slice(0, 10).split("-")
  return `${day}/${month}/${year}`
}
export const formatDateTime = (value: string | null | undefined) =>
  value ? new Date(value).toLocaleString("es-AR", { timeZone: "America/Argentina/Buenos_Aires", dateStyle: "short", timeStyle: "short" }) : "—"

/** "$ 11.785", "11785,50" → centavos. Inválido o vacío → null (nunca se adivina un importe). */
export function pesosToCents(text: string): number | null {
  if (!text.trim()) return null
  const pesos = parseMoneyAmount(text)
  return pesos == null ? null : Math.round(pesos * 100)
}

export const centsToPesosInput = (cents: number | null | undefined) =>
  cents == null ? "" : new Intl.NumberFormat("es-AR", { maximumFractionDigits: 2, useGrouping: false }).format(cents / 100)

/** "3,33" → 333 bp. */
export function percentToBp(text: string): number | null {
  const normalized = text.trim().replace(",", ".")
  if (!normalized) return null
  if (!/^\d{1,5}(\.\d{1,2})?$/.test(normalized)) return null
  return Math.round(Number(normalized) * 100)
}

export const bpToPercentInput = (bp: number | null | undefined) => (bp == null ? "" : String(bp / 100).replace(".", ","))

/** Entero no negativo desde texto ("1.800" o "1800"). */
export function parseInteger(text: string): number | null {
  const normalized = text.trim().replace(/\./g, "")
  if (!/^\d{1,9}$/.test(normalized)) return null
  return Number(normalized)
}

/** Decimal positivo con coma o punto (cm). */
export function parseDecimal(text: string): number | null {
  const normalized = text.trim().replace(",", ".")
  if (!/^\d{1,4}(\.\d{1,2})?$/.test(normalized)) return null
  const value = Number(normalized)
  return value > 0 ? value : null
}

export const decimalInput = (value: number | null | undefined) => (value == null ? "" : String(value).replace(".", ","))
