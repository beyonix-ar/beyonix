import assert from "node:assert/strict"
import test, { mock } from "node:test"
import { JSDOM } from "jsdom"
import { act } from "react"

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: "http://localhost" })
for (const [key, value] of Object.entries({
  window: dom.window,
  document: dom.window.document,
  HTMLElement: dom.window.HTMLElement,
  Node: dom.window.Node,
  navigator: dom.window.navigator,
  BroadcastChannel: undefined,
  IS_REACT_ACT_ENVIRONMENT: true,
})) Object.defineProperty(globalThis, key, { value, writable: true, configurable: true })

process.env.NEXT_PUBLIC_SUPABASE_URL = "https://manual-invoice-editor-test.invalid"
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "test-anon"

const INVOICE_ID = "20000000-0000-4000-8000-000000000001"

function typeInto(label: string, value: string) {
  const input = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)
  assert.ok(input, `campo ${label}`)
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")?.set
  setter?.call(input, value)
  input.dispatchEvent(new dom.window.Event("input", { bubbles: true }))
}

function button(text: string) {
  const found = [...document.querySelectorAll<HTMLButtonElement>("button")].find((entry) => entry.textContent?.trim() === text)
  assert.ok(found, `botón ${text}`)
  return found
}

test("editor: total en pantalla, borrador sin total ni actor, una sola confirmación con versión y total vistos", async () => {
  const { createElement } = await import("react")
  const { createRoot } = await import("react-dom/client")
  const { supabase } = await import("../../../../lib/supabase/client")
  const { ManualInvoiceEditor } = await import("./manual-invoice-editor")
  const session = mock.method(supabase.auth, "getSession", async () => ({ data: { session: { access_token: "test-token" } }, error: null }))
  const posts: Array<{ path: string; body: Record<string, unknown>; headers: Headers }> = []
  let releaseConfirm: () => void = () => {}
  const fetchMock = mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost")
    if (url.pathname === "/api/admin/manual-invoices/catalog") return Response.json({ products: [] })
    if (init?.method === "POST") {
      posts.push({ path: url.pathname, body: JSON.parse(String(init.body)) as Record<string, unknown>, headers: new Headers(init.headers) })
      if (url.pathname === "/api/admin/manual-invoices") {
        return Response.json({
          invoice: {
            id: INVOICE_ID, invoice_code: 12, status: "draft", version: 3, sale_mode: "new_sale", stock_effect: "consume",
            total: "2400.00", subtotal: "2500.00", discount_total: "100.00",
            receiver_name: "Lucía Ñandú", receiver_doc_type: 96, receiver_doc_number: 30111222,
          },
        }, { status: 201 })
      }
      if (url.pathname.endsWith("/confirm")) {
        await new Promise<void>((resolve) => { releaseConfirm = resolve })
        return Response.json({ status: "authorized" })
      }
    }
    throw new Error(`Consulta inesperada: ${init?.method ?? "GET"} ${url.pathname}`)
  })
  const issued: Array<[string, string, boolean]> = []
  const root = createRoot(document.getElementById("root")!)
  try {
    await act(async () => {
      root.render(createElement(ManualInvoiceEditor, {
        initial: null,
        onClose: () => undefined,
        onIssued: (id: string, message: string, ok: boolean) => { issued.push([id, message, ok]) },
      }))
    })
    await act(async () => { typeInto("Número de documento", "30111222") })
    await act(async () => { typeInto("Nombre o razón social", "Lucía Ñandú") })
    await act(async () => { button("Agregar concepto personalizado").click() })
    await act(async () => { typeInto("Descripción de la línea 1", "Instalación a domicilio") })
    await act(async () => { typeInto("Cantidad de la línea 1", "2") })
    await act(async () => { typeInto("Precio unitario de la línea 1", "1250") })
    await act(async () => { typeInto("Descuento de la línea 1", "100") })
    assert.match(document.body.textContent ?? "", /2\.400/)
    // Sin guardar no se puede emitir.
    assert.equal(button("Emitir Factura C").disabled, true)

    await act(async () => { button("Guardar borrador").click() })
    assert.equal(posts.length, 1)
    const draft = posts[0]
    assert.equal(draft.path, "/api/admin/manual-invoices")
    assert.match(draft.headers.get("Idempotency-Key") ?? "", /^manual-invoice-draft/)
    assert.equal(draft.body.total, undefined)
    assert.equal(draft.body.p_actor_id, undefined)
    assert.equal(draft.body.stock_effect, "consume")
    assert.deepEqual(draft.body.items, [{ kind: "custom", product_id: null, variant_id: null, description: "Instalación a domicilio", quantity: 2, unit_price: 1250, discount_amount: 100 }])
    assert.equal((draft.body.receiver as Record<string, unknown>).name, "Lucía Ñandú")
    assert.match(document.body.textContent ?? "", /Borrador guardado/)

    await act(async () => { button("Emitir Factura C").click() })
    assert.match(document.body.textContent ?? "", /no se puede modificar/)
    const confirm = button("Confirmar y emitir")
    await act(async () => { confirm.click(); confirm.click() })
    await act(async () => { releaseConfirm() })
    const confirms = posts.filter((post) => post.path.endsWith("/confirm"))
    assert.equal(confirms.length, 1, "doble click: una sola confirmación")
    assert.deepEqual(confirms[0].body, { expected_version: 3, expected_total: 2400 })
    assert.deepEqual(issued, [[INVOICE_ID, "Factura C autorizada por ARCA.", true]])
  } finally {
    await act(async () => root.unmount())
    session.mock.restore()
    fetchMock.mock.restore()
  }
})

test("editor: venta registrada que cambió desde el borrador -> recarga las ventas y permite guardar antes de emitir", async () => {
  const { createElement } = await import("react")
  const { createRoot } = await import("react-dom/client")
  const { supabase } = await import("../../../../lib/supabase/client")
  const { ManualInvoiceEditor } = await import("./manual-invoice-editor")
  const session = mock.method(supabase.auth, "getSession", async () => ({ data: { session: { access_token: "test-token" } }, error: null }))
  const SALE_ID = "30000000-0000-4000-8000-000000000001"
  let saleAmount = "20000.00"
  let salesReads = 0
  const writes: Array<{ method: string; path: string; body: Record<string, unknown> }> = []
  const invoice = {
    id: INVOICE_ID, invoice_code: 13, status: "draft", version: 4, sale_mode: "existing_sale", stock_effect: "none",
    sale_date: "2026-12-17", channel: "in_person", payment_method: "cash",
    total: "20000.00", subtotal: "20000.00", discount_total: "0.00",
    receiver_name: null, receiver_doc_type: 99, receiver_doc_number: 0, receiver_vat_condition: 5, include_address: false,
  }
  const fetchMock = mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost")
    if (url.pathname === "/api/admin/manual-invoices/external-sales") {
      salesReads += 1
      return Response.json({ sales: [{ id: SALE_ID, sale_number: 7, sale_date: "2026-12-16", quantity: 2, product_name: "Cámara Ñandú", customer_name: null, gross_amount: saleAmount }] })
    }
    if (init?.method === "POST" || init?.method === "PATCH") {
      writes.push({ method: init.method, path: url.pathname, body: JSON.parse(String(init.body)) as Record<string, unknown> })
      if (url.pathname.endsWith("/confirm")) {
        return Response.json({ error: "Alguna venta registrada cambió desde el borrador. Revisá el detalle y guardá los cambios antes de emitir." }, { status: 409 })
      }
      if (init.method === "PATCH") return Response.json({ invoice: { ...invoice, version: 5, total: "18000.00", subtotal: "18000.00" } })
    }
    throw new Error(`Consulta inesperada: ${init?.method ?? "GET"} ${url.pathname}`)
  })
  const root = createRoot(document.getElementById("root")!)
  try {
    await act(async () => {
      root.render(createElement(ManualInvoiceEditor, {
        initial: { invoice, items: [{ id: 1, position: 1, kind: "external_sale", external_sale_id: SALE_ID, description: "Cámara Ñandú", quantity: 2, unit_price: "10000.00", discount_amount: "0.00", line_total: "20000.00" }] } as never,
        onClose: () => undefined,
        onIssued: () => assert.fail("no debe emitirse"),
      }))
    })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)) })
    assert.equal(salesReads, 1)
    assert.equal(button("Guardar cambios").disabled, true, "sin cambios no hay nada que guardar")

    // Otro administrador corrige la venta; confirmar el borrador viejo es rechazado.
    saleAmount = "18000.00"
    await act(async () => { button("Emitir Factura C").click() })
    await act(async () => { button("Confirmar y emitir").click() })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)) })
    assert.match(document.body.textContent ?? "", /cambió desde el borrador/)
    assert.equal(salesReads, 2, "vuelve a leer las ventas registradas")
    assert.match(document.body.textContent ?? "", /18\.000/)
    assert.equal(button("Guardar cambios").disabled, false, "puede guardar para tomar los datos actuales")

    await act(async () => { button("Guardar cambios").click() })
    const patch = writes.find((write) => write.method === "PATCH")
    assert.ok(patch, "guarda el borrador")
    assert.deepEqual(patch.body.external_sale_ids, [SALE_ID])
    assert.equal(patch.body.expected_version, 4)
  } finally {
    await act(async () => root.unmount())
    session.mock.restore()
    fetchMock.mock.restore()
  }
})
