import type { OverviewResponse, TariffSummary } from "@/lib/correo-argentino/simulator/api-types"
import type { ObservationsQueryRpc } from "@/lib/correo-argentino/simulator/history"
import {
  argentinaToday,
  authorizeCorreoSimulator,
  databaseErrorResponse,
  loadSettings,
  loadTariffs,
  NO_STORE,
} from "@/lib/correo-argentino/simulator/server"
import { costStatistics } from "@/lib/correo-argentino/simulator/cost-metrics"
import { evidenceCases, reproduceCases, validationMetrics } from "@/lib/correo-argentino/simulator/evidence"
import { coverageSummary } from "@/lib/correo-argentino/simulator/national-coverage"
import { analyzeTariffDocument } from "@/lib/correo-argentino/simulator/validation"

export const runtime = "nodejs"

/** Resumen del simulador: estado, versiones y métricas reales (sin datos inventados). */
export async function GET(request: Request) {
  const auth = await authorizeCorreoSimulator(request)
  if ("error" in auth) return auth.error

  try {
    const today = argentinaToday()
    const [settings, tariffs, simulations, observations] = await Promise.all([
      loadSettings(auth.admin),
      loadTariffs(auth.admin),
      auth.admin.from("correo_sim_simulations").select("id", { count: "exact", head: true }),
      // Métricas sobre TODAS las observaciones (calculadas en la base); sólo se pide 1 fila.
      auth.admin.rpc("correo_sim_query_observations", { p_filters: {}, p_limit: 1, p_cursor: null }),
    ])
    if (simulations.error) return databaseErrorResponse(simulations.error, "overview_simulations")
    if (observations.error) return databaseErrorResponse(observations.error, "overview_observations")

    const summaries: TariffSummary[] = tariffs.map((tariff) => {
      const issues = analyzeTariffDocument(tariff.document, tariff, today)
      const validation = validationMetrics(tariff.document)
      return {
        id: tariff.id,
        familyId: tariff.familyId,
        versionNumber: tariff.versionNumber,
        name: tariff.name,
        status: tariff.status,
        validFrom: tariff.validFrom,
        validUntil: tariff.validUntil,
        rowVersion: tariff.rowVersion,
        updatedAt: tariff.updatedAt,
        publishedAt: tariff.publishedAt,
        zones: tariff.document.zones.length,
        geoRules: tariff.document.geoRules.length,
        rates: tariff.document.rates.length,
        errors: issues.filter((issue) => issue.level === "error").length,
        warnings: issues.filter((issue) => issue.level === "warning").length,
        automatic: tariff.document.evidence?.baseline != null,
        evidence: {
          observations: reproduceCases(tariff.document).length,
          validations: validation.count + validation.withoutEstimate, exactValidations: validation.exact,
        },
        coverage: coverageSummary(tariff.document),
        postalCodes: tariff.document.geoRules.flatMap((rule) => (rule.kind === "postal_code" && rule.postalCode && rule.provinceCode ? [{ postalCode: rule.postalCode, provinceCode: rule.provinceCode }] : [])),
      }
    })

    const { metrics } = observations.data as ObservationsQueryRpc

    const warnings: string[] = []
    if (settings.mode === "disabled") warnings.push("El simulador está desactivado: activalo para cotizar y guardar simulaciones.")
    const active = summaries.find((tariff) => tariff.id === settings.activeTariffVersionId)
    if (!active) {
      warnings.push(tariffs.length === 0
        ? "Todavía no hay tarifas cargadas. Generá una en Tarifas."
        : "No hay una tarifa vigente seleccionada para el simulador.")
    } else {
      if (active.errors > 0) warnings.push(`La tarifa vigente tiene ${active.errors} error(es) de configuración.`)
      if (active.validUntil && active.validUntil < today) warnings.push("La tarifa vigente está vencida.")
    }

    const body: OverviewResponse = {
      settings,
      tariffs: summaries,
      simulationsCount: simulations.count ?? 0,
      observations: {
        count: metrics.count,
        meanDeviationBp: metrics.meanDeviationBp,
        meanAbsolutePercentErrorBp: metrics.meanAbsolutePercentErrorBp,
      },
      warnings,
      today,
      // Las cotizaciones nuevas pueden estar en un borrador posterior de la misma tarifa: se cuentan una vez.
      costs: active ? costStatistics(tariffs.filter((tariff) => tariff.familyId === active.familyId).sort((a, b) => a.versionNumber - b.versionNumber).flatMap((tariff) => evidenceCases(tariff.document))) : null,
    }
    return Response.json(body, { headers: NO_STORE })
  } catch (error) {
    console.error("CORREO_SIM_OVERVIEW_FAILED", { message: error instanceof Error ? error.message : "unknown" })
    return Response.json({ error: "No se pudo cargar el simulador." }, { status: 500, headers: NO_STORE })
  }
}
