import type { createAdminClient } from "./supabase/admin.ts"

type Admin = ReturnType<typeof createAdminClient>

/** Versión de cada fila de `site_settings` (`updated_at`; null = nunca guardada). */
export async function readSettingVersions<K extends string>(admin: Admin, keys: readonly K[]): Promise<Record<K, string | null>> {
  const { data, error } = await admin.from("site_settings").select("key, updated_at").in("key", [...keys])
  if (error) throw new Error("SETTING_VERSIONS_UNAVAILABLE")
  const found = new Map((data ?? []).map((row) => [row.key as string, (row.updated_at as string | null) ?? null]))
  return Object.fromEntries(keys.map((key) => [key, found.get(key) ?? null])) as Record<K, string | null>
}

/**
 * Guarda una fila sólo si sigue siendo la que se leyó: la condición viaja en la
 * misma sentencia, así dos guardados simultáneos nunca se pisan. `false` = otra
 * persona la cambió (o la creó) antes.
 */
export async function saveVersionedSetting(
  admin: Admin,
  input: { key: string; value: object; version: string | null; actorId: string; updatedAt: string },
): Promise<boolean> {
  const row = { value: input.value, updated_by: input.actorId, updated_at: input.updatedAt }
  if (input.version === null) {
    const { error } = await admin.from("site_settings").insert({ key: input.key, ...row })
    if (error?.code === "23505") return false
    if (error) throw new Error("SETTING_SAVE_FAILED")
    return true
  }
  const { data, error } = await admin.from("site_settings").update(row).eq("key", input.key).eq("updated_at", input.version).select("key")
  if (error) throw new Error("SETTING_SAVE_FAILED")
  return (data ?? []).length === 1
}

/** El mismo valor sin importar el orden de las claves (jsonb no lo conserva). */
const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, item]) => [key, canonical(item)]))
    : value

/** Tras un rechazo por versión: ¿ya está guardado exactamente esto por la misma persona? Es el reintento de un pedido cuya respuesta se perdió, no un conflicto. */
export async function isRepeatedSave(admin: Admin, input: { key: string; value: object; actorId: string }): Promise<boolean> {
  const { data, error } = await admin.from("site_settings").select("value, updated_by").eq("key", input.key).maybeSingle()
  if (error) throw new Error("SETTING_VERSIONS_UNAVAILABLE")
  return data !== null && data.updated_by === input.actorId && JSON.stringify(canonical(data.value)) === JSON.stringify(canonical(input.value))
}
