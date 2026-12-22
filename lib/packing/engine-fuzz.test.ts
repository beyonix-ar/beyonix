import assert from "node:assert/strict"
import test from "node:test"

import { assertPhysical } from "./assert-physical.test-support.ts"
import { qty, REAL, solve } from "./fixtures.test-support.ts"

test("fuzz con semilla fija: 250 pedidos aleatorios cumplen todas las reglas físicas", () => {
  let seed = 20261222
  const random = () => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed / 2_147_483_648 }
  const between = (min: number, max: number) => min + Math.floor(random() * (max - min + 1))
  let packed = 0
  for (let run = 0; run < 250; run += 1) {
    const items = Array.from({ length: between(1, 4) }, (_, index) => qty({
      ...REAL.cargador, productId: 100 + index, name: `Fuzz ${index}`, weightG: between(50, 6000),
      lengthCm: between(20, 450) / 10, widthCm: between(20, 300) / 10, heightCm: between(20, 200) / 10,
    }, between(1, 4), random() < 0.5 ? null : {
      fragile: random() < 0.3 ? true : null, maxTopLoadG: random() < 0.3 ? between(0, 3000) : null, bottomOnly: random() < 0.15 ? true : null,
      individualPackaging: random() < 0.3 ? "rigid_box" : null, maxStackLevels: random() < 0.2 ? between(0, 3) : null, incompatibleWith: random() < 0.1 ? [100] : null,
      protectionCm: random() < 0.3 ? between(0, 25) / 10 : null, shipAlone: random() < 0.1 ? true : null,
      verticalAxes: random() < 0.3 ? [(["length", "width", "height"] as const)[between(0, 2)]] : null,
    }))
    const plan = solve(items, { mode: (["boxes", "optimized", "auto"] as const)[between(0, 2)], extraProtectionCm: random() < 0.2 ? 0.5 : 0 })
    // Los datos aleatorios pueden ser más densos que cualquier material: eso se rechaza antes.
    if (plan.issues[0]?.code === "IMPOSSIBLE_DATA") continue
    assertPhysical(plan)
    packed += 1
  }
  assert.ok(packed > 200, `sólo ${packed} pedidos armados`)
})
