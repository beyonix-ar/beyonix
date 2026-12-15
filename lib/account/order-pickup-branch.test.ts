import assert from "node:assert/strict"
import test from "node:test"

import { getOrderPickupBranch } from "./account-utils.ts"

// La sucursal visible sale del transportista PERSISTIDO en el pedido, nunca del principal configurado hoy.
test("sucursal de retiro: Correo Argentino usa shipping_branch; Andreani e históricos, andreani_sucursal_*", () => {
  assert.deepEqual(
    getOrderPickupBranch({
      shipping_provider: "correo_argentino",
      shipping_branch: { code: "X0001", name: "LAB Córdoba Centro", address: "Colón 100, Córdoba", locality: "Córdoba", postalCode: "X5000AAA" },
      andreani_sucursal_nombre: null,
    }),
    { name: "LAB Córdoba Centro", address: "Colón 100, Córdoba (CP X5000AAA)" },
  )
  assert.deepEqual(
    getOrderPickupBranch({ shipping_provider: "correo_argentino", shipping_branch: { code: "X0003", name: "Villa María", address: "San Martín 50", locality: "VILLA MARÍA", postalCode: null } }),
    { name: "Villa María", address: "San Martín 50, VILLA MARÍA" },
  )
  // Correo sin snapshot no toma datos de Andreani (no mezcla transportistas).
  assert.equal(getOrderPickupBranch({ shipping_provider: "correo_argentino", shipping_branch: null, andreani_sucursal_nombre: "Sucursal Andreani" }), null)
  assert.deepEqual(getOrderPickupBranch({ shipping_provider: "correo_argentino", shipping_branch: { code: "X0002" } }), { name: "X0002", address: "" })
  assert.equal(getOrderPickupBranch({ shipping_provider: "correo_argentino", shipping_branch: ["X0001"] }), null)

  const andreani = {
    andreani_sucursal_nombre: "Sucursal Rosario Centro",
    andreani_sucursal_direccion: "Mitre 100",
    andreani_sucursal_localidad: "Rosario",
    andreani_sucursal_provincia: "Santa Fe",
    andreani_sucursal_cp: "2000",
  }
  const expected = { name: "Sucursal Rosario Centro", address: "Mitre 100, Rosario, Santa Fe (CP 2000)" }
  assert.deepEqual(getOrderPickupBranch({ shipping_provider: "andreani", ...andreani }), expected)
  // Histórico sin shipping_provider: sigue usando las columnas Andreani.
  assert.deepEqual(getOrderPickupBranch({ shipping_provider: null, ...andreani }), expected)
  assert.equal(getOrderPickupBranch({ shipping_provider: "andreani", andreani_sucursal_nombre: null }), null)
})
