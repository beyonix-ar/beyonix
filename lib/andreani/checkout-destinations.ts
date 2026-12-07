import "server-only"

import {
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
  operation: "localidades" | "codigos-postales",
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
}

interface TimedCacheEntry<T> {
  data: T
  expiresAt: number
}

interface GeorefSettlementRecord {
  id: string
  nombre: string
}

interface CheckoutDestinationDependencies {
  env?: NodeJS.ProcessEnv
  fetch?: typeof fetch
  getAndreaniLocalities?: (locality: string) => Promise<AndreaniLocality[]>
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
  for (const record of records) {
    if (!record || typeof record !== "object") continue
    const item = record as Partial<GeorefSettlementRecord>
    if (typeof item.id !== "string" || typeof item.nombre !== "string") continue

    const name = normalizeArgentineLocality(item.nombre)
    const key = normalizeArgentineLocationKey(name)
    if (name && key && !unique.has(key)) unique.set(key, { id: item.id, name })
  }

  return [...unique.values()].sort((left, right) =>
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
  const resolvedProvince = resolveProvince(province)

  // CABA siempre es una única localidad Andreani: no depende de Georef.
  if (resolvedProvince.key === "CABA") {
    return filterLocalitiesWithUsablePostalCode(resolvedProvince.key, [
      ...CABA_LOCALITIES,
    ])
  }

  const fetchImpl = dependencies.fetch ?? fetch
  const localities = await getCachedTerritorialData(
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

  return filterLocalitiesWithUsablePostalCode(resolvedProvince.key, localities)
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
  url.searchParams.set("campos", "id,nombre")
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
        ((name: string) => {
          const referenceEnv = { ...(dependencies.env ?? process.env) }
          const environment = resolveAndreaniReferenceEnvironment(referenceEnv)
          referenceEnv.ANDREANI_ENV = environment

          return new AndreaniClient({
            env: referenceEnv,
            // El catálogo de referencia (localidades/CP/sucursales) se
            // consulta siempre en el mismo ambiente que la tarifa -- ver
            // `resolveAndreaniReferenceEnvironment`. Son GET públicos
            // (`performFetch` los permite en PROD sin más autorización), así
            // que no hace falta ningún permiso adicional de creación/tarifa.
            productionAccess:
              environment === "PROD" ? "tariffs-only" : undefined,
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
            timeoutMs: 25_000,
          }).getLocalidades({ localidad: name })
        })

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

export function resetCheckoutDestinationStateForTests() {
  provinceLocalityCache.clear()
  provinceLocalityRequests.clear()
  postalCodeCache.clear()
  postalCodeRequests.clear()
  georefBulkCache.clear()
  georefBulkRequests.clear()
}
