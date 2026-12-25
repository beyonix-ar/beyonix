import "server-only"

import { checkCheckoutDestination, getCheckoutDestinationsByPostalCode, getOfficialProvinceLocalities } from "@/lib/andreani/checkout-destinations"
import type { DestinationAddress } from "@/lib/packing/api-types"
import { ARGENTINA_PROVINCES, normalizeArgentineLocationKey } from "@/lib/validation/account-fields"
import { toCorreoArgentinoProvinceCode } from "../provinces"
import type { SimDestination, TariffDocument } from "./types"
import { resolveZone } from "./zones"

export interface DestinationReview { blocked: string | null; warning: string | null; /** Qué se pudo comprobar del domicilio y con qué fuente. */ address: DestinationAddress }
const LOOKUP_TIMEOUT_MS = 4_000

const CATALOG = "Catálogo de códigos postales", OFFICIAL = "Listado oficial de localidades (Georef)"

type Dependencies = Parameters<typeof getCheckoutDestinationsByPostalCode>[1]

async function within<T>(work: Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([work, new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), LOOKUP_TIMEOUT_MS) })])
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/** ¿La localidad existe en esa provincia? null = el listado oficial no respondió. No depende de Andreani. */
async function isOfficialLocality(province: string, locality: string, dependencies: Dependencies): Promise<boolean | null> {
  const names = await within(getOfficialProvinceLocalities(province, dependencies))
  return names && names.some((option) => normalizeArgentineLocationKey(option.name) === normalizeArgentineLocationKey(locality))
}

/**
 * ¿La dirección es coherente? Se responde SIEMPRE con el catálogo territorial:
 * que el tarifario tenga una zona para ese código postal —aunque sea una regla
 * exacta o un destino cotizado— dice cuánto cuesta, no que la localidad sea de ahí.
 * El catálogo de códigos (el de Andreani) sólo IDENTIFICA lugares: que Andreani
 * no llegue a un destino, o no responda, no decide nada sobre Correo.
 *
 * Bloquea una contradicción comprobada. Que falten datos sólo bloquea si la zona
 * depende de la provincia o la localidad; con una regla del código postal se avisa.
 */
export async function reviewDestination(document: TariffDocument, destination: SimDestination, dependencies: Dependencies = {}): Promise<DestinationReview> {
  const zone = resolveZone(document, destination, document.origin.code)
  // Sin zona no hay precio que frenar: el motor ya explica por qué (excluido, sin cobertura…).
  const placeDecides = zone.ok && (zone.rule.kind !== "postal_code" || zone.sameOrigin === true)
  const insufficient = (message: string, fix: string): DestinationReview => ({
    blocked: placeDecides ? `${message} ${fix}` : null, warning: placeDecides ? null : message, address: { status: "insufficient", source: null, message },
  })
  const province = ARGENTINA_PROVINCES.find((name) => toCorreoArgentinoProvinceCode(name) === destination.provinceCode)
  if (!province) return unverified("No se pudo identificar la provincia.", null)
  const { postalCode } = destination
  const locality = destination.locality?.trim() ?? ""
  const conflict = (message: string): DestinationReview => ({ blocked: message, warning: null, address: { status: "conflict", source: CATALOG, message } })
  const verified = (message: string): DestinationReview => ({ blocked: null, warning: null, address: { status: "verified", source: CATALOG, message } })

  let unknownCode = false
  if (locality) {
    const check = await checkCheckoutDestination({ province, locality, postalCode }, { ...dependencies, timeoutMs: LOOKUP_TIMEOUT_MS })
    if (check.status === "conflict") return conflict(check.message ?? "El código postal no corresponde a ese destino.")
    if (check.status === "ok") return verified("Provincia, localidad y código postal coinciden.")
    if (check.status === "unverified") return unverified("La localidad no figura con ese código postal en el catálogo.", CATALOG)
    unknownCode = check.status === "unknown"
  } else {
    const lookup = await within(getCheckoutDestinationsByPostalCode(postalCode, dependencies))
    if (lookup?.provinces.some((name) => toCorreoArgentinoProvinceCode(name) === destination.provinceCode)) {
      // CABA es una única localidad: con la provincia alcanza. En el resto falta saber cuál es.
      return destination.provinceCode === "C" ? verified("El código postal es de esa provincia.")
        : { blocked: null, warning: null, address: { status: "unverified", source: CATALOG, message: `El código postal es de ${province}, pero sin la localidad no se puede comprobar la dirección.` } }
    }
    if (lookup?.provinces.length) return conflict(`El código postal ${postalCode} no corresponde a ${province}.`)
    unknownCode = lookup !== null
  }

  // Sin el catálogo de códigos queda el listado oficial, que confirma la localidad pero no conoce códigos postales.
  const why = unknownCode ? `El código postal ${postalCode} no figura en el catálogo` : "El catálogo de códigos postales no respondió"
  const official = locality ? await isOfficialLocality(province, locality, dependencies) : null
  if (official === false) return insufficient(`${locality} no figura entre las localidades oficiales de ${province}.`, "Revisá el nombre o agregá el código postal como excepción en Cobertura y zonas.")
  if (unknownCode) return official
    ? unverified(`${why}. ${locality} sí es una localidad oficial de ${province}: verificá el código postal.`, OFFICIAL)
    : insufficient(`${why}, así que no se puede comprobar la provincia.`, `${locality ? "" : "Indicá la localidad. "}Si es correcto, agregalo como excepción en Cobertura y zonas.`)
  return unavailable(official ? `${why}. ${locality} sí es una localidad oficial de ${province}, pero falta comprobar el código postal.` : `${why}. No se pudo comprobar que el código postal sea de esa dirección.`, official ? OFFICIAL : null)
}

const unverified = (message: string, source: string | null): DestinationReview => ({ blocked: null, warning: message, address: { status: "unverified", source, message } })
const unavailable = (message: string, source: string | null): DestinationReview => ({ blocked: null, warning: message, address: { status: "unavailable", source, message } })
