import "server-only"

import { checkDestination, conflictMessage, type DestinationCheck, type PostalCodeLookup, type PostalDestination } from "../validation/postal-code-lookup.ts"
import {
  ARGENTINA_PROVINCES,
  FIELD_LIMITS,
  normalizeArgentineLocality,
  normalizeArgentineLocationKey,
  normalizeArgentineProvinceKey,
} from "../validation/account-fields.ts"

import {
  AndreaniClient,
  AndreaniError,
  resolveAndreaniReferenceEnvironment,
  sanitizeAndreaniMessage,
} from "./client.ts"
import type { AndreaniLocality } from "./types.ts"

function logCheckoutDestinationFailure(
  operation: "localidades" | "codigos-postales" | "destinos-por-cp",
  province: string,
  error: unknown,
) {
  const safeError =
    error instanceof AndreaniError
      ? error.toJSON()
      : {
          code: "REQUEST_FAILED" as const,
          message: sanitizeAndreaniMessage(error),
          status: null,
          retryable: false,
        }

  console.error("[checkout-destinos] fallo", {
    proveedor: operation === "localidades" ? "georef" : "andreani",
    operacion: operation,
    provincia: province,
    status: safeError.status,
    mensaje: safeError.message,
  })
}

const TERRITORIAL_CACHE_TTL_MS = 24 * 60 * 60 * 1000
// v2.0 devuelve 502 (origen caído detrás de Cloudflare) al 2026-08-23; v1.0
// expone el mismo contrato ({ asentamientos: [{ id, nombre }] }) y funciona.
const GEOREF_API_URL =
  "https://apis.datos.gob.ar/georef/api/v1.0/asentamientos"
// Descarga oficial completa del mismo dataset de asentamientos (mismos IDs y
// nombres que la API, servida por otro origen). La API devolvió 521 (origen
// caído) el 2026-12-07 mientras esta descarga seguía disponible: se usa solo
// como respaldo cuando la API falla, cacheada en memoria (~5 MB, 1 vez/día).
const GEOREF_BULK_SETTLEMENTS_URL =
  "https://infra.datos.gob.ar/georef/asentamientos.json"
const GEOREF_BULK_CACHE_KEY = "asentamientos"
const CABA_LOCALITIES: readonly CheckoutLocalityOption[] = [
  { id: "02", name: "CIUDAD AUTÓNOMA DE BUENOS AIRES" },
]

const PROVINCE_IDS = new Map([
  ["BUENOSAIRES", "06"],
  ["CABA", "02"],
  ["CATAMARCA", "10"],
  ["CHACO", "22"],
  ["CHUBUT", "26"],
  ["CORDOBA", "14"],
  ["CORRIENTES", "18"],
  ["ENTRERIOS", "30"],
  ["FORMOSA", "34"],
  ["JUJUY", "38"],
  ["LAPAMPA", "42"],
  ["LARIOJA", "46"],
  ["MENDOZA", "50"],
  ["MISIONES", "54"],
  ["NEUQUEN", "58"],
  ["RIONEGRO", "62"],
  ["SALTA", "66"],
  ["SANJUAN", "70"],
  ["SANLUIS", "74"],
  ["SANTACRUZ", "78"],
  ["SANTAFE", "82"],
  ["SANTIAGODELESTERO", "86"],
  ["TIERRADELFUEGO", "94"],
  ["TUCUMAN", "90"],
])

export interface CheckoutLocalityOption {
  id: string
  name: string
  /** Departamentos o partidos donde se repite el nombre; sólo si son varios. */
  departments?: string[]
}

interface TimedCacheEntry<T> {
  data: T
  expiresAt: number
}

interface GeorefSettlementRecord {
  id: string
  nombre: string
  departamento?: { nombre?: unknown } | null
}

interface CheckoutDestinationDependencies {
  env?: NodeJS.ProcessEnv
  fetch?: typeof fetch
  getAndreaniLocalities?: (locality: string) => Promise<AndreaniLocality[]>
  getAndreaniLocalitiesByPostalCode?: (postalCode: string) => Promise<AndreaniLocality[]>
}

const provinceLocalityCache = new Map<
  string,
  TimedCacheEntry<CheckoutLocalityOption[]>
>()
const provinceLocalityRequests = new Map<
  string,
  Promise<CheckoutLocalityOption[]>
>()
const postalCodeCache = new Map<string, TimedCacheEntry<string[]>>()
const postalCodeRequests = new Map<string, Promise<string[]>>()
const destinationsByPostalCodeCache = new Map<
  string,
  TimedCacheEntry<PostalCodeLookup>
>()
const destinationsByPostalCodeRequests = new Map<
  string,
  Promise<PostalCodeLookup>
>()
const georefBulkCache = new Map<
  string,
  TimedCacheEntry<Map<string, CheckoutLocalityOption[]>>
>()
const georefBulkRequests = new Map<
  string,
  Promise<Map<string, CheckoutLocalityOption[]>>
>()

export function isCheckoutDestinationCached(
  province: string,
  locality: string,
  postalCode: string,
): boolean {
  const resolvedProvince = resolveProvince(province)
  const localityKey = normalizeArgentineLocationKey(locality)
  if (!localityKey || !/^\d{4}$/.test(postalCode)) return false

  const cached = postalCodeCache.get(`${resolvedProvince.key}:${localityKey}`)
  return Boolean(
    cached &&
      cached.expiresAt > Date.now() &&
      cached.data.includes(postalCode),
  )
}

async function getCachedTerritorialData<T>(
  key: string,
  cache: Map<string, TimedCacheEntry<T>>,
  requests: Map<string, Promise<T>>,
  load: () => Promise<T>,
) {
  const cached = cache.get(key)
  if (cached && cached.expiresAt > Date.now()) return cached.data

  const pending = requests.get(key)
  if (pending) return pending

  const request = load()
  requests.set(key, request)
  try {
    const data = await request
    cache.set(key, {
      data,
      expiresAt: Date.now() + TERRITORIAL_CACHE_TTL_MS,
    })
    return data
  } finally {
    if (requests.get(key) === request) requests.delete(key)
  }
}

function resolveProvince(value: string) {
  const name = value.trim()
  const key = normalizeArgentineProvinceKey(name)
  const id = PROVINCE_IDS.get(key)

  if (!id) {
    throw new AndreaniError(
      "VALIDATION_ERROR",
      "Seleccioná una provincia válida.",
    )
  }

  return { id, key }
}

function parseGeorefLocalities(payload: unknown): CheckoutLocalityOption[] {
  if (!payload || typeof payload !== "object") {
    throw new AndreaniError(
      "INVALID_RESPONSE",
      "Georef devolvió una respuesta territorial inválida.",
    )
  }

  const records = (payload as { asentamientos?: unknown }).asentamientos
  if (!Array.isArray(records)) {
    throw new AndreaniError(
      "INVALID_RESPONSE",
      "Georef devolvió un listado territorial inválido.",
    )
  }

  const unique = new Map<string, CheckoutLocalityOption>()
  const departments = new Map<string, Set<string>>()
  for (const record of records) {
    if (!record || typeof record !== "object") continue
    const item = record as Partial<GeorefSettlementRecord>
    if (typeof item.id !== "string" || typeof item.nombre !== "string") continue

    const name = normalizeArgentineLocality(item.nombre)
    const key = normalizeArgentineLocationKey(name)
    if (!name || !key) continue
    if (!unique.has(key)) unique.set(key, { id: item.id, name })
    const department = item.departamento?.nombre
    if (typeof department === "string" && department.trim()) {
      const known = departments.get(key) ?? new Set<string>()
      known.add(department.trim())
      departments.set(key, known)
    }
  }

  // Un nombre repetido es una sola opción (el pedido guarda el nombre): se
  // informa dónde se repite y lo distingue el código postal.
  const options = [...unique].map(([key, option]): CheckoutLocalityOption => {
    const names = [...(departments.get(key) ?? [])]
    return names.length > 1
      ? { ...option, departments: names.sort((left, right) => left.localeCompare(right, "es-AR")) }
      : option
  })
  return options.sort((left, right) =>
    left.name.localeCompare(right.name, "es-AR", { sensitivity: "base" }),
  )
}

/**
 * Andreani no ofrece un endpoint "todas las localidades de una provincia"
 * (`/v1/localidades` sólo acepta `localidad` o `codigosPostales` puntuales;
 * filtrar por `provincia`/`idprovincia` solo devuelve 404, verificado en
 * vivo). Por eso no se puede armar la intersección Georef ∩ Andreani con una
 * sola consulta, y consultar Andreani una vez por localidad de Georef sería
 * un N+1 real (miles de requests por provincia grande).
 *
 * En cambio, se reutiliza `postalCodeCache`: cada vez que el flujo normal
 * pide los CP de una localidad puntual (`getCheckoutPostalCodes`) y Andreani
 * responde con cero CP utilizables, esa localidad queda marcada acá. El
 * listado automático se filtra con ese conocimiento ya adquirido -- sin
 * ninguna llamada extra -- y se va autodepurando con el uso real: no es
 * perfecto en frío para una provincia que nadie exploró todavía, pero nunca
 * cuesta una consulta adicional a Andreani ni depende de una lista
 * hardcodeada.
 */
function filterLocalitiesWithUsablePostalCode(
  provinceKey: string,
  localities: CheckoutLocalityOption[],
): CheckoutLocalityOption[] {
  const now = Date.now()
  return localities.filter((option) => {
    const localityKey = normalizeArgentineLocationKey(option.name)
    const cached = postalCodeCache.get(`${provinceKey}:${localityKey}`)
    return !(cached && cached.expiresAt > now && cached.data.length === 0)
  })
}

export async function getCheckoutProvinceLocalities(
  province: string,
  dependencies: CheckoutDestinationDependencies = {},
) {
  return filterLocalitiesWithUsablePostalCode(
    resolveProvince(province).key,
    await getOfficialProvinceLocalities(province, dependencies),
  )
}

/**
 * Localidades oficiales de una provincia, sin descartar las que Andreani no
 * atiende. Sólo consulta el listado oficial (Georef): sirve para ubicar un
 * destino con independencia de cualquier transportista.
 */
export async function getOfficialProvinceLocalities(
  province: string,
  dependencies: CheckoutDestinationDependencies = {},
): Promise<CheckoutLocalityOption[]> {
  const resolvedProvince = resolveProvince(province)

  // CABA siempre es una única localidad: no depende de Georef.
  if (resolvedProvince.key === "CABA") return [...CABA_LOCALITIES]

  const fetchImpl = dependencies.fetch ?? fetch
  return getCachedTerritorialData(
    resolvedProvince.key,
    provinceLocalityCache,
    provinceLocalityRequests,
    async () => {
      try {
        return await fetchGeorefProvinceLocalities(resolvedProvince.id, fetchImpl)
      } catch (primaryError) {
        logCheckoutDestinationFailure("localidades", province, primaryError)
      }

      try {
        const byProvince = await getCachedTerritorialData(
          GEOREF_BULK_CACHE_KEY,
          georefBulkCache,
          georefBulkRequests,
          () => fetchGeorefBulkLocalities(fetchImpl),
        )
        const fallback = byProvince.get(resolvedProvince.id) ?? []
        if (fallback.length === 0) {
          throw new AndreaniError(
            "INVALID_RESPONSE",
            "La descarga oficial de Georef no tiene localidades para la provincia.",
          )
        }
        return fallback
      } catch (fallbackError) {
        logCheckoutDestinationFailure("localidades", province, fallbackError)
        throw new AndreaniError(
          "SERVICE_UNAVAILABLE",
          "No pudimos cargar las localidades.",
          { retryable: true },
        )
      }
    },
  )
}

async function fetchGeorefJson(
  fetchImpl: typeof fetch,
  url: URL | string,
  init: RequestInit & { next?: { revalidate: number } },
): Promise<unknown> {
  const response = await fetchImpl(url, {
    ...init,
    headers: { Accept: "application/json" },
  })
  if (!response.ok) {
    throw new AndreaniError(
      "SERVICE_UNAVAILABLE",
      "No pudimos cargar las localidades.",
      { status: response.status, retryable: true },
    )
  }
  return response.json()
}

async function fetchGeorefProvinceLocalities(
  provinceId: string,
  fetchImpl: typeof fetch,
): Promise<CheckoutLocalityOption[]> {
  const url = new URL(GEOREF_API_URL)
  url.searchParams.set("provincia", provinceId)
  url.searchParams.set("campos", "id,nombre,departamento.nombre")
  url.searchParams.set("max", "5000")

  return parseGeorefLocalities(
    await fetchGeorefJson(fetchImpl, url, {
      signal: AbortSignal.timeout(8_000),
      next: { revalidate: 86_400 },
    }),
  )
}

async function fetchGeorefBulkLocalities(
  fetchImpl: typeof fetch,
): Promise<Map<string, CheckoutLocalityOption[]>> {
  // ~5 MB: supera el límite de 2 MB de la caché de datos de Next, así que se
  // cachea solo en memoria (georefBulkCache) y nunca en la caché de fetch.
  const payload = await fetchGeorefJson(fetchImpl, GEOREF_BULK_SETTLEMENTS_URL, {
    signal: AbortSignal.timeout(20_000),
    cache: "no-store",
  })
  const records =
    payload && typeof payload === "object"
      ? (payload as { asentamientos?: unknown }).asentamientos
      : undefined
  if (!Array.isArray(records)) {
    throw new AndreaniError(
      "INVALID_RESPONSE",
      "Georef devolvió un listado territorial inválido.",
    )
  }

  const recordsByProvince = new Map<string, unknown[]>()
  for (const record of records) {
    if (!record || typeof record !== "object") continue
    const provinceRef = (record as { provincia?: unknown }).provincia
    const provinceId =
      provinceRef && typeof provinceRef === "object"
        ? (provinceRef as { id?: unknown }).id
        : undefined
    if (typeof provinceId !== "string") continue
    const bucket = recordsByProvince.get(provinceId)
    if (bucket) bucket.push(record)
    else recordsByProvince.set(provinceId, [record])
  }

  const localitiesByProvince = new Map<string, CheckoutLocalityOption[]>()
  for (const [provinceId, provinceRecords] of recordsByProvince) {
    localitiesByProvince.set(
      provinceId,
      parseGeorefLocalities({ asentamientos: provinceRecords }),
    )
  }
  return localitiesByProvince
}

/**
 * Cliente de sólo lectura del catálogo de referencia (localidades/CP). Se
 * consulta siempre en el mismo ambiente que la tarifa -- ver
 * `resolveAndreaniReferenceEnvironment`. Son GET públicos (`performFetch` los
 * permite en PROD sin más autorización), así que no hace falta ningún permiso
 * adicional de creación/tarifa.
 */
function createReferenceClient(env: NodeJS.ProcessEnv | undefined, timeoutMs: number) {
  const referenceEnv = { ...(env ?? process.env) }
  const environment = resolveAndreaniReferenceEnvironment(referenceEnv)
  referenceEnv.ANDREANI_ENV = environment

  return new AndreaniClient({
    env: referenceEnv,
    productionAccess: environment === "PROD" ? "tariffs-only" : undefined,
    timeoutMs,
  })
}

const provinceNameByKey = new Map(
  ARGENTINA_PROVINCES.map((name) => [normalizeArgentineProvinceKey(name), name]),
)

/**
 * Destinos que comparten un código postal: el camino inverso de
 * `getCheckoutPostalCodes`, con las mismas dos fuentes (Andreani informa qué
 * localidades tienen ese CP y Georef aporta el nombre oficial, que es el que
 * ofrece el selector). `complete` es false cuando alguna localidad informada
 * no está en el catálogo oficial: ahí no se puede afirmar que la coincidencia
 * sea única.
 */
export async function getCheckoutDestinationsByPostalCode(
  postalCode: string,
  dependencies: CheckoutDestinationDependencies = {},
): Promise<PostalCodeLookup> {
  if (!/^\d{4}$/.test(postalCode)) {
    throw new AndreaniError(
      "VALIDATION_ERROR",
      "El código postal tiene que tener 4 números.",
    )
  }

  return getCachedTerritorialData(
    postalCode,
    destinationsByPostalCodeCache,
    destinationsByPostalCodeRequests,
    async () => {
      const search =
        dependencies.getAndreaniLocalitiesByPostalCode ??
        ((code: string) =>
          createReferenceClient(dependencies.env, 12_000).getLocalidades({
            codigosPostales: code,
          }))

      let found: AndreaniLocality[]
      try {
        found = await search(postalCode)
      } catch (error) {
        if (!(error instanceof AndreaniError && error.status === 404)) {
          logCheckoutDestinationFailure("destinos-por-cp", postalCode, error)
          throw error
        }
        found = []
      }

      const namesByProvince = new Map<string, Set<string>>()
      for (const item of found) {
        if (!item.codigosPostales.includes(postalCode)) continue
        const province = provinceNameByKey.get(
          normalizeArgentineProvinceKey(item.provincia),
        )
        if (!province) continue
        const names = namesByProvince.get(province) ?? new Set<string>()
        names.add(normalizeArgentineLocationKey(item.localidad))
        namesByProvince.set(province, names)
      }

      const resolved = await Promise.all(
        [...namesByProvince].map(async ([province, names]) => {
          const official = await getCheckoutProvinceLocalities(province, dependencies)
          // CABA es una única localidad oficial, se llame como se llame en Andreani.
          if (province === "CABA") return { province, options: official, complete: true }
          const options = official.filter((option) => names.has(normalizeArgentineLocationKey(option.name)))
          return { province, options, complete: options.length === names.size }
        }),
      )

      return {
        postalCode,
        provinces: [...namesByProvince.keys()].sort((left, right) => left.localeCompare(right, "es-AR")),
        matches: resolved
          .flatMap(({ province, options }) => options.map((option) => ({ province, locality: option.name })))
          .sort((left, right) =>
            left.province.localeCompare(right.province, "es-AR") ||
            left.locality.localeCompare(right.locality, "es-AR")),
        complete: resolved.every((item) => item.complete),
      }
    },
  )
}

export async function getCheckoutPostalCodes(
  province: string,
  locality: string,
  dependencies: CheckoutDestinationDependencies = {},
) {
  const resolvedProvince = resolveProvince(province)
  const normalizedLocality = normalizeArgentineLocality(locality)
  const localityKey = normalizeArgentineLocationKey(normalizedLocality)
  if (
    normalizedLocality.length < 2 ||
    normalizedLocality.length > FIELD_LIMITS.locality ||
    !/\p{L}/u.test(normalizedLocality) ||
    !localityKey
  ) {
    throw new AndreaniError(
      "VALIDATION_ERROR",
      "Seleccioná una localidad válida.",
    )
  }

  const officialLocalities = await getCheckoutProvinceLocalities(
    province,
    dependencies,
  )
  const officialLocality = officialLocalities.find(
    (option) => normalizeArgentineLocationKey(option.name) === localityKey,
  )
  if (!officialLocality) {
    throw new AndreaniError(
      "VALIDATION_ERROR",
      "La localidad no corresponde a la provincia seleccionada.",
    )
  }

  const cacheKey = `${resolvedProvince.key}:${localityKey}`
  const postalCodes = await getCachedTerritorialData(
    cacheKey,
    postalCodeCache,
    postalCodeRequests,
    async () => {
      const getAndreaniLocalities =
        dependencies.getAndreaniLocalities ??
        // CABA se modela como una única localidad Andreani ("CIUDAD
        // AUTÓNOMA DE BUENOS AIRES" / provincia "CAPITAL FEDERAL") que
        // agrupa ~436 códigos postales -- Andreani no tiene una entrada
        // por barrio (verificado: buscar "RECOLETA"/"CABALLITO"/etc. como
        // localidad no devuelve nada). Es la única localidad del país con
        // un resultado tan grande, y puede tardar 15-20s en responder
        // (medido en vivo), muy por encima del timeout general de
        // Andreani (10s) pensado para localidades chicas como el resto
        // del país. Sin este margen, esta consulta puntual siempre
        // expira antes de tiempo y el frontend lo muestra como "sin
        // códigos postales" en vez de como la falla de red que es.
        ((name: string) =>
          createReferenceClient(dependencies.env, 25_000).getLocalidades({
            localidad: name,
          }))

      let andreaniLocalities: AndreaniLocality[]
      try {
        andreaniLocalities = await getAndreaniLocalities(officialLocality.name)
      } catch (error) {
        if (error instanceof AndreaniError && error.status === 404) return []
        logCheckoutDestinationFailure("codigos-postales", province, error)
        throw error
      }

      return [
        ...new Set(
          andreaniLocalities
            .filter(
              (item) =>
                normalizeArgentineProvinceKey(item.provincia) ===
                resolvedProvince.key,
            )
            .flatMap((item) => item.codigosPostales)
            .filter((postalCode) => /^\d{4}$/.test(postalCode)),
        ),
      ].sort((left, right) => left.localeCompare(right, "es-AR"))
    },
  )

  return {
    locality: officialLocality.name,
    postalCodes,
  }
}

/** Espera máxima al guardar un domicilio: con el catálogo caído no se frena a nadie. */
const DESTINATION_CHECK_TIMEOUT_MS = 8_000

/**
 * ¿El código postal corresponde a esa provincia y localidad? Lo decide el
 * servidor antes de guardar un domicilio. Sólo `conflict` (el catálogo lo
 * confirma) impide guardarlo; un código desconocido, una localidad que el
 * catálogo no informa o el catálogo caído no alcanzan para rechazarlo.
 */
export async function checkCheckoutDestination(
  { province, locality, postalCode }: PostalDestination & { postalCode: string },
  dependencies: CheckoutDestinationDependencies & { timeoutMs?: number } = {},
): Promise<DestinationCheck & { message?: string }> {
  if (!province.trim() || !locality.trim() || !/^\d{4}$/.test(postalCode)) return { status: "unverified" }
  const destination = { province: province.trim(), locality: locality.trim() }
  const localityCodes = async () => {
    try {
      return (await getCheckoutPostalCodes(destination.province, destination.locality, dependencies)).postalCodes
    } catch (error) {
      if (error instanceof AndreaniError && error.code === "VALIDATION_ERROR") return null
      throw error
    }
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const check = await Promise.race([
      getCheckoutDestinationsByPostalCode(postalCode, dependencies).then((lookup) => checkDestination(lookup, destination, localityCodes)),
      new Promise<DestinationCheck>((resolve) => {
        timer = setTimeout(() => resolve({ status: "unavailable" }), dependencies.timeoutMs ?? DESTINATION_CHECK_TIMEOUT_MS)
      }),
    ])
    return check.status === "conflict"
      ? { ...check, message: `${conflictMessage(check.field, destination, postalCode)} Revisá el domicilio.` }
      : check
  } catch {
    // La causa ya quedó registrada donde falló el catálogo.
    return { status: "unavailable" }
  } finally {
    clearTimeout(timer)
  }
}

export function resetCheckoutDestinationStateForTests() {
  provinceLocalityCache.clear()
  provinceLocalityRequests.clear()
  postalCodeCache.clear()
  postalCodeRequests.clear()
  destinationsByPostalCodeCache.clear()
  destinationsByPostalCodeRequests.clear()
  georefBulkCache.clear()
  georefBulkRequests.clear()
}
