import { AdminBadge, AdminInfoBlock } from "@/app/admin/components/admin-controls"
import type { AlternativeQuote } from "@/lib/packing/api-types"
import { EVIDENCE_LEVEL_LABELS, type Coverage, type EvidenceLevel } from "@/lib/correo-argentino/simulator/evidence"
import { formatCents, formatKg } from "./correo-sim-client"

export const EVIDENCE_TONES: Record<EvidenceLevel, "success" | "info" | "warning" | "danger" | "neutral"> = { observed: "success", deduced: "info", inferred: "warning", conflict: "danger", pending: "neutral" }

/** Importe por destino y escalón, con el respaldo que tiene cada uno. */
export function CoverageTable({ coverage }: { coverage: Coverage }) {
  if (coverage.rows.length === 0) return <p className="text-sm text-white/60">No hay destinos asignados por código postal en este servicio.</p>
  const limits = coverage.boundaries.map((item) => item.maxWeightG)
  return (
    <div className="relative overflow-x-auto rounded-xl border border-white/8" data-coverage-table tabIndex={0} role="group" aria-label="Tabla de cobertura, desplazable">
      <table className="w-full min-w-[820px] border-collapse text-left text-sm">
        <thead><tr className="bg-white/[0.04] text-xs font-bold text-white/70">
          <th scope="col" className="px-3 py-2">Destino</th><th scope="col" className="px-3 py-2">Zona</th>
          {limits.map((limit) => <th key={limit} scope="col" className="px-3 py-2">Hasta {formatKg(limit)}</th>)}
        </tr></thead>
        <tbody>
          {coverage.rows.map((row) => (
            <tr key={`${row.postalCode}${row.provinceCode}`} className="border-t border-white/8 text-white/85">
              <td role="rowheader" className="px-3 py-2 font-bold text-white">{row.label || `Provincia ${row.provinceCode}`}<span className="block text-xs font-normal text-white/60">CP {row.postalCode}</span></td>
              <td className="px-3 py-2">{row.zoneName}</td>
              {limits.map((limit) => {
                const cell = row.cells.find((item) => item.maxWeightG === limit)
                return <td key={limit} className="px-3 py-2 tabular-nums" data-level={cell?.level}>{cell ? <><span className="block font-bold text-white">{formatCents(cell.baseCents)}</span>
                  <span className={`text-xs ${cell.level === "observed" ? "text-emerald-200" : cell.level === "conflict" ? "text-red-200" : cell.level === "inferred" ? "text-amber-200" : "text-white/60"}`}>{EVIDENCE_LEVEL_LABELS[cell.level]}</span></> : "—"}</td>
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export function EvidenceNote({ evidence }: { evidence: NonNullable<AlternativeQuote["evidence"]> }) {
  return (
    <p className="flex flex-wrap items-center gap-2 text-sm text-white/75" data-evidence={evidence.level}>
      <AdminBadge className="tracking-wider" tone={EVIDENCE_TONES[evidence.level]}>{EVIDENCE_LEVEL_LABELS[evidence.level]}</AdminBadge>{evidence.message}
    </p>
  )
}

export function CoveragePending({ message }: { message: string }) {
  return <AdminInfoBlock tone="warning"><p data-coverage-pending>{message} Cotizá este paquete en MiCorreo y registrá el importe para avanzar.</p></AdminInfoBlock>
}
