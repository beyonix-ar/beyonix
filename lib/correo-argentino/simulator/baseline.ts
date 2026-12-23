/**
 * Tarifario experimental generado con las cotizaciones leídas a mano en
 * MiCorreo el 22/12/2026 desde Rosario 17. Son datos, no reglas: el motor no
 * conoce ningún caso particular y todo se edita después como cualquier tarifa.
 *
 * Sólo cubre los códigos postales cotizados. No se extiende a provincias.
 */

import type { EvidenceCase, GeoRule, RateRule, TariffDocument, TariffMetadata } from "./types.ts"
import { evidenceCases, findRepeatedCase, quotePackage } from "./evidence.ts"
import { createEmptyTariffDocument, parseTariffDocument } from "./validation.ts"

export const BASELINE_ID = "rosario17-clasico-domicilio-2026-12"
const OBSERVED_ON = "2026-12-22"
const SOURCE = "Cotizaciones observadas en MiCorreo"

const ZONES = [1, 2, 3, 4].map((number) => ({ code: `Z${number}`, name: `Zona ${number}`, description: "Provisional: sólo los códigos postales cotizados en MiCorreo." }))

const DESTINATIONS = [
  { postalCode: "2000", provinceCode: "S", locality: "Rosario", zoneCode: "Z1" },
  { postalCode: "1193", provinceCode: "C", locality: "Ciudad Autónoma de Buenos Aires", zoneCode: "Z2" },
  { postalCode: "5000", provinceCode: "X", locality: "Córdoba Capital", zoneCode: "Z2" },
  { postalCode: "5500", provinceCode: "M", locality: "Mendoza Capital", zoneCode: "Z3" },
  { postalCode: "4400", provinceCode: "A", locality: "Salta Capital", zoneCode: "Z3" },
  { postalCode: "9410", provinceCode: "V", locality: "Ushuaia", zoneCode: "Z4" },
] as const
type PostalCode = (typeof DESTINATIONS)[number]["postalCode"]

/** Peso máximo del escalón (g) e importes en pesos de las zonas 1 a 4. */
const MATRIX = [
  [1_000, [9_041, 10_841, 11_808, 11_894]],
  [2_000, [9_921, 11_161, 12_195, 12_896]],
  [3_000, [10_219, 11_785, 13_293, 14_182]],
  [5_000, [13_505, 17_929, 20_090, 22_161]],
  [10_000, [16_805, 23_980, 28_565, 34_346]],
] as const

/** [CP, largo, ancho, alto, peso g, valor del contenido $, importe $]. */
type Observation = readonly [PostalCode, number, number, number, number, number, number]
const OBSERVATIONS: readonly Observation[] = [
  // Paquete chico
  ["2000", 20, 15, 10, 1000, 30_000, 9_041], ["1193", 20, 15, 10, 1000, 30_000, 10_841], ["5000", 20, 15, 10, 1000, 30_000, 10_841],
  ["5500", 20, 15, 10, 1000, 30_000, 11_808], ["4400", 20, 15, 10, 1000, 30_000, 11_808], ["9410", 20, 15, 10, 1000, 30_000, 11_894],
  // Paquete mediano
  ["2000", 30, 30, 16, 2000, 60_000, 10_219], ["1193", 30, 30, 16, 2000, 60_000, 11_785], ["5000", 30, 30, 16, 2000, 60_000, 11_785],
  ["5500", 30, 30, 16, 2000, 60_000, 13_293], ["4400", 30, 30, 16, 2000, 60_000, 13_293], ["9410", 30, 30, 16, 2000, 60_000, 14_182],
  // Paquete grande
  ["2000", 50, 40, 20, 4000, 100_000, 16_805], ["1193", 50, 40, 20, 4000, 100_000, 23_980], ["5000", 50, 40, 20, 4000, 100_000, 23_980],
  ["5500", 50, 40, 20, 4000, 100_000, 28_565], ["4400", 50, 40, 20, 4000, 100_000, 28_565], ["9410", 50, 40, 20, 4000, 100_000, 34_346],
  // Peso real, con volumen chico
  ["1193", 20, 15, 10, 2000, 100_000, 11_161], ["1193", 20, 15, 10, 3000, 100_000, 11_785], ["1193", 20, 15, 10, 4000, 100_000, 17_929],
  ["1193", 20, 15, 10, 5000, 100_000, 17_929], ["1193", 20, 15, 10, 6000, 100_000, 23_980], ["1193", 20, 15, 10, 7000, 100_000, 23_980],
  ["1193", 20, 15, 10, 8000, 100_000, 23_980], ["1193", 20, 15, 10, 9000, 100_000, 23_980], ["1193", 20, 15, 10, 10_000, 100_000, 23_980],
  // Complementarias
  ["2000", 20, 15, 10, 2000, 100_000, 9_921], ["2000", 20, 15, 10, 5000, 100_000, 13_505],
  ["5500", 20, 15, 10, 2000, 100_000, 12_195], ["5500", 20, 15, 10, 5000, 100_000, 20_090],
  ["9410", 20, 15, 10, 2000, 100_000, 12_896], ["9410", 20, 15, 10, 5000, 100_000, 22_161],
  // Peso volumétrico
  ["1193", 25, 20, 11, 1000, 100_000, 10_841], ["1193", 25, 20, 22, 1000, 100_000, 11_161], ["1193", 30, 25, 22, 1000, 100_000, 11_785],
  ["1193", 40, 25, 28, 1000, 100_000, 17_929], ["1193", 30, 20, 30, 1000, 100_000, 11_785], ["1193", 30, 20, 31, 1000, 100_000, 17_929],
  // Otras comprobaciones
  ["1193", 30, 30, 16, 2000, 100_000, 11_785], ["1193", 30, 30, 16, 4000, 100_000, 17_929], ["1193", 50, 40, 20, 2000, 100_000, 23_980],
]

function evidenceCase(id: string, [postalCode, length, width, height, weightG, contentPesos, pesos]: Observation, overrides: Partial<EvidenceCase> = {}): EvidenceCase {
  const { provinceCode, locality } = DESTINATIONS.find((item) => item.postalCode === postalCode)!
  return {
    id, role: "construction", service: "paqar_clasico", deliveryMode: "home", postalCode, provinceCode, locality, dims: [length, width, height], weightG,
    contentValueCents: contentPesos * 100, observedCents: pesos * 100, observedOn: OBSERVED_ON, source: SOURCE, notes: null, estimatedCents: null, recordedAt: null, recordedBy: null,
    ...overrides,
  }
}

/** Cotizadas después de armar el tarifario, para comprobar lo que ya predecía. No intervienen en su construcción. */
const VALIDATIONS: readonly Observation[] = [
  ["5000", 20, 15, 10, 2000, 100_000, 11_161], ["5000", 20, 15, 10, 5000, 100_000, 17_929],
  ["4400", 20, 15, 10, 2000, 100_000, 12_195], ["4400", 20, 15, 10, 5000, 100_000, 20_090],
  ["1193", 58, 33, 12, 2200, 100_000, 17_929],
]

/** Las notas generadas antes de tener esas validaciones terminaban con esta frase, que dejó de ser cierta. */
const OUTDATED_NOTE = " Córdoba y Salta: los escalones de 2 y 5 kg se infieren de CABA y Mendoza."
export const withoutOutdatedNote = (notes: string | null) => notes?.replace(OUTDATED_NOTE, "") ?? null

const HISTORICAL: Observation = ["1193", 30, 30, 16, 1800, 59_000, 11_785]

export function buildBaselineTariff(): { metadata: TariffMetadata; document: TariffDocument } {
  const empty = createEmptyTariffDocument()
  const rates = MATRIX.flatMap(([maxWeightG, prices], tier) => prices.map((pesos, zone): RateRule => ({
    id: `z${zone + 1}-${maxWeightG}`, zoneCode: ZONES[zone].code, service: "paqar_clasico", deliveryMode: "home",
    minWeightG: tier === 0 ? 0 : MATRIX[tier - 1][0], maxWeightG, minVolumeCm3: null, maxVolumeCm3: null, baseCents: pesos * 100,
    extraPerKgCents: 0, extraFromWeightG: null, fixedSurchargeCents: 0, percentSurchargeBp: 0, additionalCostCents: 0, minDays: null, maxDays: null, active: true, notes: null,
  })))
  const geoRules = DESTINATIONS.map((item): GeoRule => ({
    id: `cp-${item.postalCode}`, kind: "postal_code", effect: "include", zoneCode: item.zoneCode, provinceCode: item.provinceCode, locality: null,
    postalCode: item.postalCode, postalFrom: null, postalTo: null, originCode: null, notes: `${item.locality}. Cotizado en MiCorreo.`,
  }))
  const document = parseTariffDocument({
    ...empty,
    origin: { code: "rosario-17", label: "Sucursal Rosario 17", postalCode: "2000", provinceCode: "S" },
    zones: ZONES.map((zone) => ({ ...zone })),
    geoRules,
    rates,
    packaging: { ...empty.packaging, volumetricDivisor: 6000, billableWeightMethod: "max_real_volumetric" },
    evidence: {
      schemaVersion: 1,
      baseline: BASELINE_ID,
      cases: [
        ...OBSERVATIONS.map((item, index) => evidenceCase(`base-${String(index + 1).padStart(2, "0")}`, item)),
        evidenceCase("hist-clasico", HISTORICAL, { role: "reference", observedOn: "2026-12-21", notes: "Referencia histórica." }),
        evidenceCase("hist-expreso", HISTORICAL, { observedCents: 1_621_100, role: "reference", service: "paqar_expreso", observedOn: "2026-12-21", notes: "Sólo observación: no hay tarifario de Expreso." }),
      ],
    },
  })
  const validations = VALIDATIONS.map((observation, index) => {
    const item = evidenceCase(`valid-${String(index + 1).padStart(2, "0")}`, observation, { role: "validation", notes: "Validación independiente, posterior a la construcción del tarifario." })
    // La predicción se hizo con el tarifario original: no se recalcula aunque después se edite.
    return { ...item, estimatedCents: quotePackage(document, item).price?.carrierCostCents ?? null }
  })
  return {
    metadata: {
      name: "PAQ.AR Clásico - Domicilio - Rosario 17 - Dic 2026",
      validFrom: OBSERVED_ON,
      validUntil: null,
      source: `${SOURCE} el 22/12/2026`,
      // Vacía a propósito: nadie confirmó oficialmente ni las zonas ni el divisor.
      verifiedOn: null,
      notes: "Experimental, sólo para administración. Zonas provisionales: cubren únicamente los códigos postales cotizados. El divisor volumétrico 6000 surge de las pruebas y no tiene confirmación oficial.",
    },
    document: { ...document, evidence: { ...document.evidence!, cases: [...evidenceCases(document), ...validations] } },
  }
}

/** Validaciones de origen que un tarifario generado antes todavía no tiene. Si ya se registraron a mano, vale el registro existente. */
export function missingValidations(cases: readonly EvidenceCase[]): EvidenceCase[] {
  return evidenceCases(buildBaselineTariff().document).filter((item) => item.role === "validation" && !cases.some((other) => other.id === item.id) && !findRepeatedCase(cases, item))
}

/** Mismo contenido tarifario, sin mirar nombre, notas ni cotizaciones registradas. Ambos documentos ya pasaron por el parser. */
export function sameTariffContent(left: TariffDocument, right: TariffDocument) {
  const content = ({ origin, zones, geoRules, rates, packaging, insurance }: TariffDocument) => JSON.stringify([origin, zones, geoRules, rates, packaging, insurance])
  return content(left) === content(right)
}
