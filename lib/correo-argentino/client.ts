import type { QuoteFailureReason } from "../shipping/quote-failure.ts"
import "server-only"

import { request as httpsRequest } from "node:https"

import { createSharedRequests } from "../async/shared-requests.ts"
import type {
  CorreoArgentinoAddress,
  CorreoArgentinoAgency,
  CorreoArgentinoAgencyHours,
  CorreoArgentinoAgencyService,
  CorreoArgentinoConnectionTestResult,
  CorreoArgentinoDeliveredType,
  CorreoArgentinoEnvironment,
  CorreoArgentinoErrorCode,
  CorreoArgentinoImportShipmentInput,
  CorreoArgentinoImportShipmentResult,
  CorreoArgentinoIntegrationStatus,
  CorreoArgentinoPackageDimensions,
  CorreoArgentinoPackagesRateRequest,
  CorreoArgentinoPackagesRateResponse,
  CorreoArgentinoProductType,
  CorreoArgentinoRate,
  CorreoArgentinoRateRequest,
  CorreoArgentinoRateResponse,
  CorreoArgentinoSafeError,
  CorreoArgentinoShipmentAddress,
  CorreoArgentinoStackedPackage,
  CorreoArgentinoTrackingEvent,
  CorreoArgentinoTrackingResult,
  CorreoArgentinoValidatedUser,
  CorreoArgentinoWeekday,
} from "./types.ts"
import { toCorreoArgentinoProvinceCode } from "./provinces.ts"

/**
 * Cliente de la API MiCorreo (documento oficial del 2026-05-18).
 *
 * - URL base fija por ambiente, tal como la publica Correo Argentino.
 * - Autenticación: POST /token con HTTP Basic; el resto con Bearer JWT.
 * - Reintentos sólo ante 429, 5xx, timeouts y fallas de red, con retroceso
 *   exponencial (lo que recomienda la documentación para 429). Un 401 renueva
 *   el token una única vez.
 * - La importación es idempotente por `extOrderId`: la API rechaza una segunda
 *   importación con "La orden ya fue importada con anterioridad", que se
 *   informa como `already_imported` en vez de error.
 * - PROD queda bloqueado salvo autorización explícita
 *   (CORREO_ARGENTINO_ALLOW_PROD=true) y nunca bajo NODE_ENV=test.
 *
 * Se usa node:https y no fetch porque el seguimiento oficial es un GET con
 * cuerpo JSON (`/shipping/tracking`), que fetch no permite enviar.
 */

export const CORREO_ARGENTINO_BASE_URLS: Record<CorreoArgentinoEnvironment, string> = {
  TEST: "https://apitest.correoargentino.com.ar/micorreo/v1",
  PROD: "https://api.correoargentino.com.ar/micorreo/v1",
}

/** Límites de cotización documentados en /rates y /rates/packages. */
export const CORREO_ARGENTINO_RATE_LIMITS = {
  minWeightGrams: 1,
  maxWeightGrams: 50_000,
  maxSideCm: 200,
  maxSidesSumCm: 300,
} as const

/** Rango de lados que valida /shipping/import ("El alto debe estar entre 0 y 255"). */
const IMPORT_MAX_SIDE_CM = 255
/** /shipping/import trunca piso y departamento a 3 caracteres. */
const IMPORT_FLOOR_APARTMENT_MAX_LENGTH = 3

const DEFAULT_TIMEOUT_MS = 10_000
const DEFAULT_MAX_RETRIES = 2
const DEFAULT_RETRY_BASE_DELAY_MS = 500
const TOKEN_REFRESH_MARGIN_MS = 60_000
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024
/** "expires" del token se informa en hora argentina sin zona (ej. "2022-04-26 21:16:20", exp JWT = 00:16:20Z). */
const ARGENTINA_OFFSET = "-03:00"
/** Provincia usada sólo por la prueba de conexión para validar customerId con GET /agencies. */
const CONNECTION_TEST_PROVINCE_CODE = "C"
const ALREADY_IMPORTED_PATTERN = /ya fue importada/i

export class CorreoArgentinoError extends Error {
  readonly code: CorreoArgentinoErrorCode
  readonly status: number | null
  readonly retryable: boolean
  /** Sólo clasificación interna de cotizaciones: no se serializa ni se muestra. */
  readonly reason: QuoteFailureReason | null

  constructor(
    code: CorreoArgentinoErrorCode,
    message: string,
    options: { status?: number | null; retryable?: boolean; reason?: QuoteFailureReason } = {},
  ) {
    super(message)
    this.name = "CorreoArgentinoError"
    this.code = code
    this.status = options.status ?? null
    this.retryable = options.retryable ?? false
    this.reason = options.reason ?? null
  }

  toJSON(): CorreoArgentinoSafeError {
    return { code: this.code, message: this.message, status: this.status, retryable: this.retryable }
  }
}

// ── Configuración ───────────────────────────────────────────────────────────

export interface CorreoArgentinoResolvedConfig {
  environment: CorreoArgentinoEnvironment
  baseUrl: string
  user: string
  password: string
  customerId: string
  /**
   * CP de origen para cotizar (`postalCodeOrigin`, obligatorio en /rates).
   * Sólo lo necesita el checkout: la prueba de conexión no lo usa.
   */
  originPostalCode: string | null
}

function nonEmpty(value: string | undefined) {
  const trimmed = value?.trim()
  return trimmed ? trimmed : null
}

export function resolveCorreoArgentinoEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): CorreoArgentinoEnvironment {
  const raw = nonEmpty(env.CORREO_ARGENTINO_ENV)?.toUpperCase() ?? "TEST"
  if (raw !== "TEST" && raw !== "PROD") {
    throw new CorreoArgentinoError(
      "CONFIGURATION_ERROR",
      "El ambiente de Correo Argentino no está configurado correctamente (TEST o PROD).",
    )
  }
  return raw
}

export function resolveCorreoArgentinoConfig(
  env: NodeJS.ProcessEnv = process.env,
): CorreoArgentinoResolvedConfig {
  const environment = resolveCorreoArgentinoEnvironment(env)
  if (environment === "PROD" && (env.CORREO_ARGENTINO_ALLOW_PROD !== "true" || env.NODE_ENV === "test")) {
    throw new CorreoArgentinoError(
      "PRODUCTION_BLOCKED",
      "El acceso a Correo Argentino PROD no está autorizado (CORREO_ARGENTINO_ALLOW_PROD).",
    )
  }
  const user = nonEmpty(env[`CORREO_ARGENTINO_${environment}_USER`])
  const password = nonEmpty(env[`CORREO_ARGENTINO_${environment}_PASSWORD`])
  const customerId = nonEmpty(env[`CORREO_ARGENTINO_${environment}_CUSTOMER_ID`])
  if (!user || !password || !customerId) {
    throw new CorreoArgentinoError(
      "CONFIGURATION_ERROR",
      `La configuración de Correo Argentino ${environment} está incompleta (usuario, contraseña y customerId).`,
    )
  }
  if (!/^\d{1,20}$/.test(customerId)) {
    throw new CorreoArgentinoError(
      "CONFIGURATION_ERROR",
      `El customerId de Correo Argentino ${environment} debe ser numérico.`,
    )
  }
  const originPostalCode = nonEmpty(env[`CORREO_ARGENTINO_${environment}_ORIGIN_POSTAL_CODE`])
  if (originPostalCode !== null && !/^\d{4}$/.test(originPostalCode)) {
    throw new CorreoArgentinoError(
      "CONFIGURATION_ERROR",
      `El código postal de origen de Correo Argentino ${environment} debe tener 4 números.`,
    )
  }
  return { environment, baseUrl: CORREO_ARGENTINO_BASE_URLS[environment], user, password, customerId, originPostalCode }
}

export function getCorreoArgentinoIntegrationStatus(
  env: NodeJS.ProcessEnv = process.env,
): CorreoArgentinoIntegrationStatus {
  let environment: CorreoArgentinoEnvironment | "INVALID" = "INVALID"
  try {
    environment = resolveCorreoArgentinoEnvironment(env)
    resolveCorreoArgentinoConfig(env)
    return { environment, configured: true, message: `Credenciales MiCorreo ${environment} configuradas.` }
  } catch (error) {
    return { environment, configured: false, message: normalizeCorreoArgentinoError(error, env).message }
  }
}

// ── Errores ─────────────────────────────────────────────────────────────────

export function sanitizeCorreoArgentinoMessage(value: unknown, env: NodeJS.ProcessEnv = process.env) {
  let message = value instanceof Error ? value.message : String(value ?? "")
  const secrets = [
    env.CORREO_ARGENTINO_TEST_USER,
    env.CORREO_ARGENTINO_TEST_PASSWORD,
    env.CORREO_ARGENTINO_PROD_USER,
    env.CORREO_ARGENTINO_PROD_PASSWORD,
    env.CORREO_ARGENTINO_PAQAR_TEST_API_KEY,
    env.CORREO_ARGENTINO_PAQAR_PROD_API_KEY,
  ].filter((secret): secret is string => Boolean(secret && secret.trim().length >= 3))
  for (const secret of secrets) message = message.replaceAll(secret.trim(), "[DATO PROTEGIDO]")
  return message
    .replace(/\bBasic\s+[A-Za-z0-9+/=]+/gi, "Basic [DATO PROTEGIDO]")
    .replace(/\bApikey\s+[^\s",;]+/gi, "Apikey [DATO PROTEGIDO]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+\-/=]+/gi, "Bearer [DATO PROTEGIDO]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[DATO PROTEGIDO]")
    .replace(/\b(token|password|contraseña)\s*[:=]\s*[^\s,;]+/gi, "$1=[DATO PROTEGIDO]")
    .slice(0, 240)
}

export function normalizeCorreoArgentinoError(
  error: unknown,
  env: NodeJS.ProcessEnv = process.env,
): CorreoArgentinoSafeError {
  if (error instanceof CorreoArgentinoError) {
    return { ...error.toJSON(), message: sanitizeCorreoArgentinoMessage(error.message, env) }
  }
  return {
    code: "REQUEST_FAILED",
    message: "No se pudo completar la comunicación con Correo Argentino.",
    status: null,
    retryable: false,
  }
}

export function errorFromStatus(status: number, apiMessage: string | null): CorreoArgentinoError {
  const detail = apiMessage ? `: ${apiMessage}` : "."
  if (status === 400 || status === 422) {
    return new CorreoArgentinoError("VALIDATION_ERROR", `Correo Argentino rechazó los datos${detail}`, { status })
  }
  if (status === 401) return new CorreoArgentinoError("UNAUTHORIZED", "Correo Argentino rechazó las credenciales.", { status })
  if (status === 402) return new CorreoArgentinoError("REQUEST_FAILED", `Correo Argentino no pudo procesar la solicitud${detail}`, { status })
  if (status === 403) return new CorreoArgentinoError("FORBIDDEN", "Las credenciales no tienen permiso para esta operación.", { status })
  if (status === 404) return new CorreoArgentinoError("NOT_FOUND", `Correo Argentino no encontró el recurso${detail}`, { status })
  if (status === 409) return new CorreoArgentinoError("CONFLICT", `La solicitud entra en conflicto con otra anterior${detail}`, { status })
  if (status === 429) return new CorreoArgentinoError("RATE_LIMITED", "Correo Argentino limitó temporalmente las solicitudes.", { status, retryable: true })
  if (status >= 500) return new CorreoArgentinoError("SERVICE_UNAVAILABLE", "Correo Argentino no está disponible temporalmente.", { status, retryable: true })
  return new CorreoArgentinoError("REQUEST_FAILED", `Respuesta inesperada de Correo Argentino (${status}).`, { status })
}

// ── Transporte HTTP ─────────────────────────────────────────────────────────

export interface CorreoArgentinoHttpRequest {
  method: "GET" | "POST" | "PATCH"
  url: string
  headers: Record<string, string>
  body?: string
  timeoutMs: number
  signal?: AbortSignal
}

export interface CorreoArgentinoHttpResponse {
  status: number
  body: string
}

export type CorreoArgentinoTransport = (request: CorreoArgentinoHttpRequest) => Promise<CorreoArgentinoHttpResponse>

export const httpsTransport: CorreoArgentinoTransport = (request) =>
  new Promise((resolve, reject) => {
    const url = new URL(request.url)
    if (url.protocol !== "https:") {
      reject(new CorreoArgentinoError("CONFIGURATION_ERROR", "Correo Argentino sólo admite HTTPS."))
      return
    }
    const headers: Record<string, string | number> = { ...request.headers }
    if (request.body !== undefined) headers["Content-Length"] = Buffer.byteLength(request.body)

    let settled = false
    const finish = (callback: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      request.signal?.removeEventListener("abort", cancel)
      callback()
    }
    const outgoing = httpsRequest(url, { method: request.method, headers }, (incoming) => {
      const chunks: Buffer[] = []
      let size = 0
      incoming.on("data", (chunk: Buffer) => {
        size += chunk.length
        if (size > MAX_RESPONSE_BYTES) {
          outgoing.destroy()
          finish(() => reject(new CorreoArgentinoError("INVALID_RESPONSE", "La respuesta de Correo Argentino excede el tamaño permitido.")))
          return
        }
        chunks.push(chunk)
      })
      incoming.on("end", () => finish(() => resolve({ status: incoming.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") })))
      incoming.on("error", () => finish(() => reject(networkError())))
    })
    const timer = setTimeout(() => {
      outgoing.destroy()
      finish(() => reject(new CorreoArgentinoError("TIMEOUT", "Correo Argentino tardó demasiado en responder.", { retryable: true })))
    }, request.timeoutMs)
    function cancel() {
      finish(() => reject(request.signal?.reason))
      outgoing.destroy()
    }
    if (request.signal?.aborted) return cancel()
    request.signal?.addEventListener("abort", cancel, { once: true })
    outgoing.on("error", () => finish(() => reject(networkError())))
    if (request.body !== undefined) outgoing.write(request.body)
    outgoing.end()
  })

function networkError() {
  return new CorreoArgentinoError("SERVICE_UNAVAILABLE", "No se pudo conectar con Correo Argentino.", { retryable: true })
}

// ── Lectura segura de respuestas ────────────────────────────────────────────

type JsonRecord = Record<string, unknown>

function isRecord(value: unknown): value is JsonRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function parseJson(body: string): unknown {
  if (!body.trim()) return null
  try {
    return JSON.parse(body)
  } catch {
    throw new CorreoArgentinoError("INVALID_RESPONSE", "Correo Argentino devolvió una respuesta que no es JSON.")
  }
}

export function apiMessageOf(body: string): string | null {
  try {
    const parsed: unknown = JSON.parse(body)
    if (isRecord(parsed)) {
      const message = parsed.message ?? parsed.error
      if (typeof message === "string" && message.trim()) return message.trim().slice(0, 200)
    }
  } catch {
    // Cuerpo no JSON: el código HTTP alcanza para clasificar el error.
  }
  return null
}

function optionalText(value: unknown): string | null {
  if (typeof value === "string") return value.trim() || null
  if (typeof value === "number" && Number.isFinite(value)) return String(value)
  return null
}

function requiredText(value: unknown, message: string): string {
  const text = optionalText(value)
  if (!text) throw new CorreoArgentinoError("INVALID_RESPONSE", message)
  return text
}

function optionalNumber(value: unknown): number | null {
  const parsed = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : Number.NaN
  return Number.isFinite(parsed) ? parsed : null
}

function optionalInteger(value: unknown): number | null {
  const parsed = optionalNumber(value)
  return parsed !== null && Number.isInteger(parsed) && parsed >= 0 ? parsed : null
}

// ── Validación de entradas ──────────────────────────────────────────────────

function invalidInput(message: string): never {
  throw new CorreoArgentinoError("VALIDATION_ERROR", message)
}

function assertPostalCode(value: string, field: string) {
  if (!/^\d{4}$/.test(value)) invalidInput(`${field} debe tener 4 números.`)
}

function assertDeliveredType(value: CorreoArgentinoDeliveredType | undefined) {
  if (value !== undefined && value !== "D" && value !== "S") invalidInput("El tipo de entrega debe ser D o S.")
}

function assertPositiveInteger(value: number, field: string, max: number, min = 1) {
  if (!Number.isInteger(value) || value < min || value > max) invalidInput(`${field} debe ser un entero entre ${min} y ${max}.`)
}

/** Límites documentados para cotizar: 1 a 50.000 g, lados hasta 200 cm y suma de lados hasta 300 cm. */
export function assertCorreoArgentinoRateDimensions(dimensions: CorreoArgentinoPackageDimensions) {
  const limits = CORREO_ARGENTINO_RATE_LIMITS
  assertPositiveInteger(dimensions.weightGrams, "El peso (g)", limits.maxWeightGrams, limits.minWeightGrams)
  assertPositiveInteger(dimensions.heightCm, "El alto (cm)", limits.maxSideCm)
  assertPositiveInteger(dimensions.widthCm, "El ancho (cm)", limits.maxSideCm)
  assertPositiveInteger(dimensions.lengthCm, "El largo (cm)", limits.maxSideCm)
  if (dimensions.heightCm + dimensions.widthCm + dimensions.lengthCm > limits.maxSidesSumCm) {
    invalidInput(`La suma de los lados no puede superar ${limits.maxSidesSumCm} cm.`)
  }
}

function dimensionsBody(dimensions: CorreoArgentinoPackageDimensions) {
  return {
    weight: dimensions.weightGrams,
    height: dimensions.heightCm,
    width: dimensions.widthCm,
    length: dimensions.lengthCm,
  }
}

function shipmentAddressBody(address: CorreoArgentinoShipmentAddress, label: string) {
  const provinceCode = toCorreoArgentinoProvinceCode(address.provinceCode)
  if (!provinceCode) invalidInput(`La provincia de ${label} no es válida.`)
  const postalCode = address.postalCode.trim().toUpperCase()
  if (!/^(\d{4}|[A-HJ-NP-Z]\d{4}[A-Z]{3})$/.test(postalCode)) invalidInput(`El código postal de ${label} no es válido.`)
  const streetName = address.streetName.trim()
  const streetNumber = address.streetNumber.trim()
  const city = address.city.trim()
  if (!streetName || !streetNumber || !city) invalidInput(`Faltan calle, altura o ciudad de ${label}.`)
  return {
    streetName,
    streetNumber,
    floor: address.floor?.trim().slice(0, IMPORT_FLOOR_APARTMENT_MAX_LENGTH) ?? "",
    apartment: address.apartment?.trim().slice(0, IMPORT_FLOOR_APARTMENT_MAX_LENGTH) ?? "",
    city,
    provinceCode,
    postalCode,
  }
}

const NULL_ORIGIN_ADDRESS = {
  streetName: null, streetNumber: null, floor: null, apartment: null, city: null, provinceCode: null, postalCode: null,
}

// ── Normalización de respuestas ─────────────────────────────────────────────

const PRODUCT_TYPES: ReadonlySet<string> = new Set<CorreoArgentinoProductType>(["CP", "EP"])

function normalizeRates(value: unknown): CorreoArgentinoRate[] {
  if (!Array.isArray(value)) throw new CorreoArgentinoError("INVALID_RESPONSE", "Correo Argentino devolvió una cotización sin tarifas.")
  const rates: CorreoArgentinoRate[] = []
  for (const item of value) {
    if (!isRecord(item)) throw new CorreoArgentinoError("INVALID_RESPONSE", "Correo Argentino devolvió una tarifa inválida.")
    const deliveredType = item.deliveredType
    if (deliveredType !== "D" && deliveredType !== "S") {
      throw new CorreoArgentinoError("INVALID_RESPONSE", "Correo Argentino devolvió una tarifa sin tipo de entrega válido.")
    }
    const productType = optionalText(item.productType)
    // Sólo productos documentados (Clásico y Expreso): uno desconocido no se ofrece.
    if (!productType || !PRODUCT_TYPES.has(productType)) continue
    const price = optionalNumber(item.price)
    if (price === null || price < 0) throw new CorreoArgentinoError("INVALID_RESPONSE", "Correo Argentino devolvió una tarifa sin importe válido.")
    rates.push({
      deliveredType,
      productType: productType as CorreoArgentinoProductType,
      productName: optionalText(item.productName) ?? productType,
      price,
      deliveryTimeMin: optionalInteger(item.deliveryTimeMin),
      deliveryTimeMax: optionalInteger(item.deliveryTimeMax),
    })
  }
  return rates
}

function normalizeRateResponse(value: unknown): CorreoArgentinoRateResponse {
  if (!isRecord(value)) throw new CorreoArgentinoError("INVALID_RESPONSE", "Correo Argentino devolvió una cotización inválida.")
  return {
    customerId: requiredText(value.customerId, "Correo Argentino devolvió una cotización sin customerId."),
    validTo: optionalText(value.validTo),
    rates: normalizeRates(value.rates),
  }
}

function normalizeAddress(value: unknown): CorreoArgentinoAddress {
  const source = isRecord(value) ? value : {}
  return {
    streetName: optionalText(source.streetName),
    streetNumber: optionalText(source.streetNumber),
    floor: optionalText(source.floor),
    apartment: optionalText(source.apartment),
    locality: optionalText(source.locality),
    city: optionalText(source.city),
    province: optionalText(source.province),
    provinceCode: optionalText(source.provinceCode),
    postalCode: optionalText(source.postalCode),
  }
}

const WEEKDAYS: CorreoArgentinoWeekday[] = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "holidays"]

function normalizeHours(value: unknown): CorreoArgentinoAgency["hours"] {
  const source = isRecord(value) ? value : {}
  const hours: CorreoArgentinoAgency["hours"] = {}
  for (const day of WEEKDAYS) {
    const range = source[day]
    if (isRecord(range)) {
      const start = optionalText(range.start)
      const end = optionalText(range.end)
      hours[day] = start && end ? ({ start, end } satisfies CorreoArgentinoAgencyHours) : null
    } else {
      hours[day] = null
    }
  }
  return hours
}

function normalizeCoordinate(value: unknown, limit: number) {
  const parsed = optionalNumber(value)
  return parsed !== null && Math.abs(parsed) <= limit ? parsed : null
}

function normalizeAgency(value: unknown): CorreoArgentinoAgency {
  if (!isRecord(value)) throw new CorreoArgentinoError("INVALID_RESPONSE", "Correo Argentino devolvió una sucursal inválida.")
  const services = isRecord(value.services) ? value.services : {}
  const location = isRecord(value.location) ? value.location : {}
  return {
    code: requiredText(value.code, "Correo Argentino devolvió una sucursal sin código."),
    name: requiredText(value.name, "Correo Argentino devolvió una sucursal sin nombre."),
    services: {
      packageReception: services.packageReception === true,
      pickupAvailability: services.pickupAvailability === true,
    },
    address: normalizeAddress(location.address),
    latitude: normalizeCoordinate(location.latitude, 90),
    longitude: normalizeCoordinate(location.longitude, 180),
    hours: normalizeHours(value.hours),
    status: optionalText(value.status),
  }
}

/** "09-12-2024 05:00" (formato del ejemplo oficial) en hora argentina → ISO UTC. */
function parseTrackingDate(raw: string): string | null {
  const match = /^(\d{2})-(\d{2})-(\d{4}) (\d{2}):(\d{2})$/.exec(raw.trim())
  if (!match) return null
  const [, day, month, year, hour, minute] = match
  const date = new Date(`${year}-${month}-${day}T${hour}:${minute}:00${ARGENTINA_OFFSET}`)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

function normalizeTrackingEntry(value: unknown, requested: string): CorreoArgentinoTrackingResult {
  if (!isRecord(value)) throw new CorreoArgentinoError("INVALID_RESPONSE", "Correo Argentino devolvió un seguimiento inválido.")
  const events = Array.isArray(value.events) ? value.events : []
  return {
    id: optionalText(value.id),
    productId: optionalText(value.productId),
    trackingNumber: optionalText(value.trackingNumber) ?? requested,
    events: events.map((event): CorreoArgentinoTrackingEvent => {
      if (!isRecord(event)) throw new CorreoArgentinoError("INVALID_RESPONSE", "Correo Argentino devolvió un evento de seguimiento inválido.")
      const rawDate = optionalText(event.date) ?? ""
      return {
        event: requiredText(event.event, "Correo Argentino devolvió un evento sin nombre."),
        rawDate,
        occurredAt: rawDate ? parseTrackingDate(rawDate) : null,
        branch: optionalText(event.branch),
        status: optionalText(event.status),
        sign: optionalText(event.sign),
      }
    }),
  }
}

function tokenExpiry(token: string, expires: unknown, now: number): number {
  const payload = token.split(".")[1]
  if (payload) {
    try {
      const claims: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))
      if (isRecord(claims) && typeof claims.exp === "number" && Number.isFinite(claims.exp)) return claims.exp * 1000
    } catch {
      // JWT sin payload legible: se usa "expires".
    }
  }
  if (typeof expires === "string") {
    const match = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})$/.exec(expires.trim())
    if (match) {
      const parsed = Date.parse(`${match[1]}T${match[2]}${ARGENTINA_OFFSET}`)
      if (Number.isFinite(parsed)) return parsed
    }
  }
  // Sin vencimiento interpretable el token sólo sirve para esta operación.
  return now
}

// ── Cliente ─────────────────────────────────────────────────────────────────

export interface CorreoArgentinoClientOptions {
  env?: NodeJS.ProcessEnv
  transport?: CorreoArgentinoTransport
  timeoutMs?: number
  maxRetries?: number
  retryBaseDelayMs?: number
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  /** Quien pidió la operación dejó de esperarla: corta lo que está en curso y no reintenta. */
  signal?: AbortSignal
}

interface CachedToken {
  value: string
  expiresAt: number
}

const tokenCache = new Map<string, CachedToken>()
const tokenRequests = createSharedRequests<string>()

/** Sólo para tests: descarta los tokens guardados en memoria. */
export function resetCorreoArgentinoTokenCache() {
  tokenCache.clear()
  tokenRequests.clear()
}

interface SendOptions {
  method: "GET" | "POST"
  path: string
  query?: Record<string, string>
  body?: unknown
  authenticated: boolean
  /**
   * Operaciones con efectos (importación): sin reintento automático. Un
   * timeout o 5xx deja el resultado incierto y lo decide la conciliación.
   */
  retry?: boolean
}

export function createCorreoArgentinoClient(options: CorreoArgentinoClientOptions = {}) {
  const env = options.env ?? process.env
  const config = resolveCorreoArgentinoConfig(env)
  const transport = options.transport ?? httpsTransport
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES
  const retryBaseDelayMs = options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS
  const now = options.now ?? Date.now
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const cacheKey = `${config.environment}:${config.user}`

  async function withRetries<T>(operation: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await operation()
      } catch (error) {
        const retryable = error instanceof CorreoArgentinoError && error.retryable
        if (!retryable || attempt >= maxRetries) throw error
        await sleep(retryBaseDelayMs * 2 ** attempt)
        options.signal?.throwIfAborted()
      }
    }
  }

  async function rawSend(request: SendOptions, token: string | null, signal = options.signal): Promise<CorreoArgentinoHttpResponse> {
    signal?.throwIfAborted()
    const url = new URL(`${config.baseUrl}${request.path}`)
    for (const [key, value] of Object.entries(request.query ?? {})) url.searchParams.set(key, value)
    const headers: Record<string, string> = { Accept: "application/json" }
    if (token) headers.Authorization = `Bearer ${token}`
    else headers.Authorization = `Basic ${Buffer.from(`${config.user}:${config.password}`).toString("base64")}`
    let body: string | undefined
    if (request.body !== undefined) {
      headers["Content-Type"] = "application/json"
      body = JSON.stringify(request.body)
    }
    return transport({ method: request.method, url: url.toString(), headers, body, timeoutMs, ...(signal ? { signal } : {}) })
  }

  async function fetchToken(signal: AbortSignal): Promise<string> {
    const response = await rawSend({ method: "POST", path: "/token", authenticated: false }, null, signal)
    if (response.status < 200 || response.status >= 300) throw errorFromStatus(response.status, null)
    const parsed = parseJson(response.body)
    if (!isRecord(parsed) || typeof parsed.token !== "string" || parsed.token.split(".").length !== 3) {
      throw new CorreoArgentinoError("INVALID_RESPONSE", "Correo Argentino respondió sin un token válido.")
    }
    tokenCache.set(cacheKey, { value: parsed.token, expiresAt: tokenExpiry(parsed.token, parsed.expires, now()) })
    return parsed.token
  }

  async function authenticate({ forceRefresh = false }: { forceRefresh?: boolean } = {}): Promise<string> {
    const cached = tokenCache.get(cacheKey)
    if (!forceRefresh && cached && cached.expiresAt - TOKEN_REFRESH_MARGIN_MS > now()) return cached.value
    if (forceRefresh) tokenCache.delete(cacheKey)
    return tokenRequests.run(cacheKey, fetchToken, options.signal)
  }

  /**
   * Envía una solicitud autenticada; un 401 renueva el token una sola vez.
   * 429 y 5xx se lanzan dentro del bloque reintentable; el resto de las
   * respuestas vuelve al llamador para que la interprete.
   */
  async function send(request: SendOptions): Promise<CorreoArgentinoHttpResponse> {
    const attempt = async () => {
      let response = await rawSend(request, await authenticate())
      if (response.status === 401) {
        response = await rawSend(request, await authenticate({ forceRefresh: true }))
      }
      if (response.status === 429 || response.status >= 500) {
        throw errorFromStatus(response.status, apiMessageOf(response.body))
      }
      return response
    }
    return request.retry === false ? attempt() : withRetries(attempt)
  }

  async function sendJson(request: SendOptions): Promise<unknown> {
    const response = await send(request)
    if (response.status < 200 || response.status >= 300) throw errorFromStatus(response.status, apiMessageOf(response.body))
    return parseJson(response.body)
  }

  return {
    environment: config.environment,
    customerId: config.customerId,
    authenticate,

    /**
     * POST /users/validate: devuelve el customerId de un usuario MiCorreo.
     * Sirve para confirmar que el customerId configurado corresponde a la
     * cuenta; la contraseña nunca se registra ni se devuelve.
     */
    async validateUser(input: { email: string; password: string }): Promise<CorreoArgentinoValidatedUser> {
      const email = input.email.trim()
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) invalidInput("El email de la cuenta MiCorreo no es válido.")
      if (!input.password) invalidInput("Falta la contraseña de la cuenta MiCorreo.")
      const parsed = await sendJson({
        method: "POST",
        path: "/users/validate",
        authenticated: true,
        body: { email, password: input.password },
      })
      if (!isRecord(parsed)) throw new CorreoArgentinoError("INVALID_RESPONSE", "Correo Argentino devolvió una validación de usuario inválida.")
      return {
        customerId: requiredText(parsed.customerId, "Correo Argentino no devolvió el customerId del usuario."),
        createdAt: optionalText(parsed.createdAt),
      }
    },

    /**
     * POST /rates/calculate: apilamiento lógico de varios productos en un solo
     * paquete, sin cotizar. La respuesta documentada no trae precio.
     */
    async calculatePackage(input: { orderId: number; packages: Array<CorreoArgentinoPackageDimensions & { quantity: number }> }): Promise<CorreoArgentinoStackedPackage> {
      if (!Number.isSafeInteger(input.orderId) || input.orderId <= 0) invalidInput("El identificador de la orden no es válido.")
      if (input.packages.length === 0) invalidInput("Se necesita al menos un paquete para calcular.")
      for (const item of input.packages) {
        assertPositiveInteger(item.quantity, "La cantidad", 999)
        assertCorreoArgentinoRateDimensions(item)
      }
      const parsed = await sendJson({
        method: "POST",
        path: "/rates/calculate",
        authenticated: true,
        body: {
          orders: [{ id: input.orderId, dimensions: input.packages.map((item) => ({ quantity: item.quantity, ...dimensionsBody(item) })) }],
        },
      })
      const entry = Array.isArray(parsed) ? parsed.find((item) => isRecord(item) && Number(item.id) === input.orderId) : null
      const dimensions = isRecord(entry) && isRecord(entry.dimensions) ? entry.dimensions : null
      const values = dimensions ? [dimensions.weight, dimensions.height, dimensions.width, dimensions.length].map(optionalNumber) : null
      if (!values || values.some((value) => value === null || value <= 0)) {
        throw new CorreoArgentinoError("INVALID_RESPONSE", "Correo Argentino devolvió un apilamiento inválido.")
      }
      return { weight: values[0]!, height: values[1]!, width: values[2]!, length: values[3]! }
    },

    /** GET /agencies: sucursales de una provincia. */
    async getAgencies(input: { provinceCode: string; service?: CorreoArgentinoAgencyService }): Promise<CorreoArgentinoAgency[]> {
      const provinceCode = toCorreoArgentinoProvinceCode(input.provinceCode)
      if (!provinceCode) invalidInput("La provincia no es válida.")
      const query: Record<string, string> = { customerId: config.customerId, provinceCode }
      if (input.service) query.services = input.service
      const parsed = await sendJson({ method: "GET", path: "/agencies", query, authenticated: true })
      if (!Array.isArray(parsed)) throw new CorreoArgentinoError("INVALID_RESPONSE", "Correo Argentino devolvió un listado de sucursales inválido.")
      return parsed.map(normalizeAgency)
    },

    /** POST /rates: cotización de un paquete (domicilio, sucursal o ambas). */
    async quoteRates(input: CorreoArgentinoRateRequest): Promise<CorreoArgentinoRateResponse> {
      assertPostalCode(input.postalCodeOrigin, "El código postal de origen")
      assertPostalCode(input.postalCodeDestination, "El código postal de destino")
      assertDeliveredType(input.deliveredType)
      assertCorreoArgentinoRateDimensions(input.dimensions)
      const parsed = await sendJson({
        method: "POST",
        path: "/rates",
        authenticated: true,
        body: {
          customerId: config.customerId,
          postalCodeOrigin: input.postalCodeOrigin,
          postalCodeDestination: input.postalCodeDestination,
          ...(input.deliveredType ? { deliveredType: input.deliveredType } : {}),
          dimensions: dimensionsBody(input.dimensions),
        },
      })
      return normalizeRateResponse(parsed)
    },

    /** POST /rates/packages: cotización de varios productos apilados lógicamente por Correo Argentino. */
    async quotePackageRates(input: CorreoArgentinoPackagesRateRequest): Promise<CorreoArgentinoPackagesRateResponse> {
      assertPostalCode(input.postalCodeOrigin, "El código postal de origen")
      assertPostalCode(input.postalCodeDestination, "El código postal de destino")
      assertDeliveredType(input.deliveredType)
      if (input.packages.length === 0) invalidInput("Se necesita al menos un paquete para cotizar.")
      for (const item of input.packages) {
        assertPositiveInteger(item.quantity, "La cantidad", 999)
        assertCorreoArgentinoRateDimensions(item)
      }
      const parsed = await sendJson({
        method: "POST",
        path: "/rates/packages",
        authenticated: true,
        body: {
          customerId: config.customerId,
          postalCodeOrigin: input.postalCodeOrigin,
          postalCodeDestination: input.postalCodeDestination,
          deliveredType: input.deliveredType ?? null,
          dimensions: input.packages.map((item) => ({ quantity: item.quantity, ...dimensionsBody(item) })),
        },
      })
      const base = normalizeRateResponse(parsed)
      const stacked = isRecord(parsed) && isRecord(parsed.dimensions) ? parsed.dimensions : null
      const stackedValues = stacked
        ? [stacked.weight, stacked.height, stacked.width, stacked.length].map(optionalNumber)
        : null
      return {
        ...base,
        stackedDimensions: stackedValues && stackedValues.every((value) => value !== null)
          ? { weight: stackedValues[0]!, height: stackedValues[1]!, width: stackedValues[2]!, length: stackedValues[3]! }
          : null,
      }
    },

    /**
     * POST /shipping/import: importa el envío a MiCorreo. La API no devuelve
     * número de seguimiento: se obtiene en la plataforma MiCorreo.
     */
    async importShipment(input: CorreoArgentinoImportShipmentInput): Promise<CorreoArgentinoImportShipmentResult> {
      const extOrderId = input.extOrderId.trim()
      if (!/^[\p{L}\p{N}._-]{1,64}$/u.test(extOrderId)) invalidInput("El identificador externo de la orden no es válido.")
      const orderNumber = input.orderNumber.trim()
      if (!orderNumber) invalidInput("Falta el número de orden.")
      if (input.productType !== "CP" && input.productType !== "EP") invalidInput("El producto debe ser CP (Clásico) o EP (Expreso).")
      assertDeliveredType(input.deliveryType)
      const recipientName = input.recipient.name.trim()
      const recipientEmail = input.recipient.email.trim()
      if (!recipientName) invalidInput("Falta el nombre del destinatario.")
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipientEmail)) invalidInput("El email del destinatario no es válido.")
      if (!Number.isFinite(input.declaredValue) || input.declaredValue < 0) invalidInput("El valor declarado no es válido.")
      const { dimensions } = input
      assertPositiveInteger(dimensions.weightGrams, "El peso (g)", CORREO_ARGENTINO_RATE_LIMITS.maxWeightGrams)
      assertPositiveInteger(dimensions.heightCm, "El alto (cm)", IMPORT_MAX_SIDE_CM)
      assertPositiveInteger(dimensions.widthCm, "El ancho (cm)", IMPORT_MAX_SIDE_CM)
      assertPositiveInteger(dimensions.lengthCm, "El largo (cm)", IMPORT_MAX_SIDE_CM)

      let agency: string | null = null
      let address: ReturnType<typeof shipmentAddressBody> | null = null
      if (input.deliveryType === "S") {
        agency = input.agency?.trim() || null
        if (!agency) invalidInput("Para entrega en sucursal hay que indicar el código de sucursal.")
        // La dirección es opcional en sucursal; si viene, se valida igual.
        address = input.address ? shipmentAddressBody(input.address, "la dirección de envío") : null
      } else {
        if (!input.address) invalidInput("Para entrega a domicilio hay que indicar la dirección.")
        address = shipmentAddressBody(input.address, "la dirección de envío")
      }

      const sender = input.sender ?? null
      const response = await send({
        method: "POST",
        path: "/shipping/import",
        authenticated: true,
        retry: false,
        body: {
          customerId: config.customerId,
          extOrderId,
          orderNumber,
          sender: {
            name: sender?.name ?? null,
            phone: sender?.phone ?? null,
            cellPhone: sender?.cellPhone ?? null,
            email: sender?.email ?? null,
            originAddress: sender?.originAddress
              ? shipmentAddressBody(sender.originAddress, "la dirección del remitente")
              : NULL_ORIGIN_ADDRESS,
          },
          recipient: {
            name: recipientName,
            phone: input.recipient.phone?.trim() ?? "",
            cellPhone: input.recipient.cellPhone?.trim() ?? "",
            email: recipientEmail,
          },
          shipping: {
            deliveryType: input.deliveryType,
            agency,
            address,
            productType: input.productType,
            weight: dimensions.weightGrams,
            declaredValue: Math.round(input.declaredValue * 100) / 100,
            height: dimensions.heightCm,
            length: dimensions.lengthCm,
            width: dimensions.widthCm,
          },
        },
      })
      const apiMessage = apiMessageOf(response.body)
      if (response.status === 402 && apiMessage && ALREADY_IMPORTED_PATTERN.test(apiMessage)) {
        return { status: "already_imported" }
      }
      if (response.status < 200 || response.status >= 300) throw errorFromStatus(response.status, apiMessage)
      const parsed = parseJson(response.body)
      if (!isRecord(parsed)) throw new CorreoArgentinoError("INVALID_RESPONSE", "Correo Argentino devolvió una importación inválida.")
      return {
        status: "imported",
        createdAt: requiredText(parsed.createdAt, "Correo Argentino no confirmó la fecha de importación."),
      }
    },

    /** GET /shipping/tracking (cuerpo JSON con shippingId, como indica la documentación). */
    async getTracking(shippingId: string): Promise<CorreoArgentinoTrackingResult[]> {
      const id = shippingId.trim()
      if (!/^[A-Za-z0-9]{1,40}$/.test(id)) invalidInput("El número de seguimiento no es válido.")
      const parsed = await sendJson({ method: "GET", path: "/shipping/tracking", body: { shippingId: id }, authenticated: true })
      // Respuesta 200 con error ("No existe el cliente o pedido").
      if (isRecord(parsed) && typeof parsed.error === "string") {
        throw new CorreoArgentinoError("NOT_FOUND", `Correo Argentino: ${parsed.error.slice(0, 200)}`)
      }
      const entries = Array.isArray(parsed) ? parsed : [parsed]
      return entries.map((entry) => normalizeTrackingEntry(entry, id))
    },
  }
}

export type CorreoArgentinoClient = ReturnType<typeof createCorreoArgentinoClient>

/**
 * Prueba de conexión de Admin: obtiene un token nuevo y consulta sucursales,
 * lo que valida usuario, contraseña y customerId sin crear nada.
 */
export async function testCorreoArgentinoConnection(
  options: CorreoArgentinoClientOptions = {},
): Promise<CorreoArgentinoConnectionTestResult> {
  const env = options.env ?? process.env
  const testedAt = new Date((options.now ?? Date.now)()).toISOString()
  let environment: CorreoArgentinoEnvironment = "TEST"
  try {
    environment = resolveCorreoArgentinoEnvironment(env)
    const client = createCorreoArgentinoClient(options)
    await client.authenticate({ forceRefresh: true })
    const agencies = await client.getAgencies({ provinceCode: CONNECTION_TEST_PROVINCE_CODE })
    return {
      status: "success",
      environment,
      testedAt,
      message: `Autenticación correcta; customerId válido (${agencies.length} sucursales consultadas).`,
    }
  } catch (error) {
    return { status: "error", environment, testedAt, message: normalizeCorreoArgentinoError(error, env).message }
  }
}
