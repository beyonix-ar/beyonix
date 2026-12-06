import { resolveResendSender } from "./send-order-status-email.ts"

export interface EmailAttachment {
  filename: string
  content: Uint8Array
}

export interface EmailWithAttachmentPayload {
  to: string
  subject: string
  html: string
  attachment: EmailAttachment
  /**
   * Clave de idempotencia del proveedor: el mismo valor con el MISMO contenido
   * dentro de su ventana (24 h en Resend) devuelve el envío original en lugar
   * de duplicarlo. Con otro contenido el proveedor responde 409.
   */
  idempotencyKey: string
}

/**
 * - retry: transitorio, se reintenta con la misma clave y el mismo contenido.
 * - rejected: rechazo confirmado; el correo no se envió.
 * - conflict: la clave ya se usó con otro contenido; el original pudo haberse
 *   enviado. Nunca se reintenta solo: requiere revisión.
 * `uncertain`: el pedido pudo haber llegado al proveedor sin confirmación.
 */
export type EmailSendFailureKind = "retry" | "rejected" | "conflict"

export type EmailSendResult =
  | { ok: true; messageId: string | null }
  | { ok: false; kind: EmailSendFailureKind; uncertain: boolean; error: string }

type FetchLike = (input: string, init: RequestInit) => Promise<Response>

async function providerErrorName(response: Response) {
  const body = (await response.json().catch(() => null)) as { name?: unknown } | null
  return typeof body?.name === "string" ? body.name : null
}

/**
 * Envío por Resend con un adjunto. Nunca lanza: clasifica el resultado para
 * que quien llama decida. El mensaje de error no incluye el destinatario ni
 * el contenido.
 */
export async function sendEmailWithAttachment(
  payload: EmailWithAttachmentPayload,
  {
    fetchImpl = fetch,
    env = process.env,
    timeoutMs = 20_000,
  }: { fetchImpl?: FetchLike; env?: { readonly [key: string]: string | undefined }; timeoutMs?: number } = {},
): Promise<EmailSendResult> {
  const sender = resolveResendSender(env)
  if (!sender) {
    return { ok: false, kind: "rejected", uncertain: false, error: "El correo saliente no está configurado." }
  }

  let response: Response
  try {
    response = await fetchImpl("https://api.resend.com/emails", {
      method: "POST",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        Authorization: `Bearer ${sender.apiKey}`,
        "Content-Type": "application/json",
        "Idempotency-Key": payload.idempotencyKey,
      },
      body: JSON.stringify({
        from: sender.from,
        to: payload.to,
        subject: payload.subject,
        html: payload.html,
        attachments: [
          {
            filename: payload.attachment.filename,
            content: Buffer.from(payload.attachment.content).toString("base64"),
          },
        ],
      }),
    })
  } catch (error) {
    // Sin respuesta: el proveedor pudo haberlo aceptado.
    const timeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")
    return {
      ok: false,
      kind: "retry",
      uncertain: true,
      error: timeout ? "El proveedor de correo no respondió a tiempo." : "No se pudo contactar al proveedor de correo.",
    }
  }

  if (response.ok) {
    const body = (await response.json().catch(() => null)) as { id?: unknown } | null
    return { ok: true, messageId: typeof body?.id === "string" ? body.id : null }
  }
  const status = `El proveedor de correo respondió ${response.status}.`
  if (response.status === 409) {
    // concurrent_idempotent_requests: la misma clave sigue en proceso; se
    // reintenta igual. Cualquier otro 409 (invalid_idempotent_request): la
    // clave ya se usó con otro contenido -> revisión, nunca reenvío.
    return (await providerErrorName(response)) === "concurrent_idempotent_requests"
      ? { ok: false, kind: "retry", uncertain: true, error: `${status} Envío en curso con la misma clave.` }
      : { ok: false, kind: "conflict", uncertain: true, error: `${status} La clave de idempotencia ya se usó con otro contenido.` }
  }
  // 429: el proveedor no procesó el pedido. 5xx: pudo haberlo procesado.
  if (response.status === 429) return { ok: false, kind: "retry", uncertain: false, error: status }
  if (response.status >= 500) return { ok: false, kind: "retry", uncertain: true, error: status }
  return { ok: false, kind: "rejected", uncertain: false, error: status }
}
