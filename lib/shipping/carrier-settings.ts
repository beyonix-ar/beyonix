import { createAdminClient } from "../supabase/admin.ts"
import {
  isShippingCarrierId,
  SHIPPING_CARRIER_IDS,
  SHIPPING_CARRIERS,
  type CarrierCapability,
  type CarrierCapabilityState,
  type CarrierCheckoutStage,
  type ShippingCarrierId,
} from "./carriers.ts"

/**
 * Configuración comercial de transportistas (Admin → Logística → Transportistas). Vive en su propia
 * clave de `site_settings`, fuera de `SiteSettings` (que se publica en
 * /api/store/settings): qué transportista opera es un dato interno.
 *
 * La venta de Andreani sigue gobernada por `andreani_commercial` (fuente de
 * verdad ya aplicada por checkout, despacho, reclamos y la base de datos);
 * esta clave sólo agrega el transportista principal y el estado de Correo
 * Argentino, que no puede activarse sin credenciales y, mientras su despacho
 * no esté integrado (`checkoutStage: "test_only"`), sólo en TEST con
 * autorización explícita de laboratorio.
 */
export const SHIPPING_CARRIERS_SETTINGS_KEY = "shipping_carriers"

export interface ShippingCarriersSettings {
  primaryCarrier: ShippingCarrierId
  correoArgentino: { enabled: boolean }
}

export const DEFAULT_SHIPPING_CARRIERS_SETTINGS: ShippingCarriersSettings = {
  primaryCarrier: "andreani",
  correoArgentino: { enabled: false },
}

export class ShippingCarriersSettingsError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ShippingCarriersSettingsError"
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

/**
 * Condiciones de servidor para operar con cada transportista. Se calculan en
 * lib/shipping/carrier-availability.ts a partir de variables de entorno.
 */
export interface CarrierAvailabilityContext {
  /** Usuario, contraseña, customerId y CP de origen de MiCorreo para el ambiente activo. */
  correoArgentinoConfigured: boolean
  /** Laboratorio autorizado (ver isAuthorizedCorreoArgentinoLab): nunca una instalación comercial. */
  correoArgentinoTestCheckout?: boolean
}

function stageReason(carrier: ShippingCarrierId, stage: CarrierCheckoutStage, context: CarrierAvailabilityContext) {
  if (stage === "none") return `${SHIPPING_CARRIERS[carrier].adminName} todavía no está conectado a checkout y despacho.`
  if (stage === "test_only" && !context.correoArgentinoTestCheckout) {
    return `El despacho de ${SHIPPING_CARRIERS[carrier].adminName} todavía no está integrado: sólo puede activarse en TEST con autorización de laboratorio.`
  }
  return null
}

/**
 * Motivo por el que un transportista no puede operar en la tienda, o null si
 * puede. Se evalúa siempre server-side: el navegador nunca decide.
 */
export function getCarrierUnavailableReason(
  carrier: ShippingCarrierId,
  context: CarrierAvailabilityContext,
): string | null {
  if (carrier === "correo_argentino" && !context.correoArgentinoConfigured) {
    return "Faltan las credenciales oficiales de Correo Argentino (usuario, contraseña, customerId y CP de origen)."
  }
  return stageReason(carrier, SHIPPING_CARRIERS[carrier].checkoutStage, context)
}

/** Valor guardado (tolerante): un dato inválido vuelve al default y Correo Argentino nunca queda activo sin estar disponible. */
export function normalizeStoredShippingCarriersSettings(
  value: unknown,
  context: CarrierAvailabilityContext = { correoArgentinoConfigured: false },
): ShippingCarriersSettings {
  const source = isRecord(value) ? value : {}
  const correoSource = isRecord(source.correoArgentino) ? source.correoArgentino : {}
  const correoAvailable = getCarrierUnavailableReason("correo_argentino", context) === null
  const correoEnabled = correoSource.enabled === true && correoAvailable
  const storedPrimary = isShippingCarrierId(source.primaryCarrier) ? source.primaryCarrier : null
  const primaryCarrier =
    storedPrimary === "correo_argentino" && !correoEnabled
      ? DEFAULT_SHIPPING_CARRIERS_SETTINGS.primaryCarrier
      : storedPrimary ?? DEFAULT_SHIPPING_CARRIERS_SETTINGS.primaryCarrier
  return { primaryCarrier, correoArgentino: { enabled: correoEnabled } }
}

/** Valor enviado por Admin (estricto): cualquier dato inválido o no disponible se rechaza. */
export function parseShippingCarriersSettingsPatch(
  value: unknown,
  context: CarrierAvailabilityContext,
): ShippingCarriersSettings {
  if (!isRecord(value) || Object.keys(value).some((key) => key !== "primaryCarrier" && key !== "correoArgentino")) {
    throw new ShippingCarriersSettingsError("La configuración de transportistas no es válida.")
  }
  if (!isShippingCarrierId(value.primaryCarrier)) {
    throw new ShippingCarriersSettingsError("Elegí un transportista principal válido.")
  }
  const correo = value.correoArgentino
  if (!isRecord(correo) || Object.keys(correo).some((key) => key !== "enabled") || typeof correo.enabled !== "boolean") {
    throw new ShippingCarriersSettingsError("El estado de Correo Argentino no es válido.")
  }
  if (correo.enabled) {
    const reason = getCarrierUnavailableReason("correo_argentino", context)
    if (reason) throw new ShippingCarriersSettingsError(`No se puede activar Correo Argentino: ${reason}`)
  }
  if (value.primaryCarrier === "correo_argentino" && !correo.enabled) {
    throw new ShippingCarriersSettingsError("El transportista principal tiene que estar activo.")
  }
  const primaryReason = getCarrierUnavailableReason(value.primaryCarrier, context)
  if (primaryReason) {
    throw new ShippingCarriersSettingsError(`No se puede elegir como principal: ${primaryReason}`)
  }
  return { primaryCarrier: value.primaryCarrier, correoArgentino: { enabled: correo.enabled } }
}

/** Estado de una integración (credenciales en el servidor; nunca su valor). */
export type CarrierIntegrationId = "andreani" | "micorreo" | "paqar"

export interface CarrierIntegrationStatus {
  id: CarrierIntegrationId
  name: string
  environment: "TEST" | "PROD" | "QA" | "INVALID"
  configured: boolean
  message: string
}

export interface ShippingCarrierOverview {
  id: ShippingCarrierId
  adminName: string
  integration: string
  enabled: boolean
  primary: boolean
  unavailableReason: string | null
  services: readonly string[]
  capabilities: Record<CarrierCapability, CarrierCapabilityState>
  integrations: CarrierIntegrationStatus[]
  pending: readonly string[]
}

export interface ShippingCarriersOverview {
  settings: ShippingCarriersSettings
  carriers: ShippingCarrierOverview[]
  /** Envío BEYONIX (entrega propia): se configura en su propio bloque. */
  localDelivery: { enabled: boolean }
}

export function buildShippingCarriersOverview(input: {
  settings: ShippingCarriersSettings
  andreaniCommercialEnabled: boolean
  context: CarrierAvailabilityContext
  integrations?: Partial<Record<ShippingCarrierId, CarrierIntegrationStatus[]>>
  localDeliveryEnabled?: boolean
}): ShippingCarriersOverview {
  return {
    settings: input.settings,
    carriers: SHIPPING_CARRIER_IDS.map((id) => ({
      id,
      adminName: SHIPPING_CARRIERS[id].adminName,
      integration: SHIPPING_CARRIERS[id].integration,
      enabled: id === "andreani" ? input.andreaniCommercialEnabled : input.settings.correoArgentino.enabled,
      primary: input.settings.primaryCarrier === id,
      unavailableReason: getCarrierUnavailableReason(id, input.context),
      services: SHIPPING_CARRIERS[id].services,
      capabilities: SHIPPING_CARRIERS[id].capabilities,
      integrations: input.integrations?.[id] ?? [],
      pending: SHIPPING_CARRIERS[id].pending,
    })),
    localDelivery: { enabled: input.localDeliveryEnabled ?? false },
  }
}

export class ShippingCarriersSettingsUnavailableError extends Error {
  constructor() {
    super("No se pudo leer la configuración de transportistas.")
    this.name = "ShippingCarriersSettingsUnavailableError"
  }
}

/** Lectura sin caché; una clave ausente (nunca configurada) equivale al default. */
export async function getShippingCarriersSettings(
  context: CarrierAvailabilityContext,
  admin: ReturnType<typeof createAdminClient> = createAdminClient(),
): Promise<ShippingCarriersSettings> {
  const { data, error } = await admin
    .from("site_settings")
    .select("value")
    .eq("key", SHIPPING_CARRIERS_SETTINGS_KEY)
    .maybeSingle()
  if (error) throw new ShippingCarriersSettingsUnavailableError()
  return normalizeStoredShippingCarriersSettings(data?.value, context)
}
