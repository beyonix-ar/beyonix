import type { QuoteResponse } from "@/lib/correo-argentino/simulator/api-types"
import { quoteEvidence } from "@/lib/correo-argentino/simulator/evidence"
import { parseQuoteRequest } from "@/lib/correo-argentino/simulator/request"
import {
  authorizeCorreoSimulator,
  badRequest,
  NO_STORE,
  readJsonBody,
  runServerQuote,
} from "@/lib/correo-argentino/simulator/server"

export const runtime = "nodejs"

/**
 * Cotización efímera (no se guarda). Admite borradores para previsualizar;
 * guardar en el historial exige una versión publicada. Sin llamadas externas.
 */
export async function POST(request: Request) {
  const auth = await authorizeCorreoSimulator(request)
  if ("error" in auth) return auth.error

  let parsed: ReturnType<typeof parseQuoteRequest>
  try {
    parsed = parseQuoteRequest(await readJsonBody(request))
  } catch (error) {
    return badRequest(error) ?? Response.json({ error: "Solicitud inválida." }, { status: 400, headers: NO_STORE })
  }

  try {
    const quote = await runServerQuote(auth.admin, parsed)
    if (!quote.ok) return quote.response
    const body: QuoteResponse = {
      result: quote.result,
      tariff: { id: quote.tariff.id, status: quote.tariff.status, versionNumber: quote.tariff.versionNumber, name: quote.tariff.name },
      quoteDate: quote.quoteDate,
      evidence: quoteEvidence(quote.tariff.document, quote.input.destination, quote.result),
    }
    return Response.json(body, { headers: NO_STORE })
  } catch (error) {
    console.error("CORREO_SIM_QUOTE_FAILED", { message: error instanceof Error ? error.message : "unknown" })
    return Response.json({ error: "No se pudo calcular la simulación." }, { status: 500, headers: NO_STORE })
  }
}
