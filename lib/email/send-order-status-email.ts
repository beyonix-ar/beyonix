interface SendOrderStatusEmailPayload {
  to?: string | null
  subject: string
  html: string
}

/** Remitente y clave de Resend (una sola resolución para todos los correos). */
export function resolveResendSender(env: { readonly [key: string]: string | undefined } = process.env) {
  const apiKey = env.RESEND_API_KEY
  const from = env.STORE_EMAIL_FROM || env.RESEND_FROM_EMAIL || env.RESEND_EMAIL_FROM || env.EMAIL_FROM
  return apiKey && from ? { apiKey, from } : null
}

/** `true` sólo si Resend confirmó el envío (nunca lanza). */
export async function sendOrderStatusEmail({
  to,
  subject,
  html,
}: SendOrderStatusEmailPayload): Promise<boolean> {
  const sender = resolveResendSender()

  if (!sender || !to) {
    console.log("Email omitido: Resend no configurado o destinatario faltante")
    return false
  }

  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      signal: AbortSignal.timeout(10_000),
      headers: {
        Authorization: `Bearer ${sender.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: sender.from,
        to,
        subject,
        html,
      }),
    })

    if (!response.ok) {
      console.log("No se pudo enviar email de pedido", await response.text())
      return false
    }
    return true
  } catch (error) {
    console.log("Error enviando email de pedido", error)
    return false
  }
}
