/** Respuesta simulada de /api/andreani/destinos para los tests de navegador de Admin. */
const PLACES: Array<[province: string, locality: string, postalCodes: string[]]> = [
  ["CABA", "CIUDAD AUTÓNOMA DE BUENOS AIRES", ["1193", "1425"]],
  ["Santa Fe", "Funes", ["2132"]],
  ["Santa Fe", "Rosario", ["2000", "2001"]],
  ["Santa Fe", "Santa Fe", ["3000"]],
  ["Tierra del Fuego", "Ushuaia", ["9410"]],
]
const same = (left: string, right: string) => left.toLowerCase() === right.toLowerCase()

export function mockDestinations(url: URL) {
  const cp = url.searchParams.get("cp"), province = url.searchParams.get("provincia") ?? "", locality = url.searchParams.get("localidad")
  if (cp) {
    const matches = PLACES.filter(([, , codes]) => codes.includes(cp)).map(([p, l]) => ({ province: p, locality: l }))
    return { ok: true, postalCode: cp, provinces: [...new Set(matches.map((match) => match.province))], matches, complete: true }
  }
  const inProvince = PLACES.filter(([name]) => same(name, province))
  if (locality) return { ok: true, locality, postalCodes: inProvince.find(([, name]) => same(name, locality))?.[2] ?? [] }
  return { ok: true, localities: inProvince.map(([, name], index) => ({ id: String(index), name })) }
}
