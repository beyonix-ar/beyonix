import assert from "node:assert/strict"
import test from "node:test"

import { defaultPackingConfig, EMPTY_RULE, PackingValidationError, parsePackingConfig } from "./config.ts"
import { cellCuboids } from "./print.ts"
import { FIXTURE, qty, REAL, solve } from "./fixtures.test-support.ts"
import { buildAssemblyDocument } from "./print.ts"
import { parsePackingRequest } from "./request.ts"
import { resolveItem, suggestRules } from "./rules.ts"
import { toMiCorreoPackage, toPhysicalShipment } from "./shipment.ts"
import { backToFront, buildTree, freeSpaces, viewDirection, type Cuboid } from "./view3d.ts"

test("prioridad de reglas: simulación > producto > categoría > sugerida > general", () => {
  const rule = (values: object) => ({ ...EMPTY_RULE, ...values })
  const config = { ...defaultPackingConfig(), rules: [
    { scope: "category" as const, targetId: 3, label: "Hogar", values: rule({ maxTopLoadG: 900, protectionCm: 2 }) },
    { scope: "product" as const, targetId: 24, label: "Balanza", values: rule({ maxTopLoadG: 100 }) },
  ] }
  const resolved = resolveItem(qty(REAL.balanza, 1, { bottomOnly: true }), 0, config, 0)
  assert.deepEqual([resolved.rule.values.maxTopLoadG, resolved.rule.sources.maxTopLoadG], [100, "product"])
  assert.deepEqual([resolved.rule.values.protectionCm, resolved.rule.sources.protectionCm], [2, "category"])
  assert.equal(resolved.rule.sources.bottomOnly, "simulation")
  assert.deepEqual(resolved.suggestions.filter((entry) => entry.applied).map((entry) => entry.field), ["fragile"], "confirmar la carga no confirma la fragilidad")
  assert.equal(resolved.rule.values.fragile, true, "sigue tratándose como frágil hasta que se confirme")
})

test("las sugerencias por nombre se identifican y se cierran sólo al confirmar", () => {
  assert.equal(suggestRules({ name: "Balanza de vidrio" })[0].applied, true)
  assert.deepEqual(suggestRules({ name: "Botella térmica" }).map((entry) => [entry.field, entry.value]), [["maxTopLoadG", 0]])
  assert.deepEqual(suggestRules({ name: "Cargador USB" }), [])
  const config = defaultPackingConfig()
  assert.equal(resolveItem(qty(REAL.balanza, 1, { fragile: false }), 0, config, 0).rule.values.fragile, false)
  assert.deepEqual(resolveItem(qty(REAL.balanza, 1, { fragile: false }), 0, config, 0).suggestions.filter((entry) => entry.applied), [])
})

test("corrección: la variante manda sobre el producto y el catálogo queda igual", () => {
  const item = { ...REAL.botella, variantId: 5 }
  const base = { productId: 32, weightG: null, widthCm: null, heightCm: null }
  const config = { ...defaultPackingConfig(), corrections: [{ ...base, variantId: null, lengthCm: 26, weightG: 300 }, { ...base, variantId: 5, lengthCm: 27 }] }
  const resolved = resolveItem(item, 0, config, 0)
  assert.deepEqual([resolved.dims, resolved.weightG], [[27, 8, 8], 300])
  assert.equal(item.lengthCm, 25)
})

test("configuración: ida y vuelta, y rechazo de valores inválidos", () => {
  const config = defaultPackingConfig()
  assert.deepEqual(parsePackingConfig(JSON.parse(JSON.stringify(config))), config)
  assert.ok(config.boxes.every((box) => box.status === "example" && /^Ejemplo/.test(box.label)))
  const broken: Array<(copy: ReturnType<typeof defaultPackingConfig>) => void> = [
    (copy) => { copy.boxes[0].outer = [1, 1, 1] }, (copy) => { copy.boxes[1].id = copy.boxes[0].id }, (copy) => { copy.params.wallMm = -1 },
    (copy) => { copy.rules.push({ scope: "product", targetId: 1, label: "x", values: { ...EMPTY_RULE, verticalAxes: [] } }) },
    (copy) => { copy.corrections.push({ productId: 1, variantId: null, weightG: 0, lengthCm: null, widthCm: null, heightCm: null }) },
  ]
  for (const change of broken) { const copy = defaultPackingConfig(); change(copy); assert.throws(() => parsePackingConfig(copy), PackingValidationError) }
})

test("solicitud: no acepta duplicados ni cantidades inválidas, e ignora datos físicos del navegador", () => {
  const body = { items: [{ productId: 1, variantId: null, quantity: 2, weightG: 1, name: "falso" }], mode: "optimized", config: defaultPackingConfig() }
  assert.deepEqual(parsePackingRequest(body).items, [{ productId: 1, variantId: null, quantity: 2, simulationRule: null }])
  assert.throws(() => parsePackingRequest({ ...body, items: [...body.items, ...body.items] }), /repetido/)
  assert.throws(() => parsePackingRequest({ ...body, items: [{ productId: 1, quantity: 1.5 }] }), /entero/)
  assert.throws(() => parsePackingRequest({ ...body, mode: "otro" }), /modalidad/)
})

test("salida para cotizar: MiCorreo en enteros hacia arriba; varios bultos quedan pendientes y no se suman", () => {
  const plan = solve([REAL.balanza, REAL.encendedor])
  const shipment = toPhysicalShipment(plan.alternatives[0])
  const [parcel] = shipment.parcels
  assert.ok(parcel.lengthCm >= parcel.widthCm && parcel.widthCm >= parcel.heightCm && parcel.estimated)
  assert.deepEqual(toMiCorreoPackage(shipment), { ok: true, dimensions: { weightGrams: parcel.weightG, lengthCm: 37, widthCm: 36, heightCm: 10 } })
  const many = toMiCorreoPackage(toPhysicalShipment(solve([qty(FIXTURE.pesado, 8)]).alternatives[0]))
  assert.equal(many.ok === false && many.code, "MULTIPLE_PARCELS")
})

test("guía imprimible: escapa nombres e incluye todos los pasos", () => {
  const plan = solve([{ ...REAL.balanza, name: "Balanza <script>alert(1)</script>" }, REAL.botella])
  const html = buildAssemblyDocument(plan, plan.alternatives[0], "22/12/26 10:00")
  assert.ok(!html.includes("<script>"))
  assert.match(html, /Paquete 1 de 1/)
  assert.match(html, /<polygon/)
  for (const text of [/A declarar: /, /Protección<br>/, /Relleno<br>/, /Cinta<br>/, /Perfil Frágil/, /Estimado, falta validar/, /Cerrá las solapas/]) assert.match(html, text)
})

test("vista 3D: el orden de dibujo es correcto aun con cajas que se tapan en círculo", () => {
  // Tres barras en molinete: no existe un orden sin partir alguna.
  const bars: Cuboid[] = [
    { id: 1, min: [0, 0, 0], max: [3, 1, 1] }, { id: 2, min: [2, 0, 1], max: [3, 3, 2] }, { id: 3, min: [0, 1, 0], max: [1, 2, 3] }, { id: 4, min: [0, 2, 1], max: [2, 3, 2] },
  ]
  const layouts = [bars, solve([qty(REAL.balanza, 2), qty(REAL.termo, 3), qty(REAL.compresor, 4)]).alternatives[0].packages[0].placements.map((item): Cuboid => ({ id: item.step, min: item.position, max: item.position.map((value, axis) => value + item.size[axis]) as Cuboid["max"] }))]
  for (const cuboids of layouts) for (const yaw of [-2.6, -0.6, 0.9, 2.2]) for (const pitch of [0.2, 0.9]) {
    const direction = viewDirection({ yaw, pitch })
    const order = backToFront(buildTree(cuboids), direction)
    const volume = (items: readonly Cuboid[]) => items.reduce((sum, item) => sum + item.max.reduce((product, side, axis) => product * (side - item.min[axis]), 1), 0)
    assert.ok(Math.abs(volume(order) - volume(cuboids)) < 1e-6, "partir no pierde volumen")
    // Un rayo hacia la cámara desde un cuerpo nunca encuentra otro dibujado ANTES.
    for (const [index, item] of order.entries()) for (const earlier of order.slice(0, index)) {
      for (const u of [0.1, 0.5, 0.9]) for (const v of [0.1, 0.5, 0.9]) for (const w of [0.1, 0.5, 0.9]) {
        const start = [u, v, w].map((part, axis) => item.min[axis] + part * (item.max[axis] - item.min[axis]))
        let near = 0
        let far = Infinity
        for (let axis = 0; axis < 3; axis += 1) {
          const hits = [(earlier.min[axis] - start[axis]) / -direction[axis], (earlier.max[axis] - start[axis]) / -direction[axis]].sort((a, b) => a - b)
          near = Math.max(near, hits[0]); far = Math.min(far, hits[1])
        }
        assert.ok(near >= far - 1e-9, `el cuerpo ${earlier.id} tapa a ${item.id} pero se dibujó antes`)
      }
    }
  }
})

test("vista 3D: el espacio libre completa exactamente lo que no ocupan los productos", () => {
  const [pack] = solve([REAL.balanza, REAL.botella, REAL.auricular]).alternatives[0].packages
  const cells = cellCuboids(pack)
  const volume = (items: readonly Cuboid[]) => items.reduce((sum, item) => sum + item.max.reduce((product, side, axis) => product * (side - item.min[axis]), 1), 0)
  const free = freeSpaces(cells, pack.inner, Infinity)
  assert.ok(Math.abs(volume(free) + volume(cells) - pack.inner.reduce((a, b) => a * b)) < 1e-6)
  assert.ok(freeSpaces(cells, pack.inner).length <= 12)
})
