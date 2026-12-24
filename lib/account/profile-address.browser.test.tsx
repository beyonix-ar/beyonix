import assert from "node:assert/strict"
import test from "node:test"
import { build, type Plugin } from "esbuild"
import { chromium, type Browser } from "playwright-core"

import { mockDestinations } from "../validation/destinations-mock.test-support.ts"

// "Mis datos" REAL (formulario, hook territorial y mensajes). Sólo se simulan la
// sesión, la red y updateUser: cada guardado queda retenido hasta liberarlo.

const stubs: Plugin = {
  name: "profile-stubs",
  setup(pluginBuild) {
    const modules: Record<string, string> = {
      "@/context/auth-context": `
        import { useState } from "react"
        const initial = { id: "u1", username: "ana", name: "Ana Núñez", email: "ana@beyonix.test", phone: "3415551234", dni: "30111222", street: "CÓRDOBA", streetNumber: "1500", city: "ROSARIO", province: "SANTA FE", postalCode: "2000", rol: "cliente" }
        export function useAuth() {
          const [user, setUser] = useState(initial)
          return { user, updateUser: async (data) => {
            window.__saves.push([data.province, data.city, data.postalCode].join("|"))
            await new Promise((resolve, reject) => { window.__finish = (error) => error ? reject(new Error(error)) : resolve() })
            setUser((current) => ({ ...current, ...data }))
          } }
        }`,
      "@/lib/supabase/client": "export const supabase = {}",
      "next/image": "import { createElement } from 'react'; export default ({ src, alt }) => createElement('img', { alt })",
      "next/link": "import { createElement } from 'react'; export default ({ href, ...props }) => createElement('a', { ...props, href: String(href) })",
    }
    for (const name of Object.keys(modules)) pluginBuild.onResolve({ filter: new RegExp(`^${name}$`) }, () => ({ path: name, namespace: "stub" }))
    pluginBuild.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({ contents: modules[args.path], loader: "js", resolveDir: process.cwd() }))
  },
}
const ENTRY = `
import { createRoot } from "react-dom/client"
import { MisDatos } from "@/components/account/profile-sections"
createRoot(document.getElementById("root")).render(<MisDatos onBack={() => {}} />)`

let browser: Browser
let bundle = ""
test.before(async () => {
  const [result, launched] = await Promise.all([
    build({ stdin: { contents: ENTRY, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, format: "iife", write: false, jsx: "automatic", alias: { "@": process.cwd() }, plugins: [stubs], define: { "process.env.NODE_ENV": '"production"' }, logLevel: "error" }),
    chromium.launch({ channel: process.platform === "win32" ? "msedge" : "chrome", headless: true }),
  ])
  bundle = result.outputFiles[0].text
  browser = launched
})
test.after(async () => { await browser?.close() })

async function open() {
  const page = await browser.newPage({ viewport: { width: 1100, height: 900 } })
  page.setDefaultTimeout(6_000)
  let gate = Promise.resolve()
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url())
    if (url.pathname === "/") return route.fulfill({ contentType: "text/html; charset=utf-8", body: `<!doctype html><meta charset="utf-8"><div id="root"></div><script>window.process={env:{}};window.__saves=[]</script><script>${bundle}</script>` })
    if (url.pathname !== "/api/andreani/destinos") return route.abort()
    if (url.searchParams.has("cp")) await gate
    return route.fulfill({ json: mockDestinations(url) }).catch(() => undefined)
  })
  await page.goto("http://localhost/")
  const save = page.getByRole("button", { name: "Guardar cambios" })
  await save.waitFor()
  return {
    page, save, cp: page.locator("#mis-datos-cp"),
    saves: () => page.evaluate(() => (window as unknown as { __saves: string[] }).__saves),
    finish: (error = "") => page.evaluate((message) => { (window as unknown as { __finish: (error: string) => void }).__finish(message) }, error),
    hold: () => { let release = () => {}; gate = new Promise<void>((resolve) => { release = resolve }); return release },
  }
}

test("Rosario → CP 2132 con la búsqueda retenida y doble clic: no se guarda nada", async () => {
  const { page, cp, save, saves, hold } = await open()
  const release = hold()
  await cp.fill("2132")
  await save.dblclick()
  await cp.press("Enter")
  assert.deepEqual(await saves(), [])
  release()
  await page.getByText("El código postal 2132 no corresponde a ROSARIO.").waitFor()
  await save.dblclick()
  assert.deepEqual(await saves(), [])
  await page.getByRole("button", { name: "Funes, Santa Fe" }).click()
  await save.click()
  await save.filter({ hasText: "Guardando…" }).waitFor()
  assert.deepEqual(await saves(), ["SANTA FE|FUNES|2132"])
  await page.close()
})

test("doble clic y Enter guardan una sola vez; después de un error se puede reintentar", async () => {
  const { page, save, saves, finish } = await open()
  const phone = page.locator("#profile-street-number")
  await phone.fill("1600")
  await save.dblclick()
  await phone.press("Enter")
  assert.equal((await saves()).length, 1)
  await finish("No se pudo guardar el perfil.")
  await page.getByText("No se pudo guardar el perfil.").waitFor()
  await save.click()
  assert.equal((await saves()).length, 2, "el reintento legítimo funciona")
  await finish()
  await save.filter({ hasText: "Guardado" }).waitFor()
  await phone.press("Enter")
  assert.equal((await saves()).length, 2, "nada cambió: no se vuelve a guardar")
  await phone.fill("1700")
  await save.click()
  assert.equal((await saves()).length, 3)
  await page.close()
})
