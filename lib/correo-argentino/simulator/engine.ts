/**
 * Motor de cotización MANUAL del simulador de Correo Argentino. Puro,
 * determinista y sin E/S: el servidor lo ejecuta con la tarifa leída de la
 * base y los productos leídos del catálogo; nunca con importes del navegador.
 *
 * Nunca devuelve un importe cuando falta configuración: el resultado es
 * `insufficient_configuration` / `unsupported` con `price: null`, jamás 0
 * (una tarifa inexistente no es un envío gratuito).
 */

import { buildSimParcel } from "./parcel.ts"
import { applyBasisPoints, extraWeightCents, selectRate } from "./rates.ts"
import {
  CORREO_SIM_ENGINE_VERSION,
  CORREO_SIM_DELIVERY_MODE_LABELS,
  CORREO_SIM_MAX_AMOUNT_CENTS,
  CORREO_SIM_SERVICE_LABELS,
  type CommercialPolicyInput,
  type CorreoSimTariffStatus,
  type PriceBreakdown,
  type ProfitabilityBreakdown,
  type QuoteInput,
  type QuoteIssue,
  type QuoteResult,
  type QuoteStatus,
  type TariffDocument,
} from "./types.ts"
import { normalizePostalCode, resolveZone } from "./zones.ts"

export interface EngineTariff {
  id: string | null
  name: string
  versionNumber: number | null
  status: CorreoSimTariffStatus
  validFrom: string
  validUntil: string | null
  document: TariffDocument
}

export const EMPTY_POLICY: CommercialPolicyInput = {
  fixedBonusCents: 0,
  percentBonusBp: 0,
  maxBonusCents: null,
  freeShippingThresholdCents: null,
  safetyMarginBp: 0,
  minCustomerChargeCents: 0,
  maxProfitShareBp: null,
  knownCommissionsCents: null,
  packagingCostCents: null,
  discountsCents: 0,
}

const ars = (cents: number) =>
  new Intl.NumberFormat("es-AR", { style: "currency", currency: "ARS", minimumFractionDigits: 0, maximumFractionDigits: 2 }).format(cents / 100)

export function computePolicy(logisticCostCents: number, subtotalCents: number, policy: CommercialPolicyInput, profitCapCents: number | null) {
  const freeShipping = policy.freeShippingThresholdCents != null && policy.freeShippingThresholdCents > 0 && subtotalCents >= policy.freeShippingThresholdCents
  // No se suman bonificaciones: se toma la más favorable aplicable (evita duplicarlas).
  const candidates: Array<{ reason: PriceBreakdown["bonusReason"]; cents: number }> = [
    { reason: "fixed", cents: policy.fixedBonusCents },
    { reason: "percent", cents: applyBasisPoints(logisticCostCents, policy.percentBonusBp) },
  ]
  if (freeShipping) candidates.push({ reason: "free_shipping_threshold", cents: logisticCostCents })
  const best = candidates.reduce((winner, candidate) => (candidate.cents > winner.cents ? candidate : winner), { reason: "none" as PriceBreakdown["bonusReason"], cents: 0 })
  let bonus = best.cents
  if (policy.maxBonusCents != null) bonus = Math.min(bonus, policy.maxBonusCents)
  if (profitCapCents != null) bonus = Math.min(bonus, Math.max(0, profitCapCents))
  bonus = Math.max(0, Math.min(bonus, logisticCostCents))
  let customer = logisticCostCents - bonus
  // El mínimo a cobrar no aplica a un envío gratis por umbral sin tope.
  const fullyFree = best.reason === "free_shipping_threshold" && bonus === logisticCostCents
  if (!fullyFree && customer < policy.minCustomerChargeCents) customer = Math.min(logisticCostCents, policy.minCustomerChargeCents)
  bonus = logisticCostCents - customer
  return { bonusCents: bonus, customerAmountCents: customer, bonusReason: bonus > 0 ? best.reason : ("none" as const) }
}

function profitability(input: QuoteInput, subtotalCents: number, bonusCents: number): ProfitabilityBreakdown {
  const missing: string[] = []
  const costs = input.items.map((item) => item.unitCostCents)
  const acquisition = costs.every((cost) => cost != null)
    ? input.items.reduce((sum, item) => sum + (item.unitCostCents as number) * item.quantity, 0)
    : null
  if (acquisition == null) missing.push("Costo de adquisición de uno o más productos")
  if (input.policy.knownCommissionsCents == null) missing.push("Comisiones")
  if (input.policy.packagingCostCents == null) missing.push("Costo de embalaje")
  const gross = acquisition == null ? null : subtotalCents - input.policy.discountsCents - acquisition
  const remaining = gross == null || input.policy.knownCommissionsCents == null || input.policy.packagingCostCents == null
    ? null
    : gross - input.policy.knownCommissionsCents - input.policy.packagingCostCents - bonusCents
  return {
    status: missing.length === 0 ? "complete" : "incomplete",
    missing,
    salesSubtotalCents: subtotalCents,
    acquisitionCostCents: acquisition,
    grossMarginCents: gross,
    discountsCents: input.policy.discountsCents,
    commissionsCents: input.policy.knownCommissionsCents,
    packagingCents: input.policy.packagingCostCents,
    shippingBonusCents: bonusCents,
    remainingMarginCents: remaining,
  }
}

/** `rulesVersion`: sólo la reproducción histórica pide reglas anteriores. */
export function quoteCorreoSimulation(tariff: EngineTariff, input: QuoteInput, rulesVersion: number = CORREO_SIM_ENGINE_VERSION): QuoteResult {
  const document = tariff.document
  const errors: QuoteIssue[] = []
  const warnings: QuoteIssue[] = []
  const steps: string[] = []
  const subtotalCents = input.items.reduce((sum, item) => sum + item.unitPriceCents * item.quantity, 0)
  const declaredValueCents = input.overrides?.declaredValueCents ?? subtotalCents

  const result = (status: QuoteStatus, extra: Partial<QuoteResult> = {}): QuoteResult => ({
    status,
    errors,
    warnings,
    tariff: { id: tariff.id, name: tariff.name, versionNumber: tariff.versionNumber },
    zone: null,
    rateRuleId: null,
    service: input.service,
    deliveryMode: input.deliveryMode,
    declaredValueCents,
    subtotalCents,
    parcel: null,
    price: null,
    profitability: null,
    eta: null,
    steps,
    ...extra,
  })

  steps.push(`Tarifa “${tariff.name}”${tariff.versionNumber ? ` v${tariff.versionNumber}` : ""} · ${CORREO_SIM_SERVICE_LABELS[input.service]} · ${CORREO_SIM_DELIVERY_MODE_LABELS[input.deliveryMode]}.`)

  if (tariff.status === "draft") {
    warnings.push({ code: "DRAFT_TARIFF", message: "Simulación con un borrador: no puede guardarse en el historial hasta publicarlo." })
  }
  if (input.originCode !== document.origin.code) {
    errors.push({ code: "ORIGIN_MISMATCH", message: `El origen “${input.originCode}” no corresponde al origen de la tarifa (“${document.origin.code}”).` })
    return result("invalid_input")
  }
  const postal = normalizePostalCode(input.destination.postalCode)
  if (!postal) {
    errors.push({ code: "INVALID_POSTAL_CODE", message: "El código postal debe tener 4 dígitos (o formato CPA)." })
    return result("invalid_input")
  }
  if (postal.provinceFromCpa && postal.provinceFromCpa !== input.destination.provinceCode) {
    errors.push({ code: "PROVINCE_POSTAL_MISMATCH", message: "La letra del CPA no coincide con la provincia de destino." })
    return result("invalid_input")
  }
  if (input.quoteDate < tariff.validFrom || (tariff.validUntil != null && input.quoteDate > tariff.validUntil)) {
    errors.push({ code: "TARIFF_NOT_IN_FORCE", message: `La tarifa no está vigente el ${input.quoteDate} (vigencia ${tariff.validFrom}${tariff.validUntil ? ` a ${tariff.validUntil}` : " sin vencimiento"}).` })
    return result("insufficient_configuration")
  }

  const destination = { ...input.destination, postalCode: postal.postalCode }
  const zone = resolveZone(document, destination, input.originCode)
  if (!zone.ok) {
    errors.push({ code: zone.code, message: zone.message })
    return result(zone.code === "DESTINATION_EXCLUDED" ? "unsupported" : "insufficient_configuration")
  }
  const zoneInfo = { code: zone.zone.code, name: zone.zone.name, ruleId: zone.rule.id, ruleKind: zone.rule.kind, ...(zone.sameOrigin ? { sameOrigin: true as const } : {}), ...zone.trace }
  steps.push(`Zona aplicada: ${zone.zone.name} (regla ${zone.rule.id}, ${zone.rule.kind}).`)

  const parcelOutcome = buildSimParcel(input.items, input.simulationMode === "manual" ? input.overrides : null, document.packaging, input.service, rulesVersion)
  if (!parcelOutcome.ok) {
    errors.push(parcelOutcome.issue)
    return result(parcelOutcome.status, { zone: zoneInfo })
  }
  const parcel = parcelOutcome.parcel
  warnings.push(...parcelOutcome.warnings)
  steps.push(...parcelOutcome.steps)

  const rate = selectRate(document.rates, zone.zone.code, input.service, input.deliveryMode, parcel.billableWeightG, parcel.volumeCm3)
  if (!rate.ok) {
    errors.push({ code: rate.code, message: rate.message })
    return result("insufficient_configuration", { zone: zoneInfo, parcel })
  }
  const rule = rate.rule
  steps.push(`Regla tarifaria ${rule.id}: ${rule.minWeightG}–${rule.maxWeightG} g, base ${ars(rule.baseCents)}.`)

  const extra = extraWeightCents(rule, parcel.billableWeightG)
  if (extra > 0) steps.push(`Adicional por kg o fracción desde ${rule.extraFromWeightG} g: ${ars(extra)}.`)
  const percentSurcharge = applyBasisPoints(rule.baseCents + extra, rule.percentSurchargeBp)
  if (rule.fixedSurchargeCents > 0) steps.push(`Recargo fijo: ${ars(rule.fixedSurchargeCents)}.`)
  if (percentSurcharge > 0) steps.push(`Recargo ${rule.percentSurchargeBp / 100} %: ${ars(percentSurcharge)}.`)
  if (rule.additionalCostCents > 0) steps.push(`Costos adicionales: ${ars(rule.additionalCostCents)}.`)

  let insurance = 0
  if (document.insurance.mode === "percent") {
    insurance = applyBasisPoints(declaredValueCents, document.insurance.percentBp)
    insurance = Math.max(insurance, document.insurance.minCents)
    if (document.insurance.maxCents != null) insurance = Math.min(insurance, document.insurance.maxCents)
    steps.push(`Cargo por valor declarado (${ars(declaredValueCents)} × ${document.insurance.percentBp / 100} %): ${ars(insurance)}.`)
  } else {
    warnings.push({ code: "NO_INSURANCE_CONFIGURED", message: "La tarifa no configura cargo por valor declarado." })
  }

  const carrierCost = rule.baseCents + extra + rule.fixedSurchargeCents + percentSurcharge + rule.additionalCostCents + insurance
  if (carrierCost <= 0) {
    errors.push({ code: "ZERO_COST", message: "La tarifa produce un costo 0: no se interpreta como envío gratuito." })
    return result("insufficient_configuration", { zone: zoneInfo, parcel, rateRuleId: rule.id })
  }
  const safetyMargin = applyBasisPoints(carrierCost, input.policy.safetyMarginBp)
  const logisticCost = carrierCost + safetyMargin
  // Mismo tope que la API y la base: nunca se devuelve un importe que no se podría persistir.
  if (!Number.isSafeInteger(logisticCost) || logisticCost > CORREO_SIM_MAX_AMOUNT_CENTS) {
    errors.push({ code: "AMOUNT_OUT_OF_RANGE", message: "El importe calculado supera el máximo admitido por el simulador ($ 100.000.000). Revisá la tarifa." })
    return result("insufficient_configuration", { zone: zoneInfo, parcel, rateRuleId: rule.id })
  }
  steps.push(`Costo estimado Correo: ${ars(carrierCost)}${safetyMargin > 0 ? ` + margen de seguridad ${ars(safetyMargin)} = ${ars(logisticCost)}` : ""}.`)

  // Tope de bonificación por margen: sólo con costos completos.
  const draftProfit = profitability(input, subtotalCents, 0)
  let profitCap: number | null = null
  if (input.policy.maxProfitShareBp != null) {
    if (draftProfit.grossMarginCents == null) {
      warnings.push({ code: "PROFIT_CAP_WITHOUT_COSTS", message: "El tope por margen no se aplicó: faltan costos de adquisición." })
    } else {
      profitCap = applyBasisPoints(Math.max(0, draftProfit.grossMarginCents), input.policy.maxProfitShareBp)
    }
  }
  const policy = computePolicy(logisticCost, subtotalCents, input.policy, profitCap)
  if (policy.bonusCents > 0) steps.push(`Bonificación BEYONIX (${policy.bonusReason}): ${ars(policy.bonusCents)}.`)
  steps.push(`Importe estimado para el cliente: ${ars(policy.customerAmountCents)}.`)

  const price: PriceBreakdown = {
    baseCents: rule.baseCents,
    extraWeightCents: extra,
    fixedSurchargeCents: rule.fixedSurchargeCents,
    percentSurchargeCents: percentSurcharge,
    additionalCostCents: rule.additionalCostCents,
    insuranceCents: insurance,
    carrierCostCents: carrierCost,
    safetyMarginCents: safetyMargin,
    logisticCostCents: logisticCost,
    bonusCents: policy.bonusCents,
    bonusReason: policy.bonusReason,
    customerAmountCents: policy.customerAmountCents,
  }
  warnings.push({ code: "ADMIN_SIMULATION", message: "Estimación administrativa con tarifas cargadas manualmente: no es una cotización oficial de Correo Argentino." })
  return result("quoted", {
    zone: zoneInfo,
    parcel,
    price,
    rateRuleId: rule.id,
    profitability: profitability(input, subtotalCents, policy.bonusCents),
    eta: { minDays: rule.minDays, maxDays: rule.maxDays },
  })
}
