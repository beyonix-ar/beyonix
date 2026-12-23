import "server-only"

import { randomUUID } from "node:crypto"

import type { createAdminClient } from "../supabase/admin.ts"
import { isOrderPaymentConfirmed } from "../orders/order-payment-status.ts"
import type { ProductLogisticsSource } from "../shipping/product-logistics.ts"

import {
  AndreaniError,
  crearOrdenEnvio,
  normalizeAndreaniError,
  sanitizeAndreaniMessage,
  type AndreaniProductionAccess,
} from "./client.ts"
import {
  aggregateAndreaniPackage,
  declaredValueOf,
  resolveAndreaniCheckoutConfig,
  type AndreaniShipmentPackages,
  type LoadedCheckoutQuoteItem,
} from "./checkout-quote.ts"
import { loadCurrentMeasuredParcels, shipmentPackagesFromParcels } from "./order-parcels.ts"
import {
  getAndreaniOperationsSettings,
  type AndreaniOperationsSettings,
} from "../site-settings.ts"
import {
  parseArgentineStreetAddress,
  type ParsedStreetAddress,
} from "./address-parsing.ts"
import {
  ANDREANI_DNI_PATTERN,
  ANDREANI_EMAIL_MAX_LENGTH,
  ANDREANI_FLOOR_MAX_LENGTH,
  ANDREANI_APARTMENT_MAX_LENGTH,
  ANDREANI_LOCALITY_MAX_LENGTH,
  ANDREANI_PHONE_MAX_DIGITS,
  ANDREANI_PHONE_MIN_DIGITS,
  ANDREANI_POSTAL_CODE_PATTERN,
  ANDREANI_RECIPIENT_NAME_MAX_LENGTH,
  ANDREANI_STREET_MAX_LENGTH,
} from "./shipment-limits.ts"

export { parseArgentineStreetAddress, type ParsedStreetAddress }
import type {
  AndreaniCreateShipmentInput,
  AndreaniCreateShipmentRequest,
  AndreaniCreateShipmentResponse,
  AndreaniEnvironment,
} from "./types.ts"
import { ANDREANI_OPERATIONS_SUSPENDED_MESSAGE, isAndreaniPreShipmentRejected } from "./types.ts"

type AdminClient = ReturnType<typeof createAdminClient>

export const ANDREANI_ORDER_SELECT =
  "id, cliente_nombre, cliente_email, cliente_telefono, cliente_dni, cliente_direccion, cp_destino, localidad, provincia, shipping_provider, envio_proveedor, shipping_type, andreani_sucursal_id, andreani_sucursal_codigo, andreani_sucursal_nombre, estado, payment_status, paid_at, payment_confirmed_amount, financial_status, invoice_status, invoice_cae, invoice_number, invoice_point, andreani_envio_id, andreani_tracking, andreani_etiqueta_url, andreani_estado"
const ORDER_ITEM_SELECT =
  "id, producto_id, variante_id, conditioned_stock_id, cantidad, precio"
const PRODUCT_SELECT =
  "id, nombre, sku, peso_empaquetado_kg, alto_paquete_cm, ancho_paquete_cm, largo_paquete_cm"
const VARIANT_SELECT =
  "id, producto_id, nombre, sku, peso_empaquetado_kg, alto_paquete_cm, ancho_paquete_cm, largo_paquete_cm"

const CANCELLED_FINANCIAL_STATUSES = [
  "cancellation_requested",
  "cancelled",
  "refund_pending",
  "refunded",
]
const CREATION_IN_PROGRESS_MESSAGE =
  "La generación del envío ya está en curso o requiere conciliación manual antes de reintentar."
const SUCURSAL_BLOCKED_MESSAGE =
  "El pedido eligió entrega en sucursal Andreani, pero no tiene una sucursal destino persistida. No se puede generar el envío hasta reconciliar manualmente la sucursal (nunca se completa automáticamente con la dirección del cliente)."
const MISSING_LOGISTICS_MESSAGE =
  "Al pedido le falta información logística (dirección, localidad, provincia o código postal) para generar el envío."
const PROD_SHIPMENT_CREATION_BLOCKED_MESSAGE =
  "La creación de envíos en PROD requiere ANDREANI_SHIPMENT_ENV=PROD y ANDREANI_ALLOW_PROD_SHIPMENT_CREATION=true explícitamente configurados."

export interface AndreaniOrderRow {
  id: number
  cliente_nombre: string | null
  cliente_email: string | null
  cliente_telefono: string | null
  cliente_dni: string | null
  cliente_direccion: string | null
  cp_destino: string | null
  localidad: string | null
  provincia: string | null
  shipping_provider: string | null
  envio_proveedor: string | null
  shipping_type: string | null
  andreani_sucursal_id: string | null
  andreani_sucursal_codigo: string | null
  andreani_sucursal_nombre: string | null
  estado: string | null
  payment_status: string | null
  paid_at: string | null
  payment_confirmed_amount: number | null
  financial_status: string | null
  invoice_status: string | null
  invoice_cae: string | null
  invoice_number: number | null
  invoice_point: number | null
  andreani_envio_id: string | null
  andreani_tracking: string | null
  andreani_etiqueta_url: string | null
  andreani_estado: string | null
}

interface OrderItemRow {
  id: number
  producto_id: number
  variante_id: number | null
  conditioned_stock_id: string | null
  cantidad: number
  precio: number
}

interface ConditionedRow {
  id: string
  product_id: number
  source_variant_id: number | null
}

interface ProductRow extends ProductLogisticsSource {
  precio?: number
}

interface VariantRow extends ProductLogisticsSource {
  producto_id: number
}

export interface AndreaniShipmentCreationConfig {
  environment: AndreaniEnvironment
  cliente: string
  domicilioContrato: string
  /**
   * Contrato Andreani de ENTREGA SUCURSAL (400042106 en PROD). Distinto del
   * contrato de cambio/retiro sucursal -- ver ANDREANI_{ENV}_BRANCH_CONTRACT.
   * Opcional a nivel de config (igual que en cotización): sólo se exige
   * cuando efectivamente se va a crear un envío sucursal, para no romper
   * tiendas que sólo tengan configurado domicilio.
   */
  sucursalContrato?: string
  /**
   * Código/nomenclatura de sucursal (p. ej. "RAC") usado por /v1/tarifas
   * como `sucursalOrigen`. NO es el identificador que espera
   * POST /v2/ordenes-de-envio -- ver sucursalOrigenId.
   */
  sucursalOrigenCodigo: string
  /**
   * idgla numérico de la sucursal, tal como lo devuelve Andreani en
   * GET /v2/sucursales (campo "id"). Es lo que POST /v2/ordenes-de-envio
   * espera en origen.sucursal.id: enviar el código de sucursal ahí
   * ("RAC") produce "Sucursal con idgla RAC no encontrada" (confirmado en
   * un intento real 2026-08-25). Verificado con GET /v2/sucursales?codigo=RAC
   * en PROD: existen dos sucursales con codigo "RAC" -- id 10179 (canal
   * "B2C") e id 30235 (canal "DMS", unidad de distribución interna); para
   * una orden B2C corresponde la primera.
   */
  sucursalOrigenId: string
  remitenteNombre: string
  remitenteEmail?: string
  remitenteTelefono?: string
  remitenteDocumentoTipo?: string
  remitenteDocumentoNumero?: string
}

export interface AndreaniShipmentCreationResult {
  status: "reused" | "created"
  envioId: string
  tracking: string | null
  etiquetaUrl: string | null
  estado: string
}

export interface AndreaniShipmentAttemptErrorContext {
  orderId: number
  attemptId: string
  attemptNumber: number
  environment: AndreaniEnvironment
  cliente: string
  contrato: string
  sucursalOrigenCodigo: string
  sucursalOrigenId: string
  endpoint: "POST /v2/ordenes-de-envio"
  code: string
  status: number | null
  requestId: string | null
  error: string
}

interface AndreaniShipmentCreationDependencies {
  env?: NodeJS.ProcessEnv
  now?: () => Date
  crearOrdenEnvio?: typeof crearOrdenEnvio
  logAttemptError?: (context: AndreaniShipmentAttemptErrorContext) => void
  /** Sólo para tests: evita depender de site_settings real en la base. */
  getAndreaniOperationsSettings?: () => Promise<AndreaniOperationsSettings>
  /**
   * Unidades por renglón (order_item_id -> unidades) que realmente salen, p. ej.
   * después de una diferencia de pickeo. Sin mapa se declara lo vendido.
   */
  itemQuantities?: ReadonlyMap<number, number>
}

function requiredText(value: string | undefined | null) {
  return typeof value === "string" ? value.trim() : ""
}

function optionalText(value: string | undefined | null) {
  const normalized = requiredText(value)
  return normalized || undefined
}

function normalizePhoneNumber(value: string | null) {
  const digits = requiredText(value).replace(/\D/g, "")
  return digits || undefined
}

/**
 * Ambiente de CREACIÓN de envíos: independiente de ANDREANI_ENV (login
 * genérico) y de ANDREANI_TARIFF_ENV (cotización, hoy forzada a PROD por
 * pedido de Andreani mientras QA es inestable). Si no está configurado,
 * el valor por defecto es QA (el más restrictivo) para que nunca alcance
 * PROD por omisión.
 */
export function resolveAndreaniShipmentEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): AndreaniEnvironment {
  const raw = requiredText(env.ANDREANI_SHIPMENT_ENV).toUpperCase()
  if (!raw) return "QA"

  if (raw !== "QA" && raw !== "PROD") {
    throw new AndreaniError(
      "CONFIGURATION_ERROR",
      "ANDREANI_SHIPMENT_ENV debe ser QA o PROD.",
    )
  }

  return raw
}

/**
 * Segunda barrera, independiente de ANDREANI_SHIPMENT_ENV: aunque alguien
 * configure ANDREANI_SHIPMENT_ENV=PROD por error, la creación en PROD
 * también exige esta autorización explícita. No reutiliza
 * productionAccess:"tariffs-only" -- es una autorización separada que el
 * cliente Andreani sólo otorga para POST /v2/ordenes-de-envio.
 *
 * Tercera barrera, solo para desarrollo local: NODE_ENV=production sigue
 * siendo el único runtime habilitado por defecto.
 * ANDREANI_ALLOW_PROD_SHIPMENT_CREATION_IN_DEV existe exclusivamente para
 * permitir, de forma deliberada, una prueba manual PROD desde `next dev`;
 * NODE_ENV=test ignora esta variable siempre, para que un test nunca pueda
 * disparar un POST real contra Andreani.
 */
export function assertAndreaniProdShipmentCreationAuthorized(
  environment: AndreaniEnvironment,
  env: NodeJS.ProcessEnv = process.env,
) {
  if (environment !== "PROD") return

  if (requiredText(env.ANDREANI_ALLOW_PROD_SHIPMENT_CREATION).toLowerCase() !== "true") {
    throw new AndreaniError("PRODUCTION_BLOCKED", PROD_SHIPMENT_CREATION_BLOCKED_MESSAGE)
  }

  const nodeEnv = requiredText(env.NODE_ENV).toLowerCase()
  if (nodeEnv === "production") return

  const devOverrideAuthorized =
    nodeEnv === "development" &&
    requiredText(env.ANDREANI_ALLOW_PROD_SHIPMENT_CREATION_IN_DEV).toLowerCase() === "true"
  if (devOverrideAuthorized) return

  if (nodeEnv === "development") {
    throw new AndreaniError(
      "PRODUCTION_BLOCKED",
      "La creación PROD está bloqueada en desarrollo. Activá la autorización explícita de pruebas PROD para continuar.",
    )
  }

  throw new AndreaniError(
    "PRODUCTION_BLOCKED",
    "La creación de envíos Andreani PROD solo está habilitada en el runtime de producción; desarrollo y tests quedan bloqueados.",
  )
}

/**
 * Validación temprana de configuración: reporta si la creación de envíos
 * B2C está lista (ambiente, contrato, sucursal, remitente y — si corresponde
 * PROD — la autorización explícita) sin llegar a intentar un envío real.
 * Pensada para mostrarse en el panel de integraciones antes de que el error
 * aparezca recién al clickear "Generar envío".
 */
export function getAndreaniShipmentCreationConfigStatus(
  env: NodeJS.ProcessEnv = process.env,
): { environment: AndreaniEnvironment | "INVALID"; configured: boolean; message: string } {
  let environment: AndreaniEnvironment | "INVALID" = "INVALID"

  try {
    environment = resolveAndreaniShipmentEnvironment(env)
    const config = resolveAndreaniShipmentCreationConfig(env)
    assertAndreaniProdShipmentCreationAuthorized(config.environment, env)

    // No confundir "credenciales/contrato completos" con "permiso para
    // generar": si llegamos acá para PROD en un runtime que no es
    // producción, es porque la autorización de desarrollo controlado está
    // activa (assertAndreaniProdShipmentCreationAuthorized ya bloqueó
    // cualquier otro caso).
    const isDevOverride =
      config.environment === "PROD" &&
      requiredText(env.NODE_ENV).toLowerCase() !== "production"

    return {
      environment: config.environment,
      configured: true,
      message: isDevOverride
        ? `Configuración de creación de envíos ${config.environment} completa. Creación habilitada en desarrollo controlado (autorización de prueba manual PROD activa).`
        : `Configuración de creación de envíos ${config.environment} completa. Creación habilitada.`,
    }
  } catch (error) {
    const message =
      error instanceof AndreaniError
        ? error.message
        : "No se pudo validar la configuración de creación de envíos."
    return { environment, configured: false, message }
  }
}

export function resolveAndreaniShipmentCreationConfig(
  env: NodeJS.ProcessEnv = process.env,
): AndreaniShipmentCreationConfig {
  const environment = resolveAndreaniShipmentEnvironment(env)
  const checkoutConfig = resolveAndreaniCheckoutConfig({
    ...env,
    ANDREANI_ENV: environment,
    ANDREANI_TARIFF_ENV: environment,
  })

  if (checkoutConfig.environment !== environment) {
    // Defensivo: resolveAndreaniCheckoutConfig siempre debería reflejar el
    // override anterior; si no lo hace, no hay que continuar a ciegas.
    throw new AndreaniError(
      "CONFIGURATION_ERROR",
      "No se pudo resolver el ambiente de creación de Andreani.",
    )
  }

  if (!checkoutConfig.domicilioContrato) {
    throw new AndreaniError(
      "CONFIGURATION_ERROR",
      `Falta configurar el contrato de domicilio de Andreani ${environment} para crear envíos.`,
    )
  }

  // idgla de la sucursal de origen para POST /v2/ordenes-de-envio, distinto
  // del código de sucursal ("RAC") que usa /v1/tarifas -- ver el comentario
  // de sucursalOrigenId en AndreaniShipmentCreationConfig.
  const sucursalOrigenId = requiredText(env[`ANDREANI_${environment}_ORIGIN_BRANCH_ID`])
  if (!sucursalOrigenId) {
    throw new AndreaniError(
      "CONFIGURATION_ERROR",
      `Falta configurar el idgla de la sucursal de origen de Andreani ${environment} (ANDREANI_${environment}_ORIGIN_BRANCH_ID) para crear envíos.`,
    )
  }

  const remitenteNombre = requiredText(env.ANDREANI_REMITENTE_NOMBRE) || "BEYONIX"
  const remitenteEmail = optionalText(env.ANDREANI_REMITENTE_EMAIL)
  const remitenteTelefono = normalizePhoneNumber(env.ANDREANI_REMITENTE_TELEFONO ?? null)
  const remitenteDocumentoTipo = optionalText(
    env.ANDREANI_REMITENTE_DOCUMENTO_TIPO,
  )?.toUpperCase()
  const remitenteDocumentoNumero = optionalText(
    env.ANDREANI_REMITENTE_DOCUMENTO_NUMERO,
  )

  if (
    remitenteNombre.length > ANDREANI_RECIPIENT_NAME_MAX_LENGTH ||
    (remitenteEmail && remitenteEmail.length > ANDREANI_EMAIL_MAX_LENGTH) ||
    (remitenteTelefono &&
      (remitenteTelefono.length < ANDREANI_PHONE_MIN_DIGITS ||
        remitenteTelefono.length > ANDREANI_PHONE_MAX_DIGITS)) ||
    Boolean(remitenteDocumentoTipo) !== Boolean(remitenteDocumentoNumero) ||
    (remitenteDocumentoTipo &&
      !["DNI", "CUIT", "CUIL"].includes(remitenteDocumentoTipo)) ||
    (remitenteDocumentoNumero && remitenteDocumentoNumero.length > 20)
  ) {
    throw new AndreaniError(
      "CONFIGURATION_ERROR",
      "La configuración del remitente Andreani no es válida.",
    )
  }

  return {
    environment,
    cliente: checkoutConfig.cliente,
    domicilioContrato: checkoutConfig.domicilioContrato,
    sucursalContrato: checkoutConfig.sucursalContrato,
    sucursalOrigenCodigo: checkoutConfig.sucursalOrigen,
    sucursalOrigenId,
    remitenteNombre,
    remitenteEmail,
    remitenteTelefono,
    remitenteDocumentoTipo,
    remitenteDocumentoNumero,
  }
}

function assertShipmentEligibleOrder(order: AndreaniOrderRow) {
  if (!["pendiente", "pagado"].includes(order.estado ?? "") ||
      (order.shipping_provider ?? order.envio_proveedor)?.toLowerCase() !== "andreani") {
    throw new AndreaniError("VALIDATION_ERROR", "El pedido no es elegible para un envío Andreani nuevo.")
  }
  if (
    order.estado === "cancelado" ||
    CANCELLED_FINANCIAL_STATUSES.includes(order.financial_status ?? "")
  ) {
    throw new AndreaniError(
      "VALIDATION_ERROR",
      "No se puede generar el envío de un pedido cancelado o con reintegro en curso.",
    )
  }

  if (!isOrderPaymentConfirmed(order)) {
    throw new AndreaniError(
      "VALIDATION_ERROR",
      "El pedido todavía no tiene el pago confirmado.",
    )
  }

  if (
    order.invoice_status !== "authorized" ||
    !requiredText(order.invoice_cae) ||
    !Number.isSafeInteger(Number(order.invoice_number)) ||
    Number(order.invoice_number) <= 0 ||
    !Number.isSafeInteger(Number(order.invoice_point)) ||
    Number(order.invoice_point) <= 0
  ) {
    throw new AndreaniError(
      "VALIDATION_ERROR",
      "El pedido debe tener una Factura C autorizada antes de generar el envío.",
    )
  }
}

function buildAndreaniShipmentParties(
  order: AndreaniOrderRow,
  config: AndreaniShipmentCreationConfig,
): {
  remitente: AndreaniCreateShipmentRequest["remitente"]
  destinatario: AndreaniCreateShipmentRequest["destinatario"]
} {
  const nombreCompleto = requiredText(order.cliente_nombre)
  const email = requiredText(order.cliente_email)
  const telefono = normalizePhoneNumber(order.cliente_telefono)
  const dni = requiredText(order.cliente_dni)

  if (
    !nombreCompleto ||
    nombreCompleto.length > ANDREANI_RECIPIENT_NAME_MAX_LENGTH ||
    !email ||
    email.length > ANDREANI_EMAIL_MAX_LENGTH ||
    !telefono ||
    telefono.length < ANDREANI_PHONE_MIN_DIGITS ||
    telefono.length > ANDREANI_PHONE_MAX_DIGITS ||
    !ANDREANI_DNI_PATTERN.test(dni)
  ) {
    throw new AndreaniError("VALIDATION_ERROR", MISSING_LOGISTICS_MESSAGE)
  }

  return {
    remitente: {
      nombreCompleto: config.remitenteNombre,
      email: config.remitenteEmail,
      documentoTipo: config.remitenteDocumentoTipo,
      documentoNumero: config.remitenteDocumentoNumero,
      // Celular = 1 para remitente (Trabajo = 0, Casa = 2, Otros = 3).
      telefonos: config.remitenteTelefono
        ? [{ tipo: 1, numero: config.remitenteTelefono }]
        : undefined,
    },
    destinatario: [
      {
        nombreCompleto,
        email,
        documentoTipo: "DNI",
        documentoNumero: dni,
        // Celular = 2 para destinatario (Trabajo = 1, Casa = 3, Otros = 4).
        telefonos: [{ tipo: 2, numero: telefono }],
      },
    ],
  }
}

function buildAndreaniBranchDeliveryEnvio(
  order: AndreaniOrderRow,
  config: AndreaniShipmentCreationConfig,
): Omit<AndreaniCreateShipmentRequest, "bultos"> {
  if (!config.sucursalContrato) {
    throw new AndreaniError(
      "CONFIGURATION_ERROR",
      "Falta configurar el contrato de entrega en sucursal de Andreani para generar este envío.",
    )
  }

  const sucursalDestinoId = requiredText(order.andreani_sucursal_id)
  if (!sucursalDestinoId) {
    throw new AndreaniError("VALIDATION_ERROR", SUCURSAL_BLOCKED_MESSAGE)
  }

  const { remitente, destinatario } = buildAndreaniShipmentParties(order, config)

  return {
    contrato: config.sucursalContrato,
    idPedido: String(order.id),
    origen: {
      sucursal: { id: config.sucursalOrigenId },
    },
    destino: {
      sucursal: { id: sucursalDestinoId },
    },
    remitente,
    destinatario,
  }
}

function buildAndreaniHomeDeliveryEnvio(
  order: AndreaniOrderRow,
  config: AndreaniShipmentCreationConfig,
): Omit<AndreaniCreateShipmentRequest, "bultos"> {
  const cpDestino = requiredText(order.cp_destino).toUpperCase()
  const localidad = requiredText(order.localidad)
  const provincia = requiredText(order.provincia)
  const direccion = requiredText(order.cliente_direccion)

  if (
    !ANDREANI_POSTAL_CODE_PATTERN.test(cpDestino) ||
    !localidad ||
    !provincia ||
    !direccion
  ) {
    throw new AndreaniError("VALIDATION_ERROR", MISSING_LOGISTICS_MESSAGE)
  }

  const address = parseArgentineStreetAddress(direccion)
  if (
    !address.calle ||
    !address.numero ||
    address.calle.length > ANDREANI_STREET_MAX_LENGTH ||
    address.numero.length > ANDREANI_STREET_MAX_LENGTH ||
    (address.piso && address.piso.length > ANDREANI_FLOOR_MAX_LENGTH) ||
    (address.departamento && address.departamento.length > ANDREANI_APARTMENT_MAX_LENGTH) ||
    localidad.length > ANDREANI_LOCALITY_MAX_LENGTH
  ) {
    throw new AndreaniError("VALIDATION_ERROR", MISSING_LOGISTICS_MESSAGE)
  }

  const { remitente, destinatario } = buildAndreaniShipmentParties(order, config)

  return {
    contrato: config.domicilioContrato,
    idPedido: String(order.id),
    origen: {
      sucursal: { id: config.sucursalOrigenId },
    },
    destino: {
      postal: {
        codigoPostal: cpDestino,
        calle: address.calle,
        numero: address.numero,
        piso: address.piso,
        departamento: address.departamento,
        localidad,
        pais: "Argentina",
      },
    },
    remitente,
    destinatario,
  }
}

export function buildAndreaniShipmentEnvio(
  order: AndreaniOrderRow,
  config: AndreaniShipmentCreationConfig,
): Omit<AndreaniCreateShipmentRequest, "bultos"> {
  if (order.shipping_type === "sucursal") {
    return buildAndreaniBranchDeliveryEnvio(order, config)
  }

  if (order.shipping_type !== "domicilio") {
    throw new AndreaniError("VALIDATION_ERROR", MISSING_LOGISTICS_MESSAGE)
  }

  return buildAndreaniHomeDeliveryEnvio(order, config)
}

/**
 * Un ítem de la orden por cada bulto: el bulto se declara como "producto" con
 * sus medidas exteriores y peso (la API emite una etiqueta por bulto). El
 * meta "idCliente" asocia cada bulto B2C al pedido (contrato documentado).
 */
export function buildAndreaniShipmentItems(
  packages: AndreaniShipmentPackages,
  reference: string,
  description: string,
): AndreaniCreateShipmentInput["items"] {
  const count = packages.parcels.length
  return packages.parcels.map((parcel, index) => {
    const label = count > 1 ? `${description} · bulto ${index + 1}/${count}` : description
    return {
      producto: {
        id: 0,
        nombre: label,
        peso_empaquetado_kg: parcel.pesoKg,
        alto_paquete_cm: parcel.altoCm,
        ancho_paquete_cm: parcel.anchoCm,
        largo_paquete_cm: parcel.largoCm,
      },
      bulto: {
        volumenCm: parcel.volumenCm3,
        valorDeclaradoConImpuestos: parcel.valorDeclarado,
        referencias: [{ meta: "idCliente", contenido: reference }],
        descripcion: label,
      },
    }
  })
}

/**
 * Productos del pedido con sus datos logísticos. `quantities` (order_item_id
 * -> unidades) limita el bulto a esas líneas y cantidades, p. ej. lo que el
 * cliente devuelve en un reclamo; una línea pedida que no está en el pedido o
 * que supera lo vendido se rechaza. `variantOverrides` (order_item_id ->
 * variante) usa la variante realmente despachada (reemplazo); debe ser del
 * mismo producto.
 */
export async function loadOrderShipmentItems(
  admin: AdminClient,
  orderId: number,
  quantities?: ReadonlyMap<number, number>,
  variantOverrides?: ReadonlyMap<number, number>,
): Promise<LoadedCheckoutQuoteItem[]> {
  const { data: orderItems, error: itemsError } = await admin
    .from("orden_items")
    .select(ORDER_ITEM_SELECT)
    .eq("orden_id", orderId)

  if (itemsError) {
    throw new AndreaniError(
      "REQUEST_FAILED",
      "No se pudieron obtener los productos del pedido.",
    )
  }

  const allItems = (orderItems ?? []) as unknown as OrderItemRow[]
  if (quantities) {
    for (const [itemId, quantity] of quantities) {
      const item = allItems.find((row) => Number(row.id) === itemId)
      if (!item || !Number.isSafeInteger(quantity) || quantity <= 0 || quantity > item.cantidad) {
        throw new AndreaniError(
          "VALIDATION_ERROR",
          "Los productos del envío no corresponden a los del pedido.",
        )
      }
    }
  }
  const items = (quantities
    ? allItems
        .filter((row) => quantities.has(Number(row.id)))
        .map((row) => ({ ...row, cantidad: quantities.get(Number(row.id)) as number }))
    : allItems
  ).map((row) => {
    const override = variantOverrides?.get(Number(row.id))
    return override === undefined ? row : { ...row, variante_id: override, conditioned_stock_id: null }
  })
  if (!items.length) {
    throw new AndreaniError(
      "VALIDATION_ERROR",
      "El pedido no tiene productos para generar el envío.",
    )
  }

  const productIds = [...new Set(items.map((item) => item.producto_id))]
  const conditionedIds = items
    .map((item) => item.conditioned_stock_id)
    .filter((id): id is string => Boolean(id))

  const [productsResult, conditionedResult] = await Promise.all([
    admin.from("productos").select(PRODUCT_SELECT).in("id", productIds),
    conditionedIds.length
      ? admin
          .from("conditioned_inventory_offers")
          .select("id, product_id, source_variant_id")
          .in("id", conditionedIds)
      : Promise.resolve({ data: [], error: null }),
  ])

  if (productsResult.error || conditionedResult.error) {
    throw new AndreaniError(
      "REQUEST_FAILED",
      "No se pudieron obtener los datos logísticos del pedido.",
    )
  }

  const conditionedRows = (conditionedResult.data ?? []) as unknown as ConditionedRow[]
  const variantIds = [
    ...new Set([
      ...items.map((item) => item.variante_id).filter((id): id is number => id !== null),
      ...conditionedRows
        .map((row) => row.source_variant_id)
        .filter((id): id is number => id !== null),
    ]),
  ]
  const variantsResult = variantIds.length
    ? await admin.from("producto_variantes").select(VARIANT_SELECT).in("id", variantIds)
    : { data: [], error: null }

  if (variantsResult.error) {
    throw new AndreaniError(
      "REQUEST_FAILED",
      "No se pudieron obtener las variantes del pedido.",
    )
  }

  const productMap = new Map(
    ((productsResult.data ?? []) as unknown as ProductRow[]).map((row) => [
      Number(row.id),
      { ...row, id: Number(row.id) },
    ]),
  )
  const variantMap = new Map(
    ((variantsResult.data ?? []) as unknown as VariantRow[]).map((row) => [
      Number(row.id),
      { ...row, id: Number(row.id), producto_id: Number(row.producto_id) },
    ]),
  )
  const conditionedMap = new Map(conditionedRows.map((row) => [String(row.id), row]))

  return items.map((item) => {
    const product = productMap.get(item.producto_id)
    if (!product) {
      throw new AndreaniError(
        "VALIDATION_ERROR",
        "Uno de los productos del pedido ya no existe en el catálogo.",
      )
    }

    const conditioned = item.conditioned_stock_id
      ? conditionedMap.get(item.conditioned_stock_id)
      : undefined
    const effectiveVariantId = conditioned?.source_variant_id ?? item.variante_id ?? null
    const variant = effectiveVariantId ? variantMap.get(effectiveVariantId) ?? null : null

    if (
      !Number.isSafeInteger(item.cantidad) ||
      item.cantidad <= 0 ||
      !Number.isFinite(Number(item.precio)) ||
      Number(item.precio) <= 0 ||
      (item.conditioned_stock_id &&
        (!conditioned || Number(conditioned.product_id) !== Number(product.id))) ||
      (effectiveVariantId &&
        (!variant || Number(variant.producto_id) !== Number(product.id)))
    ) {
      throw new AndreaniError(
        "VALIDATION_ERROR",
        "Los productos persistidos del pedido no son válidos para generar el envío.",
      )
    }

    return {
      product: { ...product, precio: Number(item.precio) },
      variant,
      quantity: item.cantidad,
      discountPercent: 0,
    }
  })
}

interface CrearOrdenEnvioOptions {
  env: NodeJS.ProcessEnv
  productionAccess?: AndreaniProductionAccess
}

export async function crearOrdenEnvioConReintentoDeAutenticacion(
  crear: typeof crearOrdenEnvio,
  input: AndreaniCreateShipmentInput,
  options: CrearOrdenEnvioOptions,
): Promise<AndreaniCreateShipmentResponse> {
  try {
    return await crear(input, options)
  } catch (error) {
    // El token cacheado ya se invalidó dentro del cliente al recibir
    // 401/403; un único reintento es seguro porque la solicitud nunca
    // llegó a procesarse del lado de Andreani.
    if (error instanceof AndreaniError && error.code === "AUTHENTICATION_FAILED") {
      return await crear(input, options)
    }
    throw error
  }
}

export function formatAndreaniErrorForPersistence(error: ReturnType<typeof normalizeAndreaniError>) {
  const { code, message, status, requestId } = error
  const trimmed = message.trim()
  return [
    code,
    status !== null ? `HTTP ${status}` : null,
    trimmed,
    requestId ? `Request ID ${requestId}` : null,
  ].filter(Boolean).join(" · ")
}

export async function createAndreaniShipmentForOrder(
  admin: AdminClient,
  orderId: number,
  dependencies: AndreaniShipmentCreationDependencies = {},
): Promise<AndreaniShipmentCreationResult> {
  const env = dependencies.env ?? process.env
  const { data: orderData, error: orderError } = await admin
    .from("ordenes")
    .select(ANDREANI_ORDER_SELECT)
    .eq("id", orderId)
    .maybeSingle()

  if (orderError || !orderData) {
    throw new AndreaniError("VALIDATION_ERROR", "No encontramos el pedido.")
  }

  const order = orderData as unknown as AndreaniOrderRow

  if (requiredText(order.andreani_envio_id)) {
    return {
      status: "reused",
      envioId: order.andreani_envio_id as string,
      tracking: order.andreani_tracking,
      etiquetaUrl: order.andreani_etiqueta_url,
      estado: order.andreani_estado ?? "",
    }
  }

  // La venta de Andreani (andreani_commercial) no participa: un pedido ya
  // vendido se despacha aunque hoy no se acepten compras nuevas. Sólo frena la
  // suspensión operativa, que la base vuelve a exigir al reclamar la creación.
  const operations = await (dependencies.getAndreaniOperationsSettings ?? getAndreaniOperationsSettings)()
    .catch(() => ({ suspended: true }))
  if (operations.suspended) {
    throw new AndreaniError("PROVIDER_DISABLED", ANDREANI_OPERATIONS_SUSPENDED_MESSAGE)
  }

  assertShipmentEligibleOrder(order)

  const config = resolveAndreaniShipmentCreationConfig(env)
  // Segunda barrera explícita para PROD, separada de la resolución de
  // ambiente: ni ANDREANI_SHIPMENT_ENV=PROD por sí solo alcanza.
  assertAndreaniProdShipmentCreationAuthorized(config.environment, env)

  const envio = buildAndreaniShipmentEnvio(order, config)
  const items = await loadOrderShipmentItems(admin, orderId, dependencies.itemQuantities)
  // Bultos reales del armado si ya se cargaron sus medidas; si no (envío
  // generado antes de armar, o armado legacy), los bultos estimados.
  const measured = await loadCurrentMeasuredParcels(admin, orderId)
  const packageData = measured
    ? shipmentPackagesFromParcels(measured.parcels, declaredValueOf(items))
    : aggregateAndreaniPackage(items)

  const claimToken = randomUUID()
  const { data: attempts, error: claimError } = await admin.rpc(
    "claim_andreani_shipment_creation",
    { p_order_id: orderId, p_claim_token: claimToken, p_environment: config.environment },
  )

  if (claimError) {
    throw new AndreaniError(
      "REQUEST_FAILED",
      "No se pudo iniciar la generación del envío.",
    )
  }

  if (!attempts) {
    const { data: refreshed } = await admin
      .from("ordenes")
      .select("andreani_envio_id, andreani_tracking, andreani_etiqueta_url, andreani_estado")
      .eq("id", orderId)
      .maybeSingle()

    if (refreshed && requiredText(refreshed.andreani_envio_id)) {
      return {
        status: "reused",
        envioId: refreshed.andreani_envio_id as string,
        tracking: refreshed.andreani_tracking,
        etiquetaUrl: refreshed.andreani_etiqueta_url,
        estado: refreshed.andreani_estado ?? "",
      }
    }

    // La base también rechaza el reclamo si la operación se suspendió después de la lectura de arriba.
    const latest = await (dependencies.getAndreaniOperationsSettings ?? getAndreaniOperationsSettings)()
      .catch(() => ({ suspended: true }))
    if (latest.suspended) throw new AndreaniError("PROVIDER_DISABLED", ANDREANI_OPERATIONS_SUSPENDED_MESSAGE)

    throw new AndreaniError("REQUEST_FAILED", CREATION_IN_PROGRESS_MESSAGE)
  }

  const creationEnv = {
    ...env,
    ANDREANI_ENV: config.environment,
    ANDREANI_TARIFF_ENV: config.environment,
  }
  const crear = dependencies.crearOrdenEnvio ?? crearOrdenEnvio

  try {
    const response = await crearOrdenEnvioConReintentoDeAutenticacion(
      crear,
      {
        envio,
        items: buildAndreaniShipmentItems(packageData, String(orderId), `Pedido BX-${1000 + orderId}`),
      },
      {
        env: creationEnv,
        productionAccess:
          config.environment === "PROD" ? "shipment-creation" : undefined,
      },
    )

    if (isAndreaniPreShipmentRejected(response.estado)) {
      throw new AndreaniError(
        "REQUEST_FAILED",
        response.motivo || "Andreani rechazó la orden de envío.",
        { status: 422 },
      )
    }

    const bulto = response.bultos[0]
    const etiquetaUrl =
      response.etiquetasPorAgrupador ??
      bulto?.linking?.find((link) => link.meta.toLowerCase().includes("etiqueta"))
        ?.contenido ??
      null
    const envioId = response.agrupadorDeBultos || bulto?.numeroDeEnvio || null

    if (!envioId) {
      throw new AndreaniError(
        "INVALID_RESPONSE",
        "Andreani no devolvió un identificador de envío válido.",
      )
    }

    const nowIso = (dependencies.now?.() ?? new Date()).toISOString()
    // Cada bulto tiene su número: cualquiera de sus etiquetas identifica el pedido en Despachos.
    const bultoNumbers = [...new Set(response.bultos
      .map((item) => item.numeroDeEnvio?.replace(/\s+/g, "").toUpperCase())
      .filter((value): value is string => Boolean(value)))]
    const persistedUpdate = {
      andreani_envio_id: envioId,
      andreani_tracking: bulto?.numeroDeEnvio ?? null,
      andreani_bulto_numbers: bultoNumbers,
      andreani_etiqueta_url: etiquetaUrl,
      andreani_estado: response.estado,
      andreani_contrato: envio.contrato,
      andreani_creation_environment: config.environment,
      andreani_created_at: nowIso,
      andreani_creation_status: "created",
      andreani_creation_claim_token: null,
      andreani_error: null,
    }

    // Defensa en profundidad, no la protección principal (esa vive en el
    // guard atómico de las RPCs de cancelación, ver
    // 20260916100000_block_cancellation_during_andreani_creation.sql): además
    // de id + claim token, exige que el claim siga en 'claimed' -- si algo
    // más ya lo resolvió (p. ej. el barrido de claims vencidos de
    // claim_andreani_shipment_creation) entre el POST y este UPDATE, no se
    // pisa ese resultado con 'created'.
    const { data: persisted, error: persistenceError } = await admin
      .from("ordenes")
      .update(persistedUpdate as never)
      .eq("id", orderId)
      .eq("andreani_creation_claim_token", claimToken)
      .eq("andreani_creation_status", "claimed")
      .select("id")
      .maybeSingle()

    if (persistenceError || !persisted) {
      const { data: existingPersistence } = await admin
        .from("ordenes")
        .select("andreani_envio_id")
        .eq("id", orderId)
        .maybeSingle()

      if (requiredText(existingPersistence?.andreani_envio_id) !== envioId) {
        throw new AndreaniError(
          "REQUEST_FAILED",
          "Andreani creó el envío, pero no se pudo persistir su referencia. Requiere conciliación manual.",
        )
      }
    }

    return {
      status: "created",
      envioId,
      tracking: bulto?.numeroDeEnvio ?? null,
      etiquetaUrl,
      estado: response.estado,
    }
  } catch (error) {
    const safeError = normalizeAndreaniError(error, env)
    const safeMessage = sanitizeAndreaniMessage(safeError.message, env)
    const status = safeError.status
    const reconciliationRequired =
      safeError.code === "TIMEOUT" ||
      safeError.code === "INVALID_RESPONSE" ||
      (safeError.code === "SERVICE_UNAVAILABLE" && (status === null || status >= 500)) ||
      (safeError.code === "REQUEST_FAILED" && (status === null || status === 409))
    const rejected =
      safeError.code === "REQUEST_FAILED" &&
      status !== null &&
      (status === 400 || status === 422)

    const errorContext: AndreaniShipmentAttemptErrorContext = {
      orderId,
      attemptId: claimToken,
      attemptNumber: Number(attempts),
      environment: config.environment,
      cliente: config.cliente,
      contrato: envio.contrato,
      sucursalOrigenCodigo: config.sucursalOrigenCodigo,
      sucursalOrigenId: config.sucursalOrigenId,
      endpoint: "POST /v2/ordenes-de-envio",
      code: safeError.code,
      status,
      requestId: safeError.requestId,
      error: safeMessage,
    }
    if (dependencies.logAttemptError) {
      dependencies.logAttemptError(errorContext)
    } else if (requiredText(env.NODE_ENV).toLowerCase() !== "test") {
      console.error("ANDREANI_SHIPMENT_ATTEMPT_ERROR", errorContext)
    }

    await admin
      .from("ordenes")
      .update({
        andreani_creation_status: reconciliationRequired
          ? "reconciliation_required"
          : rejected
            ? "rejected"
            : "failed",
        andreani_creation_claim_token: null,
        andreani_creation_environment: config.environment,
        ...(rejected && safeError.message
          ? { andreani_estado: "Rechazado", andreani_contrato: envio.contrato }
          : {}),
        andreani_error: formatAndreaniErrorForPersistence({
          ...safeError,
          message: safeMessage,
        }),
      } as never)
      .eq("id", orderId)
      .eq("andreani_creation_claim_token", claimToken)
      .eq("andreani_creation_status", "claimed")

    throw error
  }
}
