import { requireInternalUser } from "@/lib/auth/admin-api"
import { argentinaToday, loadSettings, loadTariffs } from "@/lib/correo-argentino/simulator/server"
import { analyzeTariffDocument, hasBlockingIssues } from "@/lib/correo-argentino/simulator/validation"
import { getPublicCheckoutCarriers } from "@/lib/correo-argentino/checkout-quote"
import { resolveAndreaniCheckoutConfig } from "@/lib/andreani/checkout-quote"
import { DEFAULT_ANDREANI_COMMERCIAL_SETTINGS, getAndreaniCommercialSettings, getAndreaniOperationsSettings, getSiteSettings, invalidateSiteSettingsCache } from "@/lib/site-settings"
import { DEFAULT_LOCAL_DELIVERY_SETTINGS, LOCAL_DELIVERY_SETTINGS_KEY } from "@/lib/shipping/local-delivery"
import { getLocalDeliverySettings } from "@/lib/shipping/local-delivery-settings"
import type { AdminDocument, CarriersOverview } from "@/lib/shipping/multicarrier/admin-types"
import { isLogisticsSection, loadLogisticsDocument, LogisticsConfigUnavailableError, parseLogisticsDocument, saveLogisticsDocument, type LogisticsDocuments, type LogisticsSection } from "@/lib/shipping/multicarrier/config-server"
import { getBlockedStorefrontFlags, getStorefrontFlags } from "@/lib/shipping/multicarrier/flags"
import { LogisticsConfigError } from "@/lib/shipping/multicarrier/parse"
import { DEFAULT_CARRIER_RULES, isRuledCarrier, withCarrierRules } from "@/lib/shipping/multicarrier/modalities"
import { buildStoreStatus } from "@/lib/shipping/multicarrier/store-status"
import type { TariffVersionRow } from "@/lib/correo-argentino/simulator/types"
import { DEFAULT_LOCAL_SCHEDULE } from "@/lib/shipping/local-delivery-schedule"
import { DEFAULT_ANNOUNCEMENT_BAR } from "@/lib/announcements/announcement-bar"

export const runtime = "nodejs"

const ROLES = ["admin", "super_admin"] as const
const HEADERS = { "Cache-Control": "private, no-store" }
const DEFAULTS: LogisticsDocuments = { carriers: DEFAULT_CARRIER_RULES, local_schedule: DEFAULT_LOCAL_SCHEDULE, announcements: DEFAULT_ANNOUNCEMENT_BAR }

/** Un documento ilegible no tapa el resto del panel: se informa y se parte de los valores iniciales. */
async function read<K extends LogisticsSection>(section: K, admin: Parameters<typeof loadLogisticsDocument>[1]): Promise<AdminDocument<LogisticsDocuments[K]>> {
  try {
    return { ...(await loadLogisticsDocument(section, admin)), error: null }
  } catch {
    return { document: DEFAULTS[section], rowVersion: null, error: "No se pudo leer lo guardado. Se muestran los valores iniciales y no se puede guardar." }
  }
}

function andreaniConfigured() {
  try { resolveAndreaniCheckoutConfig(process.env); return true } catch { return false }
}

/** El tarifario en uso y qué le falta al simulador para cotizar. */
function correoFacts(settings: Awaited<ReturnType<typeof loadSettings>> | null, tariffs: TariffVersionRow[] | null): Omit<CarriersOverview["correo"], "commercial"> {
  if (!settings || !tariffs) return { simulator: "unknown", tariff: null }
  const active = tariffs.find((item) => item.id === settings.activeTariffVersionId) ?? null
  const tariff = active && {
    name: active.name, versionNumber: active.versionNumber, validFrom: active.validFrom, updatedAt: active.updatedAt,
    zones: active.document.zones.length, national: Boolean(active.document.coverage),
  }
  if (settings.mode !== "simulation") return { simulator: "simulator_disabled", tariff }
  if (!active) return { simulator: "no_tariff", tariff }
  return { simulator: hasBlockingIssues(analyzeTariffDocument(active.document, active, argentinaToday())) ? "invalid_tariff" : "ready", tariff }
}

export async function GET(request: Request) {
  const auth = await requireInternalUser(request, [...ROLES])
  if ("error" in auth) return auth.error
  try {
    const [settings, sale, operations, local, publicCarriers, tariffs, simulator, carriers, schedule, announcements] = await Promise.all([
      getSiteSettings({ fresh: true }), getAndreaniCommercialSettings(), getAndreaniOperationsSettings(auth.admin), getLocalDeliverySettings(auth.admin), getPublicCheckoutCarriers(),
      loadTariffs(auth.admin).catch(() => null), loadSettings(auth.admin).catch(() => null), read("carriers", auth.admin), read("local_schedule", auth.admin), read("announcements", auth.admin),
    ])
    const flags = getStorefrontFlags(), now = new Date()
    const andreani = { enabled: sale.enabled, configured: andreaniConfigured(), operationsSuspended: operations.suspended }
    const correo = { commercial: publicCarriers.correoArgentino, ...correoFacts(simulator, tariffs) }
    const { shipping } = settings
    const overview: CarriersOverview = {
      flags,
      blockedFlags: getBlockedStorefrontFlags(),
      store: buildStoreStatus({
        flags, andreani, correo, local, shipping, now,
        rules: carriers.error ? null : carriers.document, schedule: schedule.error ? null : schedule.document, announcements: announcements.error ? null : announcements.document,
      }),
      andreani, correo, local, shipping, carriers, schedule, announcements, serverNow: now.toISOString(),
    }
    return Response.json(overview, { headers: HEADERS })
  } catch {
    return Response.json({ error: "No se pudo cargar la configuración de transportistas." }, { status: 503, headers: HEADERS })
  }
}

const SAVE_ERRORS: Record<LogisticsConfigUnavailableError["reason"], [number, string]> = {
  missing_table: [503, "Todavía no se puede guardar: falta aplicar la migración de Transportistas."],
  conflict: [409, "Otra persona guardó cambios mientras editabas. Recargá para ver la versión actual."],
  forbidden: [403, "No tenés permiso para guardar esta configuración."],
  read: [503, "No se pudo leer la configuración."],
  invalid: [503, "La configuración guardada no es válida."],
  write: [500, "No se pudo guardar. Volvé a intentarlo."],
}

const SWITCHES = {
  andreani: { key: "andreani_commercial", initial: DEFAULT_ANDREANI_COMMERCIAL_SETTINGS },
  beyonix: { key: LOCAL_DELIVERY_SETTINGS_KEY, initial: DEFAULT_LOCAL_DELIVERY_SETTINGS },
} as const

/**
 * Enciende o apaga la VENTA de un operador. Es configuración vigente: la tienda
 * la usa siempre, con cualquier combinación de banderas. Cambia únicamente
 * `enabled`, con la fila bloqueada en la base.
 */
export async function PATCH(request: Request) {
  const auth = await requireInternalUser(request, [...ROLES])
  if ("error" in auth) return auth.error
  const body: unknown = await request.json().catch(() => null)
  if (!body || typeof body !== "object" || Object.keys(body).length !== 2 || !("carrier" in body) || (body.carrier !== "andreani" && body.carrier !== "beyonix") || !("enabled" in body) || typeof body.enabled !== "boolean") {
    return Response.json({ error: "Solicitud inválida." }, { status: 400, headers: HEADERS })
  }
  const target = SWITCHES[body.carrier]
  const { error } = await auth.admin.rpc("storefront_commercial_switch", { p_actor_id: auth.user.id, p_key: target.key, p_enabled: body.enabled, p_default: target.initial })
  if (error) {
    if (error.code === "PGRST202" || error.code === "42883") return Response.json({ error: SAVE_ERRORS.missing_table[1] }, { status: 503, headers: HEADERS })
    if (error.code === "42501") return Response.json({ error: SAVE_ERRORS.forbidden[1] }, { status: 403, headers: HEADERS })
    if (error.message.includes("NO_POSTAL_CODES")) return Response.json({ error: "Agregá al menos un código postal antes de activar Envío BEYONIX." }, { status: 422, headers: HEADERS })
    if (error.message.includes("NOT_CONFIGURED")) return Response.json({ error: "La configuración guardada no es válida: revisala antes de activar la venta." }, { status: 409, headers: HEADERS })
    return Response.json({ error: SAVE_ERRORS.write[1] }, { status: 500, headers: HEADERS })
  }
  invalidateSiteSettingsCache()
  return Response.json({ carrier: body.carrier, enabled: body.enabled }, { headers: HEADERS })
}

/**
 * Guarda un documento sobre la versión que se vio. En `carriers` se guarda un
 * solo transportista: el otro se toma de la base, así ningún formulario —ni uno
 * anterior, que mandaba los dos juntos— puede cambiar lo que no declara. La
 * versión la compara la base con la fila bloqueada.
 */
export async function PUT(request: Request) {
  const auth = await requireInternalUser(request, [...ROLES])
  if ("error" in auth) return auth.error
  const body: unknown = await request.json().catch(() => null)
  if (!body || typeof body !== "object" || !("section" in body) || !isLogisticsSection(body.section) || !("rowVersion" in body) || typeof body.rowVersion !== "number" || !Number.isSafeInteger(body.rowVersion) || !("document" in body)) {
    return Response.json({ error: "Solicitud inválida." }, { status: 400, headers: HEADERS })
  }
  try {
    let document: LogisticsDocuments[LogisticsSection]
    if (body.section === "carriers") {
      if (!("carrier" in body) || !isRuledCarrier(body.carrier)) return Response.json({ error: "Esta pantalla quedó desactualizada y no guardó nada. Anotá tus cambios, actualizá la página y volvé a hacerlos.", code: "LOGISTICS_CARRIER_REQUIRED" }, { status: 428, headers: HEADERS })
      const stored = await loadLogisticsDocument("carriers", auth.admin)
      document = withCarrierRules(stored.document, body.carrier, body.document)
      // Si alguien guardó después, "el otro" ya no es el que se vio: decide el navegador con lo guardado ahora. Repetir el mismo cambio no es un conflicto.
      if (stored.rowVersion !== null && stored.rowVersion !== body.rowVersion) {
        if (JSON.stringify(document) !== JSON.stringify(parseLogisticsDocument("carriers", stored.document))) throw new LogisticsConfigUnavailableError("conflict")
        return Response.json({ document, rowVersion: stored.rowVersion }, { headers: HEADERS })
      }
    } else document = parseLogisticsDocument(body.section, body.document)
    return Response.json({ document, rowVersion: await saveLogisticsDocument(auth.admin, auth.user.id, body.section, body.rowVersion, document) }, { headers: HEADERS })
  } catch (error) {
    if (error instanceof LogisticsConfigError) return Response.json({ error: error.message }, { status: 400, headers: HEADERS })
    const [status, message] = SAVE_ERRORS[error instanceof LogisticsConfigUnavailableError ? error.reason : "write"]
    return Response.json({ error: message }, { status, headers: HEADERS })
  }
}
