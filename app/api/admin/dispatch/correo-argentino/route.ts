import { requireAdmin, requireOperator } from "@/app/api/admin/clientes/_auth"
import { DISPATCH_TEST_ORDER_ERROR } from "@/lib/admin/dispatch"
import {
  confirmCorreoArgentinoImport,
  CorreoArgentinoDispatchError,
  importCorreoArgentinoDispatchOrder,
  loadCorreoArgentinoDispatch,
  parseCorreoArgentinoExceptionsPage,
  registerCorreoArgentinoTracking,
  releaseCorreoArgentinoImport,
} from "@/lib/correo-argentino/dispatch"

// Despacho Correo Argentino (MiCorreo). Lo ven los operadores; importar,
// reconciliar y registrar seguimiento lo hace sólo Admin, porque cada
// operación compromete un envío en la cuenta de Correo Argentino.
const NO_STORE = { "Cache-Control": "no-store" }
const ACTIONS = new Set(["import", "confirm", "release", "tracking"])

export async function GET(request: Request) {
  const auth = await requireOperator(request)
  if ("error" in auth) return auth.error
  try {
    const exceptionsPage = parseCorreoArgentinoExceptionsPage(new URL(request.url).searchParams.get("exceptionsPage"))
    return Response.json(await loadCorreoArgentinoDispatch(auth.admin, exceptionsPage), { headers: NO_STORE })
  } catch {
    return Response.json({ error: "No se pudieron cargar los envíos de Correo Argentino." }, { status: 500, headers: NO_STORE })
  }
}

function optionalText(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : null
}

export async function POST(request: Request) {
  const auth = await requireAdmin(request)
  if ("error" in auth) return auth.error

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
  const orderId = Number(body?.orderId)
  const action = body?.action
  if (!Number.isSafeInteger(orderId) || orderId <= 0 || typeof action !== "string" || !ACTIONS.has(action)) {
    return Response.json({ error: "La acción de Correo Argentino no es válida." }, { status: 400, headers: NO_STORE })
  }

  const testOrder = await auth.admin.from("ordenes").select("test_order_at").eq("id", orderId).maybeSingle()
  if (testOrder.error) return Response.json({ error: "No se pudo verificar el pedido." }, { status: 500, headers: NO_STORE })
  if (testOrder.data?.test_order_at) return Response.json({ error: DISPATCH_TEST_ORDER_ERROR }, { status: 409, headers: NO_STORE })

  const actorId = auth.profile.id
  const note = optionalText(body?.note) ?? ""
  const trackingNumber = optionalText(body?.trackingNumber)
  try {
    if (action === "import") {
      const result = await importCorreoArgentinoDispatchOrder(auth.admin, orderId, actorId)
      return Response.json({ result }, { headers: NO_STORE })
    }
    if (action === "confirm") {
      return Response.json({ status: await confirmCorreoArgentinoImport(auth.admin, orderId, actorId, note, trackingNumber) }, { headers: NO_STORE })
    }
    if (action === "release") {
      return Response.json({ status: await releaseCorreoArgentinoImport(auth.admin, orderId, actorId, note) }, { headers: NO_STORE })
    }
    if (!trackingNumber) return Response.json({ error: "Ingresá el número de seguimiento de MiCorreo." }, { status: 422, headers: NO_STORE })
    return Response.json({ trackingNumber: await registerCorreoArgentinoTracking(auth.admin, orderId, actorId, trackingNumber) }, { headers: NO_STORE })
  } catch (error) {
    if (error instanceof CorreoArgentinoDispatchError) {
      return Response.json({ error: error.message }, { status: error.status, headers: NO_STORE })
    }
    console.error("CORREO_ARGENTINO_DISPATCH_ACTION_FAILED", { action, orderId })
    return Response.json({ error: "No se pudo completar la operación." }, { status: 500, headers: NO_STORE })
  }
}
