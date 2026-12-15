import assert from "node:assert/strict"
import test from "node:test"

import {
  buildShippingCarriersOverview,
  DEFAULT_SHIPPING_CARRIERS_SETTINGS,
  normalizeStoredShippingCarriersSettings,
  parseShippingCarriersSettingsPatch,
  ShippingCarriersSettingsError,
} from "./carrier-settings.ts"
import { SHIPPING_CARRIERS } from "./carriers.ts"

const configured = { correoArgentinoConfigured: true }
const unconfigured = { correoArgentinoConfigured: false }
const labTest = { correoArgentinoConfigured: true, correoArgentinoTestCheckout: true }

test("default: Andreani principal y Correo Argentino desactivado", () => {
  assert.deepEqual(normalizeStoredShippingCarriersSettings(undefined), DEFAULT_SHIPPING_CARRIERS_SETTINGS)
  assert.deepEqual(DEFAULT_SHIPPING_CARRIERS_SETTINGS, { primaryCarrier: "andreani", correoArgentino: { enabled: false } })
})

test("Correo Argentino: sin despacho integrado no se activa fuera del laboratorio TEST; sin credenciales, nunca", () => {
  assert.equal(SHIPPING_CARRIERS.correo_argentino.checkoutStage, "test_only")
  assert.equal(SHIPPING_CARRIERS.andreani.checkoutStage, "production")
  for (const context of [configured, unconfigured, { correoArgentinoConfigured: false, correoArgentinoTestCheckout: true }]) {
    assert.throws(
      () => parseShippingCarriersSettingsPatch({ primaryCarrier: "andreani", correoArgentino: { enabled: true } }, context),
      ShippingCarriersSettingsError,
    )
    assert.throws(
      () => parseShippingCarriersSettingsPatch({ primaryCarrier: "correo_argentino", correoArgentino: { enabled: true } }, context),
      ShippingCarriersSettingsError,
    )
  }
  // Laboratorio TEST con credenciales: se puede activar y elegir como principal.
  assert.deepEqual(
    parseShippingCarriersSettingsPatch({ primaryCarrier: "correo_argentino", correoArgentino: { enabled: true } }, labTest),
    { primaryCarrier: "correo_argentino", correoArgentino: { enabled: true } },
  )
  assert.throws(
    () => parseShippingCarriersSettingsPatch({ primaryCarrier: "correo_argentino", correoArgentino: { enabled: false } }, labTest),
    /principal tiene que estar activo/,
  )
})

test("un valor guardado manualmente con Correo Argentino activo/principal no lo activa", () => {
  assert.deepEqual(
    normalizeStoredShippingCarriersSettings({ primaryCarrier: "correo_argentino", correoArgentino: { enabled: true } }, configured),
    DEFAULT_SHIPPING_CARRIERS_SETTINGS,
  )
  // Si el laboratorio pierde las credenciales o la autorización, vuelve a desactivarse solo.
  const stored = { primaryCarrier: "correo_argentino", correoArgentino: { enabled: true } }
  assert.deepEqual(normalizeStoredShippingCarriersSettings(stored, labTest), stored)
  assert.deepEqual(normalizeStoredShippingCarriersSettings(stored, { ...labTest, correoArgentinoConfigured: false }), DEFAULT_SHIPPING_CARRIERS_SETTINGS)
})

test("Admin: el backend rechaza formas inválidas (no confía en el navegador)", () => {
  for (const bad of [
    null,
    [],
    {},
    { primaryCarrier: "oca", correoArgentino: { enabled: false } },
    { primaryCarrier: "andreani" },
    { primaryCarrier: "andreani", correoArgentino: { enabled: "no" } },
    { primaryCarrier: "andreani", correoArgentino: { enabled: false, extra: 1 } },
    { primaryCarrier: "andreani", correoArgentino: { enabled: false }, extra: true },
  ]) {
    assert.throws(() => parseShippingCarriersSettingsPatch(bad, configured), ShippingCarriersSettingsError)
  }
  assert.deepEqual(
    parseShippingCarriersSettingsPatch({ primaryCarrier: "andreani", correoArgentino: { enabled: false } }, unconfigured),
    DEFAULT_SHIPPING_CARRIERS_SETTINGS,
  )
})

test("resumen: el estado de Andreani sale de andreani_commercial y Correo Argentino informa por qué no está disponible", () => {
  const overview = buildShippingCarriersOverview({
    settings: DEFAULT_SHIPPING_CARRIERS_SETTINGS,
    andreaniCommercialEnabled: false,
    context: unconfigured,
    integrations: { correo_argentino: [{ id: "micorreo", name: "API MiCorreo", environment: "TEST", configured: false, message: "incompleta" }] },
    localDeliveryEnabled: true,
  })
  const [andreani, correo] = overview.carriers
  assert.deepEqual(overview.localDelivery, { enabled: true })
  assert.equal(andreani.id, "andreani")
  assert.equal(andreani.enabled, false)
  assert.equal(andreani.primary, true)
  assert.equal(andreani.unavailableReason, null)
  assert.equal(correo.enabled, false)
  assert.match(correo.unavailableReason ?? "", /credenciales/)
  assert.equal(buildShippingCarriersOverview({ settings: DEFAULT_SHIPPING_CARRIERS_SETTINGS, andreaniCommercialEnabled: true, context: configured }).carriers[1].unavailableReason?.includes("sólo puede activarse en TEST"), true)
  assert.equal(correo.capabilities.quote, "integrated")
  assert.equal(correo.capabilities.label, "api", "rótulo sólo vía PAQ.AR")
  assert.equal(correo.capabilities.returns, "unsupported", "ninguna API documenta devoluciones")
  assert.equal(correo.integrations[0].name, "API MiCorreo")
  assert.ok(correo.pending.some((item) => /Devoluciones/.test(item)))
  assert.deepEqual(correo.services.slice(0, 2), ["Envío clásico", "Envío expreso"])
})
