import assert from "node:assert/strict"
import test from "node:test"

import { kilogramsToCorreoArgentinoGrams, toCorreoArgentinoCentimeters } from "../packaging.ts"
import { declareCorreoArgentinoParcel } from "../declarable.ts"
import { quoteCorreoSimulation, type EngineTariff } from "./engine.ts"
import { quoteInput, testTariff } from "./fixtures.test-support.ts"

// P1-04: el simulador tarifario y el adaptador de MiCorreo tienen que ver los mismos números.

const tariff = testTariff()
const input = ([lengthCm, widthCm, heightCm]: [number, number, number], weightG: number) => quoteInput({ items: [], simulationMode: "manual", overrides: { lengthCm, widthCm, heightCm, weightG, declaredValueCents: null, parcels: 1 } })

test("P1-04 el tarifario usa las mismas medidas enteras que MiCorreo, con un solo redondeo", () => {
  for (const dims of [[38.1, 37.6, 11.7], [36, 35, 5], [28.01, 13.6, 28.6], [40.99, 30, 20.5]] as Array<[number, number, number]>) {
    const parcel = quoteCorreoSimulation(tariff, input(dims, 1632)).parcel!
    const adapter = dims.map(toCorreoArgentinoCentimeters).sort((a, b) => b - a)
    assert.deepEqual(parcel.dims, adapter)
    assert.deepEqual(parcel.physicalDims, [...dims].sort((a, b) => b - a))
    assert.equal(parcel.volumeCm3, adapter[0] * adapter[1] * adapter[2])
    assert.equal(parcel.realWeightG, kilogramsToCorreoArgentinoGrams(1.632))
    // Declarar lo ya declarado no vuelve a redondear.
    const once = declareCorreoArgentinoParcel({ dims, weightG: 1632 })
    assert.deepEqual(declareCorreoArgentinoParcel(once), once)
  }
})

test("P1-04 límites después de normalizar; las reglas v2 se conservan sólo para reproducir historial", () => {
  const limited: EngineTariff = { ...tariff, document: { ...tariff.document, packaging: { ...tariff.document.packaging, maxSideCm: 40.5 } } }
  const current = quoteCorreoSimulation(limited, input([40.2, 20, 10], 1000))
  assert.notEqual(current.status, "quoted", "40,2 se declara 41 y supera 40,5")
  const old = quoteCorreoSimulation(limited, input([40.2, 20, 10], 1000), 2)
  assert.deepEqual([old.status, old.parcel?.dims, old.parcel?.physicalDims], ["quoted", [40.2, 20, 10], undefined])
})
