import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import test from "node:test"

// Las migraciones que sacan la marca del transportista de los textos al
// cliente sólo pueden cambiar literales de texto: misma firma, misma lógica,
// mismas claves de idempotencia que la definición vigente anterior.

const MIGRATIONS_DIR = new URL("../../supabase/migrations/", import.meta.url)
const COPY_MIGRATIONS = [
  "20261214120000_claim_customer_copy_without_carrier.sql",
  "20261214120100_order_notification_copy_without_carrier.sql",
]
/** Dato interno de trazabilidad (order_claims.replacement_shipping_company), no texto al cliente. */
const ALLOWED_CARRIER_LITERALS = new Set(["'Andreani'"])

const read = (file: string) => readFileSync(new URL(file, MIGRATIONS_DIR), "utf8").replace(/\r\n/g, "\n")

function functionStatements(sql: string) {
  const statements = new Map<string, string>()
  const header = /create\s+or\s+replace\s+function\s+(?:public\.)?"?(\w+)"?\s*\(/gi
  let match: RegExpExecArray | null
  while ((match = header.exec(sql))) {
    const tag = /\$(\w*)\$/g
    tag.lastIndex = match.index
    const open = tag.exec(sql)
    assert.ok(open, `sin cuerpo: ${match[1]}`)
    const close = sql.indexOf(open[0], open.index + open[0].length)
    const end = sql.indexOf(";", close + open[0].length)
    statements.set(match[1], sql.slice(match.index, end + 1))
  }
  return statements
}

const literals = (statement: string) => [...statement.matchAll(/'(?:[^']|'')*'/g)].map((match) => match[0])
const withoutLiterals = (statement: string) =>
  statement.replace(/'(?:[^']|'')*'/g, "''").replace(/--[^\n]*/g, "").replace(/\s+/g, " ").trim()

test("migraciones de textos al cliente: sólo cambian literales respecto de la definición vigente anterior", () => {
  const files = readdirSync(MIGRATIONS_DIR).filter((file) => file.endsWith(".sql")).sort()
  for (const copyMigration of COPY_MIGRATIONS) {
    assert.ok(files.includes(copyMigration), copyMigration)
    const previousFiles = files.slice(0, files.indexOf(copyMigration))
    const statements = functionStatements(read(copyMigration))
    assert.ok(statements.size > 0)
    for (const [name, statement] of statements) {
      let previous: string | undefined
      for (const file of previousFiles) previous = functionStatements(read(file)).get(name) ?? previous
      assert.ok(previous, `${name}: no tiene definición anterior`)
      assert.equal(withoutLiterals(statement), withoutLiterals(previous), `${name}: cambió algo más que texto`)
      assert.notDeepEqual(literals(statement), literals(previous), `${name}: no cambió ningún texto`)
      const carrierLiterals = literals(statement).filter((literal) => /Andreani/.test(literal) && !ALLOWED_CARRIER_LITERALS.has(literal))
      assert.deepEqual(carrierLiterals, [], `${name}: todavía nombra al transportista`)
    }
  }
})

test("ninguna migración posterior vuelve a definir esas funciones con la versión anterior", () => {
  const files = readdirSync(MIGRATIONS_DIR).filter((file) => file.endsWith(".sql")).sort()
  const last = COPY_MIGRATIONS.at(-1)!
  const names = COPY_MIGRATIONS.flatMap((file) => [...functionStatements(read(file)).keys()])
  for (const file of files.slice(files.indexOf(last) + 1)) {
    const redefined = [...functionStatements(read(file)).keys()].filter((name) => names.includes(name))
    assert.deepEqual(redefined, [], `${file} redefine ${redefined.join(", ")}: revisar que no vuelva a nombrar al transportista`)
  }
})
