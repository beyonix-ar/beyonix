import { parseConfirmedExclusions, parseUuid } from "@/lib/correo-argentino/simulator/request"
import {
  authorizeCorreoSimulator,
  badRequest,
  databaseErrorResponse,
  exclusionGuard,
  loadProtectedTariff,
  loadSettings,
  loadTariff,
  NO_STORE,
  readJsonBody,
} from "@/lib/correo-argentino/simulator/server"
import { CORREO_SIM_ENABLED_MODES, CORREO_SIM_MODES } from "@/lib/correo-argentino/simulator/types"
import { TariffValidationError } from "@/lib/correo-argentino/simulator/validation"

export const runtime = "nodejs"

interface SettingsDbRow {
  mode: "disabled" | "simulation"
  active_tariff_version_id: string | null
  row_version: number
  updated_at: string
}

/**
 * Modo del simulador. Sólo 'disabled' y 'simulation': 'manual' y 'api' se
 * rechazan acá (403) y, aunque se salteara este control, también en la RPC y
 * en la restricción de la tabla. Nada de esto toca el checkout.
 */
export async function PUT(request: Request) {
  const auth = await authorizeCorreoSimulator(request)
  if ("error" in auth) return auth.error

  let mode: string
  let expectedRowVersion: number
  let activeTariffVersionId: string | null
  let confirmedExclusions: string[]
  try {
    const body = await readJsonBody(request)
    if (typeof body !== "object" || body === null || Array.isArray(body)) throw new TariffValidationError("body", "debe ser un objeto")
    const source = body as Record<string, unknown>
    if (typeof source.mode !== "string" || !(CORREO_SIM_MODES as readonly string[]).includes(source.mode)) {
      throw new TariffValidationError("mode", "modo desconocido")
    }
    mode = source.mode
    if (!Number.isSafeInteger(source.expectedRowVersion) || (source.expectedRowVersion as number) < 1) {
      throw new TariffValidationError("expectedRowVersion", "versión inválida")
    }
    expectedRowVersion = source.expectedRowVersion as number
    activeTariffVersionId = source.activeTariffVersionId == null ? null : parseUuid(source.activeTariffVersionId, "activeTariffVersionId")
    confirmedExclusions = parseConfirmedExclusions(source.confirmedExclusions)
  } catch (error) {
    return badRequest(error) ?? Response.json({ error: "Solicitud inválida." }, { status: 400, headers: NO_STORE })
  }

  if (!(CORREO_SIM_ENABLED_MODES as readonly string[]).includes(mode)) {
    return Response.json({ error: "Los modos Manual y API están bloqueados en esta etapa." }, { status: 403, headers: NO_STORE })
  }

  try {
    const current = await loadSettings(auth.admin)
    // Con otra versión no hay nada que comparar. Si cambia después de esta lectura, la rechaza la base.
    if (current.rowVersion !== expectedRowVersion) return databaseErrorResponse({ message: "CORREO_SIM_VERSION_CONFLICT" }, "settings")
    // Cambiar la tarifa vigente también puede volver a habilitar lo excluido, aunque en el medio no haya habido ninguna.
    if (activeTariffVersionId && current.activeTariffVersionId !== activeTariffVersionId) {
      const [before, after] = await Promise.all([loadProtectedTariff(auth.admin, current), loadTariff(auth.admin, activeTariffVersionId)])
      const lifted = before && after ? exclusionGuard(before.document, after.document, confirmedExclusions) : null
      if (lifted) return lifted
    }
  } catch {
    return Response.json({ error: "No se pudo leer la configuración del simulador. No se guardó nada." }, { status: 500, headers: NO_STORE })
  }

  const { data, error } = await auth.admin.rpc("correo_sim_update_settings", {
    p_actor_id: auth.user.id,
    p_expected_row_version: expectedRowVersion,
    p_mode: mode,
    p_active_tariff_version_id: activeTariffVersionId,
  })
  if (error) return databaseErrorResponse(error, "settings")
  const row: SettingsDbRow = data
  return Response.json({
    settings: { mode: row.mode, activeTariffVersionId: row.active_tariff_version_id, rowVersion: row.row_version, updatedAt: row.updated_at },
  }, { headers: NO_STORE })
}
