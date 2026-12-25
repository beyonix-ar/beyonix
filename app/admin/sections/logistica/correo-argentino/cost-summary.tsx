import { AdminSection } from "@/app/admin/components/admin-controls"
import { CORREO_ARGENTINO_PROVINCE_CODES } from "@/lib/correo-argentino/provinces"
import { MIN_COMPARISONS, type CostStatistics } from "@/lib/correo-argentino/simulator/cost-metrics"
import type { CoverageSummary } from "@/lib/correo-argentino/simulator/national-coverage"
import { formatBp, formatCents, formatSignedCents } from "./correo-sim-client"
import { KeyValue } from "./sim-ui"

/** Tarifa contra costo real. Sólo comparaciones hechas después de armarla; lo cobrado y lo bonificado van aparte. */
export function CostSummary({ costs, coverage }: { costs: CostStatistics; coverage?: CoverageSummary }) {
  const provinceOf = (code: string) => Object.entries(CORREO_ARGENTINO_PROVINCE_CODES).find(([value]) => value === code)?.[1] ?? code
  return (
    <AdminSection title="Precisión contra costos reales" compact description="Comparaciones independientes con MiCorreo. No incluye las cotizaciones con las que se armó la tarifa.">
      <div className="space-y-3" data-cost-summary>
        <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
          <KeyValue label="Comparaciones" value={costs.comparisons} help={`${costs.exact} exactas${costs.exactBp === null ? "" : ` (${formatBp(costs.exactBp)})`}`} />
          <KeyValue label="Diferencia media" value={formatCents(costs.meanAbsoluteCents)} help="En valor absoluto" />
          <KeyValue label="Diferencia máxima" value={formatCents(costs.maxAbsoluteCents)} />
          <KeyValue label="Acumulada" value={costs.accumulatedCents === null ? "—" : formatSignedCents(costs.accumulatedCents)} help="Estimado menos real" />
        </div>
        {costs.sufficient ? null : <p className="text-sm text-white/75">Con menos de {MIN_COMPARISONS} comparaciones no se calculan promedios.</p>}
        {coverage?.national ? <p className="text-sm text-white/75">{coverage.quotedDestinations} destinos tienen cotizaciones reales. {coverage.byMatrix} provincias usan la matriz documentada{coverage.byAdmin > 0 ? ` y ${coverage.byAdmin}, una zona cargada en Admin` : ""}: es una proyección, no una comprobación.</p> : null}
        {costs.repeated.length > 0 ? <p className="text-sm text-amber-200">Se desvían más de una vez: {costs.repeated.map((item) => `${item.locality ?? provinceOf(item.provinceCode)} (CP ${item.postalCode}, ${item.deviations} veces)`).join(", ")}.</p> : null}
        {costs.charged.count > 0 || costs.bonuses.count > 0 ? <p className="text-sm text-white/75">{costs.charged.count > 0 ? `Cobrado menos costo real en ${costs.charged.count} ${costs.charged.count === 1 ? "envío" : "envíos"}: ${formatSignedCents(costs.charged.differenceCents)}. ` : ""}{costs.bonuses.count > 0 ? `Bonificado por BEYONIX: ${formatCents(costs.bonuses.totalCents)}.` : ""}</p> : null}
      </div>
    </AdminSection>
  )
}
