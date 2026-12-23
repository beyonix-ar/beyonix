import assert from "node:assert/strict"
import test from "node:test"

import { createSharedRequests } from "./shared-requests.ts"

const waiting = () => {
  const signals: AbortSignal[] = [], finish: Array<(value: string) => void> = []
  const start = (signal: AbortSignal) => new Promise<string>((resolve, reject) => {
    signals.push(signal); finish.push(resolve)
    signal.addEventListener("abort", () => reject(signal.reason))
  })
  return { signals, finish, start }
}

test("un consumidor que se va no afecta a los demás", async () => {
  const requests = createSharedRequests<string>(), { signals, finish, start } = waiting(), one = new AbortController(), two = new AbortController()
  const a = requests.run("k", start, one.signal), b = requests.run("k", start, two.signal)
  one.abort()
  await assert.rejects(a, { name: "AbortError" })
  assert.deepEqual([signals.length, signals[0].aborted], [1, false])
  finish[0]("listo")
  assert.equal(await b, "listo")
  two.abort()
  assert.equal(signals[0].aborted, false, "terminada, ya no hay nada que cancelar")
})

test("sin nadie esperando se cancela, y el siguiente empieza una consulta nueva", async () => {
  const requests = createSharedRequests<string>(), { signals, finish, start } = waiting(), one = new AbortController()
  const a = requests.run("k", start, one.signal)
  one.abort()
  const b = requests.run("k", start, new AbortController().signal)
  await assert.rejects(a)
  assert.deepEqual(signals.map((signal) => signal.aborted), [true, false])
  finish[1]("nueva")
  assert.equal(await b, "nueva")
})

test("quien no puede cancelar la sostiene hasta el final", async () => {
  const requests = createSharedRequests<string>(), { signals, finish, start } = waiting(), one = new AbortController()
  const a = requests.run("k", start, one.signal), b = requests.run("k", start)
  one.abort()
  await assert.rejects(a)
  assert.equal(signals[0].aborted, false)
  finish[0]("listo")
  assert.equal(await b, "listo")
})

test("un error llega a todos, no queda guardado y una señal ya cancelada no inicia nada", async () => {
  const requests = createSharedRequests<string>()
  let calls = 0
  const fail = async () => { calls += 1; throw new Error("caída") }
  await Promise.all([assert.rejects(requests.run("k", fail), /caída/), assert.rejects(requests.run("k", fail, new AbortController().signal), /caída/)])
  assert.equal(calls, 1)
  await assert.rejects(requests.run("k", fail, AbortSignal.abort()), { name: "AbortError" })
  assert.equal(calls, 1)
})
