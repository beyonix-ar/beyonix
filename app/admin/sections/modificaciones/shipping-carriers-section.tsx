"use client"

import { useRef, useState } from "react"
import { Cable, LoaderCircle, Truck } from "lucide-react"

import type {
  CarrierIntegrationId,
  CarrierIntegrationStatus,
  ShippingCarrierOverview,
  ShippingCarriersOverview,
  ShippingCarriersSettings,
} from "@/lib/shipping/carrier-settings"
import {
  CARRIER_CAPABILITY_KEYS,
  CARRIER_CAPABILITY_LABELS,
  type CarrierCapabilityState,
} from "@/lib/shipping/carriers"
import type { CorreoArgentinoConnectionTestResult } from "@/lib/correo-argentino/types"
import { supabase } from "@/lib/supabase/client"
import { AdminSecondaryButton, AdminSelect } from "../../components/admin-controls"
import {
  ConfigChip,
  ConfigConflictNotice,
  ConfigDisclosure,
  ConfigEditActions,
  ConfigSection,
  ConfigValueList,
  ConfigValueRow,
  formatDateTime,
  useConfigEditing,
  type ConfigFeedback,
} from "./config-ui"

const CAPABILITY_STATE_LABELS: Record<CarrierCapabilityState, string> = {
  integrated: "Integrada",
  api: "API lista, sin conectar",
  platform: "En la plataforma del transportista",
  unsupported: "No disponible",
}

async function getAccessToken() {
  const { data: { session } } = await supabase.auth.getSession()
  return session?.access_token ?? null
}

function carrierStateChip(carrier: ShippingCarrierOverview) {
  if (carrier.unavailableReason) return <ConfigChip tone="neutral" data-carrier-state="unavailable">No disponible</ConfigChip>
  return carrier.enabled
    ? <ConfigChip tone="success" data-carrier-state="active">Activo</ConfigChip>
    : <ConfigChip tone="warning" data-carrier-state="inactive">Desactivado</ConfigChip>
}

interface ShippingCarriersSectionProps {
  overview: ShippingCarriersOverview | null
  disabled: boolean
  saving: boolean
  feedback: ConfigFeedback | null
  onSave: (value: ShippingCarriersSettings) => void
}

export function ShippingCarriersSection({ overview, disabled, saving, feedback, onSave }: ShippingCarriersSectionProps) {
  const saved = overview?.settings ?? null
  const block = useConfigEditing({
    primaryCarrier: saved?.primaryCarrier ?? "andreani",
    correoEnabled: saved?.correoArgentino.enabled ?? false,
  })
  const { draft, editing } = block
  const carriers = overview?.carriers ?? []
  const correo = carriers.find((carrier) => carrier.id === "correo_argentino") ?? null
  const primaryOptions = carriers.filter((carrier) =>
    !carrier.unavailableReason && (carrier.id !== "correo_argentino" || draft.correoEnabled))
  const primary = carriers.find((carrier) => carrier.primary) ?? null
  const dirty = Boolean(saved) &&
    (draft.primaryCarrier !== saved?.primaryCarrier || draft.correoEnabled !== saved?.correoArgentino.enabled)
  const canSave = primaryOptions.some((carrier) => carrier.id === draft.primaryCarrier)
  const inputsDisabled = disabled || saving || !overview

  return (
    <ConfigSection
      icon={<Truck className="size-3.5" />}
      title="Transportistas"
      feedback={feedback}
      data-config-block="shipping-carriers"
      data-config-mode={editing ? "edit" : "read"}
      actions={
        <ConfigEditActions
          editing={editing}
          dirty={dirty}
          saving={saving}
          disabled={disabled || !overview}
          canSave={canSave && !block.conflict}
          onEdit={block.start}
          onCancel={block.cancel}
          onSave={() => onSave({
            primaryCarrier: draft.primaryCarrier,
            correoArgentino: { enabled: draft.correoEnabled },
          })}
        />
      }
    >
      <ConfigConflictNotice block={block} labels={{
        primaryCarrier: { label: "Principal", format: (id) => carriers.find((carrier) => carrier.id === id)?.adminName ?? id },
        correoEnabled: { label: "Correo Argentino", format: (enabled) => (enabled ? "Activo" : "Desactivado") },
      }} />
      <p className="mb-2 text-12px leading-4 text-white/62">
        La tienda muestra modalidades genéricas (envío a domicilio y entrega en sucursal); el transportista
        sólo se identifica en Admin. Envío BEYONIX se configura aparte.
      </p>
      <ConfigValueList>
        <ConfigValueRow label="Principal" editing={editing} data-carrier-primary={primary?.id}>
          {editing ? (
            <AdminSelect
              title="Transportista principal"
              value={draft.primaryCarrier}
              wrapperClassName="w-full sm:w-44"
              triggerClassName="admin-modifications-status-select !h-8 !min-h-8 !text-sm !font-bold"
              optionClassName="font-bold hover:!bg-beyonix-blue/25"
              disabled={inputsDisabled}
              onChange={(value) => block.setField("primaryCarrier", value === "correo_argentino" ? "correo_argentino" : "andreani")}
            >
              {primaryOptions.map((carrier) => (
                <option key={carrier.id} value={carrier.id}>{carrier.adminName}</option>
              ))}
            </AdminSelect>
          ) : (
            primary?.adminName ?? "Consultando…"
          )}
        </ConfigValueRow>
        {carriers.map((carrier) => (
          <ConfigValueRow
            key={carrier.id}
            label={`${carrier.adminName} · ${carrier.integration}`}
            editing={editing && carrier.id === "correo_argentino" && !carrier.unavailableReason}
            data-carrier={carrier.id}
          >
            {editing && carrier.id === "correo_argentino" && !carrier.unavailableReason ? (
              <AdminSelect
                title="Estado de Correo Argentino"
                value={draft.correoEnabled ? "on" : "off"}
                centered
                wrapperClassName="w-full sm:w-36"
                triggerClassName="admin-modifications-status-select !h-8 !min-h-8 !text-sm !font-bold"
                optionClassName="font-bold hover:!bg-beyonix-blue/25"
                disabled={inputsDisabled}
                onChange={(value) => {
                  block.setField("correoEnabled", value === "on")
                  if (value !== "on" && draft.primaryCarrier === "correo_argentino") block.setField("primaryCarrier", "andreani")
                }}
              >
                <option value="on">Activo</option>
                <option value="off">Desactivado</option>
              </AdminSelect>
            ) : (
              carrierStateChip(carrier)
            )}
          </ConfigValueRow>
        ))}
        <ConfigValueRow label="Envío BEYONIX · entrega propia" data-carrier="beyonix">
          {!overview
            ? "Consultando…"
            : overview.localDelivery.enabled
              ? <ConfigChip tone="success" data-carrier-state="active">Activo</ConfigChip>
              : <ConfigChip tone="warning" data-carrier-state="inactive">Desactivado</ConfigChip>}
        </ConfigValueRow>
      </ConfigValueList>
      {carriers.filter((carrier) => carrier.unavailableReason).map((carrier) => (
        <p key={carrier.id} className="mt-1.5 text-12px leading-4 text-white/62" data-carrier-unavailable={carrier.id}>
          {carrier.adminName}: {carrier.unavailableReason}
        </p>
      ))}
      <p className="mt-1.5 text-12px leading-4 text-white/62">
        La venta de Andreani se activa o pausa desde su bloque de integración.
      </p>

      <ConfigDisclosure summary="Ver servicios, capacidades y pendientes" className="mt-2" data-carrier-capabilities>
        {carriers.map((carrier) => (
          <div key={carrier.id} className="mb-2" data-carrier-detail={carrier.id}>
            <p className="font-bold">{carrier.adminName}</p>
            <p>Servicios: {carrier.services.join(", ")}</p>
            {carrier.integrations.map((integration) => (
              <p key={integration.id} data-carrier-integration={integration.id}>
                {integration.name}: {integration.environment} · {integration.configured ? "credenciales cargadas" : "credenciales incompletas"}
              </p>
            ))}
            <ul>
              {CARRIER_CAPABILITY_KEYS.map((key) => (
                <li key={key}>{CARRIER_CAPABILITY_LABELS[key]}: {CAPABILITY_STATE_LABELS[carrier.capabilities[key]]}</li>
              ))}
            </ul>
            {carrier.pending.length ? (
              <>
                <p className="mt-1 font-semibold">Pendiente de habilitación</p>
                <ul data-carrier-pending={carrier.id}>
                  {carrier.pending.map((item) => <li key={item}>{item}</li>)}
                </ul>
              </>
            ) : null}
          </div>
        ))}
      </ConfigDisclosure>

      {correo ? <CorreoArgentinoConnection integrations={correo.integrations} /> : null}
    </ConfigSection>
  )
}

type CorreoArgentinoTestIntegration = Extract<CarrierIntegrationId, "micorreo" | "paqar">

const TEST_BUTTON_LABELS: Record<CorreoArgentinoTestIntegration, string> = {
  micorreo: "Probar conexión MiCorreo",
  paqar: "Probar conexión PAQ.AR",
}

function isCorreoTestIntegration(id: CarrierIntegrationId): id is CorreoArgentinoTestIntegration {
  return id === "micorreo" || id === "paqar"
}

/** Credenciales y prueba por integración (MiCorreo y PAQ.AR son independientes). Nunca muestra valores. */
function CorreoArgentinoConnection({ integrations }: { integrations: readonly CarrierIntegrationStatus[] }) {
  const [lastTests, setLastTests] = useState<Partial<Record<CorreoArgentinoTestIntegration, CorreoArgentinoConnectionTestResult>>>({})
  const [testing, setTesting] = useState<CorreoArgentinoTestIntegration | null>(null)
  const [error, setError] = useState("")
  const inFlight = useRef(false)

  const testConnection = async (integration: CorreoArgentinoTestIntegration) => {
    if (inFlight.current) return
    inFlight.current = true
    setTesting(integration)
    setError("")
    try {
      const token = await getAccessToken()
      if (!token) {
        setError("No se pudo validar la sesión administrativa.")
        return
      }
      const response = await fetch(`/api/admin/integrations/correo-argentino/test?integration=${integration}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      })
      const result = (await response.json()) as CorreoArgentinoConnectionTestResult
      if (result.status !== "success" && result.status !== "error") {
        setError("La prueba devolvió una respuesta inválida.")
        return
      }
      setLastTests((current) => ({ ...current, [integration]: result }))
    } catch {
      setError("No se pudo ejecutar la prueba de conexión.")
    } finally {
      inFlight.current = false
      setTesting(null)
    }
  }

  const testable = integrations.flatMap((integration) =>
    isCorreoTestIntegration(integration.id) ? [{ ...integration, id: integration.id }] : [])

  return (
    <div className="mt-2" data-correo-argentino-connection>
      <ConfigValueList>
        {testable.map((integration) => (
          <ConfigValueRow
            key={integration.id}
            label={`${integration.name} · credenciales`}
            tone={integration.configured ? "info" : "warning"}
            data-correo-argentino-integration={integration.id}
            data-correo-argentino-env={integration.environment}
          >
            {`${integration.environment} · ${integration.configured ? "Configuradas" : "Incompletas"}`}
          </ConfigValueRow>
        ))}
      </ConfigValueList>
      <div className="mt-2 flex flex-wrap gap-2">
        {testable.map((integration) => (
          <AdminSecondaryButton
            key={integration.id}
            type="button"
            size="sm"
            onClick={() => void testConnection(integration.id)}
            disabled={testing !== null || !integration.configured}
          >
            {testing === integration.id ? <LoaderCircle className="size-3.5 animate-spin" /> : <Cable className="size-3.5" />}
            {testing === integration.id ? "Probando…" : TEST_BUTTON_LABELS[integration.id]}
          </AdminSecondaryButton>
        ))}
      </div>
      {testable.filter((integration) => !integration.configured).map((integration) => (
        <p key={integration.id} className="mt-1.5 text-12px leading-4 text-white/62">{integration.message}</p>
      ))}
      {testable.map((integration) => {
        const lastTest = lastTests[integration.id]
        return lastTest ? (
          <p
            key={integration.id}
            className="admin-config-feedback mt-2 text-12px font-semibold leading-5"
            data-tone={lastTest.status === "success" ? "success" : "danger"}
            data-correo-argentino-last-test={integration.id}
          >
            {integration.name}: prueba {lastTest.environment} {lastTest.status === "success" ? "OK" : "con error"} · {formatDateTime(lastTest.testedAt)} · {lastTest.message}
          </p>
        ) : null
      })}
      {error ? (
        <p role="alert" className="admin-config-feedback mt-2 text-12px font-semibold leading-5" data-tone="danger">
          {error}
        </p>
      ) : null}
    </div>
  )
}
