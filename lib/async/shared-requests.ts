/**
 * Consultas en curso compartidas por clave, con cancelación por consumidor:
 * cada uno puede irse (su promesa se rechaza enseguida) sin afectar al resto,
 * y la consulta real sólo se cancela cuando ya nadie la espera. Quien no pasa
 * `signal` la espera hasta el final.
 */
export function createSharedRequests<T>() {
  const entries = new Map<string, { controller: AbortController; promise: Promise<T>; consumers: number }>()

  async function run(key: string, start: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted()
    let entry = entries.get(key)
    if (!entry) {
      const controller = new AbortController()
      const created = { controller, promise: start(controller.signal), consumers: 0 }
      const settle = () => { if (entries.get(key) === created) entries.delete(key) }
      created.promise.then(settle, settle)
      entries.set(key, created)
      entry = created
    }
    const shared = entry
    if (!signal) {
      shared.consumers = Number.POSITIVE_INFINITY
      return shared.promise
    }
    shared.consumers += 1
    return new Promise<T>((resolve, reject) => {
      const leave = () => {
        shared.consumers -= 1
        if (shared.consumers === 0) {
          // Quien llegue después empieza una consulta nueva, no hereda la cancelada.
          if (entries.get(key) === shared) entries.delete(key)
          shared.controller.abort()
        }
        reject(signal.reason)
      }
      signal.addEventListener("abort", leave, { once: true })
      const done = () => signal.removeEventListener("abort", leave)
      shared.promise.then((value) => { done(); resolve(value) }, (error) => { done(); reject(error) })
    })
  }

  return { run, clear: () => entries.clear() }
}
