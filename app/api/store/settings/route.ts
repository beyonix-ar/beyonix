import { getPublicCheckoutCarriers } from "@/lib/correo-argentino/checkout-quote"
import { getSiteSettings, isFailedReadFallbackSiteSettings } from "@/lib/site-settings"
import { getPublicShippingExperience } from "@/lib/shipping/multicarrier/storefront"

export async function GET() {
  // Con las banderas de Transportistas apagadas es undefined y la respuesta no cambia.
  const [settings, checkoutCarriers, shippingExperience] = await Promise.all([getSiteSettings(), getPublicCheckoutCarriers(), getPublicShippingExperience()])

  return Response.json({ settings: { ...settings, checkoutCarriers, shippingExperience } }, {
    // La deduplicación vive en el cliente durante 15 s. Evitamos una segunda
    // capa HTTP con contenido stale porque podía sobrevivir a un PATCH
    // administrativo y mantener cálculos visibles obsoletos durante 120 s.
    headers: {
      "Cache-Control": "no-store",
      // Señal para el health check de Admin: "fallback" = no se pudo leer la
      // configuración y se respondieron los valores por defecto.
      "X-Settings-Source": isFailedReadFallbackSiteSettings(settings) ? "fallback" : "database",
    },
  })
}
