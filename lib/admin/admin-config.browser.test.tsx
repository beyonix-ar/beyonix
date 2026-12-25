import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import postcss from "postcss"
import tailwindcss from "@tailwindcss/postcss"
import { build, type Plugin } from "esbuild"
import { chromium, type Browser, type Page } from "playwright-core"

import {
  adminConfigStubs,
  adminPageHtml,
  CONTRAST_AUDIT,
  costsOverview,
  OBSERVED,
  SETTINGS,
} from "./admin-config-browser-harness.ts"
import { buildShippingCarriersOverview, DEFAULT_SHIPPING_CARRIERS_SETTINGS } from "../shipping/carrier-settings.ts"

const SHIPPING_CARRIERS = buildShippingCarriersOverview({
  settings: DEFAULT_SHIPPING_CARRIERS_SETTINGS,
  andreaniCommercialEnabled: true,
  context: { correoArgentinoConfigured: false },
  integrations: {
    correo_argentino: [
      { id: "micorreo", name: "API MiCorreo", environment: "TEST", configured: false, message: "La configuración de Correo Argentino TEST está incompleta (usuario, contraseña y customerId)." },
      { id: "paqar", name: "PAQ.AR API 2.0", environment: "TEST", configured: false, message: "La configuración de PAQ.AR TEST está incompleta (acuerdo y API-Key)." },
    ],
    andreani: [{ id: "andreani", name: "API Andreani", environment: "QA", configured: true, message: "Cotización en QA; detalle en la tarjeta Andreani." }],
  },
  localDeliveryEnabled: true,
})

// Admin → Configuración con el componente REAL (AdminModificaciones, bundle
// esbuild) en claro y oscuro, desktop y mobile. "Lectura primero, edición
// después": cada bloque muestra sus valores como texto y recién con
// [Editar] aparecen los controles con [Cancelar] [Guardar] (sólo ese
// bloque). Agrupación por categoría, Andreani resumido con el detalle
// colapsado, Financiación sólo como acceso, jerarquía visual en claro y
// contraste AA. Stubs sólo de infraestructura (sesión y banners).

/** "config": la página de Configuración. "shipping": los bloques de envíos que usa Logística → Transportistas. */
type View = "config" | "shipping"
const VIEWS: Record<View, string> = {
  config: `import { AdminModificaciones as View } from "@/app/admin/sections/modificaciones/admin-modificaciones"`,
  shipping: `import { ShippingBlocks as View } from "@/lib/admin/shipping-blocks.test-support"`,
}
const navigationStub: Plugin = {
  name: "navigation-stub",
  setup(pluginBuild) {
    pluginBuild.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: "navigation", namespace: "navigation" }))
    pluginBuild.onLoad({ filter: /.*/, namespace: "navigation" }, () => ({ loader: "js", contents: "export const useRouter = () => ({ push() {}, replace() {} }); export const usePathname = () => '/'; export const useSearchParams = () => new URLSearchParams()" }))
  },
}

const entry = (costs: unknown, view: View) => `
import { createElement } from "react"
import { createRoot } from "react-dom/client"
${VIEWS[view]}
window.__patches = []
const costs = ${JSON.stringify(costs)}
window.fetch = async (input, init) => {
  const path = String(input)
  if (path === "/api/admin/integrations/andreani/test") {
    return Response.json({ configured: true, environment: "QA", message: "Credenciales QA cargadas.", quoteEnvironment: "PROD", shipmentCreation: { configured: false, environment: "PROD", message: "Creación en PROD sin autorizar." } })
  }
  if (path === "/api/admin/settings") {
    if (init && init.method === "PATCH") window.__patches.push(JSON.parse(init.body))
    return Response.json({ settings: ${JSON.stringify(SETTINGS)}, mercadoPagoCosts: costs, shippingQuote: { logisticsMarkupPercent: 3 }, localDelivery: { enabled: true, customerPrice: 2500, internalDeliveryCost: 2500, freeThreshold: 50000, postalCodes: ["2000"], returnReservationDays: 3 }, shippingCarriers: ${JSON.stringify(SHIPPING_CARRIERS)} })
  }
  return Response.json({})
}
createRoot(document.getElementById("root")).render(createElement(View))
`

let browser: Browser
let css: string
const bundles = new Map<string, string>()

async function bundleFor(costs: unknown, view: View) {
  const key = `${view}|${JSON.stringify(costs)}`
  const cached = bundles.get(key)
  if (cached) return cached
  const result = await build({
    stdin: { contents: entry(costs, view), resolveDir: process.cwd(), loader: "tsx", sourcefile: "admin-config-entry.tsx" },
    bundle: true, format: "iife", write: false, jsx: "automatic", plugins: [adminConfigStubs, navigationStub],
    define: { "process.env.NODE_ENV": '"production"' }, logLevel: "error",
  })
  const bundle = result.outputFiles[0].text
  bundles.set(key, bundle)
  return bundle
}

test.before(async () => {
  css = (await postcss([tailwindcss({ base: process.cwd() })]).process(readFileSync("app/globals.css", "utf8"), { from: "app/globals.css" })).css
  browser = await chromium.launch({ channel: process.platform === "win32" ? "msedge" : "chrome", headless: true })
})

test.after(async () => {
  await browser?.close()
})

async function open(theme: "dark" | "light", costs: unknown, width = 1280, view: View = "config"): Promise<Page> {
  const bundle = await bundleFor(costs, view)
  const page = await browser.newPage({ viewport: { width, height: 1000 } })
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.route("**/*", (route) =>
    route.request().url() === "http://admin.test/"
      ? route.fulfill({ contentType: "text/html; charset=utf-8", body: adminPageHtml(theme, css, bundle) })
      : route.abort(),
  )
  await page.goto("http://admin.test/")
  try {
    if (view === "config") {
      await page.getByText("Financiación Mercado Pago").waitFor({ timeout: 10_000 })
      await page.locator("[data-financing-mode='automatic'], [data-financing-mode='manual']").waitFor({ timeout: 10_000 })
    }
    await page.locator("[data-config-block='stock'] [data-config-edit]:not([disabled])").waitFor({ timeout: 10_000 })
  } catch (error) {
    await page.close()
    throw new Error(`No renderizó: ${errors.join(" | ") || String(error)}`)
  }
  return page
}

const EDITABLE = ["stock", "pricing", "customer-credit"] as const
const SHIPPING_EDITABLE = ["shipping", "shipping-quote", "local-delivery"] as const
const configBlock = (page: Page, name: string) => page.locator(`[data-config-block='${name}']`)
const edit = (page: Page, name: string) => configBlock(page, name).locator("[data-config-edit]").click()
const saveButton = (page: Page, name: string) => configBlock(page, name).locator("[data-config-save]")
const cancel = (page: Page, name: string) => configBlock(page, name).locator("[data-config-cancel]").click()
const mode = (page: Page, name: string) => configBlock(page, name).getAttribute("data-config-mode")
const row = (page: Page, name: string, label: string) =>
  configBlock(page, name).locator(".admin-config-value-row", { has: page.locator("dt", { hasText: label }) }).first()
const rowValue = async (page: Page, name: string, label: string) =>
  (await row(page, name, label).locator("dd").innerText()).replace(/ /g, " ").trim()
const settled = (page: Page) =>
  // Una transición reemplazada rechaza `finished`: igual cuenta como terminada.
  page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => undefined))))
const patches = (page: Page) => page.evaluate("window.__patches") as Promise<unknown[]>
const background = (page: Page, selector: string) =>
  page.locator(selector).first().evaluate((element) => getComputedStyle(element).backgroundColor)

for (const theme of ["light", "dark"] as const) {
  test(`${theme}: bloques agrupados por categoría y Banners a ancho completo`, async () => {
    const page = await open(theme, costsOverview("automatic", OBSERVED))
    try {
      const groups = await page.locator("[data-config-group]").evaluateAll((elements) =>
        elements.map((group) => ({
          id: group.getAttribute("data-config-group"),
          label: group.querySelector("h2")?.textContent,
          blocks: [...group.querySelectorAll("[data-config-block]")].map((block) => block.getAttribute("data-config-block")),
        })),
      )
      assert.deepEqual(groups, [
        { id: "envios", label: "Envíos", blocks: ["shipping-shortcut"] },
        { id: "inventario", label: "Inventario", blocks: ["stock"] },
        { id: "comercial", label: "Comercial", blocks: ["pricing"] },
        { id: "pagos", label: "Pagos", blocks: ["financing", "customer-credit"] },
        { id: "visuales", label: "Visuales", blocks: ["banners"] },
      ])
      // Ningún control de envíos: sólo el aviso y el acceso al panel.
      const shortcut = configBlock(page, "shipping-shortcut")
      await shortcut.getByText("La configuración de envíos ahora se administra desde Logística → Transportistas.", { exact: true }).waitFor()
      assert.equal(await shortcut.getByRole("link", { name: "Administrar envíos" }).getAttribute("href"), "/admin/logistica/transportistas")
      assert.equal(await shortcut.locator("input, button, [role=switch]").count(), 0)
      const [envios, inventario, banners] = await Promise.all([
        page.locator("[data-config-group='envios']").boundingBox(),
        page.locator("[data-config-group='inventario']").boundingBox(),
        configBlock(page, "banners").boundingBox(),
      ])
      assert.ok(envios && inventario && Math.abs(envios.y - inventario.y) < 2 && inventario.x > envios.x, "dos columnas")
      assert.ok(banners && envios && banners.width > envios.width * 1.8, "Banners ocupa el ancho completo")
      await configBlock(page, "banners").getByRole("heading", { name: "Banners", exact: true }).waitFor()
    } finally {
      await page.close()
    }
  })

  test(`${theme}: lectura por defecto: valores como texto, sin inputs ni botón Guardar`, async () => {
    const page = await open(theme, costsOverview("automatic", OBSERVED))
    try {
      for (const name of EDITABLE) {
        assert.equal(await mode(page, name), "read", name)
        await configBlock(page, name).locator("[data-config-edit]").waitFor()
      }
      assert.equal(await page.locator(".admin-config-section input, .admin-config-section [role='combobox']").count(), 0)
      assert.equal(await page.locator("[data-config-save]").count(), 0)

      assert.equal(await rowValue(page, "stock", "Crítico"), "1 a 3")
      assert.equal(await rowValue(page, "stock", "Bajo"), "4 a 6")
      assert.equal(await rowValue(page, "stock", "Disponible"), "7+")
      assert.equal(await rowValue(page, "pricing", "Transferencia"), "10% OFF")
      assert.equal(await rowValue(page, "pricing", "Impuestos nacionales"), "21%")
      assert.equal(await rowValue(page, "pricing", "Ejemplo"), "$ 75.000 → $ 67.500")
      assert.equal(await rowValue(page, "customer-credit", "Recargo"), "0%")
      assert.equal(await rowValue(page, "customer-credit", "Importe mínimo"), "$ 10.000")
    } finally {
      await page.close()
    }
  })

  test(`${theme}: bloques compactos (2–4 valores no ocupan media pantalla)`, async () => {
    const page = await open(theme, costsOverview("automatic", OBSERVED))
    try {
      for (const [name, max] of [
        ["stock", 200],
        ["shipping-shortcut", 160],
        ["pricing", 200],
        ["financing", 160],
        ["customer-credit", 160],
      ] as const) {
        const box = await configBlock(page, name).boundingBox()
        assert.ok(box && box.height <= max, `${name}: ${box?.height}px`)
      }
    } finally {
      await page.close()
    }
  })

  test(`${theme}: Stock: Editar muestra los valores editables; Cancelar descarta; Guardar guarda sólo Stock`, async () => {
    const page = await open(theme, costsOverview("automatic", OBSERVED))
    try {
      await edit(page, "stock")
      assert.equal(await mode(page, "stock"), "edit")
      const stock = configBlock(page, "stock")
      assert.equal(await stock.locator("input").count(), 2, "Crítico y Bajo; Disponible se calcula")
      await stock.getByText("Sin cambios").waitFor()
      assert.equal(await saveButton(page, "stock").isDisabled(), true)
      await stock.getByLabel("Crítico").fill("2")
      await stock.getByText("Cambios pendientes").waitFor()
      assert.equal(await rowValue(page, "stock", "Disponible"), "7+")

      await cancel(page, "stock")
      assert.equal(await mode(page, "stock"), "read")
      assert.equal(await rowValue(page, "stock", "Crítico"), "1 a 3", "Cancelar descarta el cambio local")
      assert.deepEqual(await patches(page), [])

      await edit(page, "stock")
      await stock.getByLabel("Crítico").fill("2")
      await stock.getByLabel("Bajo").fill("1")
      await stock.getByText("El stock crítico debe ser menor que el stock bajo.").waitFor()
      assert.equal(await saveButton(page, "stock").isDisabled(), true, "no guarda un rango inválido")
      await stock.getByLabel("Bajo").fill("6")
      await saveButton(page, "stock").click()
      await stock.getByText(/Guardado correctamente\./).waitFor()
      assert.equal(await mode(page, "stock"), "read", "tras guardar vuelve a lectura")
      assert.deepEqual(await patches(page), [{ stock: { criticalStockThreshold: 2, lowStockThreshold: 6, availableStockThreshold: 7 } }])
    } finally {
      await page.close()
    }
  })

  test(`${theme}: Bonificación nacional: edición, ejemplos con los valores editados y Cancelar no toca otros bloques`, async () => {
    const page = await open(theme, costsOverview("automatic", OBSERVED), 1280, "shipping")
    try {
      await configBlock(page, "shipping").locator("[data-shipping-summary]").getByText("Desde $ 75.000 de compra, BEYONIX bonifica hasta $ 12.000 del envío.").waitFor()
      assert.equal(await rowValue(page, "shipping", "Compra mínima"), "$ 75.000")
      assert.equal(await rowValue(page, "shipping", "Bonificación máxima"), "$ 12.000")
      assert.equal(await rowValue(page, "shipping", "Bonificación base"), "$ 3.000")
      assert.equal(await rowValue(page, "shipping", "Estado"), "Activa")
      // La bonificación base sigue rigiendo debajo del mínimo: no es "sin bonificación".
      const examples = async () => (await configBlock(page, "shipping").locator("[data-bonus-examples] li").allInnerTexts()).map((text) => text.replace(/\u00a0/g, " ").trim())
      assert.deepEqual(await examples(), [
        "Compra de $ 90.000 con envío de $ 9.600: paga $ 0. Gratuito.",
        "Compra de $ 90.000 con envío de $ 17.000: paga $ 5.000. Parcialmente bonificado.",
        "Compra de $ 37.000 con envío de $ 9.600: paga $ 5.900. Parcialmente bonificado.",
      ])
      const reference = page.locator("[data-shipping-reference]")
      assert.equal(await reference.evaluate((element) => (element as HTMLDetailsElement).open), false)
      await reference.locator("summary").click()
      assert.equal(await rowValue(page, "shipping", "Costo predeterminado"), "$ 9.000")

      await edit(page, "pricing")
      await edit(page, "shipping")
      const shipping = configBlock(page, "shipping")
      for (const label of [
        "Monto mínimo para acceder a envío bonificado",
        "Tope máximo de bonificación de envío",
        "Bonificación base de envío para compras por debajo del mínimo",
        "Costo de envío predeterminado",
      ]) {
        await shipping.getByLabel(label).waitFor()
      }
      await shipping.getByRole("button", { name: "Estado de la bonificación" }).waitFor()
      await shipping.getByLabel("Monto mínimo para acceder a envío bonificado").fill("$ 100000")
      await shipping.locator("[data-shipping-summary]").getByText("Desde $ 100.000 de compra", { exact: false }).waitFor()
      await shipping.getByLabel("Tope máximo de bonificación de envío").fill("$ 25000")
      await shipping.getByLabel("Bonificación base de envío para compras por debajo del mínimo").fill("$ 0")
      assert.deepEqual(await examples(), [
        "Compra de $ 120.000 con envío de $ 20.000: paga $ 0. Gratuito.",
        "Compra de $ 120.000 con envío de $ 30.000: paga $ 5.000. Parcialmente bonificado.",
        "Compra de $ 50.000 con envío de $ 20.000: paga $ 20.000. Sin bonificación.",
      ])

      await cancel(page, "shipping")
      assert.equal(await rowValue(page, "shipping", "Compra mínima"), "$ 75.000")
      assert.equal(await mode(page, "pricing"), "edit", "cancelar Envíos no toca Precios")

      await edit(page, "shipping")
      await shipping.getByLabel("Tope máximo de bonificación de envío").fill("$ 20000")
      await saveButton(page, "shipping").click()
      await shipping.getByText(/Guardado correctamente\./).waitFor()
      assert.deepEqual(await patches(page), [
        { shipping: { defaultShippingCost: 9000, freeShippingMinAmount: 75000, shippingBonusMax: 20000, freeShippingMode: "full", logisticsBaseSubsidy: 3000 } },
      ])
    } finally {
      await page.close()
    }
  })

  test(`${theme}: Precios y Recargas: edición compacta y cada bloque guarda sólo lo suyo`, async () => {
    const page = await open(theme, costsOverview("manual", null))
    try {
      await edit(page, "pricing")
      const pricing = configBlock(page, "pricing")
      assert.equal(await pricing.locator("input").count(), 2)
      await pricing.getByLabel("Descuento por transferencia").fill("% 20")
      assert.equal(await rowValue(page, "pricing", "Ejemplo"), "$ 75.000 → $ 60.000", "el ejemplo sigue al valor editado")
      await saveButton(page, "pricing").click()
      await pricing.getByText(/Guardado correctamente\./).waitFor()

      await edit(page, "customer-credit")
      const credit = configBlock(page, "customer-credit")
      assert.equal(await credit.locator("input").count(), 2)
      await credit.getByLabel("Importe mínimo de recarga con Mercado Pago").fill("$ 12000")
      await saveButton(page, "customer-credit").click()
      await credit.getByText(/Guardado correctamente\./).waitFor()

      assert.deepEqual(await patches(page), [
        { pricing: { transferDiscountPercent: 20, nationalTaxesIncidencePercent: 21 } },
        { customerCreditPayments: { mercadoPagoSurchargePercent: 0, mercadoPagoMinimumAmount: 12_000 } },
      ])
      assert.equal(await mode(page, "stock"), "read")
    } finally {
      await page.close()
    }
  })

  test(`${theme}: Recargo logístico: 2 decimales, ejemplo, ayuda, a quién se aplica y guardado propio`, async () => {
    const page = await open(theme, costsOverview("manual", null), 1280, "shipping")
    try {
      const block = configBlock(page, "shipping-quote")
      assert.equal(await mode(page, "shipping-quote"), "read")
      assert.equal(await rowValue(page, "shipping-quote", "Recargo logístico"), "3%")
      assert.equal(await rowValue(page, "shipping-quote", "Ejemplo"), "$ 10.000 → $ 10.300")
      assert.equal(await rowValue(page, "shipping-quote", "Se aplica a"), "Andreani y Correo Argentino")
      await block.getByText("Porcentaje adicional para cubrir embalaje, traslados, materiales y otros costos operativos.").first().waitFor()
      await block.getByText(/Envío BEYONIX no lleva recargo/).waitFor()
      await block.getByRole("button", { name: "Ayuda: Recargo logístico" }).hover()
      await page.getByRole("tooltip").getByText(/Las órdenes ya creadas conservan su porcentaje/).waitFor()

      await edit(page, "shipping-quote")
      const input = block.getByLabel("Recargo logístico sobre las tarifas de transportistas externos")
      await input.fill("% 5,555")
      await block.getByRole("alert").getByText(/hasta 2 decimales/).waitFor()
      assert.equal(await saveButton(page, "shipping-quote").isDisabled(), true, "no guarda más de 2 decimales")
      await input.fill("% 5,5")
      assert.equal(await rowValue(page, "shipping-quote", "Ejemplo"), "$ 10.000 → $ 10.550")
      await saveButton(page, "shipping-quote").click()
      await block.getByText(/Guardado correctamente\./).waitFor()

      assert.deepEqual(await patches(page), [{ shippingQuote: { logisticsMarkupPercent: 5.5 } }])
      for (const name of ["stock", "shipping", "pricing"]) assert.equal(await mode(page, name), "read", name)
    } finally {
      await page.close()
    }
  })

  test(`${theme}: Integración de Correo Argentino: sin controles para venderlo mientras no esté conectado`, async () => {
    const page = await open(theme, costsOverview("manual", null), 1280, "shipping")
    try {
      const block = configBlock(page, "shipping-carriers")
      assert.equal(await mode(page, "shipping-carriers"), "read")
      assert.equal(await rowValue(page, "shipping-carriers", "Transportista principal"), "Andreani")
      await block.getByText(/Vender con Correo Argentino está pendiente/).waitFor()
      assert.equal(await block.locator("[data-carrier='correo_argentino'] [data-carrier-state]").getAttribute("data-carrier-state"), "unavailable")
      await block.locator("[data-carrier-unavailable='correo_argentino']").getByText(/Faltan las credenciales oficiales/).waitFor()
      await block.locator("[data-correo-argentino-integration='micorreo']").getByText("TEST · Incompletas").waitFor()
      await block.locator("[data-correo-argentino-integration='paqar']").getByText("TEST · Incompletas").waitFor()
      assert.equal(await block.getByRole("button", { name: "Probar conexión MiCorreo" }).isDisabled(), true, "sin credenciales no se prueba")
      assert.equal(await block.getByRole("button", { name: "Probar conexión PAQ.AR" }).isDisabled(), true, "sin credenciales no se prueba")
      assert.ok((await block.locator("[data-carrier-pending='correo_argentino'] li").count()) > 0, "pendientes visibles")

      assert.equal(await block.locator("[data-config-edit], [role=switch]").count(), 0, "no se ofrece activarlo")
      assert.deepEqual(await patches(page), [])
    } finally {
      await page.close()
    }
  })

  test(`${theme}: Envío BEYONIX: valores, agregar/quitar CP, validaciones y guardado propio`, async () => {
    const page = await open(theme, costsOverview("manual", null), 1280, "shipping")
    try {
      const block = configBlock(page, "local-delivery")
      assert.equal(await mode(page, "local-delivery"), "read")
      assert.equal(await rowValue(page, "local-delivery", "Provincia y localidad"), "Santa Fe · Rosario")
      assert.equal(await rowValue(page, "local-delivery", "Costo al cliente"), "$ 2.500")
      assert.equal(await rowValue(page, "local-delivery", "Costo interno"), "$ 2.500")
      assert.equal(await rowValue(page, "local-delivery", "Gratis desde"), "$ 50.000")
      assert.equal(await rowValue(page, "local-delivery", "Días de reserva por devolución"), "3 días")
      assert.equal(await block.locator("[data-postal-code]").allInnerTexts().then((codes) => codes.map((code) => code.trim())).then(String), "2000")
      assert.equal(await block.locator("input").count(), 0, "lectura primero")

      await edit(page, "local-delivery")
      const postalInput = block.getByLabel("Código postal a habilitar")
      const addButton = block.getByRole("button", { name: "Agregar código postal" })
      // Duplicado y formato inválido se rechazan sin tocar la lista.
      await postalInput.fill("2000")
      await addButton.click()
      await block.getByRole("alert").getByText(/ya está en la lista/).waitFor()
      await postalInput.fill("21")
      await addButton.click()
      await block.getByRole("alert").getByText(/4 números/).waitFor()
      // Agregar Funes (normalizado) y quitar 2000.
      await postalInput.fill("S2132")
      await addButton.click()
      await block.locator("[data-postal-code='2132']").waitFor()
      await block.getByRole("button", { name: "Eliminar código postal 2000" }).click()
      assert.equal(await block.locator("[data-postal-code='2000']").count(), 0)
      // Activada sin CP no se puede guardar.
      await block.getByRole("button", { name: "Eliminar código postal 2132" }).click()
      await block.getByRole("alert").getByText(/al menos un código postal/).waitFor()
      assert.equal(await saveButton(page, "local-delivery").isDisabled(), true)
      await postalInput.fill("2132")
      await addButton.click()
      // Precio $0 permitido (siempre gratis); el costo interno sigue aparte.
      await block.getByLabel("Precio de Envío BEYONIX al cliente").fill("0")
      await block.getByLabel("Costo interno por entrega de Envío BEYONIX").fill("2800")
      // Días de reserva por devolución: 1–30 (fuera de rango no se guarda).
      const reservationDays = block.getByRole("textbox", { name: "Días de reserva por devolución" })
      await reservationDays.fill("31")
      await block.getByRole("alert").getByText(/de 1 a 30/).waitFor()
      assert.equal(await saveButton(page, "local-delivery").isDisabled(), true)
      await reservationDays.fill("0")
      assert.equal(await saveButton(page, "local-delivery").isDisabled(), true)
      await reservationDays.fill("5")
      await saveButton(page, "local-delivery").click()
      await block.getByText(/Guardado correctamente\./).waitFor()

      assert.deepEqual(await patches(page), [{
        localDelivery: { enabled: true, customerPrice: 0, internalDeliveryCost: 2800, freeThreshold: 50000, postalCodes: ["2132"], returnReservationDays: 5 },
      }])
      for (const name of ["stock", "shipping", "shipping-quote", "pricing"]) assert.equal(await mode(page, name), "read", name)
    } finally {
      await page.close()
    }
  })

  test(`${theme}: Financiación sólo resume (modo y cuotas) y deriva; sin controles duplicados`, async () => {
    const page = await open(theme, costsOverview("manual", OBSERVED, { enabled: false }))
    try {
      const financing = configBlock(page, "financing")
      assert.equal(await rowValue(page, "financing", "Modo"), "Manual")
      assert.equal(await rowValue(page, "financing", "Cuotas sin interés"), "Inactivas")
      const link = financing.getByRole("link", { name: /Ir a Financiación/ })
      assert.equal(await link.getAttribute("href"), "/admin/financiacion")
      assert.equal(await financing.locator("input, button").count(), 0, "sin controles: sólo el enlace")
      assert.equal(await page.getByRole("radiogroup", { name: /Origen de los costos/ }).count(), 0)
    } finally {
      await page.close()
    }
  })

  test(`${theme}: jerarquía visual: tarjetas distintas del fondo; inputs de edición legibles con borde`, async () => {
    const page = await open(theme, costsOverview("automatic", OBSERVED))
    try {
      const pageBackground = await page.locator(".beyonix-admin-main").evaluate((element) => {
        for (let node: Element | null = element; node; node = node.parentElement) {
          const color = getComputedStyle(node).backgroundColor
          if (color !== "rgba(0, 0, 0, 0)") return color
        }
        return getComputedStyle(document.body).backgroundColor
      })
      const card = await background(page, "[data-config-block='stock']")
      assert.notEqual(card, pageBackground, "la tarjeta se distingue del fondo")
      // Página → grupo → tarjeta → subcard de filas: cuatro superficies sólidas distintas.
      const cluster = await background(page, "[data-config-group='inventario']")
      const rows = await background(page, "[data-config-block='stock'] .admin-config-values")
      assert.equal(new Set([pageBackground, cluster, card, rows]).size, 4, `niveles: ${[pageBackground, cluster, card, rows].join(" · ")}`)
      for (const color of [cluster, card, rows]) assert.doesNotMatch(color, /rgba\(.*, 0(\.\d+)?\)$/, `superficie sólida: ${color}`)
      assert.equal(await background(page, "[data-config-block='banners']"), card, "Banners usa la misma superficie de tarjeta")
      if (theme === "light") {
        for (const name of ["shipping-shortcut", "stock", "pricing", "financing", "customer-credit"]) {
          assert.equal(await background(page, `[data-config-block='${name}']`), "rgb(255, 255, 255)", name)
        }
        assert.equal(await background(page, "[data-config-block='banners']"), "rgb(255, 255, 255)", "Banners combina con el resto")
      }
      await edit(page, "pricing")
      const input = configBlock(page, "pricing").getByLabel("Descuento por transferencia")
      const style = await input.evaluate((element) => {
        const computed = getComputedStyle(element)
        return { background: computed.backgroundColor, border: computed.borderTopColor, width: computed.borderTopWidth }
      })
      assert.notEqual(style.border, "rgba(0, 0, 0, 0)")
      assert.ok(parseFloat(style.width) >= 1, "borde visible")
      if (theme === "light") assert.equal(style.background, "rgb(255, 255, 255)")
    } finally {
      await page.close()
    }
  })

  test(`${theme}: foco visible al navegar con teclado`, async () => {
    const page = await open(theme, costsOverview("automatic", OBSERVED))
    try {
      const target = configBlock(page, "stock").locator("[data-config-edit]")
      await page.locator("body").click({ position: { x: 2, y: 2 } })
      let reached = false
      for (let step = 0; step < 40 && !reached; step++) {
        await page.keyboard.press("Tab")
        reached = await target.evaluate((element) => element === document.activeElement)
      }
      assert.ok(reached, "el botón Editar es alcanzable con Tab")
      const ring = await target.evaluate((element) => {
        const computed = getComputedStyle(element)
        return computed.outlineStyle !== "none" || computed.boxShadow !== "none"
      })
      assert.ok(ring, "indicador de foco visible")
    } finally {
      await page.close()
    }
  })

  test(`${theme}: contraste AA en lectura y en edición (con desplegables abiertos)`, async () => {
    const page = await open(theme, costsOverview("automatic", OBSERVED))
    try {
      await settled(page)
      const read = (await page.evaluate(CONTRAST_AUDIT)) as { audited: number; failures: string[] }
      assert.ok(read.audited > 30, `se auditaron ${read.audited} textos`)
      assert.deepEqual(read.failures, [], "lectura")
      for (const name of EDITABLE) await edit(page, name)
      await configBlock(page, "pricing").getByLabel("Descuento por transferencia").fill("% 15")
      await configBlock(page, "stock").getByLabel("Bajo").fill("1")
      await settled(page)
      const editing = (await page.evaluate(CONTRAST_AUDIT)) as { audited: number; failures: string[] }
      assert.deepEqual(editing.failures, [], "edición, cambios sin guardar, error de validación y desplegables")
    } finally {
      await page.close()
    }
  })

  test(`${theme}: mobile (390px): una columna, lectura compacta, inputs a ancho completo sólo en edición, sin overflow`, async () => {
    const page = await open(theme, costsOverview("automatic", OBSERVED), 390)
    try {
      const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
      assert.ok((await overflow()) <= 0, `desborde en lectura: ${await overflow()}px`)
      const [envios, inventario] = await Promise.all([
        page.locator("[data-config-group='envios']").boundingBox(),
        page.locator("[data-config-group='inventario']").boundingBox(),
      ])
      assert.ok(envios && inventario && inventario.y >= envios.y + envios.height, "grupos apilados")
      const editButton = await configBlock(page, "pricing").locator("[data-config-edit]").boundingBox()
      assert.ok(editButton && editButton.x + editButton.width <= 390, "Editar visible")

      for (const name of EDITABLE) await edit(page, name)
      assert.ok((await overflow()) <= 0, `desborde en edición: ${await overflow()}px`)
      const [input, rowBox] = await Promise.all([
        configBlock(page, "pricing").getByLabel("Descuento por transferencia").boundingBox(),
        row(page, "pricing", "Transferencia").boundingBox(),
      ])
      assert.ok(input && rowBox && input.width >= rowBox.width - 2, "input a ancho completo en mobile")
    } finally {
      await page.close()
    }
  })

  test(`${theme}: bloques de envíos: contraste en edición y sin desborde en mobile`, async () => {
    const page = await open(theme, costsOverview("automatic", OBSERVED), 390, "shipping")
    try {
      for (const name of SHIPPING_EDITABLE) await edit(page, name)
      await page.locator("[data-shipping-reference] summary").click()
      await settled(page)
      assert.deepEqual(((await page.evaluate(CONTRAST_AUDIT)) as { failures: string[] }).failures, [])
      assert.ok((await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)) <= 0)
    } finally {
      await page.close()
    }
  })
}
