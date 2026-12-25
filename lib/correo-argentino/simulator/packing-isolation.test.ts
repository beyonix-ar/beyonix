import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import test from "node:test"

test("aislamiento: ningún módulo comercial importa el motor y el motor no importa módulos comerciales", () => {
  const files = ["lib", "app", "components"].flatMap((root) => readdirSync(root, { recursive: true, encoding: "utf8" }).filter((name) => /\.(ts|tsx|mjs)$/.test(name)).map((name) => `${root}/${name.replaceAll("\\", "/")}`))
  const allowed = /^(lib\/packing\/|lib\/correo-argentino\/simulator\/|app\/admin\/sections\/logistica\/correo-argentino\/|app\/api\/admin\/logistics\/correo-argentino-simulator\/|app\/admin\/sections\/logistica\/transportistas\/package-details\.tsx$|lib\/shipping\/multicarrier\/(preview-server|admin-types)\.ts$|lib\/shipping\/multicarrier\/admin-carriers\.browser\.test\.tsx$)/
  const users = files.filter((file) => /from ["'][^"']*\/packing(\/|-server)/.test(readFileSync(file, "utf8")))
  assert.ok(users.length > 5)
  assert.deepEqual(users.filter((file) => !allowed.test(file)), [])
  // El contrato de la vista previa sólo comparte tipos: no arrastra el motor.
  const contract = readFileSync("lib/shipping/multicarrier/admin-types.ts", "utf8")
  assert.equal(/^import (?!type )/m.test(contract), false)
  const imports = files.filter((file) => file.startsWith("lib/packing/") && !file.includes(".test")).flatMap((file) => [...readFileSync(file, "utf8").matchAll(/from "(\.\.\/[^"]+|@\/[^"]+)"/g)].map((match) => match[1]))
  assert.deepEqual([...new Set(imports)].sort(), ["../correo-argentino/declarable.ts", "../correo-argentino/types.ts"])
})
