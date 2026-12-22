/**
 * Generación de identificadores del simulador (H-05). Única fuente para
 * zonas, reglas geográficas, tarifas, cajas, ids temporales de formularios y
 * claves de idempotencia.
 *
 * `crypto.randomUUID` sólo existe en contextos seguros (HTTPS o localhost);
 * en un origen HTTP (p. ej. Admin abierto por IP de la red local) se arma un
 * UUID v4 estándar con `crypto.getRandomValues`, que existe siempre. Nunca se
 * usa Math.random ni la hora: sin fuente criptográfica, error controlado.
 */

export class SecureRandomUnavailableError extends Error {
  constructor() {
    super("El navegador no ofrece un generador aleatorio seguro: no se pueden crear identificadores.")
    this.name = "SecureRandomUnavailableError"
  }
}

type CryptoSource = Partial<Pick<Crypto, "randomUUID" | "getRandomValues">> | undefined

const defaultSource = (): CryptoSource => globalThis.crypto as CryptoSource

function randomBytes(length: number, source: CryptoSource): Uint8Array {
  if (typeof source?.getRandomValues !== "function") throw new SecureRandomUnavailableError()
  return source.getRandomValues(new Uint8Array(length))
}

const hex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")

/** UUID v4 (RFC 9562) en minúsculas con guiones. */
export function secureRandomUuid(source: CryptoSource = defaultSource()): string {
  if (typeof source?.randomUUID === "function") return source.randomUUID().toLowerCase()
  const bytes = randomBytes(16, source)
  bytes[6] = (bytes[6] & 0x0f) | 0x40 // versión 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80 // variante RFC 4122/9562
  const value = hex(bytes)
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`
}

/**
 * Identificador corto para elementos de un documento de tarifa (zona, regla,
 * caja): prefijo + 12 hexadecimales aleatorios (48 bits), distinto de los ids
 * ya usados. Cumple el patrón de códigos del documento (`[A-Za-z0-9_.-]{1,40}`).
 */
export function secureShortId(prefix: string, taken: ReadonlySet<string> = new Set(), source: CryptoSource = defaultSource()): string {
  // Con 48 bits una colisión es improbable; igual se verifica contra los ids ya usados en el documento.
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const id = `${prefix}-${hex(randomBytes(6, source))}`
    if (!taken.has(id)) return id
  }
  throw new SecureRandomUnavailableError()
}

/** Clave de idempotencia por operación: prefijo + UUID v4. */
export function newIdempotencyKey(prefix: string, source: CryptoSource = defaultSource()): string {
  return `${prefix}-${secureRandomUuid(source)}`
}
