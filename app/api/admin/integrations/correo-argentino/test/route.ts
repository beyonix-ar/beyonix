import { requireInternalUser } from "@/lib/auth/admin-api"
import { testCorreoArgentinoConnection } from "@/lib/correo-argentino/client"
import { testPaqarConnection } from "@/lib/correo-argentino/paqar-client"

export const dynamic = "force-dynamic"

const NO_STORE = { "Cache-Control": "no-store" }
const MANAGE_ROLES = ["admin", "super_admin"] as const

type TestResult = Awaited<ReturnType<typeof testCorreoArgentinoConnection>> | Awaited<ReturnType<typeof testPaqarConnection>>

// Una prueba en curso por integración se comparte: varios clics no multiplican pedidos.
const pendingTests = new Map<"micorreo" | "paqar", Promise<TestResult>>()

/**
 * ?integration=micorreo (por defecto): token + sucursales.
 * ?integration=paqar: GET /auth. Ninguna crea envíos.
 */
export async function POST(request: Request) {
  const auth = await requireInternalUser(request, [...MANAGE_ROLES])
  if ("error" in auth) return auth.error
  const integration = new URL(request.url).searchParams.get("integration") === "paqar" ? "paqar" : "micorreo"
  let pending = pendingTests.get(integration)
  if (!pending) {
    pending = (integration === "paqar" ? testPaqarConnection() : testCorreoArgentinoConnection()).finally(() => {
      pendingTests.delete(integration)
    })
    pendingTests.set(integration, pending)
  }
  const result = await pending
  return Response.json(result, { status: result.status === "success" ? 200 : 502, headers: NO_STORE })
}
