import { authorizeCorreoSimulator, NO_STORE, searchCatalog } from "@/lib/correo-argentino/simulator/server"

export const runtime = "nodejs"

/** Búsqueda de productos reales (sólo lectura) con precio y datos logísticos. */
export async function GET(request: Request) {
  const auth = await authorizeCorreoSimulator(request)
  if ("error" in auth) return auth.error
  try {
    const params = new URL(request.url).searchParams
    // all=1: revisión centralizada de cuidados (tope fijo, no lo elige el navegador).
    const products = await searchCatalog(auth.admin, params.get("q") ?? "", params.get("all") === "1" ? 500 : 20)
    return Response.json({ products }, { headers: NO_STORE })
  } catch {
    return Response.json({ error: "No se pudo buscar en el catálogo." }, { status: 500, headers: NO_STORE })
  }
}
