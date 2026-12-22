/**
 * Bulto, peso real, volumétrico y facturable del simulador de Correo
 * Argentino. Capa propia sobre lib/shipping/package-estimator.ts, que se usa
 * SIN modificar y sólo para lo que ya hace (acomodar unidades listas para
 * despacho en un bulto estimado).
 *
 * Capas de medidas, de la más cruda a la final:
 *   1. Datos logísticos del catálogo: unidad lista para despacho (ya incluye
 *      el embalaje que cargó el operador).
 *   2. Bulto estimado del conjunto (package-estimator). Con más de una unidad
 *      es una APROXIMACIÓN.
 *   3. Caja configurada (si se eligió selección de caja): REEMPLAZA el bulto
 *      estimado y suma su tara. Con caja nunca se suman además márgenes.
 *   4. Embalaje adicional configurado (márgenes y peso): sólo si se activó
 *      explícitamente y no hubo caja. Por defecto está desactivado para no
 *      embalar dos veces lo que el catálogo ya trae embalado.
 *   5. Medidas o peso corregidos manualmente: se toman como finales; nunca se
 *      les suma embalaje.
 *
 * Las correcciones manuales NUNCA anulan las validaciones físicas: cada
 * producto debe respetar los límites por sí solo, los productos deben caber
 * en un único bulto según el estimador, y las medidas/peso manuales deben ser
 * compatibles con los productos (orientación, volumen mínimo, peso mínimo).
 * Sin productos, las medidas y el peso manuales describen un paquete físico
 * medido (modalidad diferenciada en el resultado).
 */

import { estimatePackages, PackageEstimateError } from "../../shipping/package-estimator.ts"
import { declareCorreoArgentinoParcel } from "../declarable.ts"
import { CORREO_SIM_ENGINE_VERSION } from "./types.ts"
import type {
  CorreoSimService,
  PackagingParams,
  ParcelBreakdown,
  QuoteIssue,
  QuoteStatus,
  SimItemInput,
  SimManualOverrides,
} from "./types.ts"

export type ParcelOutcome =
  | { ok: true; parcel: ParcelBreakdown; warnings: QuoteIssue[]; steps: string[] }
  | { ok: false; status: Exclude<QuoteStatus, "quoted">; issue: QuoteIssue }

const fail = (status: Exclude<QuoteStatus, "quoted">, code: string, message: string): ParcelOutcome => ({
  ok: false,
  status,
  issue: { code, message },
})

const toHundredths = (value: number) => Math.round(value * 100) / 100
const sortDims = (dims: number[]) => dims.map(toHundredths).sort((a, b) => b - a) as [number, number, number]
const positive = (value: number | null | undefined): value is number => typeof value === "number" && Number.isFinite(value) && value > 0

/** cm → mm enteros hacia arriba: nunca se declara un lado menor al real. */
const toMillimeters = (cm: number) => Math.ceil(Math.round(cm * 1000) / 100)

export function volumeCm3(dims: readonly [number, number, number]) {
  return toHundredths(dims[0] * dims[1] * dims[2])
}

/**
 * Peso volumétrico en gramos = (largo × ancho × alto en cm³ / divisor) × 1000,
 * con el factor de ajuste en puntos básicos. Aritmética entera en mm³ y
 * redondeo hacia arriba al gramo.
 */
export function volumetricWeightGrams(dims: readonly [number, number, number], divisor: number, adjustmentBp = 10_000) {
  const mm3 = toMillimeters(dims[0]) * toMillimeters(dims[1]) * toMillimeters(dims[2])
  // g = cm³ × 1000 / divisor = mm³ / divisor
  return Math.ceil((mm3 * adjustmentBp) / (divisor * 10_000) - 1e-9)
}

export function roundBillableWeight(weightG: number, method: PackagingParams["roundingMethod"], stepG: number) {
  if (method === "none" || stepG <= 1) return weightG
  if (method === "ceil") return Math.ceil(weightG / stepG) * stepG
  return Math.max(stepG, Math.round(weightG / stepG) * stepG)
}

export function isValidVolumetricDivisor(value: number | null): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 100 && (value as number) <= 20_000
}

export function effectiveLimits(packaging: PackagingParams, service: CorreoSimService) {
  const specific = packaging.serviceLimits[service]
  const pick = (global: number, local: number | null | undefined) => (positive(local) ? Math.min(global, local) : global)
  return {
    maxWeightG: pick(packaging.maxWeightG, specific?.maxWeightG),
    maxSideCm: pick(packaging.maxSideCm, specific?.maxSideCm),
    maxSidesSumCm: pick(packaging.maxSidesSumCm, specific?.maxSidesSumCm),
  }
}

const formatG = (grams: number) => `${new Intl.NumberFormat("es-AR").format(grams)} g`
const formatDims = (dims: readonly number[]) =>
  `${dims.map((value) => new Intl.NumberFormat("es-AR", { maximumFractionDigits: 2 }).format(value)).join(" × ")} cm`


/** Un objeto cabe en otro (cajas rectas, rotaciones de 90°) ⇔ sus lados ordenados caben uno a uno. */
export function fitsInSomeOrientation(inner: readonly number[], outer: readonly number[]) {
  const a = sortDims([...inner])
  const b = sortDims([...outer])
  return a.every((side, index) => side <= b[index])
}

/** Peso manual muy superior al de los productos: se advierte, no se bloquea (puede haber embalaje pesado). */
export const MANUAL_WEIGHT_WARNING_RATIO_BP = 15_000

interface Unit { name: string; dims: [number, number, number]; weightG: number; quantity: number }

/**
 * Validaciones físicas que dependen SOLO de los productos y de los límites,
 * nunca de las correcciones manuales: una corrección no puede habilitar un
 * escenario que los productos reales no permiten.
 */
function validateProducts(units: readonly Unit[], limits: ReturnType<typeof effectiveLimits>): ParcelOutcome | null {
  for (const unit of units) {
    if (unit.weightG > limits.maxWeightG) {
      return fail("unsupported", "PRODUCT_EXCEEDS_MAX_WEIGHT", `“${unit.name}” pesa ${formatG(unit.weightG)} por unidad y supera el máximo de ${formatG(limits.maxWeightG)}.`)
    }
    if (unit.dims[0] > limits.maxSideCm) {
      return fail("unsupported", "PRODUCT_EXCEEDS_MAX_SIDE", `“${unit.name}” mide ${formatDims(unit.dims)}: su lado mayor supera el máximo de ${limits.maxSideCm} cm en cualquier orientación.`)
    }
    const sum = toHundredths(unit.dims[0] + unit.dims[1] + unit.dims[2])
    if (sum > limits.maxSidesSumCm) {
      return fail("unsupported", "PRODUCT_EXCEEDS_SIDES_SUM", `“${unit.name}” suma ${sum} cm de lados y supera el máximo de ${limits.maxSidesSumCm} cm.`)
    }
  }
  return null
}

export function buildSimParcel(
  items: readonly SimItemInput[],
  overrides: SimManualOverrides | null,
  packaging: PackagingParams,
  service: CorreoSimService,
  rulesVersion: number = CORREO_SIM_ENGINE_VERSION,
): ParcelOutcome {
  const warnings: QuoteIssue[] = []
  const steps: string[] = []
  const limits = effectiveLimits(packaging, service)

  if (overrides?.parcels != null && overrides.parcels !== 1) {
    return fail(
      "unsupported",
      "MULTIPLE_PARCELS_UNSUPPORTED",
      "Hay más de un bulto y no existe una política tarifaria validada para varios bultos: no se estima un importe.",
    )
  }

  const manualDimsValues = overrides ? [overrides.lengthCm, overrides.widthCm, overrides.heightCm] : []
  const manualDimsGiven = manualDimsValues.filter((value) => value != null).length
  if (manualDimsGiven > 0 && manualDimsGiven < 3) {
    return fail("invalid_input", "MANUAL_DIMENSIONS_INCOMPLETE", "Para corregir medidas manualmente cargá largo, ancho y alto.")
  }
  if (manualDimsGiven === 3 && !manualDimsValues.every(positive)) {
    return fail("invalid_input", "INVALID_DIMENSIONS", "Las medidas manuales deben ser mayores a cero.")
  }
  if (overrides?.weightG != null && !(Number.isSafeInteger(overrides.weightG) && overrides.weightG > 0)) {
    return fail("invalid_input", "INVALID_WEIGHT", "El peso manual debe ser un entero de gramos mayor a cero.")
  }
  const manualDims: [number, number, number] | null = manualDimsGiven === 3 ? sortDims(manualDimsValues as number[]) : null
  const manualWeightG = overrides?.weightG ?? null

  // ── Modalidad 1: paquete físico medido, sin productos ─────────────────────
  if (items.length === 0) {
    if (!manualDims || manualWeightG == null) {
      return fail("invalid_input", "EMPTY", "Agregá productos o, para simular un paquete medido, cargá largo, ancho, alto y peso.")
    }
    warnings.push({
      code: "PHYSICAL_PACKAGE_MODE",
      message: "Simulación de un paquete físico medido: no se basa en productos del catálogo ni valida su contenido.",
    })
    steps.push(`Paquete físico medido: ${formatDims(manualDims)}, ${formatG(manualWeightG)} (sin productos del catálogo).`)
    return finish({
      basis: "physical_package", source: "physical_package", weightSource: "manual", approximate: false,
      productsWeightG: 0, packagingWeightG: 0, estimatedDims: null, boxCode: null, extraPackagingApplied: false,
      dims: manualDims, realWeightG: manualWeightG,
    }, packaging, limits, warnings, steps, rulesVersion)
  }

  // ── Modalidad 2: productos reales del catálogo ────────────────────────────
  const incomplete = items.filter((item) =>
    !(positive(item.weightG) && positive(item.lengthCm) && positive(item.widthCm) && positive(item.heightCm)))
  if (incomplete.length > 0) {
    return fail(
      "insufficient_configuration",
      "CATALOG_LOGISTICS_INCOMPLETE",
      `${incomplete.map((item) => `“${item.name}”`).join(", ")} no tiene${incomplete.length > 1 ? "n" : ""} peso o medidas logísticas en el catálogo. ` +
        "Completalos para validar el bulto, o quitá los productos y simulá un paquete físico medido.",
    )
  }
  const units: Unit[] = items.map((item) => ({
    name: item.name,
    dims: sortDims([item.lengthCm as number, item.widthCm as number, item.heightCm as number]),
    weightG: Math.round(item.weightG as number),
    quantity: item.quantity,
  }))
  const productsWeightG = units.reduce((sum, unit) => sum + unit.weightG * unit.quantity, 0)
  const productsVolume = units.reduce((sum, unit) => sum + volumeCm3(unit.dims) * unit.quantity, 0)
  const unitCount = units.reduce((sum, unit) => sum + unit.quantity, 0)

  const productIssue = validateProducts(units, limits)
  if (productIssue) return productIssue

  let estimatedDims: [number, number, number]
  let estimatedUnits: number
  try {
    const estimate = estimatePackages(
      units.map((unit) => ({ lengthCm: unit.dims[0], widthCm: unit.dims[1], heightCm: unit.dims[2], weightKg: unit.weightG / 1000, quantity: unit.quantity })),
      // Los lados ya se validaron por unidad con los límites del servicio.
      { maxWeightKg: limits.maxWeightG / 1000, maxSideCm: 100_000 },
    )
    // Independiente de cualquier corrección manual: varios bultos nunca se cotizan como uno.
    if (estimate.parcels.length !== 1) {
      return fail(
        "unsupported",
        "MULTIPLE_PARCELS_UNSUPPORTED",
        `Los productos necesitan ${estimate.parcels.length} bultos por el peso máximo de ${formatG(limits.maxWeightG)} y no hay política validada para varios bultos. ` +
          "Las correcciones manuales de peso o medidas no habilitan cotizarlos como un único bulto.",
      )
    }
    estimatedDims = sortDims([estimate.parcels[0].lengthCm, estimate.parcels[0].widthCm, estimate.parcels[0].heightCm])
    estimatedUnits = estimate.parcels[0].units
  } catch (error) {
    if (!(error instanceof PackageEstimateError)) throw error
    return error.code === "UNIT_TOO_HEAVY"
      ? fail("unsupported", "PRODUCT_EXCEEDS_MAX_WEIGHT", "Un producto supera por sí solo el peso máximo configurado.")
      : fail("invalid_input", "INVALID_ITEMS", "Hay productos con datos logísticos inválidos.")
  }
  steps.push(`Peso de los productos (catálogo, unidades listas para despacho): ${formatG(productsWeightG)}.`)
  steps.push(`Bulto estimado del conjunto: ${formatDims(estimatedDims)}${estimatedUnits > 1 ? " (aproximación geométrica)" : ""}.`)

  // Coherencia física de las medidas manuales con los productos.
  if (manualDims) {
    const tooBig = units.find((unit) => !fitsInSomeOrientation(unit.dims, manualDims))
    if (tooBig) {
      return fail(
        "invalid_input",
        "MANUAL_BOX_TOO_SMALL_FOR_PRODUCT",
        `“${tooBig.name}” (${formatDims(tooBig.dims)}) no entra en ${formatDims(manualDims)} en ninguna orientación.`,
      )
    }
    if (volumeCm3(manualDims) < toHundredths(productsVolume)) {
      return fail(
        "invalid_input",
        "MANUAL_BOX_VOLUME_INSUFFICIENT",
        `El paquete manual tiene ${new Intl.NumberFormat("es-AR").format(volumeCm3(manualDims))} cm³ y los productos ocupan al menos ` +
          `${new Intl.NumberFormat("es-AR").format(toHundredths(productsVolume))} cm³.`,
      )
    }
    if (unitCount > 1) {
      warnings.push({
        code: "PHYSICAL_FIT_NOT_GUARANTEED",
        message: "Las medidas manuales pasan los controles de orientación y volumen, pero eso no garantiza que las unidades entren físicamente: verificalo al armar el paquete.",
      })
    }
  }
  if (manualWeightG != null) {
    if (manualWeightG < productsWeightG) {
      return fail(
        "invalid_input",
        "MANUAL_WEIGHT_BELOW_PRODUCTS",
        `El peso manual (${formatG(manualWeightG)}) es menor que el peso de los productos según el catálogo (${formatG(productsWeightG)}).`,
      )
    }
    if (manualWeightG * 10_000 > productsWeightG * MANUAL_WEIGHT_WARNING_RATIO_BP) {
      warnings.push({
        code: "MANUAL_WEIGHT_HIGH",
        message: `El peso manual supera en más de ${(MANUAL_WEIGHT_WARNING_RATIO_BP - 10_000) / 100} % al de los productos: verificá embalaje y balanza.`,
      })
    }
  }

  let dims: [number, number, number] = manualDims ?? estimatedDims
  let source: ParcelBreakdown["source"] = manualDims ? "manual" : "catalog_estimate"
  let packagingWeightG = 0
  let boxCode: string | null = null
  let extraPackagingApplied = false
  const approximate = !manualDims && estimatedUnits > 1
  if (manualDims) steps.push(`Medidas corregidas manualmente: ${formatDims(manualDims)} (se toman como finales, sin embalaje adicional).`)

  if (!manualDims && packaging.boxSelection === "smallest_fitting" && packaging.boxes.length > 0) {
    const fitting = packaging.boxes
      .map((box) => ({ box, dims: sortDims([box.lengthCm, box.widthCm, box.heightCm]) }))
      .filter((candidate) => fitsInSomeOrientation(dims, candidate.dims) && volumeCm3(candidate.dims) >= toHundredths(productsVolume))
      .sort((a, b) => volumeCm3(a.dims) - volumeCm3(b.dims))
    if (fitting.length > 0) {
      dims = fitting[0].dims
      boxCode = fitting[0].box.code
      source = "box"
      packagingWeightG = fitting[0].box.tareWeightG
      steps.push(`Caja “${fitting[0].box.label}”: ${formatDims(dims)}, tara ${formatG(packagingWeightG)}. No se suman márgenes de embalaje.`)
    } else {
      warnings.push({ code: "NO_BOX_FITS", message: "Ninguna caja configurada contiene el bulto estimado: se usa el bulto estimado." })
    }
  }

  if (!manualDims && !boxCode && packaging.extraPackaging === "always") {
    dims = sortDims([dims[0] + packaging.extraLengthCm, dims[1] + packaging.extraWidthCm, dims[2] + packaging.extraHeightCm])
    packagingWeightG = packaging.extraPackagingWeightG
    extraPackagingApplied = true
    steps.push(`Embalaje adicional configurado: +${packaging.extraLengthCm}/${packaging.extraWidthCm}/${packaging.extraHeightCm} cm y +${formatG(packaging.extraPackagingWeightG)} → ${formatDims(dims)}.`)
    warnings.push({
      code: "EXTRA_PACKAGING_APPLIED",
      message: "Se sumó embalaje adicional a medidas del catálogo que ya representan unidades listas para despacho. Verificá que no se duplique.",
    })
  }

  let realWeightG: number
  if (manualWeightG != null) {
    realWeightG = manualWeightG
    packagingWeightG = manualWeightG - productsWeightG
    steps.push(`Peso corregido manualmente: ${formatG(manualWeightG)} (productos ${formatG(productsWeightG)} + embalaje implícito ${formatG(packagingWeightG)}).`)
  } else {
    realWeightG = productsWeightG + packagingWeightG
    if (packagingWeightG > 0) steps.push(`Peso final: productos ${formatG(productsWeightG)} + embalaje ${formatG(packagingWeightG)} = ${formatG(realWeightG)}.`)
  }

  if (approximate) {
    warnings.push({
      code: "APPROXIMATE_PARCEL",
      message: "Las medidas del bulto con varias unidades son una aproximación geométrica, no una garantía de empaquetado físico.",
    })
  }

  return finish({
    basis: "products", source, weightSource: manualWeightG != null ? "manual" : "catalog", approximate,
    productsWeightG, packagingWeightG, estimatedDims, boxCode, extraPackagingApplied, dims, realWeightG,
  }, packaging, limits, warnings, steps, rulesVersion)
}

type ParcelCore = Pick<ParcelBreakdown,
  "basis" | "source" | "weightSource" | "approximate" | "productsWeightG" | "packagingWeightG" | "estimatedDims" |
  "boxCode" | "extraPackagingApplied" | "dims" | "realWeightG">

/** Límites del bulto final y peso facturable (común a ambas modalidades). */
function finish(
  core: ParcelCore,
  packaging: PackagingParams,
  limits: ReturnType<typeof effectiveLimits>,
  warnings: QuoteIssue[],
  steps: string[],
  rulesVersion: number,
): ParcelOutcome {
  const physicalDims = core.dims
  const { realWeightG } = core
  // Un solo redondeo, sobre la medida física final; todo lo que sigue usa lo que se declara.
  const dims = rulesVersion >= 3 ? declareCorreoArgentinoParcel({ dims: physicalDims, weightG: realWeightG }).dims : physicalDims
  if (dims.some((side, index) => side !== physicalDims[index])) steps.push(`Medidas declarables (centímetros enteros, hacia arriba): ${formatDims(physicalDims)} → ${formatDims(dims)}.`)
  if (realWeightG > limits.maxWeightG) {
    return fail("unsupported", "EXCEEDS_MAX_WEIGHT", `El bulto pesa ${formatG(realWeightG)} y supera el máximo de ${formatG(limits.maxWeightG)}.`)
  }
  if (dims[0] > limits.maxSideCm) {
    return fail("unsupported", "EXCEEDS_MAX_SIDE", `El lado mayor (${dims[0]} cm) supera el máximo de ${limits.maxSideCm} cm.`)
  }
  const sidesSum = toHundredths(dims[0] + dims[1] + dims[2])
  if (sidesSum > limits.maxSidesSumCm) {
    return fail("unsupported", "EXCEEDS_SIDES_SUM", `La suma de lados (${sidesSum} cm) supera el máximo de ${limits.maxSidesSumCm} cm.`)
  }

  const volume = volumeCm3(dims)
  let volumetricWeightG: number | null = null
  if (packaging.billableWeightMethod === "max_real_volumetric") {
    if (!isValidVolumetricDivisor(packaging.volumetricDivisor)) {
      return fail(
        "insufficient_configuration",
        "VOLUMETRIC_DIVISOR_MISSING",
        "El método de peso facturable usa peso volumétrico pero el divisor no está configurado o es inválido.",
      )
    }
    volumetricWeightG = volumetricWeightGrams(dims, packaging.volumetricDivisor, packaging.volumetricAdjustmentBp)
    steps.push(
      `Peso volumétrico: ${new Intl.NumberFormat("es-AR").format(volume)} cm³ / ${packaging.volumetricDivisor}` +
        `${packaging.volumetricAdjustmentBp !== 10_000 ? ` × ${packaging.volumetricAdjustmentBp / 10_000}` : ""} = ${formatG(volumetricWeightG)}.`,
    )
  }

  const billableRaw = Math.max(realWeightG, volumetricWeightG ?? 0, packaging.minBillableWeightG)
  const billable = roundBillableWeight(billableRaw, packaging.roundingMethod, packaging.roundingStepG)
  steps.push(
    `Peso facturable: ${formatG(billableRaw)}` +
      (billable !== billableRaw ? ` → ${formatG(billable)} (redondeo a ${formatG(packaging.roundingStepG)})` : "") +
      ".",
  )

  return {
    ok: true,
    warnings,
    steps,
    parcel: { ...core, dims, ...(rulesVersion >= 3 ? { physicalDims } : {}), volumeCm3: volume, volumetricWeightG, billableWeightRawG: billableRaw, billableWeightG: billable, parcels: 1 },
  }
}
