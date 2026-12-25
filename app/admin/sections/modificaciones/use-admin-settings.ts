"use client"

import { useCallback, useEffect, useState } from "react"

import { invalidateSiteSettingsClientCache } from "@/hooks/use-site-settings"
import type { ShippingCarriersOverview, ShippingCarriersSettings } from "@/lib/shipping/carrier-settings"
import { DEFAULT_LOCAL_DELIVERY_SETTINGS, type LocalDeliverySettings } from "@/lib/shipping/local-delivery"
import { DEFAULT_SHIPPING_QUOTE_SETTINGS, type ShippingQuoteSettings } from "@/lib/shipping/shipping-quote-settings"
import {
  DEFAULT_CUSTOMER_CREDIT_PAYMENT_SETTINGS,
  DEFAULT_PRICING_SETTINGS,
  DEFAULT_STOCK_SETTINGS,
  type CustomerCreditPaymentSettings,
  type MercadoPagoCostsOverview,
  type PricingSettings,
  type StockSettings,
} from "@/lib/site-settings"
import { DEFAULT_SHIPPING_SETTINGS, type ShippingBonusSettings } from "@/lib/store-config"
import { supabase } from "@/lib/supabase/client"
import type { ConfigFeedback } from "./config-ui"

interface AdminSettings {
  shipping: ShippingBonusSettings
  customerCreditPayments: CustomerCreditPaymentSettings
  stock: StockSettings
  pricing: PricingSettings
}

/** Versión leída de cada bloque de envíos: el guardado se rechaza si otra persona lo cambió. */
type Version = string | null | undefined
type VersionedBlock = "shipping" | "shippingQuote" | "shippingCarriers"

interface SettingsResponse {
  settings?: Partial<AdminSettings>
  mercadoPagoCosts?: MercadoPagoCostsOverview
  /** Interno: nunca forma parte de la configuración pública. */
  shippingQuote?: ShippingQuoteSettings
  /** Incluye el costo interno por entrega (sólo Admin). */
  localDelivery?: LocalDeliverySettings
  localDeliveryVersion?: string | null
  /** Transportistas: principal, estado y disponibilidad (sólo Admin). */
  shippingCarriers?: ShippingCarriersOverview
  versions?: Partial<Record<VersionedBlock, string | null>>
  code?: string
  error?: string
}

interface SettingsPatch {
  shipping?: ShippingBonusSettings
  customerCreditPayments?: CustomerCreditPaymentSettings
  stock?: StockSettings
  pricing?: PricingSettings
  shippingQuote?: ShippingQuoteSettings
  localDelivery?: LocalDeliverySettings
  /** Obligatoria con cada bloque de envíos: sin ella el servidor no guarda. */
  localDeliveryVersion?: Version
  shippingCarriers?: ShippingCarriersSettings
  versions?: Partial<Record<VersionedBlock, Version>>
}

const SECTION_IDS = ["stock", "shipping", "shippingQuote", "localDelivery", "shippingCarriers", "pricing", "customerCredit"] as const
type SectionId = (typeof SECTION_IDS)[number]

const DEFAULT_ADMIN_SETTINGS: AdminSettings = {
  shipping: DEFAULT_SHIPPING_SETTINGS,
  customerCreditPayments: DEFAULT_CUSTOMER_CREDIT_PAYMENT_SETTINGS,
  stock: DEFAULT_STOCK_SETTINGS,
  pricing: DEFAULT_PRICING_SETTINGS,
}

const SAVED_MESSAGE = "Guardado correctamente. Los textos y cálculos ya usan estos valores."
const CONFLICT_CODES = new Set(["LOCAL_DELIVERY_CHANGED", "SETTINGS_CHANGED"])
const VERSION_REQUIRED = "SETTINGS_VERSION_REQUIRED"

async function getAccessToken() {
  const { data: { session } } = await supabase.auth.getSession()
  return session?.access_token ?? null
}

async function request(token: string, init: RequestInit = {}) {
  const response = await fetch("/api/admin/settings", {
    ...init,
    signal: AbortSignal.timeout(25_000),
    headers: { Authorization: `Bearer ${token}`, ...(init.body ? { "Content-Type": "application/json" } : {}) },
  })
  const data = (await response.json()) as SettingsResponse
  return { ok: response.ok && Boolean(data.settings?.shipping), data }
}

/**
 * Configuración de la tienda (`/api/admin/settings`): cada bloque se guarda
 * solo. La usan Configuración y Logística → Transportistas, cada una con sus
 * propios bloques.
 */
export function useAdminSettings() {
  const [settings, setSettings] = useState<AdminSettings>(DEFAULT_ADMIN_SETTINGS)
  const [mercadoPagoCosts, setMercadoPagoCosts] = useState<MercadoPagoCostsOverview | null>(null)
  const [shippingQuote, setShippingQuote] = useState<ShippingQuoteSettings>(DEFAULT_SHIPPING_QUOTE_SETTINGS)
  const [localDelivery, setLocalDelivery] = useState<LocalDeliverySettings>(DEFAULT_LOCAL_DELIVERY_SETTINGS)
  const [localDeliveryVersion, setLocalDeliveryVersion] = useState<Version>(undefined)
  const [shippingCarriers, setShippingCarriers] = useState<ShippingCarriersOverview | null>(null)
  const [versions, setVersions] = useState<Partial<Record<VersionedBlock, string | null>>>({})
  const [loading, setLoading] = useState(true)
  const [loaded, setLoaded] = useState(false)
  const [loadError, setLoadError] = useState("")
  const [savingSection, setSavingSection] = useState<SectionId | null>(null)
  const [feedback, setFeedback] = useState<Partial<Record<SectionId, ConfigFeedback>>>({})
  // Cada bloque edita un borrador propio. Al cargar o guardar ESE bloque se
  // reinicia con lo que confirmó el server; si los valores llegan por otro
  // guardado, useConfigEditing los sincroniza o muestra el conflicto.
  const [revisions, setRevisions] = useState(() => Object.fromEntries(SECTION_IDS.map((id) => [id, 0])) as Record<SectionId, number>)

  const bump = (ids: readonly SectionId[]) =>
    setRevisions((current) => ({ ...current, ...Object.fromEntries(ids.map((id) => [id, current[id] + 1])) }))

  const apply = (data: SettingsResponse) => {
    setSettings({ ...DEFAULT_ADMIN_SETTINGS, ...data.settings })
    if (data.mercadoPagoCosts) setMercadoPagoCosts(data.mercadoPagoCosts)
    if (data.shippingQuote) setShippingQuote(data.shippingQuote)
    if (data.localDelivery) {
      setLocalDelivery(data.localDelivery)
      setLocalDeliveryVersion(data.localDeliveryVersion)
    }
    if (data.shippingCarriers) setShippingCarriers(data.shippingCarriers)
    setVersions(data.versions ?? {})
  }

  const load = useCallback(async () => {
    setLoading(true)
    setLoaded(false)
    setLoadError("")
    try {
      const token = await getAccessToken()
      if (!token) {
        setLoadError("No se pudo validar la sesión.")
        return
      }
      const { ok, data } = await request(token)
      if (!ok) {
        setLoadError(data.error ?? "No se pudo cargar la configuración.")
        return
      }
      apply(data)
      setFeedback({})
      bump(SECTION_IDS)
      setLoaded(true)
    } catch {
      setLoadError("No se pudo cargar la configuración. Revisá la conexión y reintentá.")
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { void load() }, [load])

  /** Valores actuales sin tocar los borradores abiertos. */
  const refresh = useCallback(async (): Promise<boolean> => {
    try {
      const token = await getAccessToken()
      if (!token) return false
      const { ok, data } = await request(token)
      if (ok) apply(data)
      return ok
    } catch {
      return false
    }
  }, [])

  /** true = guardado. El resultado queda además en `feedback` de ese bloque. */
  const save = async (section: SectionId, patch: SettingsPatch): Promise<boolean> => {
    if (!loaded || loading || savingSection) return false
    const answer = (tone: ConfigFeedback["tone"], text: string) => setFeedback((current) => ({ ...current, [section]: { tone, text } }))
    setSavingSection(section)
    setFeedback((current) => ({ ...current, [section]: undefined }))
    try {
      const token = await getAccessToken()
      if (!token) {
        answer("danger", "No se pudo validar la sesión.")
        return false
      }
      const { ok, data } = await request(token, { method: "PATCH", body: JSON.stringify(patch) })
      if (!ok) {
        // Se abrió sin versión (contra un servidor anterior): se traen valores y versión, y el borrador queda para volver a confirmarlo.
        if (data.code === VERSION_REQUIRED && await refresh()) {
          answer("danger", "No se guardó nada: faltaba comprobar los valores actuales. Tu borrador sigue acá: revisalos y volvé a guardar.")
          return false
        }
        // Rechazo por versión: el borrador queda y se traen los valores actuales para compararlos.
        answer("danger", !data.code || !CONFLICT_CODES.has(data.code)
          ? data.error ?? "Error al guardar este bloque."
          : await refresh()
            ? "Cambios realizados desde otra sesión: otra persona cambió este bloque mientras editabas. No se guardó nada: revisá los valores actuales y volvé a guardar."
            : "Cambios realizados desde otra sesión: otra persona cambió este bloque mientras editabas y no pudimos traer los valores actuales. No se guardó nada y tu borrador sigue acá: volvé a intentar.")
        return false
      }
      invalidateSiteSettingsClientCache()
      apply(data)
      bump([section])
      answer("success", SAVED_MESSAGE)
      return true
    } catch {
      answer("danger", "No se pudo confirmar el guardado. Recargá la configuración para comprobar los valores antes de reintentar.")
      return false
    } finally {
      setSavingSection(null)
    }
  }

  const sectionProps = (section: SectionId) => ({
    disabled: !loaded || loading || (savingSection !== null && savingSection !== section),
    saving: savingSection === section,
    feedback: feedback[section] ?? null,
  })

  return { settings, mercadoPagoCosts, shippingQuote, localDelivery, localDeliveryVersion, shippingCarriers, versions, loading, loaded, loadError, revisions, load, refresh, save, sectionProps }
}

export type AdminSettingsState = ReturnType<typeof useAdminSettings>
