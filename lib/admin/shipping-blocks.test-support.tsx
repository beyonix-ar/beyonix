import { PendingChangesProvider } from "@/app/admin/sections/logistica/correo-argentino/pending-changes"
import { ShippingCarriersSection } from "@/app/admin/sections/modificaciones/shipping-carriers-section"
import { LocalDeliverySection, PricingSection, ShippingQuoteSection, ShippingSection, StockSection } from "@/app/admin/sections/modificaciones/store-config-sections"
import { useAdminSettings } from "@/app/admin/sections/modificaciones/use-admin-settings"

/**
 * Bloques de envíos reales, sin el panel ni sus confirmaciones, para probar la
 * edición y el guardado de cada uno. El panel completo se prueba en
 * admin-carriers.browser.test.tsx.
 */
function Blocks() {
  const { settings, shippingQuote, localDelivery, localDeliveryVersion, shippingCarriers, versions, revisions, loaded, save, sectionProps } = useAdminSettings()
  return (
    <div className="admin-config-page admin-settings-page space-y-4 p-4">
      <StockSection key={`stock-${revisions.stock}`} saved={settings.stock} {...sectionProps("stock")} onSave={(stock) => void save("stock", { stock })} />
      <PricingSection key={`pricing-${revisions.pricing}`} saved={settings.pricing} {...sectionProps("pricing")} onSave={(pricing) => void save("pricing", { pricing })} />
      <ShippingSection key={`shipping-${revisions.shipping}`} saved={settings.shipping} version={versions.shipping} {...sectionProps("shipping")}
        onSave={(shipping, version) => void save("shipping", { shipping, ...(version === undefined ? {} : { versions: { shipping: version } }) })} />
      <ShippingQuoteSection key={`quote-${revisions.shippingQuote}`} saved={shippingQuote} version={versions.shippingQuote} {...sectionProps("shippingQuote")}
        onSave={(next, version) => void save("shippingQuote", { shippingQuote: next, ...(version === undefined ? {} : { versions: { shippingQuote: version } }) })} />
      <LocalDeliverySection key={`local-${revisions.localDelivery}`} saved={localDelivery} version={localDeliveryVersion} {...sectionProps("localDelivery")}
        onSave={(next, version) => void save("localDelivery", { localDelivery: next, ...(version === undefined ? {} : { localDeliveryVersion: version }) })} />
      <ShippingCarriersSection key={`carriers-${revisions.shippingCarriers}`} overview={loaded ? shippingCarriers : null} version={versions.shippingCarriers} {...sectionProps("shippingCarriers")}
        onSave={(next, version) => void save("shippingCarriers", { shippingCarriers: next, ...(version === undefined ? {} : { versions: { shippingCarriers: version } }) })} />
    </div>
  )
}

export const ShippingBlocks = () => <PendingChangesProvider><Blocks /></PendingChangesProvider>
