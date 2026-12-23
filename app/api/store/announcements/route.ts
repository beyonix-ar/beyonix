import { getAnnouncementBar } from "@/lib/announcements/announcements-server"
import { getStorefrontFlags } from "@/lib/shipping/multicarrier/flags"

export const dynamic = "force-dynamic"

/** Barra de anuncios vigente (null = nada para mostrar). */
export async function GET() {
  const headers = { "Cache-Control": "no-store" }
  if (!getStorefrontFlags().announcementBar) return Response.json({ error: "No encontrado." }, { status: 404, headers })
  return Response.json({ bar: await getAnnouncementBar() }, { headers })
}
