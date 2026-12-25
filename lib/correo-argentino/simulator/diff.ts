/** Diferencias legibles entre dos versiones de una tarifa. */

import type { TariffDocument, TariffMetadata } from "./types.ts"

export interface TariffChange {
  section: "metadata" | "origin" | "zones" | "geoRules" | "rates" | "packaging" | "insurance" | "coverage"
  kind: "added" | "removed" | "changed"
  key: string
  before: unknown
  after: unknown
}

const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right)

function diffFields(section: TariffChange["section"], prefix: string, before: Record<string, unknown>, after: Record<string, unknown>, changes: TariffChange[]) {
  for (const field of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (!same(before[field], after[field])) {
      changes.push({ section, kind: "changed", key: prefix ? `${prefix}.${field}` : field, before: before[field] ?? null, after: after[field] ?? null })
    }
  }
}

function diffList<T extends object>(section: TariffChange["section"], keyOf: (item: T) => string, before: readonly T[], after: readonly T[], changes: TariffChange[]) {
  const previous = new Map(before.map((item) => [keyOf(item), item]))
  const next = new Map(after.map((item) => [keyOf(item), item]))
  for (const [key, item] of previous) {
    const current = next.get(key)
    if (!current) changes.push({ section, kind: "removed", key, before: item, after: null })
    else diffFields(section, key, item as Record<string, unknown>, current as Record<string, unknown>, changes)
  }
  for (const [key, item] of next) {
    if (!previous.has(key)) changes.push({ section, kind: "added", key, before: null, after: item })
  }
}

export function diffTariffVersions(
  before: { metadata: TariffMetadata; document: TariffDocument },
  after: { metadata: TariffMetadata; document: TariffDocument },
): TariffChange[] {
  const changes: TariffChange[] = []
  diffFields("metadata", "", { ...before.metadata }, { ...after.metadata }, changes)
  diffFields("origin", "", { ...before.document.origin }, { ...after.document.origin }, changes)
  diffList("zones", (zone) => zone.code, before.document.zones, after.document.zones, changes)
  diffList("geoRules", (rule) => rule.id, before.document.geoRules, after.document.geoRules, changes)
  diffList("rates", (rate) => rate.id, before.document.rates, after.document.rates, changes)
  diffFields("packaging", "", { ...before.document.packaging }, { ...after.document.packaging }, changes)
  diffFields("insurance", "", { ...before.document.insurance }, { ...after.document.insurance }, changes)
  diffFields("coverage", "", { ...before.document.coverage }, { ...after.document.coverage }, changes)
  return changes
}
