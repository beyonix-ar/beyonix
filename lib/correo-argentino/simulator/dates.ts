/** Fecha civil argentina (YYYY-MM-DD) de un instante. Argentina no usa horario de verano: UTC−3 fijo. */
export function argentinaDate(instant: Date | string = new Date()) {
  const date = typeof instant === "string" ? new Date(instant) : instant
  if (Number.isNaN(date.getTime())) throw new RangeError("Fecha inválida.")
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Argentina/Buenos_Aires", year: "numeric", month: "2-digit", day: "2-digit" }).format(date)
}
