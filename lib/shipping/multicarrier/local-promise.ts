import { localDeliveryPromise, sameDayCutoff, toLocalClock, type LocalDeliverySchedule } from "../local-delivery-schedule.ts"

/**
 * Plazo de Envío BEYONIX para el navegador (reglas puras). El vencimiento de
 * "podrías recibirlo hoy" es un instante absoluto acompañado por la hora del
 * servidor: quien lo muestra descuenta lo que tardó en recibirlo, así una
 * respuesta demorada o guardada nunca reinicia la ventana.
 */
export interface PublicLocalPromise {
  usual: string
  /** `usual` da fechas estimadas porque una suspensión corre el plazo habitual. */
  shifted: boolean
  sameDay: string | null
  /** ISO; null si hoy no es posible. */
  sameDayExpiresAt: string | null
  serverNow: string
  minDays: number
  maxDays: number
}

/** Instante de esa hora de pared en Argentina (sin horario de verano). */
export const argentinaInstant = (date: string, time: string) => new Date(`${date}T${time}:00-03:00`)

export function toPublicLocalPromise(schedule: LocalDeliverySchedule, now: Date): PublicLocalPromise | null {
  const promise = localDeliveryPromise(schedule, now)
  if (!promise) return null
  const { date } = toLocalClock(now)
  const cutoff = promise.sameDay ? sameDayCutoff(schedule, date) : null
  return {
    usual: promise.usual, shifted: promise.shifted, sameDay: promise.sameDay,
    sameDayExpiresAt: cutoff ? argentinaInstant(date, cutoff).toISOString() : null,
    serverNow: now.toISOString(),
    minDays: promise.minBusinessDays, maxDays: promise.maxBusinessDays,
  }
}

/** Momento en que se PIDIÓ el dato, en los dos relojes del dispositivo. */
export interface RequestAnchor { wall: number; monotonic: number }

/**
 * Milisegundos que le quedan a un vencimiento del servidor. Usa el mayor de
 * los dos relojes: el monótono puede detenerse con el equipo suspendido y el
 * de pared puede atrasarse. Ante la duda vence antes, nunca después.
 */
export function remainingMs(expiresAt: string, serverNow: string, anchor: RequestAnchor, now: RequestAnchor): number {
  const elapsed = Math.max(0, now.wall - anchor.wall, now.monotonic - anchor.monotonic)
  return Date.parse(expiresAt) - Date.parse(serverNow) - elapsed
}
