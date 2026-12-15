import "server-only"

import {
  apiMessageOf,
  CorreoArgentinoError,
  errorFromStatus,
  httpsTransport,
  sanitizeCorreoArgentinoMessage,
  type CorreoArgentinoHttpResponse,
  type CorreoArgentinoTransport,
} from "./client.ts"
import { CORREO_ARGENTINO_PROVINCE_CODES } from "./provinces.ts"
import type { CorreoArgentinoEnvironment } from "./types.ts"

/**
 * Cliente PAQ.AR API 2.0 ("apiPaqAr-v2.pdf", Correo Argentino, abril 2023).
 *
 * Independiente de MiCorreo: credenciales propias (acuerdo comercial
 * `agreement` + API-Key gestionados con el área Comercial), sus propios
 * identificadores de sucursal ("SCQ" en PAQ.AR, "B0107" en MiCorreo) y sin
 * cotización. No se combina con MiCorreo (cotizar en uno y crear en otro)
 * hasta que Correo Argentino confirme que son compatibles.
 *
 * Sólo implementa lo documentado: validar credenciales, alta de orden (con
 * número de seguimiento), rótulos PDF (incluido 10x15), cancelación de la
 * preimposición, historial y sucursales habilitadas. No hay devoluciones,
 * reemplazos ni facturación o pago de envíos en la API.
 */

export const PAQAR_BASE_URLS: Record<CorreoArgentinoEnvironment, string> = {
  TEST: "https://apitest.correoargentino.com.ar/paqar/v1",
  PROD: "https://api.correoargentino.com.ar/paqar/v1",
}

/** Límites del manual: peso hasta 5 dígitos (g), medidas de hasta 3 caracteres numéricos. */
export const PAQAR_LIMITS = {
  maxWeightGrams: 99_999,
  maxDimensionCm: 999,
  maxSellerIdLength: 30,
  maxServiceTypeLength: 2,
} as const

const DEFAULT_TIMEOUT_MS = 15_000
const DEFAULT_MAX_RETRIES = 2
const DEFAULT_RETRY_BASE_DELAY_MS = 500

export interface PaqarResolvedConfig {
  environment: CorreoArgentinoEnvironment
  baseUrl: string
  agreement: string
  apiKey: string
}

const nonEmpty = (value: string | undefined) => value?.trim() || null

export function resolvePaqarConfig(env: NodeJS.ProcessEnv = process.env): PaqarResolvedConfig {
  const raw = nonEmpty(env.CORREO_ARGENTINO_PAQAR_ENV)?.toUpperCase() ?? "TEST"
  if (raw !== "TEST" && raw !== "PROD") {
    throw new CorreoArgentinoError("CONFIGURATION_ERROR", "El ambiente de PAQ.AR no está configurado correctamente (TEST o PROD).")
  }
  if (raw === "PROD" && (env.CORREO_ARGENTINO_PAQAR_ALLOW_PROD !== "true" || env.NODE_ENV === "test")) {
    throw new CorreoArgentinoError("PRODUCTION_BLOCKED", "El acceso a PAQ.AR PROD no está autorizado (CORREO_ARGENTINO_PAQAR_ALLOW_PROD).")
  }
  const agreement = nonEmpty(env[`CORREO_ARGENTINO_PAQAR_${raw}_AGREEMENT`])
  const apiKey = nonEmpty(env[`CORREO_ARGENTINO_PAQAR_${raw}_API_KEY`])
  if (!agreement || !apiKey) {
    throw new CorreoArgentinoError("CONFIGURATION_ERROR", `La configuración de PAQ.AR ${raw} está incompleta (acuerdo y API-Key).`)
  }
  if (!/^\d{1,12}$/.test(agreement)) {
    throw new CorreoArgentinoError("CONFIGURATION_ERROR", `El acuerdo (agreement) de PAQ.AR ${raw} debe ser numérico.`)
  }
  return { environment: raw, baseUrl: PAQAR_BASE_URLS[raw], agreement, apiKey }
}

export function getPaqarIntegrationStatus(env: NodeJS.ProcessEnv = process.env) {
  const environment = nonEmpty(env.CORREO_ARGENTINO_PAQAR_ENV)?.toUpperCase() ?? "TEST"
  try {
    const config = resolvePaqarConfig(env)
    return { environment: config.environment, configured: true, message: `Credenciales PAQ.AR ${config.environment} configuradas.` }
  } catch (error) {
    return {
      environment: environment === "TEST" || environment === "PROD" ? environment : "INVALID",
      configured: false,
      message: error instanceof CorreoArgentinoError ? error.message : "La configuración de PAQ.AR no es válida.",
    } as const
  }
}

// ── Tipos ───────────────────────────────────────────────────────────────────

export interface PaqarAddress {
  streetName: string
  streetNumber: string
  cityName: string
  floor?: string | null
  department?: string | null
  /** Código de provincia de una letra (tabla del manual). */
  state: string
  zipCode: string
}

export interface PaqarContact {
  areaCodePhone?: string | null
  phoneNumber?: string | null
  areaCodeCellphone?: string | null
  cellphoneNumber?: string | null
  email?: string | null
  observation?: string | null
}

export type PaqarDeliveryType = "homeDelivery" | "agency" | "locker"

export interface PaqarOrderInput {
  sellerId?: string | null
  sender: PaqarContact & { id?: string | null; businessName: string; address: PaqarAddress }
  recipient: PaqarContact & { name: string; address?: PaqarAddress | null }
  /** El manual procesa sólo el primer elemento de `parcels`: se exige exactamente uno. */
  parcel: { heightCm: number; widthCm: number; depthCm: number; weightGrams: number; productCategory?: string | null; declaredValue: number }
  deliveryType: PaqarDeliveryType
  /** Código de sucursal/locker PAQ.AR (de /agencies); obligatorio salvo homeDelivery. */
  agencyId?: string | null
  /** Fecha de venta; se envía con el formato "YYYY-MM-DDTHH:mm:ss-03:00". */
  saleDate: Date
  /** Calidad de servicio acordada (dos letras como máximo, p. ej. "CP"). */
  serviceType: string
}

export interface PaqarOrderResult {
  trackingNumber: string
}

export type PaqarLabelFormat = "10x15" | "label"

export interface PaqarLabel {
  trackingNumber: string
  ok: boolean
  fileName: string | null
  /** PDF decodificado; null si la API informó error para ese número. */
  pdf: Buffer | null
  result: string
}

export interface PaqarTrackingEvent {
  facility: string | null
  statusId: string | null
  status: string | null
  rawDate: string | null
  sign: string | null
}

export interface PaqarTrackingResult {
  trackingNumber: string | null
  found: boolean
  serviceType: string | null
  events: PaqarTrackingEvent[]
}

export interface PaqarAgency {
  agencyId: string
  name: string
  stateName: string | null
  cityName: string | null
  streetName: string | null
  streetNumber: string | null
  zipCode: string | null
  latitude: number | null
  longitude: number | null
  packageReception: boolean
  pickupAvailability: boolean
  schedule: string | null
}

// ── Utilidades ──────────────────────────────────────────────────────────────

type JsonRecord = Record<string, unknown>
const isRecord = (value: unknown): value is JsonRecord => Boolean(value) && typeof value === "object" && !Array.isArray(value)
const text = (value: unknown) => (typeof value === "string" ? value.trim() || null : typeof value === "number" && Number.isFinite(value) ? String(value) : null)
const invalid = (message: string): never => {
  throw new CorreoArgentinoError("VALIDATION_ERROR", message)
}

function parseJson(body: string): unknown {
  if (!body.trim()) return null
  try {
    return JSON.parse(body)
  } catch {
    throw new CorreoArgentinoError("INVALID_RESPONSE", "PAQ.AR devolvió una respuesta que no es JSON.")
  }
}

function assertInteger(value: number, field: string, min: number, max: number) {
  if (!Number.isInteger(value) || value < min || value > max) invalid(`${field} debe ser un entero entre ${min} y ${max}.`)
}

const PROVINCE_LETTERS = new Set(Object.keys(CORREO_ARGENTINO_PROVINCE_CODES))

function addressBody(address: PaqarAddress, label: string) {
  const state = address.state.trim().toUpperCase()
  if (!PROVINCE_LETTERS.has(state)) invalid(`La provincia de ${label} no es válida.`)
  const required = [address.streetName, address.streetNumber, address.cityName, address.zipCode].map((value) => value.trim())
  if (required.some((value) => !value)) invalid(`Faltan calle, altura, localidad o código postal de ${label}.`)
  return {
    streetName: required[0],
    streetNumber: required[1],
    cityName: required[2],
    floor: address.floor?.trim() ?? "",
    department: address.department?.trim() ?? "",
    state,
    zipCode: required[3],
  }
}

function contactBody(contact: PaqarContact) {
  return {
    areaCodePhone: contact.areaCodePhone?.trim() ?? "",
    phoneNumber: contact.phoneNumber?.trim() ?? "",
    areaCodeCellphone: contact.areaCodeCellphone?.trim() ?? "",
    cellphoneNumber: contact.cellphoneNumber?.trim() ?? "",
    email: contact.email?.trim() ?? "",
    observation: contact.observation?.trim() ?? "",
  }
}

/** "YYYY-MM-DDTHH:mm:ss-03:00" (formato exigido por saleDate) en hora argentina. */
export function formatPaqarSaleDate(date: Date) {
  if (Number.isNaN(date.getTime())) invalid("La fecha de venta no es válida.")
  const local = new Date(date.getTime() - 3 * 60 * 60 * 1000)
  return `${local.toISOString().slice(0, 19)}-03:00`
}

const TRACKING_NUMBER_PATTERN = /^[A-Za-z0-9]{1,30}$/

function assertTrackingNumber(value: string) {
  const trimmed = value.trim()
  if (!TRACKING_NUMBER_PATTERN.test(trimmed)) invalid("El número de seguimiento no es válido.")
  return trimmed
}

// ── Cliente ─────────────────────────────────────────────────────────────────

export interface PaqarClientOptions {
  env?: NodeJS.ProcessEnv
  transport?: CorreoArgentinoTransport
  timeoutMs?: number
  maxRetries?: number
  retryBaseDelayMs?: number
  sleep?: (ms: number) => Promise<void>
}

interface PaqarRequest {
  method: "GET" | "POST" | "PATCH"
  path: string
  query?: Record<string, string>
  headers?: Record<string, string>
  body?: unknown
  /** Alta de orden: sin reintento automático (no hay clave idempotente documentada). */
  retry?: boolean
}

export function createPaqarClient(options: PaqarClientOptions = {}) {
  const config = resolvePaqarConfig(options.env ?? process.env)
  const transport = options.transport ?? httpsTransport
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES
  const retryBaseDelayMs = options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))

  async function sendOnce(request: PaqarRequest): Promise<CorreoArgentinoHttpResponse> {
    const url = new URL(`${config.baseUrl}${request.path}`)
    for (const [key, value] of Object.entries(request.query ?? {})) url.searchParams.set(key, value)
    const headers: Record<string, string> = {
      Accept: "application/json",
      Authorization: `Apikey ${config.apiKey}`,
      agreement: config.agreement,
      ...request.headers,
    }
    let body: string | undefined
    if (request.body !== undefined) {
      headers["Content-Type"] = "application/json"
      body = JSON.stringify(request.body)
    }
    const response = await transport({ method: request.method, url: url.toString(), headers, body, timeoutMs })
    if (response.status === 429 || response.status >= 500) throw errorFromStatus(response.status, apiMessageOf(response.body))
    return response
  }

  async function send(request: PaqarRequest): Promise<CorreoArgentinoHttpResponse> {
    if (request.retry === false) return sendOnce(request)
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await sendOnce(request)
      } catch (error) {
        if (!(error instanceof CorreoArgentinoError) || !error.retryable || attempt >= maxRetries) throw error
        await sleep(retryBaseDelayMs * 2 ** attempt)
      }
    }
  }

  async function sendJson(request: PaqarRequest): Promise<unknown> {
    const response = await send(request)
    if (response.status < 200 || response.status >= 300) throw errorFromStatus(response.status, apiMessageOf(response.body))
    return parseJson(response.body)
  }

  return {
    environment: config.environment,

    /** GET /auth: 204 si el acuerdo y la API-Key son válidos. */
    async validateCredentials(): Promise<true> {
      const response = await send({ method: "GET", path: "/auth" })
      if (response.status !== 204 && response.status !== 200) throw errorFromStatus(response.status, apiMessageOf(response.body))
      return true
    },

    /**
     * POST /orders: alta de una orden; devuelve el número de seguimiento.
     * Sin reintento automático: la API no documenta una clave idempotente
     * funcional (shipmentClientId "no funcional"), así que un timeout deja el
     * alta incierta y se resuelve consultando el historial o con Correo
     * Argentino, nunca repitiendo el POST a ciegas.
     */
    async createOrder(input: PaqarOrderInput): Promise<PaqarOrderResult> {
      const sellerId = (input.sellerId?.trim() || config.agreement).slice(0, PAQAR_LIMITS.maxSellerIdLength)
      const serviceType = input.serviceType.trim().toUpperCase()
      if (!/^[A-Z]{1,2}$/.test(serviceType)) invalid("El tipo de servicio debe tener una o dos letras.")
      if (!input.sender.businessName.trim()) invalid("Falta el nombre del remitente.")
      if (!input.recipient.name.trim()) invalid("Falta el nombre del destinatario.")
      const { parcel } = input
      assertInteger(parcel.weightGrams, "El peso (g)", 1, PAQAR_LIMITS.maxWeightGrams)
      assertInteger(parcel.heightCm, "El alto (cm)", 1, PAQAR_LIMITS.maxDimensionCm)
      assertInteger(parcel.widthCm, "El ancho (cm)", 1, PAQAR_LIMITS.maxDimensionCm)
      assertInteger(parcel.depthCm, "El largo (cm)", 1, PAQAR_LIMITS.maxDimensionCm)
      if (!Number.isFinite(parcel.declaredValue) || parcel.declaredValue < 0) invalid("El valor declarado no es válido.")

      let agencyId = ""
      let recipientAddress: ReturnType<typeof addressBody> | null = null
      if (input.deliveryType === "homeDelivery") {
        const address = input.recipient.address ?? invalid("Para entrega a domicilio hay que indicar la dirección.")
        recipientAddress = addressBody(address, "la dirección de entrega")
      } else if (input.deliveryType === "agency" || input.deliveryType === "locker") {
        agencyId = input.agencyId?.trim() ?? ""
        if (!/^[A-Za-z0-9]{1,16}$/.test(agencyId)) invalid("Para retiro en sucursal o locker hay que indicar el código PAQ.AR.")
        recipientAddress = input.recipient.address ? addressBody(input.recipient.address, "la dirección del destinatario") : null
      } else {
        invalid("El tipo de entrega debe ser homeDelivery, agency o locker.")
      }

      const response = await send({
        method: "POST",
        path: "/orders",
        retry: false,
        body: {
          sellerId,
          order: {
            senderData: {
              id: input.sender.id?.trim() ?? "",
              businessName: input.sender.businessName.trim(),
              ...contactBody(input.sender),
              address: addressBody(input.sender.address, "la dirección del remitente"),
            },
            shippingData: {
              name: input.recipient.name.trim(),
              ...contactBody(input.recipient),
              ...(recipientAddress ? { address: recipientAddress } : {}),
            },
            // Un único bulto: el manual ignora todo lo que siga al primero.
            parcels: [{
              dimensions: { height: String(parcel.heightCm), width: String(parcel.widthCm), depth: String(parcel.depthCm) },
              productWeight: String(parcel.weightGrams),
              productCategory: parcel.productCategory?.trim() ?? "",
              declaredValue: String(Math.round(parcel.declaredValue * 100) / 100),
            }],
            deliveryType: input.deliveryType,
            agencyId,
            saleDate: formatPaqarSaleDate(input.saleDate),
            shipmentClientId: "",
            serviceType,
          },
        },
      })
      if (response.status < 200 || response.status >= 300) throw errorFromStatus(response.status, apiMessageOf(response.body))
      const parsed = parseJson(response.body)
      const trackingNumber = isRecord(parsed) ? text(parsed.trackingNumber) : null
      if (!trackingNumber) throw new CorreoArgentinoError("INVALID_RESPONSE", "PAQ.AR no devolvió el número de seguimiento de la orden.")
      return { trackingNumber }
    },

    /** PATCH /orders/{trackingNumber}/cancel: cancela una preimposición. */
    async cancelOrder(trackingNumber: string): Promise<{ message: string }> {
      const tn = assertTrackingNumber(trackingNumber)
      const parsed = await sendJson({ method: "PATCH", path: `/orders/${encodeURIComponent(tn)}/cancel`, retry: false })
      const message = isRecord(parsed) ? text(parsed.mensaje) ?? text(parsed.message) : null
      const code = isRecord(parsed) ? Number(parsed.codigo ?? parsed.status ?? 200) : 200
      if (code !== 200) throw new CorreoArgentinoError("REQUEST_FAILED", `PAQ.AR no canceló la orden${message ? `: ${message.slice(0, 200)}` : "."}`)
      return { message: message ?? "Orden cancelada." }
    },

    /**
     * POST /labels: rótulos PDF en base64, uno por número. `labelFormat`
     * ("10x15" o "label") aplica a toda la lista; sin valor, formato estándar.
     */
    async getLabels(trackingNumbers: string[], format: PaqarLabelFormat | null = "10x15", sellerId?: string): Promise<PaqarLabel[]> {
      if (trackingNumbers.length === 0 || trackingNumbers.length > 50) invalid("Indicá entre 1 y 50 números de seguimiento.")
      const items = trackingNumbers.map((tn) => ({ sellerId: sellerId?.trim() || config.agreement, trackingNumber: assertTrackingNumber(tn) }))
      const parsed = await sendJson({
        method: "POST",
        path: "/labels",
        ...(format ? { query: { labelFormat: format } } : {}),
        body: items,
      })
      if (!Array.isArray(parsed)) throw new CorreoArgentinoError("INVALID_RESPONSE", "PAQ.AR devolvió un listado de rótulos inválido.")
      return parsed.map((entry): PaqarLabel => {
        if (!isRecord(entry)) throw new CorreoArgentinoError("INVALID_RESPONSE", "PAQ.AR devolvió un rótulo inválido.")
        const result = text(entry.result) ?? text(entry.status) ?? "ERROR"
        const ok = /^OK$/i.test(result)
        const encoded = text(entry.fileBase64)
        const pdf = ok && encoded ? Buffer.from(encoded, "base64") : null
        if (ok && (!pdf || pdf.subarray(0, 5).toString("latin1") !== "%PDF-")) {
          throw new CorreoArgentinoError("INVALID_RESPONSE", "PAQ.AR devolvió un rótulo que no es un PDF.")
        }
        return {
          trackingNumber: text(entry.trackingNumber) ?? "",
          ok,
          fileName: text(entry.fileName) ?? text(entry.filename),
          pdf,
          result: result.slice(0, 200),
        }
      })
    },

    /**
     * GET /tracking: historial de uno o más números. El manual describe el
     * listado de números como cuerpo JSON de un GET y `extClient` (3 dígitos)
     * como parámetro. `quantity` = 0 equivale a "sin datos" según el manual.
     */
    async getTracking(trackingNumbers: string[], extClient?: string): Promise<PaqarTrackingResult[]> {
      if (trackingNumbers.length === 0 || trackingNumbers.length > 50) invalid("Indicá entre 1 y 50 números de seguimiento.")
      if (extClient !== undefined && !/^\d{3}$/.test(extClient)) invalid("extClient debe tener 3 números.")
      const parsed = await sendJson({
        method: "GET",
        path: "/tracking",
        ...(extClient ? { query: { extClient } } : {}),
        body: trackingNumbers.map((tn) => ({ trackingNumber: assertTrackingNumber(tn) })),
      })
      if (!Array.isArray(parsed)) throw new CorreoArgentinoError("INVALID_RESPONSE", "PAQ.AR devolvió un historial inválido.")
      return parsed.map((entry): PaqarTrackingResult => {
        if (!isRecord(entry)) throw new CorreoArgentinoError("INVALID_RESPONSE", "PAQ.AR devolvió un historial inválido.")
        const events = Array.isArray(entry.event) ? entry.event : []
        return {
          trackingNumber: text(entry.trackingNumber),
          found: Number(entry.quantity) > 0,
          serviceType: text(entry.serviceType) ?? text(entry.productType),
          events: events.filter(isRecord).map((event) => ({
            facility: text(event.facility) ?? text(event.facilityCode) ?? text(event.facilityId),
            statusId: text(event.statusId),
            status: text(event.status),
            // El manual muestra "2017-06-27T10:00:00-03:00" y "28-06-2022 11:53": se conserva tal cual.
            rawDate: text(event.date),
            sign: text(event.sign),
          })),
        }
      })
    },

    /** GET /agencies: sucursales habilitadas para el acuerdo, con filtros opcionales. */
    async getAgencies(filters: { stateId?: string; pickupAvailability?: boolean; packageReception?: boolean } = {}): Promise<PaqarAgency[]> {
      const query: Record<string, string> = {}
      if (filters.pickupAvailability !== undefined) query.pickup_availability = String(filters.pickupAvailability)
      if (filters.packageReception !== undefined) query.package_reception = String(filters.packageReception)
      const headers: Record<string, string> = {}
      if (filters.stateId !== undefined) {
        const stateId = filters.stateId.trim().toUpperCase()
        if (!/^(AR-)?[A-Z]$/.test(stateId)) invalid("La provincia (stateId) no es válida.")
        // El manual lista stateId junto a los encabezados de la llamada.
        headers.stateId = stateId
      }
      const parsed = await sendJson({ method: "GET", path: "/agencies", query, headers })
      if (!Array.isArray(parsed)) throw new CorreoArgentinoError("INVALID_RESPONSE", "PAQ.AR devolvió un listado de sucursales inválido.")
      return parsed.filter(isRecord).map((entry): PaqarAgency => {
        const location = isRecord(entry.location) ? entry.location : {}
        const geo = isRecord(location.geolocation) ? location.geolocation : {}
        const coordinate = (value: unknown, limit: number) => {
          const parsedValue = Number(value)
          return Number.isFinite(parsedValue) && Math.abs(parsedValue) <= limit && value !== null && value !== "" ? parsedValue : null
        }
        const agencyId = text(entry.agency_id)
        if (!agencyId) throw new CorreoArgentinoError("INVALID_RESPONSE", "PAQ.AR devolvió una sucursal sin código.")
        return {
          agencyId,
          name: text(entry.agency_name) ?? agencyId,
          stateName: text(location.state_name),
          cityName: text(location.city_name),
          streetName: text(location.street_name),
          streetNumber: text(location.street_number),
          zipCode: text(location.zip_code),
          latitude: coordinate(geo.latitude, 90),
          longitude: coordinate(geo.longitude, 180),
          packageReception: entry.package_reception === true,
          pickupAvailability: entry.pickup_availability === true,
          schedule: text(entry.schedule),
        }
      })
    },
  }
}

export type PaqarClient = ReturnType<typeof createPaqarClient>

/** Prueba de conexión de Admin: sólo GET /auth (no crea nada). */
export async function testPaqarConnection(options: PaqarClientOptions = {}) {
  const testedAt = new Date().toISOString()
  try {
    const client = createPaqarClient(options)
    await client.validateCredentials()
    return { status: "success" as const, environment: client.environment, testedAt, message: "Acuerdo y API-Key válidos." }
  } catch (error) {
    const environment = getPaqarIntegrationStatus(options.env ?? process.env).environment
    return {
      status: "error" as const,
      environment,
      testedAt,
      message: error instanceof CorreoArgentinoError ? sanitizeCorreoArgentinoMessage(error.message, options.env ?? process.env) : "No se pudo validar PAQ.AR.",
    }
  }
}
