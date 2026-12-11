import { isInternalRole, isUserRole } from "@/lib/auth/roles"
import { getTrustedClientIp } from "@/lib/auth/trusted-client-ip"
import {
  ANALYTICS_ORIGIN_HASH_SECRET_ENV,
  getAnalyticsClientKey,
  getAnalyticsOriginSecret,
  getDeviceType,
  isAutomatedUserAgent,
  type DeviceType,
} from "@/lib/analytics/product-view-event"
import { createAdminClient } from "@/lib/supabase/admin"
import { logAccessTokenFailure, verifyAccessToken } from "@/lib/auth/verify-access-token"

/**
 * Beacons públicos de Analítica (product_view, add_to_cart, search,
 * checkout_started). Públicos (los visitantes anónimos también cuentan), pero:
 * - el usuario sale del token verificado, nunca del payload;
 * - el equipo interno (Admin, operadores) y los robots no cuentan;
 * - validación, idempotencia y límites viven en la RPC de cada evento;
 * - la respuesta es 204 vacío tanto si el evento contó como si se descartó
 *   (duplicado, límite, robot, equipo interno), así no se filtra cuál fue;
 *   400 sólo para un payload inválido y 503 vacío si la base no respondió,
 *   para que el navegador lo reintente más tarde. El cliente nunca muestra
 *   ni propaga estos errores.
 */

const NO_CONTENT = () => new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } })
const UNAVAILABLE = () => new Response(null, { status: 503, headers: { "Cache-Control": "no-store" } })

type AdminClient = ReturnType<typeof createAdminClient>

let warnedMissingOriginSecret = false

/** Clave de origen para el límite por origen; sin secreto dedicado ese límite queda desactivado (avisa una vez). */
function resolveClientKey(request: Request) {
  const secret = getAnalyticsOriginSecret()
  if (!secret) {
    if (!warnedMissingOriginSecret) {
      warnedMissingOriginSecret = true
      console.warn(`[analytics] ${ANALYTICS_ORIGIN_HASH_SECRET_ENV} no configurada: límite por origen desactivado`)
    }
    return null
  }
  return getAnalyticsClientKey(getTrustedClientIp(request), secret)
}

/**
 * Usuario autenticado verificado, o `null`. Un token inválido (malformado,
 * vencido, firma inválida) no rechaza el evento: lo vuelve anónimo. Si Auth no
 * respondió (o falló algo inesperado) NO se registra el evento: no se sabe si
 * es del equipo interno, y contarlo como anónimo inflaría la demanda.
 */
async function resolveViewer(admin: AdminClient, request: Request) {
  const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim()
  if (!token) return { userId: null, internal: false }

  const verification = await verifyAccessToken(admin, token)
  if (verification.status === "unavailable" || verification.status === "error") {
    logAccessTokenFailure("ANALYTICS_BEACON", verification)
    return { unavailable: true as const }
  }
  if (verification.status !== "valid") return { userId: null, internal: false }
  const userId = verification.claims.sub

  const { data: profile, error: profileError } = await admin.from("profiles").select("rol").eq("id", userId).maybeSingle()
  // Sin poder leer el rol no se sabe si es tráfico interno: no se registra (503, el navegador reintenta).
  if (profileError) return { unavailable: true as const }
  const role = profile?.rol
  return { userId, internal: isUserRole(role) && isInternalRole(role) }
}

/** Datos que resuelve el servidor para cada evento (nunca vienen del payload). */
export interface BeaconContext {
  userId: string | null
  deviceType: DeviceType
  clientKey: string | null
}

interface AnalyticsBeacon<Payload> {
  /** Nombre para los logs (sin datos del evento). */
  event: string
  /** `null` → 400; `"skip"` → 204 sin registrar (válido, pero no se guarda). */
  parse: (raw: string) => Payload | "skip" | null
  rpc: string
  args: (payload: Payload, context: BeaconContext) => Record<string, unknown>
}

export async function handleAnalyticsBeacon<Payload>(request: Request, beacon: AnalyticsBeacon<Payload>) {
  const payload = beacon.parse(await request.text().catch(() => ""))
  if (!payload) {
    return Response.json({ error: "Evento inválido." }, { status: 400 })
  }
  if (payload === "skip") return NO_CONTENT()

  const userAgent = request.headers.get("user-agent")
  if (isAutomatedUserAgent(userAgent)) return NO_CONTENT()

  try {
    const admin = createAdminClient()
    const viewer = await resolveViewer(admin, request)
    if ("unavailable" in viewer) return UNAVAILABLE()
    // La navegación del equipo (Admin, operadores) no es demanda de clientes.
    if (viewer.internal) return NO_CONTENT()

    const { error } = await admin.rpc(beacon.rpc, beacon.args(payload, {
      userId: viewer.userId,
      deviceType: getDeviceType(userAgent),
      clientKey: resolveClientKey(request),
    }))
    if (error) {
      console.warn(`[analytics] ${beacon.event} no registrado`, { code: error.code })
      return UNAVAILABLE()
    }
  } catch (error) {
    console.warn(`[analytics] ${beacon.event} no registrado`, {
      message: error instanceof Error ? error.message.slice(0, 120) : "unknown",
    })
    return UNAVAILABLE()
  }

  return NO_CONTENT()
}
