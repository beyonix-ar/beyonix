/** Validación estricta compartida por los documentos de configuración de Transportistas. */
export class LogisticsConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "LogisticsConfigError"
  }
}

export function invalidConfig(message: string): never {
  throw new LogisticsConfigError(message)
}

/** Objeto con exactamente esas claves: un campo desconocido o faltante se rechaza. */
export function strictRecord<K extends string>(value: unknown, keys: readonly K[], label: string): Record<K, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalidConfig(`${label}: el formato no es válido.`)
  const source = value as Record<string, unknown>
  if (Object.keys(source).some((key) => !(keys as readonly string[]).includes(key)) || keys.some((key) => !Object.hasOwn(source, key))) {
    invalidConfig(`${label}: faltan datos o hay campos desconocidos.`)
  }
  return source as Record<K, unknown>
}

export function strictBoolean(value: unknown, label: string): boolean {
  return typeof value === "boolean" ? value : invalidConfig(`${label}: tiene que ser sí o no.`)
}

export function strictText(value: unknown, label: string, max: number): string {
  if (typeof value !== "string") invalidConfig(`${label}: tiene que ser un texto.`)
  const text = value.normalize("NFC").replace(/\s+/g, " ").trim()
  if (text.length > max) invalidConfig(`${label}: admite hasta ${max} caracteres.`)
  if (/[\u0000-\u001f\u007f<>]/.test(text)) invalidConfig(`${label}: no admite HTML ni caracteres de control.`)
  return text
}
