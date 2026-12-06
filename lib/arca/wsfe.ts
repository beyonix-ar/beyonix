import { requireArcaConfiguration, type ArcaConfiguration } from "@/lib/arca/configuration"
import { getConfiguredArcaEnvironment, type ArcaEnvironment } from "@/lib/arca/environment"
import { asArray, escapeXml, getSoapFaultMessage, parseXml } from "@/lib/arca/xml"
import { getWsaaCredentials } from "@/lib/arca/wsaa"
import { arcaFetch, WSFE_PRODUCTION_URL } from "@/lib/arca/transport"

const WSFE_URLS: Record<ArcaEnvironment, string> = {
  homologation: "https://wswhomo.afip.gov.ar/wsfev1/service.asmx",
  production: WSFE_PRODUCTION_URL,
}
const WSFE_NAMESPACE = "http://ar.gov.afip.dif.FEV1/"

export type { ArcaEnvironment }

/**
 * Ambiente ARCA explícito (ARCA_ENV). Sin valor válido lanza
 * ArcaConfigurationError: nunca hay un ambiente por defecto.
 */
export function getArcaEnvironment(): ArcaEnvironment {
  return getConfiguredArcaEnvironment()
}

/**
 * El titular de BEYONIX es monotributista: sólo emite Factura C y Nota de
 * Crédito C. El receptor (CUIT, condición frente al IVA) nunca cambia el tipo.
 */
export const FACTURA_C_TYPE = 11
export const NOTA_CREDITO_C_TYPE = 13
export type BeyonixVoucherType = typeof FACTURA_C_TYPE | typeof NOTA_CREDITO_C_TYPE

interface ArcaMessage {
  Code: string
  Msg: string
}

export interface FecaeRequest {
  pointOfSale: number
  voucherType?: BeyonixVoucherType
  voucherNumber: number
  voucherDate: string
  total: number
  /**
   * Receptor fiscal: obligatorio. Nunca hay un receptor por defecto: la
   * factura usa el resuelto en lib/arca/fiscal-receiver.ts y la NC el de su
   * factura original (copiado por la base).
   */
  receiver: {
    docType: number
    docNumber: number
    vatCondition: number
  }
  associatedVoucher?: {
    voucherType: typeof FACTURA_C_TYPE
    pointOfSale: number
    voucherNumber: number
    voucherDate?: string | null
  }
}

export interface FecaeResult {
  cae: string
  caeDueDate: string
  voucherNumber: number
  voucherDate: string
  result: string
  observations: ArcaMessage[]
}

export interface AuthorizedVoucher {
  pointOfSale: number
  voucherType: number
  voucherNumber: number
  voucherDate: string
  /** Presentes cuando ARCA los informa (FECompConsultar.ResultGet). */
  total?: number | null
  cae?: string | null
  caeDueDate?: string | null
  result?: string | null
  /** Receptor y moneda tal como los informa ARCA (null si no vinieron). */
  docType?: number | null
  docNumber?: number | null
  receiverVatCondition?: number | null
  currency?: string | null
  currencyRate?: number | null
  /** CbtesAsoc tal como los informa ARCA (vacío si el comprobante no tiene). */
  associatedVouchers?: AssociatedVoucherRef[]
}

export interface AssociatedVoucherRef {
  voucherType: number
  pointOfSale: number
  voucherNumber: number
}

export class ArcaWsError extends Error {
  constructor(
    message: string,
    public readonly details: ArcaMessage[] = [],
    /**
     * true sólo cuando ARCA respondió y RECHAZÓ el comprobante (Resultado R o
     * errores en una respuesta válida): ese número no quedó autorizado. Un
     * timeout, un error HTTP o un SOAP fault NO lo son: el resultado es
     * desconocido y hay que reconciliar antes de pedir otro número.
     */
    public readonly definitiveRejection = false,
  ) {
    super(message)
    this.name = "ArcaWsError"
  }
}

function parseMessages(container: any, key: "Err" | "Evt" | "Obs") {
  return asArray<any>(container?.[key]).map((item) => ({
    Code: String(item?.Code ?? ""),
    Msg: String(item?.Msg ?? ""),
  }))
}

function formatAmount(value: number) {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error("El importe del comprobante debe ser mayor que cero.")
  }

  return value.toFixed(2)
}

/** El receptor viaja tal cual se capturó: nunca se completa con un default. */
function assertReceiver(receiver: FecaeRequest["receiver"] | undefined) {
  if (
    !receiver ||
    !Number.isInteger(receiver.docType) ||
    !Number.isSafeInteger(receiver.docNumber) ||
    receiver.docNumber < 0 ||
    !Number.isInteger(receiver.vatCondition)
  ) {
    throw new Error("Falta el receptor fiscal del comprobante.")
  }
  return receiver
}

function buildAssociatedVoucherXml(request: FecaeRequest) {
  if (!request.associatedVoucher) return ""

  const voucherDate = request.associatedVoucher.voucherDate

  return `<ar:CbtesAsoc>
            <ar:CbteAsoc>
              <ar:Tipo>${request.associatedVoucher.voucherType}</ar:Tipo>
              <ar:PtoVta>${request.associatedVoucher.pointOfSale}</ar:PtoVta>
              <ar:Nro>${request.associatedVoucher.voucherNumber}</ar:Nro>
              ${
                voucherDate
                  ? `<ar:CbteFch>${escapeXml(voucherDate)}</ar:CbteFch>`
                  : ""
              }
            </ar:CbteAsoc>
          </ar:CbtesAsoc>`
}

/** Timeout propio combinado con la señal de quien llama (health check). */
function wsfeSignal(timeoutMs: number, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(timeoutMs)
  return signal ? AbortSignal.any([timeout, signal]) : timeout
}

async function callWsfe(operation: string, body: string, signal?: AbortSignal) {
  // Guard central ANTES de WSAA/WSFE: ambiente, certificado, CUIT y clave.
  const configuration: ArcaConfiguration = requireArcaConfiguration()
  const credentials = await getWsaaCredentials(configuration)
  const auth = `<ar:Auth>
    <ar:Token>${escapeXml(credentials.token)}</ar:Token>
    <ar:Sign>${escapeXml(credentials.sign)}</ar:Sign>
    <ar:Cuit>${configuration.cuit}</ar:Cuit>
  </ar:Auth>`
  const envelope = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:ar="${WSFE_NAMESPACE}">
  <soapenv:Header/>
  <soapenv:Body>
    <ar:${operation}>
      ${auth}
      ${body}
    </ar:${operation}>
  </soapenv:Body>
</soapenv:Envelope>`

  const response = await arcaFetch(WSFE_URLS[configuration.environment], {
    method: "POST",
    headers: {
      "Content-Type": "text/xml; charset=utf-8",
      SOAPAction: `"${WSFE_NAMESPACE}${operation}"`,
    },
    body: envelope,
    cache: "no-store",
    signal: wsfeSignal(30_000, signal),
  })
  const responseXml = await response.text()
  const document = parseXml<Record<string, any>>(responseXml)
  const fault = getSoapFaultMessage(document)

  if (!response.ok || fault) {
    throw new ArcaWsError(
      `WSFEv1 rechazó ${operation}: ${fault ?? `HTTP ${response.status}`}.`,
    )
  }

  return document?.Envelope?.Body?.[`${operation}Response`]?.[
    `${operation}Result`
  ]
}

/** FEDummy no autentica, pero igual exige ARCA_ENV explícito. */
async function callWsfePublic(operation: string, body = "", signal?: AbortSignal) {
  const environment = getArcaEnvironment()
  const envelope = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:ar="${WSFE_NAMESPACE}">
  <soapenv:Header/>
  <soapenv:Body>
    <ar:${operation}>
      ${body}
    </ar:${operation}>
  </soapenv:Body>
</soapenv:Envelope>`

  const response = await arcaFetch(WSFE_URLS[environment], {
    method: "POST",
    headers: {
      "Content-Type": "text/xml; charset=utf-8",
      SOAPAction: `"${WSFE_NAMESPACE}${operation}"`,
    },
    body: envelope,
    cache: "no-store",
    signal: wsfeSignal(10_000, signal),
  })
  const responseXml = await response.text()
  const document = parseXml<Record<string, any>>(responseXml)
  const fault = getSoapFaultMessage(document)

  if (!response.ok || fault) {
    throw new ArcaWsError(
      `WSFEv1 rechazó ${operation}: ${fault ?? `HTTP ${response.status}`}.`,
    )
  }

  return document?.Envelope?.Body?.[`${operation}Response`]?.[
    `${operation}Result`
  ]
}

export async function getWsfeHealth(signal?: AbortSignal) {
  const result = await callWsfePublic("FEDummy", "", signal)

  return {
    appServer: String(result?.AppServer ?? ""),
    dbServer: String(result?.DbServer ?? ""),
    authServer: String(result?.AuthServer ?? ""),
  }
}

export interface WsfePointOfSale {
  number: number
  emissionType: string
  blocked: boolean
  droppedAt: string | null
}

/**
 * Puntos de venta habilitados para Web Services del CUIT (solo lectura; no
 * emite). ARCA responde el error 602 "Sin Resultados" cuando no hay ninguno.
 */
export async function feParamGetPtosVenta(signal?: AbortSignal): Promise<WsfePointOfSale[]> {
  const result = await callWsfe("FEParamGetPtosVenta", "", signal)
  const errors = parseMessages(result?.Errors, "Err")
  if (errors.some((error) => error.Code === "602")) return []
  if (errors.length) {
    throw new ArcaWsError("ARCA no pudo informar los puntos de venta.", errors)
  }

  return asArray<any>(result?.ResultGet?.PtoVenta).map((point) => {
    const droppedAt = String(point?.FchBaja ?? "").trim()
    return {
      number: Number(point?.Nro),
      emissionType: String(point?.EmisionTipo ?? ""),
      blocked: String(point?.Bloqueado ?? "").trim().toUpperCase() === "S",
      droppedAt: droppedAt && droppedAt.toUpperCase() !== "NULL" ? droppedAt : null,
    }
  })
}

export async function feCompUltimoAutorizado(
  pointOfSale: number,
  voucherType = FACTURA_C_TYPE,
) {
  const result = await callWsfe(
    "FECompUltimoAutorizado",
    `<ar:PtoVta>${pointOfSale}</ar:PtoVta>
     <ar:CbteTipo>${voucherType}</ar:CbteTipo>`,
  )
  const errors = parseMessages(result?.Errors, "Err")

  if (errors.length) {
    throw new ArcaWsError("ARCA no pudo consultar el último comprobante.", errors)
  }

  const voucherNumber = Number(result?.CbteNro)
  if (!Number.isInteger(voucherNumber) || voucherNumber < 0) {
    throw new ArcaWsError("ARCA devolvió un número de comprobante inválido.")
  }

  return voucherNumber
}

export async function feCompConsultar(
  pointOfSale: number,
  voucherNumber: number,
  voucherType = FACTURA_C_TYPE,
): Promise<AuthorizedVoucher | null> {
  if (voucherNumber <= 0) return null

  const result = await callWsfe(
    "FECompConsultar",
    `<ar:FeCompConsReq>
      <ar:CbteTipo>${voucherType}</ar:CbteTipo>
      <ar:CbteNro>${voucherNumber}</ar:CbteNro>
      <ar:PtoVta>${pointOfSale}</ar:PtoVta>
    </ar:FeCompConsReq>`,
  )
  const errors = parseMessages(result?.Errors, "Err")

  if (errors.length) {
    throw new ArcaWsError("ARCA no pudo consultar el comprobante autorizado.", errors)
  }

  return parseConsultedVoucher(result?.ResultGet, pointOfSale, voucherNumber, voucherType)
}

/** Comprobante tal como lo informa FECompConsultar (ResultGet). */
export function parseConsultedVoucher(
  voucher: any,
  pointOfSale: number,
  voucherNumber: number,
  voucherType: number,
): AuthorizedVoucher {
  const voucherDate = String(voucher?.CbteFch ?? "")
  if (!/^\d{8}$/.test(voucherDate)) {
    throw new ArcaWsError("ARCA devolvió una fecha de comprobante inválida.")
  }
  const total = Number(voucher?.ImpTotal)
  const optionalNumber = (value: unknown) => {
    if (value === undefined || value === null || String(value).trim() === "") return null
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }

  return {
    pointOfSale,
    voucherType,
    voucherNumber,
    voucherDate,
    total: Number.isFinite(total) ? total : null,
    cae: voucher?.CodAutorizacion ? String(voucher.CodAutorizacion) : null,
    caeDueDate: voucher?.FchVto ? String(voucher.FchVto) : null,
    result: voucher?.Resultado ? String(voucher.Resultado) : null,
    docType: optionalNumber(voucher?.DocTipo),
    docNumber: optionalNumber(voucher?.DocNro),
    receiverVatCondition: optionalNumber(voucher?.CondicionIVAReceptorId),
    currency: voucher?.MonId ? String(voucher.MonId).trim() : null,
    currencyRate: optionalNumber(voucher?.MonCotiz),
    associatedVouchers: asArray<any>(voucher?.CbtesAsoc?.CbteAsoc).map((item) => ({
      voucherType: Number(item?.Tipo),
      pointOfSale: Number(item?.PtoVta),
      voucherNumber: Number(item?.Nro),
    })),
  }
}

/** Cuerpo de FECAESolicitar. Sin receptor explícito lanza: nunca hay uno por defecto. */
export function buildFecaeRequestXml(request: FecaeRequest) {
  const voucherType = request.voucherType ?? FACTURA_C_TYPE
  // Defensa en tiempo de ejecución: sólo Factura C sin asociado o NC C asociada a una Factura C.
  const associatedType = request.associatedVoucher?.voucherType
  if (
    (voucherType !== FACTURA_C_TYPE && voucherType !== NOTA_CREDITO_C_TYPE) ||
    (voucherType === FACTURA_C_TYPE && associatedType !== undefined) ||
    (voucherType === NOTA_CREDITO_C_TYPE && associatedType !== FACTURA_C_TYPE)
  ) {
    throw new Error("BEYONIX sólo emite Factura C y Nota de Crédito C asociada a una Factura C.")
  }
  const { docType: documentType, docNumber: documentNumber, vatCondition: receiverVatCondition } =
    assertReceiver(request.receiver)
  const total = formatAmount(request.total)
  const associatedVoucherXml = buildAssociatedVoucherXml(request)

  return `<ar:FeCAEReq>
      <ar:FeCabReq>
        <ar:CantReg>1</ar:CantReg>
        <ar:PtoVta>${request.pointOfSale}</ar:PtoVta>
        <ar:CbteTipo>${voucherType}</ar:CbteTipo>
      </ar:FeCabReq>
      <ar:FeDetReq>
        <ar:FECAEDetRequest>
          <ar:Concepto>1</ar:Concepto>
          <ar:DocTipo>${documentType}</ar:DocTipo>
          <ar:DocNro>${documentNumber}</ar:DocNro>
          <ar:CbteDesde>${request.voucherNumber}</ar:CbteDesde>
          <ar:CbteHasta>${request.voucherNumber}</ar:CbteHasta>
          <ar:CbteFch>${escapeXml(request.voucherDate)}</ar:CbteFch>
          <ar:ImpTotal>${total}</ar:ImpTotal>
          <ar:ImpTotConc>0.00</ar:ImpTotConc>
          <ar:ImpNeto>${total}</ar:ImpNeto>
          <ar:ImpOpEx>0.00</ar:ImpOpEx>
          <ar:ImpTrib>0.00</ar:ImpTrib>
          <ar:ImpIVA>0.00</ar:ImpIVA>
          <ar:MonId>PES</ar:MonId>
          <ar:MonCotiz>1</ar:MonCotiz>
          <ar:CondicionIVAReceptorId>${receiverVatCondition}</ar:CondicionIVAReceptorId>
          ${associatedVoucherXml}
        </ar:FECAEDetRequest>
      </ar:FeDetReq>
    </ar:FeCAEReq>`
}

export async function fecaeSolicitar(request: FecaeRequest): Promise<FecaeResult> {
  const result = await callWsfe("FECAESolicitar", buildFecaeRequestXml(request))
  const errors = parseMessages(result?.Errors, "Err")
  const detail = asArray<any>(result?.FeDetResp?.FECAEDetResponse)[0]
  const observations = parseMessages(detail?.Observaciones, "Obs")
  const events = parseMessages(result?.Events, "Evt")

  // Respuesta válida con errores: ARCA no autorizó ese número (definitivo).
  // Sin detalle ni errores la respuesta es ilegible: resultado desconocido.
  if (errors.length || !detail) {
    throw new ArcaWsError("ARCA rechazó la solicitud de CAE.", [
      ...errors,
      ...events,
    ], errors.length > 0)
  }

  const cae = String(detail.CAE ?? "")
  const resultCode = String(detail.Resultado ?? result?.FeCabResp?.Resultado ?? "")

  if (resultCode !== "A" || !cae) {
    throw new ArcaWsError("ARCA no autorizó el comprobante.", [
      ...observations,
      ...events,
    ], resultCode === "R")
  }

  return {
    cae,
    caeDueDate: String(detail.CAEFchVto ?? ""),
    voucherNumber: Number(detail.CbteDesde),
    voucherDate: String(detail.CbteFch ?? request.voucherDate),
    result: resultCode,
    observations,
  }
}
