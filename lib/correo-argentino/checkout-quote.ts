import "server-only"

import {
  declaredValueOf,
  loadCheckoutItems,
  normalizeCheckoutQuoteRequest,
  resolveCheckoutPackingUnits,
  type LoadedCheckoutQuoteItem,
} from "../andreani/checkout-quote.ts"
import { AndreaniError } from "../andreani/client.ts"
import type { AndreaniCheckoutQuoteRequest } from "../andreani/types.ts"
import type { QuoteFailureReason } from "../shipping/quote-failure.ts"
import type { ObserveStage } from "../shipping/quote-trace.ts"
import { createSharedRequests } from "../async/shared-requests.ts"
import { createAdminClient } from "../supabase/admin.ts"
import { calculateCartTotals } from "../cart/cart-totals.ts"
import type { CheckoutShippingQuoteOption, CheckoutShippingService } from "../cart/checkout-shipping.ts"
import { getSiteSettings } from "../site-settings.ts"
import { calculateCustomerShippingCost, type ShippingBonusSettings } from "../store-config.ts"
import { resolveCarrierAvailabilityContext, type LabAttestationReader } from "../shipping/carrier-availability.ts"
import { getCarrierUnavailableReason, getShippingCarriersSettings, type ShippingCarriersSettings } from "../shipping/carrier-settings.ts"
import { buildShippingPriceBreakdown, fromCents, markupPercentToBasisPoints } from "../shipping/shipping-pricing.ts"
import { getShippingQuoteSettings } from "../shipping/shipping-quote-settings.ts"
import { normalizeArgentineLocationKey } from "../validation/account-fields.ts"
import { createCorreoArgentinoClient, CorreoArgentinoError, resolveCorreoArgentinoConfig } from "./client.ts"
import { buildCorreoArgentinoSinglePackage, CorreoArgentinoPackagingError, type CorreoArgentinoSinglePackage } from "./packaging.ts"
import { toCorreoArgentinoProvinceCode } from "./provinces.ts"
import type { CorreoArgentinoAgency, CorreoArgentinoRateRequest, CorreoArgentinoRateResponse } from "./types.ts"

/**
 * Cotización de checkout con Correo Argentino (API MiCorreo /rates).
 *
 * Misma cadena de precio que Andreani (lib/andreani/checkout-quote.ts):
 * tarifa oficial → recargo logístico → redondeo a $10 → bonificación/envío
 * gratis (calculateCustomerShippingCost). Sin tarifa oficial no hay opción:
 * nunca se estima ni se completa un precio faltante.
 *
 * La cotización vale hasta `validTo` (informado por MiCorreo): el token que
 * firma el precio vence antes, así la orden nunca se confirma con una tarifa
 * vencida.
 */

export const CORREO_ARGENTINO_UNAVAILABLE_MESSAGE = "Este servicio de envío no está disponible para tu destino."
export const CORREO_ARGENTINO_DISABLED_MESSAGE = "Este servicio de envío no está disponible temporalmente."

const SERVICE_BY_PRODUCT = { CP: "clasico", EP: "expreso" } as const satisfies Record<"CP" | "EP", CheckoutShippingService>
const PROVIDER_CACHE_TTL_MS = 60_000
const PROVIDER_CACHE_MAX_ENTRIES = 200
/** Margen antes de `validTo`: la orden se crea con la tarifa todavía vigente. */
const VALIDITY_SAFETY_MS = 60_000

export interface CorreoArgentinoCheckoutBranch {
  /** Código de sucursal MiCorreo (p. ej. "B0107"). */
  id: string
  nombre: string
  direccion: string
  localidad: string | null
  codigoPostal: string | null
}

export interface CorreoArgentinoCheckoutOption extends CheckoutShippingQuoteOption {
  provider: "correo_argentino"
  service: CheckoutShippingService
  deliveryDays: { min: number | null; max: number | null }
  /** Instante (ms) hasta el que el precio firmado es válido. */
  validUntil: number
  branches?: CorreoArgentinoCheckoutBranch[]
}

type RatesAndAgencies = { rates: CorreoArgentinoRateResponse; agencies: CorreoArgentinoAgency[] }

export interface CorreoArgentinoCheckoutDependencies {
  /** Seguimiento técnico: mira cada paso sin modificarlo. */
  observeStage?: ObserveStage
  env?: NodeJS.ProcessEnv
  now?: () => number
  getCarrierSettings?: () => Promise<ShippingCarriersSettings>
  getShippingQuoteSettings?: () => Promise<{ logisticsMarkupPercent: number }>
  getShippingSettings?: () => Promise<Partial<ShippingBonusSettings>>
  loadItems?: (request: AndreaniCheckoutQuoteRequest) => Promise<LoadedCheckoutQuoteItem[]>
  quoteRates?: (input: CorreoArgentinoRateRequest, signal: AbortSignal) => Promise<CorreoArgentinoRateResponse>
  getAgencies?: (provinceCode: string, signal?: AbortSignal) => Promise<CorreoArgentinoAgency[]>
  /** Caché y consultas en curso separadas de las del checkout (simulador de Admin). */
  scope?: string
  /** Quien cotiza dejó de esperar. Lo compartido con otros sigue hasta que nadie lo necesite. */
  signal?: AbortSignal
  /** Sólo tests: constancia del laboratorio (por defecto, el archivo horneado en la imagen). */
  readLabAttestation?: LabAttestationReader
}

const providerCache = new Map<string, { expiresAt: number; data: RatesAndAgencies }>()
const pendingProviderCalls = createSharedRequests<RatesAndAgencies>()

export function resetCorreoArgentinoCheckoutQuoteStateForTests() {
  providerCache.clear()
  pendingProviderCalls.clear()
}

function unavailable(message = CORREO_ARGENTINO_UNAVAILABLE_MESSAGE, reason?: QuoteFailureReason): never {
  throw new CorreoArgentinoError("VALIDATION_ERROR", message, { reason })
}

/** CPA "B1842ZAB" → "1842"; CP "2000" → "2000". */
function postalDigits(value: string | null) {
  const match = /^(?:[A-Z])?(\d{4})/.exec(value?.trim().toUpperCase() ?? "")
  return match ? match[1] : null
}

/**
 * Sucursales para retiro del destino: activas, con entrega al cliente y del
 * mismo CP o la misma localidad. Sin coincidencias no se ofrece sucursal.
 */
export function selectCorreoArgentinoDestinationBranches(
  agencies: readonly CorreoArgentinoAgency[],
  destination: { cpDestino: string; localidad: string },
): CorreoArgentinoCheckoutBranch[] {
  const locality = normalizeArgentineLocationKey(destination.localidad)
  return agencies
    .filter((agency) => agency.services.pickupAvailability && (agency.status === null || agency.status.toUpperCase() === "ACTIVE"))
    .filter((agency) => {
      const city = [agency.address.locality, agency.address.city].map((value) => (value ? normalizeArgentineLocationKey(value) : ""))
      return postalDigits(agency.address.postalCode) === destination.cpDestino || city.includes(locality)
    })
    .map((agency) => ({
      id: agency.code.trim().toUpperCase(),
      nombre: agency.name,
      direccion: [[agency.address.streetName, agency.address.streetNumber].filter(Boolean).join(" "), agency.address.locality ?? agency.address.city]
        .filter(Boolean)
        .join(", "),
      localidad: agency.address.locality ?? agency.address.city,
      codigoPostal: agency.address.postalCode,
    }))
    .filter((branch) => /^[A-Z][A-Z0-9]{1,15}$/.test(branch.id))
    .sort((left, right) => left.nombre.localeCompare(right.nombre, "es"))
}

/**
 * Vigencia del precio firmado: hasta `validTo` (con margen) y nunca más de 30
 * minutos. Sin `validTo` válido la tarifa no se firma (null): no se supone
 * ninguna vigencia de respaldo.
 */
export function correoArgentinoQuoteValidUntil(validTo: string | null, now: number, maxTtlMs = 30 * 60 * 1000): number | null {
  if (!validTo || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/.test(validTo.trim())) return null
  const parsed = Date.parse(validTo.trim())
  if (!Number.isFinite(parsed)) return null
  return Math.min(now + maxTtlMs, parsed - VALIDITY_SAFETY_MS)
}

function toValidationError(error: unknown): never {
  if (error instanceof AndreaniError && error.code === "VALIDATION_ERROR") throw new CorreoArgentinoError("VALIDATION_ERROR", error.message, { reason: error.reason ?? undefined })
  if (error instanceof CorreoArgentinoPackagingError) throw new CorreoArgentinoError("VALIDATION_ERROR", error.message, { reason: error.code === "EMPTY_CART" ? "cart" : "packaging" })
  throw error
}

async function assertCorreoArgentinoEnabled(dependencies: CorreoArgentinoCheckoutDependencies, env: NodeJS.ProcessEnv) {
  const context = resolveCarrierAvailabilityContext(env, dependencies.readLabAttestation)
  const reason = getCarrierUnavailableReason("correo_argentino", context)
  const settings = await (dependencies.getCarrierSettings ?? (() => getShippingCarriersSettings(context, createAdminClient({ signal: dependencies.signal }))))()
  if (reason || !settings.correoArgentino.enabled) {
    throw new CorreoArgentinoError("CONFIGURATION_ERROR", CORREO_ARGENTINO_DISABLED_MESSAGE)
  }
}

export interface PublicCheckoutCarriers {
  primaryCarrier: "andreani" | "correo_argentino"
  correoArgentino: boolean
}

/**
 * Qué transportistas puede cotizar el checkout (sólo flags públicos). Sin
 * credenciales/autorización de entorno no lee la base; ante cualquier error
 * queda como antes: sólo Andreani (fail closed para Correo Argentino).
 */
export async function getPublicCheckoutCarriers(
  dependencies: Pick<CorreoArgentinoCheckoutDependencies, "env" | "getCarrierSettings" | "readLabAttestation" | "signal"> = {},
): Promise<PublicCheckoutCarriers> {
  const closed: PublicCheckoutCarriers = { primaryCarrier: "andreani", correoArgentino: false }
  const context = resolveCarrierAvailabilityContext(dependencies.env ?? process.env, dependencies.readLabAttestation)
  if (getCarrierUnavailableReason("correo_argentino", context)) return closed
  try {
    const settings = await (dependencies.getCarrierSettings ?? (() => getShippingCarriersSettings(context, createAdminClient({ signal: dependencies.signal }))))()
    if (!settings.correoArgentino.enabled) return closed
    return { primaryCarrier: settings.primaryCarrier === "correo_argentino" ? "correo_argentino" : "andreani", correoArgentino: true }
  } catch {
    return closed
  }
}

export async function quoteCorreoArgentinoCheckout(
  rawRequest: unknown,
  dependencies: CorreoArgentinoCheckoutDependencies = {},
): Promise<CorreoArgentinoCheckoutOption[]> {
  const env = dependencies.env ?? process.env
  const now = dependencies.now ?? Date.now
  await assertCorreoArgentinoEnabled(dependencies, env)

  let request: AndreaniCheckoutQuoteRequest
  try {
    request = normalizeCheckoutQuoteRequest(rawRequest)
  } catch (error) {
    toValidationError(error)
  }
  const provinceCode = toCorreoArgentinoProvinceCode(request.provincia) ?? unavailable()
  const config = resolveCorreoArgentinoConfig(env)
  const origin = config.originPostalCode ?? (() => {
    throw new CorreoArgentinoError("CONFIGURATION_ERROR", CORREO_ARGENTINO_DISABLED_MESSAGE)
  })()

  // Recargo y bonificación se leen frescos y estrictos: una falla corta la
  // cotización en vez de firmar un precio con valores supuestos.
  const { signal } = dependencies
  const [quoteSettings, shippingSettings, items] = await Promise.all([
    (dependencies.getShippingQuoteSettings ?? (() => getShippingQuoteSettings(createAdminClient({ signal }))))(),
    (dependencies.getShippingSettings ?? (async () => (await getSiteSettings({ fresh: true, admin: createAdminClient({ signal }) })).shipping))(),
    (dependencies.loadItems ?? ((input: AndreaniCheckoutQuoteRequest) => loadCheckoutItems(input, createAdminClient({ signal }))))(request).catch(toValidationError),
  ])
  if (items.length === 0) unavailable("El carrito no tiene datos suficientes para cotizar el envío.", "cart")
  const markupBasisPoints = markupPercentToBasisPoints(quoteSettings.logisticsMarkupPercent)

  let singlePackage: CorreoArgentinoSinglePackage
  try {
    singlePackage = buildCorreoArgentinoSinglePackage(resolveCheckoutPackingUnits(items))
  } catch (error) {
    toValidationError(error)
  }
  if (!(declaredValueOf(items) > 0)) unavailable("El carrito no tiene datos suficientes para cotizar el envío.", "cart")
  const productsTotal = calculateCartTotals(
    items.map((item) => ({ product: { id: item.product.id, precio: item.product.precio }, quantity: item.quantity })),
  ).productsTotal

  const quoteRates = dependencies.quoteRates ?? ((input: CorreoArgentinoRateRequest, shared: AbortSignal) => createCorreoArgentinoClient({ env, signal: shared }).quoteRates(input))
  const getAgencies = dependencies.getAgencies ??
    ((code: string, shared?: AbortSignal) => createCorreoArgentinoClient({ env, signal: shared }).getAgencies({ provinceCode: code, service: "pickup_availability" }))

  const rateRequest: CorreoArgentinoRateRequest = {
    postalCodeOrigin: origin,
    postalCodeDestination: request.cpDestino,
    // Sin deliveredType la API devuelve domicilio y sucursal en una sola llamada.
    dimensions: singlePackage.dimensions,
  }
  const key = JSON.stringify({ env: config.environment, customerId: config.customerId, rateRequest, provinceCode, scope: dependencies.scope })
  const cached = providerCache.get(key)
  let providerData: RatesAndAgencies
  if (cached && cached.expiresAt > now()) {
    providerData = cached.data
  } else {
    try {
      providerData = await pendingProviderCalls.run(key, async (shared) => {
        const tariff = quoteRates(rateRequest, shared), offices = getAgencies(provinceCode, shared)
        dependencies.observeStage?.("tariff", tariff)
        dependencies.observeStage?.("branches", offices)
        const [rates, agencies] = await Promise.all([tariff, offices.catch(() => [] as CorreoArgentinoAgency[])])
        return { rates, agencies }
      }, signal)
    } catch (error) {
      // 400/404/422: destino o paquete no admitido por MiCorreo.
      if (error instanceof CorreoArgentinoError && error.status !== null && [400, 404, 422].includes(error.status)) unavailable()
      throw error
    }
    if (providerCache.size >= PROVIDER_CACHE_MAX_ENTRIES) providerCache.delete(providerCache.keys().next().value!)
    providerCache.set(key, { expiresAt: now() + PROVIDER_CACHE_TTL_MS, data: providerData })
  }

  const validUntil = correoArgentinoQuoteValidUntil(providerData.rates.validTo, now())
  if (validUntil === null) unavailable()
  if (validUntil <= now()) unavailable("La cotización del envío venció. Volvé a cotizar.")
  const branches = selectCorreoArgentinoDestinationBranches(providerData.agencies, request)
  const estimate = singlePackage.estimate

  const options = providerData.rates.rates
    .filter((rate) => rate.price > 0)
    .filter((rate) => rate.deliveredType === "D" || branches.length > 0)
    .map((rate): CorreoArgentinoCheckoutOption => {
      const breakdown = buildShippingPriceBreakdown(rate.price, markupBasisPoints)
      const price = fromCents(breakdown.logisticsCents)
      const type = rate.deliveredType === "S" ? "sucursal" : "domicilio"
      return {
        provider: "correo_argentino",
        service: SERVICE_BY_PRODUCT[rate.productType],
        type,
        price,
        costCharged: calculateCustomerShippingCost(productsTotal, price, shippingSettings),
        pricing: {
          providerAmount: fromCents(breakdown.providerCents),
          markupPercent: breakdown.markupBasisPoints / 100,
          markupAmount: fromCents(breakdown.markupCents),
          roundingAmount: fromCents(breakdown.roundingCents),
        },
        estimate: {
          version: estimate.version,
          parcels: estimate.parcels.map(({ lengthCm, widthCm, heightCm, volumeCm3, weightKg }) => ({ lengthCm, widthCm, heightCm, volumeCm3, weightKg })),
          productsWeightKg: estimate.productsWeightKg,
          productsVolumeCm3: estimate.productsVolumeCm3,
        },
        deliveryDays: { min: rate.deliveryTimeMin, max: rate.deliveryTimeMax },
        validUntil,
        ...(type === "sucursal" ? { branches } : {}),
      }
    })
  // Una opción por modalidad y servicio (la API podría repetir un producto).
  const unique = new Map(options.map((option) => [`${option.type}:${option.service}`, option]))
  if (unique.size === 0) unavailable()
  return [...unique.values()]
}

/**
 * Sucursal elegida, reverificada en MiCorreo al crear la orden (nunca se
 * persiste el dato del navegador tal cual). Devuelve el snapshot a guardar.
 */
export async function resolveVerifiedCorreoArgentinoBranch(
  destination: { cpDestino: string; localidad: string; provincia: string },
  branchCode: string,
  dependencies: Pick<CorreoArgentinoCheckoutDependencies, "env" | "getAgencies"> = {},
) {
  const provinceCode = toCorreoArgentinoProvinceCode(destination.provincia)
  const code = branchCode.trim().toUpperCase()
  if (!provinceCode || !/^[A-Z][A-Z0-9]{1,15}$/.test(code)) unavailable("La sucursal elegida ya no está disponible. Elegí otra.")
  const getAgencies = dependencies.getAgencies ??
    ((province: string) => createCorreoArgentinoClient({ env: dependencies.env }).getAgencies({ provinceCode: province, service: "pickup_availability" }))
  const branch = selectCorreoArgentinoDestinationBranches(await getAgencies(provinceCode), destination).find((item) => item.id === code)
  if (!branch) unavailable("La sucursal elegida ya no está disponible. Elegí otra.")
  return { code: branch.id, name: branch.nombre, address: branch.direccion, locality: branch.localidad, postalCode: branch.codigoPostal }
}

export { assertCorreoArgentinoEnabled }
