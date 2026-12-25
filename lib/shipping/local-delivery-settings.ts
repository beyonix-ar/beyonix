import { createAdminClient } from "../supabase/admin.ts"
import { saveVersionedSetting } from "../versioned-setting.ts"
import {
  LOCAL_DELIVERY_SETTINGS_KEY,
  normalizeStoredLocalDeliverySettings,
  type LocalDeliverySettings,
} from "./local-delivery.ts"

export class LocalDeliverySettingsUnavailableError extends Error {
  constructor() {
    super("No se pudo leer la configuración de Envío BEYONIX.")
    this.name = "LocalDeliverySettingsUnavailableError"
  }
}

/**
 * Lectura sin caché y estricta (con el costo interno): la usan Admin y la
 * creación de pedidos. Si la base falla no se valida un envío con valores
 * supuestos; una clave nunca guardada equivale a la configuración inicial.
 */
export async function getLocalDeliverySettings(
  admin: ReturnType<typeof createAdminClient> = createAdminClient(),
): Promise<LocalDeliverySettings> {
  return (await readLocalDeliverySettings(admin)).settings
}

/** Con la versión de la fila (`updated_at`; null = nunca guardada), para detectar que otra persona la cambió. */
export async function readLocalDeliverySettings(
  admin: ReturnType<typeof createAdminClient> = createAdminClient(),
): Promise<{ settings: LocalDeliverySettings; version: string | null }> {
  const { data, error } = await admin
    .from("site_settings")
    .select("value, updated_at")
    .eq("key", LOCAL_DELIVERY_SETTINGS_KEY)
    .maybeSingle()
  if (error) throw new LocalDeliverySettingsUnavailableError()
  // Sin fila = nunca configurada (valores iniciales); fila inválida = desactivada.
  return { settings: normalizeStoredLocalDeliverySettings(data?.value, data !== null), version: data?.updated_at ?? null }
}

/**
 * Guarda el bloque completo sólo si la fila sigue siendo la que se leyó.
 * `false` = otra persona la cambió (o la creó) antes.
 */
export async function saveLocalDeliverySettings(
  admin: ReturnType<typeof createAdminClient>,
  input: { settings: LocalDeliverySettings; version: string | null; actorId: string; updatedAt: string },
): Promise<boolean> {
  try {
    return await saveVersionedSetting(admin, { key: LOCAL_DELIVERY_SETTINGS_KEY, value: input.settings, version: input.version, actorId: input.actorId, updatedAt: input.updatedAt })
  } catch {
    throw new LocalDeliverySettingsUnavailableError()
  }
}
