"use client"

import Link from "next/link"
import { ArrowRight, ImageIcon, Truck } from "lucide-react"

import { panelHref } from "@/lib/shipping/multicarrier/panel-places"
import {
  AdminInfoBlock,
  AdminPageHeader,
  AdminSection,
} from "../../components/admin-controls"
import { AdminBanners } from "../banners/admin-banners"
import { ConfigGroup, ConfigSection } from "./config-ui"
import { FinancingShortcutCard } from "./financing-shortcut-card"
import { CustomerCreditSection, PricingSection, StockSection } from "./store-config-sections"
import { useAdminSettings } from "./use-admin-settings"

export function AdminModificaciones() {
  const { settings, mercadoPagoCosts, loading, loadError, revisions, load, save, sectionProps } = useAdminSettings()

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
            onClick={() => void load()}
            className="ml-3 underline"
          >
            Recargar configuración
          </button>
        </AdminInfoBlock>
      ) : null}

      {/* Dos columnas en desktop; una sola en mobile. */}
      <div className="grid items-start gap-x-4 gap-y-4 xl:grid-cols-2">
        <ConfigGroup id="envios" label="Envíos">
          <ShippingShortcutCard />
        </ConfigGroup>

        <ConfigGroup id="inventario" label="Inventario">
          <StockSection
            key={`stock-${revisions.stock}`}
            saved={settings.stock}
            {...sectionProps("stock")}
            onSave={(stock) => void save("stock", { stock })}
          />
        </ConfigGroup>

        <ConfigGroup id="comercial" label="Comercial">
          <PricingSection
            key={`pricing-${revisions.pricing}`}
            saved={settings.pricing}
            {...sectionProps("pricing")}
            onSave={(pricing) => void save("pricing", { pricing })}
          />
        </ConfigGroup>

        <ConfigGroup id="pagos" label="Pagos">
          <FinancingShortcutCard overview={mercadoPagoCosts} />
          <CustomerCreditSection
            key={`credit-${revisions.customerCredit}`}
            saved={settings.customerCreditPayments}
            {...sectionProps("customerCredit")}
            onSave={(customerCreditPayments) => void save("customerCredit", { customerCreditPayments })}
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

/** Los envíos se editan en un único lugar: acá sólo se llega a él. */
function ShippingShortcutCard() {
  return (
    <ConfigSection
      icon={<Truck className="size-3.5" />}
      title="Envíos"
      data-config-block="shipping-shortcut"
      actions={
        <Link
          href={panelHref({ view: "transportistas" })}
          data-shipping-shortcut
          className="admin-config-link inline-flex items-center gap-1 rounded-md text-12px font-black underline-offset-2 hover:underline"
        >
          Administrar envíos
          <ArrowRight className="size-3.5" />
        </Link>
      }
    >
      <p className="text-sm text-white/75">La configuración de envíos ahora se administra desde Logística → Transportistas.</p>
    </ConfigSection>
  )
}
