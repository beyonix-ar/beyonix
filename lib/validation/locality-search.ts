import { normalizeArgentineLocationKey } from "./account-fields.ts"

/** Localidades: no se lista el catálogo completo; se busca desde 3 caracteres. */
export const LOCALITY_SEARCH_MIN_CHARS = 3
export const LOCALITY_SEARCH_HINT = "Escribí al menos 3 caracteres para buscar tu localidad"

/**
 * Coincidencias de búsqueda sin distinguir mayúsculas ni tildes ("cordoba"
 * encuentra "Córdoba"). Con menos de `minChars` caracteres significativos
 * (letras y números) no devuelve nada.
 */
export function filterGeographicOptions<T extends { label: string }>(
  options: readonly T[],
  query: string,
  minChars = LOCALITY_SEARCH_MIN_CHARS,
): T[] {
  const normalizedQuery = normalizeArgentineLocationKey(query)
  if (normalizedQuery.length < minChars) return []
  return options.filter((option) => normalizeArgentineLocationKey(option.label).includes(normalizedQuery))
}
