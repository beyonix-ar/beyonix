import "server-only"

import { randomUUID } from "node:crypto"

import type { CheckoutShippingProvider } from "./checkout-shipping-options.ts"

/**
 * Seguimiento técnico de cada cotización, para saber en qué paso falló o se
 * demoró un operador. Sólo registra lo declarado en `QuoteTraceRecord`: nunca
 * el pedido, la respuesta ni el mensaje del proveedor, que pueden incluir
 * datos personales o credenciales.
 */
export type QuoteStage = "settings" | "destination" | "branches" | "authentication" | "cart" | "tariff"

export interface QuoteTraceRecord {
  correlationId: string
  carrier: CheckoutShippingProvider
  /** Primer paso que falló; si no falló ninguno, null. */
  stage: QuoteStage | null
  /** Duración de cada paso terminado, en ms. */
  stagesMs: Partial<Record<QuoteStage, number>>
  durationMs: number
  timedOut: boolean
  cancelled: boolean
  /** Resultado para el comprador: quoted, no_coverage, timeout, unavailable… */
  classification: string
  /** Código HTTP que devolvió el proveedor, si llegó a responder. */
  httpStatus: number | null
}

export const QUOTE_ID_HEADER = "X-Quote-Id"
export const newQuoteId = () => randomUUID()

/** Mira cómo termina un paso sin cambiar su resultado ni su error. */
export type ObserveStage = (stage: QuoteStage, work: Promise<unknown>) => void

export function startQuoteTrace(carrier: CheckoutShippingProvider, correlationId: string, log: (record: QuoteTraceRecord) => void = (record) => console.info("SHIPPING_QUOTE_TRACE", record)) {
  const startedAt = performance.now()
  const elapsed = () => Math.round(performance.now() - startedAt)
  const stagesMs: QuoteTraceRecord["stagesMs"] = {}
  let failed: QuoteStage | null = null
  let finished = false
  const observe: ObserveStage = (stage, work) => {
    const from = performance.now()
    const done = () => { stagesMs[stage] = Math.round(performance.now() - from) }
    work.then(done, () => { done(); if (!finished) failed ??= stage })
  }
  const finish = (classification: string, error?: unknown) => {
    if (finished) return
    finished = true
    const status: unknown = typeof error === "object" && error !== null ? Reflect.get(error, "status") : null
    log({
      correlationId, carrier, stage: error === undefined ? null : failed, stagesMs: { ...stagesMs }, durationMs: elapsed(),
      timedOut: classification === "timeout", cancelled: classification === "cancelled", classification,
      httpStatus: typeof status === "number" ? status : null,
    })
  }
  return { observe, finish }
}
