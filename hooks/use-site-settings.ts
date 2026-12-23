"use client"

import { useEffect, useState } from "react"

import {
  DEFAULT_CUSTOMER_CREDIT_PAYMENT_SETTINGS,
  DEFAULT_INSTALLMENTS_FINANCING_SETTINGS,
  DEFAULT_PRICING_SETTINGS,
  DEFAULT_STOCK_SETTINGS,
  type CustomerCreditPaymentSettings,
  type InstallmentsFinancingSettings,
  type PricingSettings,
  type StockSettings,
} from "@/lib/site-settings"
import { DEFAULT_SHIPPING_SETTINGS, type ShippingBonusSettings } from "@/lib/store-config"
import { diffCommercialSettings } from "@/lib/cart/cart-catalog-refresh"
import type { PublicInterestFreeOffer } from "@/lib/pricing/interest-free-communication"
import {
  DEFAULT_FINANCED_PRICE_POLICY,
  isFinancedPricePolicy,
  type FinancedPricePolicy,
} from "@/lib/pricing/financed-price-policy"
import type { PublicLocalDeliverySettings } from "@/lib/shipping/local-delivery"
import type { PublicShippingExperience } from "@/lib/shipping/multicarrier/storefront"

interface SiteSettingsResponse {
  settings?: {
    shipping?: ShippingBonusSettings
    customerCreditPayments?: CustomerCreditPaymentSettings
    stock?: StockSettings
    installmentsFinancing?: InstallmentsFinancingSettings
    pricing?: PricingSettings
    interestFreeOffer?: PublicInterestFreeOffer | null
    financedPricePolicy?: FinancedPricePolicy
    localDelivery?: PublicLocalDeliverySettings
    checkoutCarriers?: PublicCheckoutCarriers
    shippingExperience?: PublicShippingExperience
  }
}

/** Transportistas cotizables en el checkout (sólo flags públicos; el servidor revalida al cotizar y al crear la orden). */
export interface PublicCheckoutCarriers {
  primaryCarrier: "andreani" | "correo_argentino"
  correoArgentino: boolean
}

const ANDREANI_ONLY_CHECKOUT_CARRIERS: PublicCheckoutCarriers = { primaryCarrier: "andreani", correoArgentino: false }

function normalizePublicCheckoutCarriers(value: PublicCheckoutCarriers | undefined): PublicCheckoutCarriers {
  if (!value || value.correoArgentino !== true) return ANDREANI_ONLY_CHECKOUT_CARRIERS
  return { primaryCarrier: value.primaryCarrier === "correo_argentino" ? "correo_argentino" : "andreani", correoArgentino: true }
}

// Varios componentes de una misma pantalla (ej. checkout + resumen del
// carrito) usan este hook a la vez. Sin este cache compartido, cada
// montaje dispara su propio fetch a /api/store/settings duplicando la
// misma llamada en la misma carga de página.
const SETTINGS_CACHE_TTL_MS = 15_000
let sharedSettingsRequest: Promise<SiteSettingsResponse> | null = null
let sharedSettingsGeneration = 0
let sharedSettingsCache: {
  data: SiteSettingsResponse
  at: number
} | null = null

let lastSettingsData: SiteSettingsResponse | null = null

type SiteSettingsListener = (data: SiteSettingsResponse) => void
const siteSettingsListeners = new Set<SiteSettingsListener>()

export function invalidateSiteSettingsClientCache() {
  sharedSettingsGeneration += 1
  sharedSettingsCache = null
  sharedSettingsRequest = null
}

/**
 * Relee la configuración ignorando la caché de 15 s y la propaga a TODOS los
 * `useSiteSettings` montados (checkout, resumen del carrito, etc.). Usado por
 * el refresco comercial de carrito/checkout; es sólo UX -- los cobros
 * siempre releen la configuración server-side.
 */
export async function refreshSiteSettings() {
  const previous = lastSettingsData
  invalidateSiteSettingsClientCache()
  const data = await fetchSiteSettings()
  // Los hooks montados reciben cualquier diferencia (incluida la primera
  // lectura); sin diferencias no se notifica y nada se re-renderiza.
  if (JSON.stringify(previous ?? null) !== JSON.stringify(data)) {
    for (const listener of siteSettingsListeners) listener(data)
  }
  // Para el aviso al cliente sólo cuenta un cambio comercial real contra una
  // lectura anterior válida: la primera carga (previous === null) es la base.
  const { changed, shippingChanged, otherChanged } = diffCommercialSettings(previous?.settings, data.settings)
  return { data, changed, shippingChanged, otherChanged }
}

function fetchSiteSettings() {
  if (
    sharedSettingsCache &&
    Date.now() - sharedSettingsCache.at < SETTINGS_CACHE_TTL_MS
  ) {
    return Promise.resolve(sharedSettingsCache.data)
  }

  if (sharedSettingsRequest) {
    return sharedSettingsRequest
  }

  const requestGeneration = sharedSettingsGeneration
  const request = fetch("/api/store/settings", { cache: "no-store" })
    .then((response) => {
      if (!response.ok) {
        throw new Error("No se pudo cargar la configuración del sitio.")
      }
      return response.json() as Promise<SiteSettingsResponse>
    })
    .then((data) => {
      if (requestGeneration === sharedSettingsGeneration) {
        sharedSettingsCache = { data, at: Date.now() }
      }
      lastSettingsData = data
      return data
    })
    .finally(() => {
      if (sharedSettingsRequest === request) {
        sharedSettingsRequest = null
      }
    })

  sharedSettingsRequest = request
  return request
}

export function useSiteSettings() {
  const [shipping, setShipping] = useState<ShippingBonusSettings>(
    DEFAULT_SHIPPING_SETTINGS,
  )
  const [loading, setLoading] = useState(true)
  const [customerCreditPayments, setCustomerCreditPayments] =
    useState<CustomerCreditPaymentSettings>(
      DEFAULT_CUSTOMER_CREDIT_PAYMENT_SETTINGS,
    )
  const [stock, setStock] = useState<StockSettings>(DEFAULT_STOCK_SETTINGS)
  const [installmentsFinancing, setInstallmentsFinancing] =
    useState<InstallmentsFinancingSettings>(
      DEFAULT_INSTALLMENTS_FINANCING_SETTINGS,
    )
  const [pricing, setPricing] = useState<PricingSettings>(DEFAULT_PRICING_SETTINGS)
  // Comunicación global de cuotas sin interés: sin dato confirmado, nada.
  const [interestFreeOffer, setInterestFreeOffer] = useState<PublicInterestFreeOffer | null>(null)
  // Sólo informativo en el cliente: el servidor recalcula con la política vigente.
  const [financedPricePolicy, setFinancedPricePolicy] = useState<FinancedPricePolicy>(DEFAULT_FINANCED_PRICE_POLICY)
  // Envío BEYONIX: sin configuración leída no se ofrece (el servidor revalida igual).
  const [localDelivery, setLocalDelivery] = useState<PublicLocalDeliverySettings | null>(null)
  const [checkoutCarriers, setCheckoutCarriers] = useState<PublicCheckoutCarriers>(ANDREANI_ONLY_CHECKOUT_CARRIERS)
  // Selector multitransporte: null mientras sus banderas estén apagadas.
  const [shippingExperience, setShippingExperience] = useState<PublicShippingExperience | null>(null)

  useEffect(() => {
    let active = true

    const applySettings = (data: SiteSettingsResponse) => {
      if (!active) return
      if (data.settings?.shipping) {
        setShipping(data.settings.shipping)
      }
      if (data.settings?.customerCreditPayments) {
        setCustomerCreditPayments(data.settings.customerCreditPayments)
      }
      if (data.settings?.stock) {
        setStock(data.settings.stock)
      }
      if (data.settings?.installmentsFinancing) {
        setInstallmentsFinancing(data.settings.installmentsFinancing)
      }
      if (data.settings?.pricing) {
        setPricing(data.settings.pricing)
      }
      setInterestFreeOffer(data.settings?.interestFreeOffer ?? null)
      setFinancedPricePolicy(
        isFinancedPricePolicy(data.settings?.financedPricePolicy)
          ? data.settings.financedPricePolicy
          : DEFAULT_FINANCED_PRICE_POLICY,
      )
      const experience = data.settings?.shippingExperience ?? null
      setShippingExperience(experience)
      setLocalDelivery(experience?.localSuspended ? null : data.settings?.localDelivery ?? null)
      setCheckoutCarriers((current) => {
        const next = normalizePublicCheckoutCarriers(data.settings?.checkoutCarriers)
        return current.primaryCarrier === next.primaryCarrier && current.correoArgentino === next.correoArgentino ? current : next
      })
    }

    siteSettingsListeners.add(applySettings)

    fetchSiteSettings()
      .then(applySettings)
      .catch(() => {
        if (!active) return
        setShipping(DEFAULT_SHIPPING_SETTINGS)
        setCustomerCreditPayments(DEFAULT_CUSTOMER_CREDIT_PAYMENT_SETTINGS)
        setStock(DEFAULT_STOCK_SETTINGS)
        setInstallmentsFinancing(DEFAULT_INSTALLMENTS_FINANCING_SETTINGS)
        setPricing(DEFAULT_PRICING_SETTINGS)
        setInterestFreeOffer(null)
        setLocalDelivery(null)
        setShippingExperience(null)
        setCheckoutCarriers(ANDREANI_ONLY_CHECKOUT_CARRIERS)
      })
      .finally(() => {
        if (active) setLoading(false)
      })

    return () => {
      active = false
      siteSettingsListeners.delete(applySettings)
    }
  }, [])

  return {
    loading,
    shipping,
    customerCreditPayments,
    stock,
    installmentsFinancing,
    pricing,
    interestFreeOffer,
    financedPricePolicy,
    localDelivery,
    checkoutCarriers,
    shippingExperience,
  }
}
