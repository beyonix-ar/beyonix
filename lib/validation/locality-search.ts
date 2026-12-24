import { normalizeArgentineLocationKey } from "./account-fields.ts"

/**
 * Coincidencias de búsqueda sin distinguir mayúsculas ni tildes ("cordoba"
 * encuentra "Córdoba"), desde el primer carácter. Sin texto devuelve la lista
 * completa, en el mismo orden.
 */
export function filterGeographicOptions<T extends { label: string }>(
  options: readonly T[],
  query: string,
): T[] {
  const normalizedQuery = normalizeArgentineLocationKey(query)
  if (!normalizedQuery) return [...options]
  return options.filter((option) => normalizeArgentineLocationKey(option.label).includes(normalizedQuery))
}

/** Aclaración de un nombre que se repite en la provincia: el nombre solo no dice cuál es. */
export function homonymDetail(departments: readonly string[] | undefined): string | undefined {
  if (!departments || departments.length < 2) return undefined
  const shown = departments.slice(0, 3).join(", ")
  return `Hay ${departments.length}: ${shown}${departments.length > 3 ? "…" : ""}. Se distingue por el código postal.`
}
