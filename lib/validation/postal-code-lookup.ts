import { normalizeArgentineLocationKey, normalizeArgentineProvinceKey } from "./account-fields.ts"

/**
 * Qué hacer con un código postal completo según el catálogo territorial. Es
 * pura: no consulta nada ni modifica el formulario. Reglas:
 *   - sólo se completa una localidad cuando es la única del código postal;
 *   - lo que eligió la persona nunca se reemplaza: si no coincide, se avisa;
 *   - sin datos del catálogo se puede seguir a mano, sin inventar nada.
 */
export interface PostalDestination { province: string; locality: string }

export interface PostalCodeLookup {
  postalCode: string
  /** Provincias donde existe el código postal, con el nombre del selector. */
  provinces: string[]
  /** Localidades del catálogo oficial que tienen ese código postal. */
  matches: PostalDestination[]
  /** false: el código postal incluye localidades que no están en el catálogo oficial; no alcanza para decidir. */
  complete: boolean
}

export type PostalCodeOutcome =
  | { kind: "ok" }
  | { kind: "unknown" }
  /** El catálogo no alcanza para confirmarlo ni para rechazarlo (localidad sin códigos postales informados). */
  | { kind: "unverified" }
  | { kind: "fill"; destination: PostalDestination }
  /** province: única posible; "" si hay que elegirla junto con la localidad. */
  | { kind: "choose"; province: string; options: PostalDestination[] }
  | { kind: "conflict"; field: "province" | "locality"; options: PostalDestination[] }

const sameProvince = (left: string, right: string) => normalizeArgentineProvinceKey(left) === normalizeArgentineProvinceKey(right)
const sameLocality = (left: string, right: string) => normalizeArgentineLocationKey(left) === normalizeArgentineLocationKey(right)

export function lookupIncludes(lookup: PostalCodeLookup, { province, locality }: PostalDestination): boolean {
  return lookup.matches.some((match) => sameProvince(match.province, province) && sameLocality(match.locality, locality))
}

/** `chosen`: sólo lo elegido por la persona (vacío lo que falta o se completó solo). */
export function resolvePostalCode(lookup: PostalCodeLookup, chosen: PostalDestination): PostalCodeOutcome {
  if (lookup.provinces.length === 0) return { kind: "unknown" }

  if (chosen.province && !lookup.provinces.some((province) => sameProvince(province, chosen.province))) {
    return { kind: "conflict", field: "province", options: lookup.matches }
  }
  const candidates = chosen.province ? lookup.provinces.filter((province) => sameProvince(province, chosen.province)) : lookup.provinces
  if (candidates.length > 1) return { kind: "choose", province: "", options: lookup.matches }

  const province = candidates[0]
  const options = lookup.matches.filter((match) => sameProvince(match.province, province))
  if (chosen.locality) {
    if (lookupIncludes(lookup, { province, locality: chosen.locality })) return { kind: "ok" }
    // Con el catálogo incompleto no se puede afirmar que esté mal.
    return lookup.complete ? { kind: "conflict", field: "locality", options } : { kind: "ok" }
  }
  if (options.length === 1 && lookup.complete) return { kind: "fill", destination: options[0] }
  return { kind: "choose", province, options }
}

/** Códigos postales que el catálogo informa para una localidad; null si la localidad no está en el catálogo. */
export type LocalityCodes = (destination: PostalDestination) => Promise<readonly string[] | null>

/**
 * Como `resolvePostalCode`, pero una localidad que no está entre las del
 * código postal se contrasta con SUS códigos postales: sólo es incompatible si
 * el catálogo le conoce otros. Un paraje sin catalogar, o que el transportista
 * no informa, no se puede afirmar que esté mal.
 */
export async function settlePostalCode(lookup: PostalCodeLookup, chosen: PostalDestination, localityCodes: LocalityCodes): Promise<PostalCodeOutcome> {
  const outcome = resolvePostalCode(lookup, chosen)
  if (!chosen.province || !chosen.locality || lookupIncludes(lookup, chosen)) return outcome
  if (outcome.kind !== "ok" && !(outcome.kind === "conflict" && outcome.field === "locality")) return outcome
  const codes = await localityCodes(chosen)
  if (!codes?.length) return { kind: "unverified" }
  if (codes.includes(lookup.postalCode)) return { kind: "ok" }
  return { kind: "conflict", field: "locality", options: lookup.matches.filter((match) => sameProvince(match.province, chosen.province)) }
}

/** Resultado de comprobar un domicilio completo. Sólo `conflict` impide guardarlo. */
export type DestinationCheck =
  | { status: "ok" | "unknown" | "unverified" | "unavailable" }
  | { status: "conflict"; field: "province" | "locality" }

export async function checkDestination(lookup: PostalCodeLookup, destination: PostalDestination, localityCodes: LocalityCodes): Promise<DestinationCheck> {
  const outcome = await settlePostalCode(lookup, destination, localityCodes)
  if (outcome.kind === "conflict") return { status: "conflict", field: outcome.field }
  return { status: outcome.kind === "ok" || outcome.kind === "unknown" ? outcome.kind : "unverified" }
}

export const conflictMessage = (field: "province" | "locality", { province, locality }: PostalDestination, postalCode: string) =>
  `El código postal ${postalCode} no corresponde a ${field === "province" ? province : locality}.`
