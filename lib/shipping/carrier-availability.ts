import "server-only"

import { readFileSync } from "node:fs"

import { getCorreoArgentinoIntegrationStatus, resolveCorreoArgentinoConfig } from "../correo-argentino/client.ts"
import { getPaqarIntegrationStatus } from "../correo-argentino/paqar-client.ts"
import type { CarrierAvailabilityContext, CarrierIntegrationStatus } from "./carrier-settings.ts"

/**
 * Constancia del laboratorio autorizado: archivo de sólo lectura que hornea la
 * imagen del laboratorio (D:\BEYONIX-LAB, platform/app/Dockerfile). Nunca está
 * en el repositorio ni en el build productivo.
 */
export const BEYONIX_LAB_ATTESTATION_PATH = "/etc/beyonix-lab/attestation"
export const BEYONIX_LAB_ATTESTATION = "beyonix-lab-v2:correo-argentino-test"
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"])

export type LabAttestationReader = () => string | null

let cachedAttestation: string | null | undefined
function readLabAttestationFile(): string | null {
  if (cachedAttestation === undefined) {
    try {
      cachedAttestation = readFileSync(BEYONIX_LAB_ATTESTATION_PATH, "utf8").trim()
    } catch {
      cachedAttestation = null
    }
  }
  return cachedAttestation
}

/**
 * Barrera de activación de Correo Argentino, independiente del ambiente de la
 * API y de las credenciales: el checkout de Correo (todavía sin despacho
 * comercial confirmado) sólo existe en el laboratorio autorizado. Exige, todo
 * a la vez y fail-closed:
 * - MiCorreo en TEST y CORREO_ARGENTINO_ALLOW_TEST_CHECKOUT=true;
 * - URL pública del sitio en un dominio reservado `.invalid` (RFC 2606), que
 *   ninguna instalación comercial puede usar;
 * - Supabase local (loopback), nunca un proyecto alojado;
 * - la constancia horneada en la imagen del laboratorio.
 * Ninguna variable de entorno sola alcanza. La activación comercial requiere
 * un cambio de código revisado (checkoutStage en carrier-settings.ts).
 */
export function isAuthorizedCorreoArgentinoLab(
  env: NodeJS.ProcessEnv = process.env,
  readAttestation: LabAttestationReader = readLabAttestationFile,
): boolean {
  try {
    if (env.CORREO_ARGENTINO_ALLOW_TEST_CHECKOUT !== "true") return false
    if (resolveCorreoArgentinoConfig(env).environment !== "TEST") return false
    const site = new URL(env.NEXT_PUBLIC_SITE_URL ?? "")
    if (site.protocol !== "https:" || !site.hostname.endsWith(".invalid")) return false
    const supabase = new URL(env.NEXT_PUBLIC_SUPABASE_URL ?? "")
    if (!LOOPBACK_HOSTS.has(supabase.hostname)) return false
    return readAttestation() === BEYONIX_LAB_ATTESTATION
  } catch {
    return false
  }
}

/**
 * Condiciones de servidor para operar con cada transportista. Correo
 * Argentino necesita credenciales MiCorreo completas y el CP de origen; y,
 * mientras su despacho comercial no esté confirmado, sólo puede activarse en
 * el laboratorio autorizado (isAuthorizedCorreoArgentinoLab).
 */
export function resolveCarrierAvailabilityContext(
  env: NodeJS.ProcessEnv = process.env,
  readAttestation: LabAttestationReader = readLabAttestationFile,
): CarrierAvailabilityContext {
  let correoArgentinoConfigured = false
  try {
    const config = resolveCorreoArgentinoConfig(env)
    correoArgentinoConfigured = config.originPostalCode !== null
  } catch {
    correoArgentinoConfigured = false
  }
  return {
    correoArgentinoConfigured,
    correoArgentinoTestCheckout: correoArgentinoConfigured && isAuthorizedCorreoArgentinoLab(env, readAttestation),
  }
}

/** Estado de credenciales para Admin: ambiente y si están completas, nunca sus valores. */
export function getCorreoArgentinoIntegrationStatuses(env: NodeJS.ProcessEnv = process.env): CarrierIntegrationStatus[] {
  const micorreo = getCorreoArgentinoIntegrationStatus(env)
  let originMissing = false
  if (micorreo.configured) {
    try {
      originMissing = resolveCorreoArgentinoConfig(env).originPostalCode === null
    } catch {
      originMissing = true
    }
  }
  const paqar = getPaqarIntegrationStatus(env)
  return [
    {
      id: "micorreo",
      name: "API MiCorreo",
      environment: micorreo.environment,
      configured: micorreo.configured && !originMissing,
      message: originMissing
        ? `Credenciales MiCorreo ${micorreo.environment} cargadas; falta el CP de origen (CORREO_ARGENTINO_${micorreo.environment}_ORIGIN_POSTAL_CODE).`
        : micorreo.message,
    },
    { id: "paqar", name: "PAQ.AR API 2.0", environment: paqar.environment, configured: paqar.configured, message: paqar.message },
  ]
}
