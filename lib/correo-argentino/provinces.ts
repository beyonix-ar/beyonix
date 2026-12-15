/**
 * Códigos de provincia de la API MiCorreo (tabla "Province Codes" del
 * documento oficial). Coinciden con la letra inicial del CPA.
 */
export const CORREO_ARGENTINO_PROVINCE_CODES = {
  A: "Salta",
  B: "Provincia de Buenos Aires",
  C: "Ciudad Autónoma de Buenos Aires",
  D: "San Luis",
  E: "Entre Ríos",
  F: "La Rioja",
  G: "Santiago del Estero",
  H: "Chaco",
  J: "San Juan",
  K: "Catamarca",
  L: "La Pampa",
  M: "Mendoza",
  N: "Misiones",
  P: "Formosa",
  Q: "Neuquén",
  R: "Río Negro",
  S: "Santa Fe",
  T: "Tucumán",
  U: "Chubut",
  V: "Tierra del Fuego",
  W: "Corrientes",
  X: "Córdoba",
  Y: "Jujuy",
  Z: "Santa Cruz",
} as const

export type CorreoArgentinoProvinceCode = keyof typeof CORREO_ARGENTINO_PROVINCE_CODES

function normalizeProvinceName(value: string) {
  return value
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLocaleLowerCase("es-AR")
    .replace(/[.,]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
}

const NAME_TO_CODE = new Map<string, CorreoArgentinoProvinceCode>()
for (const [code, name] of Object.entries(CORREO_ARGENTINO_PROVINCE_CODES) as Array<[CorreoArgentinoProvinceCode, string]>) {
  NAME_TO_CODE.set(normalizeProvinceName(name), code)
}
// Nombres que usan la tienda (ARGENTINA_PROVINCES) y el catálogo territorial.
const ALIASES: Array<[string, CorreoArgentinoProvinceCode]> = [
  ["Buenos Aires", "B"],
  ["CABA", "C"],
  ["Capital Federal", "C"],
  ["Ciudad de Buenos Aires", "C"],
  ["Ciudad Autonoma de Buenos Aires", "C"],
  ["Tierra del Fuego, Antártida e Islas del Atlántico Sur", "V"],
]
for (const [alias, code] of ALIASES) NAME_TO_CODE.set(normalizeProvinceName(alias), code)

/** Código de provincia MiCorreo para un nombre de provincia; null si no corresponde a ninguna. */
export function toCorreoArgentinoProvinceCode(province: string | null | undefined): CorreoArgentinoProvinceCode | null {
  if (typeof province !== "string") return null
  const trimmed = province.trim()
  if (/^[A-HJ-NP-Z]$/.test(trimmed)) return trimmed as CorreoArgentinoProvinceCode
  return NAME_TO_CODE.get(normalizeProvinceName(trimmed)) ?? null
}
