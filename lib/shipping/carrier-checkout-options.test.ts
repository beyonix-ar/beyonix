import assert from "node:assert/strict"
import test from "node:test"

import { mapCorreoArgentinoCheckoutOptions } from "./carrier-checkout-options.ts"

test("opciones de Correo Argentino: nombres genéricos, servicio en la clave y descarte de opciones incompletas", () => {
  const options = mapCorreoArgentinoCheckoutOptions([
    { service: "clasico", type: "domicilio", price: 10_300, quoteToken: "t1", deliveryDays: { min: 2, max: 5 } },
    { service: "expreso", type: "domicilio", price: 15_450, quoteToken: "t2", deliveryDays: { min: 1, max: 1 } },
    { service: "clasico", type: "sucursal", price: 8_240, quoteToken: "t3", branches: [
      { id: "X0001", nombre: "Sucursal Centro", direccion: "Colón 100, Córdoba", localidad: "Córdoba", codigoPostal: "X5000AAA", quoteToken: "b1" },
      { id: "bad code", nombre: "Inválida", quoteToken: "b2" },
    ] },
    { service: "expreso", type: "sucursal", price: 9_000, quoteToken: "t4", branches: [] },
    { service: "otro", type: "domicilio", price: 1, quoteToken: "t5" },
    { service: "clasico", type: "domicilio", price: 0, quoteToken: "t6" },
    { service: "expreso", type: "domicilio", price: 100 },
  ])
  assert.deepEqual(options.map((option) => option.key), ["correo_argentino:clasico:domicilio", "correo_argentino:expreso:domicilio", "correo_argentino:clasico:sucursal"])
  assert.deepEqual(options.map((option) => option.description), ["Envío clásico · Entrega estimada: 2 a 5 días", "Envío expreso · Entrega estimada: 1 día", "Envío clásico"])
  assert.deepEqual(options[2].carrierBranches?.map((branch) => branch.id), ["X0001"])
  assert.equal(options[2].quoteToken, "b1")
  assert.doesNotMatch(JSON.stringify(options), /Correo Argentino|Andreani/)
})
