"use client"

import { useEffect, useState } from "react"
import { ImageIcon } from "lucide-react"

import { supabase } from "@/lib/supabase/client"
import {
  DEFAULT_SHIPPING_SETTINGS,
  type ShippingBonusSettings,
} from "@/lib/store-config"
import {
  DEFAULT_ANDREANI_COMMERCIAL_SETTINGS,
  DEFAULT_CUSTOMER_CREDIT_PAYMENT_SETTINGS,
  DEFAULT_PRICING_SETTINGS,
  DEFAULT_STOCK_SETTINGS,
  type AndreaniCommercialSettings,
  type CustomerCreditPaymentSettings,
  type MercadoPagoCostsOverview,
  type PricingSettings,
  type StockSettings,
} from "@/lib/site-settings"
import { invalidateSiteSettingsClientCache } from "@/hooks/use-site-settings"
import {
  AdminInfoBlock,
  AdminPageHeader,
  AdminSection,
} from "../../components/admin-controls"
import { AdminBanners } from "../banners/admin-banners"
import { AndreaniIntegrationCard } from "./andreani-integration-card"
import { ShippingCarriersSection } from "./shipping-carriers-section"
import { ConfigGroup, type ConfigFeedback } from "./config-ui"
import { FinancingShortcutCard } from "./financing-shortcut-card"
import {
  CustomerCreditSection,
  LocalDeliverySection,
  PricingSection,
  ShippingQuoteSection,
  ShippingSection,
  StockSection,
} from "./store-config-sections"
import {
  DEFAULT_SHIPPING_QUOTE_SETTINGS,
  type ShippingQuoteSettings,
} from "@/lib/shipping/shipping-quote-settings"
import {
  DEFAULT_LOCAL_DELIVERY_SETTINGS,
  type LocalDeliverySettings,
} from "@/lib/shipping/local-delivery"
import type {
  ShippingCarriersOverview,
  ShippingCarriersSettings,
} from "@/lib/shipping/carrier-settings"

interface AdminSettings {
  shipping: ShippingBonusSettings
  customerCreditPayments: CustomerCreditPaymentSettings
  stock: StockSettings
  pricing: PricingSettings
  andreaniCommercial: AndreaniCommercialSettings
}

interface SettingsResponse {
  settings?: Partial<AdminSettings>
  mercadoPagoCosts?: MercadoPagoCostsOverview
  /** Interno: nunca forma parte de la configuración pública. */
  shippingQuote?: ShippingQuoteSettings
  /** Incluye el costo interno por entrega (sólo Admin). */
  localDelivery?: LocalDeliverySettings
  /** Versión leída: el guardado se rechaza si otra persona la cambió. */
  localDeliveryVersion?: string | null
  /** Transportistas: principal, estado y disponibilidad (sólo Admin). */
  shippingCarriers?: ShippingCarriersOverview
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
  localDeliveryVersion?: string | null
  shippingCarriers?: ShippingCarriersSettings
}

type SectionId = "stock" | "shipping" | "shippingQuote" | "localDelivery" | "shippingCarriers" | "pricing" | "customerCredit"

const SECTION_IDS: SectionId[] = ["stock", "shipping", "shippingQuote", "localDelivery", "shippingCarriers", "pricing", "customerCredit"]

const DEFAULT_ADMIN_SETTINGS: AdminSettings = {
  shipping: DEFAULT_SHIPPING_SETTINGS,
  customerCreditPayments: DEFAULT_CUSTOMER_CREDIT_PAYMENT_SETTINGS,
  stock: DEFAULT_STOCK_SETTINGS,
  pricing: DEFAULT_PRICING_SETTINGS,
  andreaniCommercial: DEFAULT_ANDREANI_COMMERCIAL_SETTINGS,
}

function toAdminSettings(settings: Partial<AdminSettings>): AdminSettings {
  return { ...DEFAULT_ADMIN_SETTINGS, ...settings }
}

async function getAccessToken() {
  const {
    data: { session },
  } = await supabase.auth.getSession()
  return session?.access_token ?? null
}

const SAVED_MESSAGE = "Guardado. Los textos y cálculos ya usan estos valores."

export function AdminModificaciones() {
  const [settings, setSettings] = useState<AdminSettings>(DEFAULT_ADMIN_SETTINGS)
  const [mercadoPagoCosts, setMercadoPagoCosts] = useState<MercadoPagoCostsOverview | null>(null)
  const [shippingQuote, setShippingQuote] = useState<ShippingQuoteSettings>(DEFAULT_SHIPPING_QUOTE_SETTINGS)
  const [localDelivery, setLocalDelivery] = useState<LocalDeliverySettings>(DEFAULT_LOCAL_DELIVERY_SETTINGS)
  const [localDeliveryVersion, setLocalDeliveryVersion] = useState<string | null | undefined>(undefined)
  const [shippingCarriers, setShippingCarriers] = useState<ShippingCarriersOverview | null>(null)
  const [loading, setLoading] = useState(true)
  const [loaded, setLoaded] = useState(false)
  const [loadError, setLoadError] = useState("")
  const [savingSection, setSavingSection] = useState<SectionId | null>(null)
  const [feedback, setFeedback] = useState<Partial<Record<SectionId, ConfigFeedback>>>({})
  // Cada bloque edita un borrador propio. Al cargar o guardar ESE bloque se
  // reinicia con lo que confirmó el server; si los valores llegan por otro
  // guardado, useConfigEditing los sincroniza o muestra el conflicto.
  const [versions, setVersions] = useState<Record<SectionId, number>>({
    stock: 0,
    shipping: 0,
    shippingQuote: 0,
    localDelivery: 0,
    shippingCarriers: 0,
    pricing: 0,
    customerCredit: 0,
  })

  const bumpVersions = (ids: SectionId[]) =>
    setVersions((current) => {
      const next = { ...current }
      for (const id of ids) next[id] += 1
      return next
    })

  const applyResponse = (data: SettingsResponse) => {
    setSettings(toAdminSettings(data.settings ?? {}))
    if (data.mercadoPagoCosts) setMercadoPagoCosts(data.mercadoPagoCosts)
    if (data.shippingQuote) setShippingQuote(data.shippingQuote)
    if (data.localDelivery) {
      setLocalDelivery(data.localDelivery)
      setLocalDeliveryVersion(data.localDeliveryVersion)
    }
    if (data.shippingCarriers) setShippingCarriers(data.shippingCarriers)
  }

  const loadSettings = async () => {
    setLoading(true)
    setLoaded(false)
    setLoadError("")
    try {
      const token = await getAccessToken()
      if (!token) {
        setLoadError("No se pudo validar la sesión.")
        return
      }

      const response = await fetch("/api/admin/settings", {
        signal: AbortSignal.timeout(25_000),
        headers: { Authorization: `Bearer ${token}` },
      })
      const data = (await response.json()) as SettingsResponse

      if (!response.ok || !data.settings?.shipping) {
        setLoadError(data.error ?? "No se pudo cargar la configuración.")
        return
      }

      applyResponse(data)
      setFeedback({})
      bumpVersions(SECTION_IDS)
      setLoaded(true)
    } catch {
      setLoadError("No se pudo cargar la configuración. Revisá la conexión y reintentá.")
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void loadSettings()
  }, [])

  /** Valores actuales sin tocar los borradores abiertos. */
  const refreshSettings = async (token: string) => {
    try {
      const response = await fetch("/api/admin/settings", { signal: AbortSignal.timeout(25_000), headers: { Authorization: `Bearer ${token}` } })
      const data = (await response.json()) as SettingsResponse
      if (!response.ok || !data.settings?.shipping) return false
      applyResponse(data)
      return true
    } catch {
      return false
    }
  }

  const saveSection = async (section: SectionId, patch: SettingsPatch) => {
    if (!loaded || loading || savingSection) return
    setSavingSection(section)
    setFeedback((current) => ({ ...current, [section]: undefined }))
    try {
      const token = await getAccessToken()
      if (!token) {
        setFeedback((current) => ({ ...current, [section]: { tone: "danger", text: "No se pudo validar la sesión." } }))
        return
      }

      const response = await fetch("/api/admin/settings", {
        method: "PATCH",
        signal: AbortSignal.timeout(25_000),
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(patch),
      })
      const data = (await response.json()) as SettingsResponse

      if (!response.ok || !data.settings?.shipping) {
        // Rechazo por versión: el borrador queda y se traen los valores actuales para compararlos.
        const text = data.code === "LOCAL_DELIVERY_CHANGED"
          ? await refreshSettings(token)
            ? "Otra persona cambió este bloque mientras editabas. No se guardó nada: revisá los valores actuales y volvé a guardar."
            : "Otra persona cambió este bloque mientras editabas y no pudimos traer los valores actuales. No se guardó nada y tu borrador sigue acá: volvé a intentar."
          : data.error ?? "No se pudo guardar este bloque."
        setFeedback((current) => ({
          ...current,
          [section]: { tone: "danger", text },
        }))
        return
      }

      invalidateSiteSettingsClientCache()
      applyResponse(data)
      bumpVersions([section])
      setFeedback((current) => ({ ...current, [section]: { tone: "success", text: SAVED_MESSAGE } }))
    } catch {
      setFeedback((current) => ({
        ...current,
        [section]: {
          tone: "danger",
          text: "No se pudo confirmar el guardado. Recargá la configuración para comprobar los valores antes de reintentar.",
        },
      }))
    } finally {
      setSavingSection(null)
    }
  }

  const disabled = !loaded || loading
  const sectionProps = (section: SectionId) => ({
    disabled: disabled || (savingSection !== null && savingSection !== section),
    saving: savingSection === section,
    feedback: feedback[section] ?? null,
  })

  return (
    <div className="admin-config-page admin-settings-page space-y-4 p-4 sm:p-6 lg:p-8">
      <AdminPageHeader
        title="Configuración"
        description="Cada bloque se guarda por separado."
        className="gap-2"
      />

      {loadError ? (
        <AdminInfoBlock tone="danger" className="py-2 text-xs">
          {loadError}
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadSettings()}
            className="ml-3 underline"
          >
            Recargar configuración
          </button>
        </AdminInfoBlock>
      ) : null}

      {/* Dos columnas en desktop: integraciones e inventario arriba,
          comercial y pagos abajo; una sola columna en mobile. */}
      <div className="grid items-start gap-x-4 gap-y-4 xl:grid-cols-2">
        <ConfigGroup id="integraciones" label="Integraciones">
          <AndreaniIntegrationCard commercialEnabled={loaded ? settings.andreaniCommercial.enabled : null} />
          <ShippingCarriersSection
            key={`shipping-carriers-${versions.shippingCarriers}`}
            overview={loaded ? shippingCarriers : null}
            {...sectionProps("shippingCarriers")}
            onSave={(next) => void saveSection("shippingCarriers", { shippingCarriers: next })}
          />
        </ConfigGroup>

        <ConfigGroup id="inventario" label="Inventario">
          <StockSection
            key={`stock-${versions.stock}`}
            saved={settings.stock}
            {...sectionProps("stock")}
            onSave={(stock) => void saveSection("stock", { stock })}
          />
        </ConfigGroup>

        <ConfigGroup id="comercial" label="Comercial">
          <ShippingSection
            key={`shipping-${versions.shipping}`}
            saved={settings.shipping}
            {...sectionProps("shipping")}
            onSave={(shipping) => void saveSection("shipping", { shipping })}
          />
          <ShippingQuoteSection
            key={`shipping-quote-${versions.shippingQuote}`}
            saved={shippingQuote}
            {...sectionProps("shippingQuote")}
            onSave={(next) => void saveSection("shippingQuote", { shippingQuote: next })}
          />
          <LocalDeliverySection
            key={`local-delivery-${versions.localDelivery}`}
            saved={localDelivery}
            version={localDeliveryVersion}
            {...sectionProps("localDelivery")}
            onSave={(next, version) => void saveSection("localDelivery", { localDelivery: next, ...(version === undefined ? {} : { localDeliveryVersion: version }) })}
          />
          <PricingSection
            key={`pricing-${versions.pricing}`}
            saved={settings.pricing}
            {...sectionProps("pricing")}
            onSave={(pricing) => void saveSection("pricing", { pricing })}
          />
        </ConfigGroup>

        <ConfigGroup id="pagos" label="Pagos">
          <FinancingShortcutCard overview={mercadoPagoCosts} />
          <CustomerCreditSection
            key={`credit-${versions.customerCredit}`}
            saved={settings.customerCreditPayments}
            {...sectionProps("customerCredit")}
            onSave={(customerCreditPayments) => void saveSection("customerCredit", { customerCreditPayments })}
          />
        </ConfigGroup>
      </div>

      <ConfigGroup id="visuales" label="Visuales">
        <AdminSection compact icon={<ImageIcon className="size-3.5" />} title="Banners" data-config-block="banners">
          <AdminBanners embedded />
        </AdminSection>
      </ConfigGroup>
    </div>
  )
}
