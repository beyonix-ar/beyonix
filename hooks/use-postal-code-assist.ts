"use client"

/**
 * Autocompletado y comprobación por código postal, compartidos por todos los
 * formularios de domicilio. Sólo reacciona a lo que hace la persona (escribir
 * el código, elegir provincia/localidad o enviar), nunca a cambios de estado:
 * por eso no puede entrar en un ciclo ni tocar un formulario precargado. Las
 * decisiones viven en `lib/validation/postal-code-lookup.ts`.
 *
 * Hay como máximo UNA comprobación en curso (`jobRef`). Cualquier cambio del
 * destino la cancela junto con el envío que la esperaba: una respuesta tardía
 * nunca modifica el formulario ni lo envía.
 */

import { useEffect, useRef, useState } from "react"

import { CheckoutCatalogError, getDestinationsByPostalCode, getPostalCodesForLocality } from "@/lib/andreani/checkout-quote-client"
import { normalizeArgentineLocationKey, normalizeArgentinePostalCode, normalizeArgentineProvinceKey } from "@/lib/validation/account-fields"
import { lookupIncludes, settlePostalCode, type PostalCodeLookup, type PostalCodeOutcome, type PostalDestination } from "@/lib/validation/postal-code-lookup"

/** Espera máxima de una comprobación, con todas sus consultas. */
export const POSTAL_LOOKUP_TIMEOUT_MS = 10_000

export interface PostalAssistState {
  postalCode: string
  loading: boolean
  /** Comprueba un domicilio completo que nadie está cambiando: lo ya cotizado sigue valiendo salvo que resulte incompatible. */
  stable?: boolean
  /** null mientras busca o si no se pudo consultar. */
  outcome: PostalCodeOutcome | null
  /** El catálogo no respondió (o tardó demasiado): no dice nada sobre el código. */
  failed: boolean
  /** La persona ya quiso enviar el formulario: sigue solo al terminar la búsqueda. */
  waiting?: boolean
  /** Intentos de envío frenados por la incompatibilidad que se está mostrando. */
  blocked?: number
  retry?: () => void
}

export interface PostalAddress extends PostalDestination { postalCode: string }

interface PostalCodeAssistOptions {
  /** Lo que hay ahora en el formulario. */
  read: () => PostalAddress
  /** Escribe provincia y localidad ("" = a completar) sin tocar el código postal. */
  apply: (destination: PostalDestination) => void
  /** Domicilio que no hace falta comprobar: el que ya estaba guardado o un código elegido entre los de la localidad. */
  trusted?: (address: PostalAddress) => boolean
}

const EMPTY: PostalDestination = { province: "", locality: "" }
const sameProvince = (left: string, right: string) => normalizeArgentineProvinceKey(left) === normalizeArgentineProvinceKey(right)
const sameLocality = (left: string, right: string) => normalizeArgentineLocationKey(left) === normalizeArgentineLocationKey(right)
const same = (left: PostalDestination, right: PostalDestination) => sameProvince(left.province, right.province) && sameLocality(left.locality, right.locality)
const isComplete = (value: string) => /^\d{4}$/.test(value)
export const postalAddressKey = ({ province, locality, postalCode }: PostalAddress) =>
  [normalizeArgentineProvinceKey(province), normalizeArgentineLocationKey(locality), normalizeArgentinePostalCode(postalCode)].join("|")

/** null: la localidad no está en el catálogo. Si no se pudo consultar, falla. */
async function localityCodes({ province, locality }: PostalDestination) {
  try {
    return (await getPostalCodesForLocality(province, locality)).postalCodes
  } catch (error) {
    if (error instanceof CheckoutCatalogError && error.reason === "invalid_request") return null
    throw error
  }
}

export function usePostalCodeAssist({ read, apply, trusted }: PostalCodeAssistOptions) {
  const [state, setState] = useState<PostalAssistState | null>(null)
  const lookupRef = useRef<PostalCodeLookup | null>(null)
  const jobRef = useRef<AbortController | null>(null)
  /** Lo que completó el código postal y nadie eligió: sólo eso se puede reemplazar. "" = elegido a mano. */
  const autoRef = useRef<PostalDestination>(EMPTY)
  /** Código escrito por la persona, no completado por la localidad. */
  const typedRef = useRef("")
  /** Última comprobación terminada y si impide enviar ese mismo domicilio. */
  const verdictRef = useRef<{ key: string; blocks: boolean } | null>(null)
  /** Envío que espera la comprobación en curso. */
  const resumeRef = useRef<(() => void) | null>(null)
  const latest = useRef({ read, apply })
  useEffect(() => { latest.current = { read, apply } })
  useEffect(() => () => jobRef.current?.abort(), [])

  // Después de dibujar el resultado, para que el envío lea el formulario ya actualizado.
  useEffect(() => {
    if (jobRef.current) return
    const resume = resumeRef.current
    resumeRef.current = null
    resume?.()
  }, [state])

  const invalidate = () => {
    jobRef.current?.abort()
    jobRef.current = null
    resumeRef.current = null
    verdictRef.current = null
  }

  /** Lo elegido por la persona. Con una localidad elegida, su provincia también lo está. */
  const chosenOf = (destination: PostalDestination): PostalDestination => {
    const auto = autoRef.current
    const locality = auto.locality && sameLocality(auto.locality, destination.locality) ? "" : destination.locality
    return { province: !locality && auto.province && sameProvince(auto.province, destination.province) ? "" : destination.province, locality }
  }

  const start = (postalCode: string, { province, locality }: PostalDestination, resume: (() => void) | null = null) => {
    invalidate()
    resumeRef.current = resume
    const job = new AbortController()
    jobRef.current = job
    const known = lookupRef.current?.postalCode === postalCode ? lookupRef.current : null
    lookupRef.current = known
    const destination = { province, locality }
    const chosen = chosenOf(destination)
    setState({ postalCode, loading: true, stable: resume !== null, outcome: null, failed: false, waiting: resume !== null })

    const settle = (next: PostalDestination, blocks: boolean, result: Pick<PostalAssistState, "outcome" | "failed">) => {
      verdictRef.current = { key: postalAddressKey({ ...next, postalCode }), blocks }
      if (!same(destination, next)) latest.current.apply(next)
      setState({ postalCode, loading: false, ...result })
    }
    const work = async () => {
      const lookup = known ?? await getDestinationsByPostalCode(postalCode, job.signal)
      return { lookup, outcome: await settlePostalCode(lookup, chosen, localityCodes) }
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { reject(new Error("POSTAL_LOOKUP_TIMEOUT")); job.abort() }, POSTAL_LOOKUP_TIMEOUT_MS)
    })
    Promise.race([work(), deadline]).finally(() => clearTimeout(timer)).then(({ lookup, outcome }) => {
      if (jobRef.current !== job) return
      jobRef.current = null
      lookupRef.current = lookup
      let next = destination
      if (outcome.kind === "fill" || outcome.kind === "choose") {
        next = outcome.kind === "fill" ? outcome.destination : { province: outcome.province || chosen.province, locality: "" }
        autoRef.current = { province: chosen.province ? "" : next.province, locality: next.locality }
      } else if (outcome.kind === "unknown") {
        // Lo que completó otro código no corresponde a éste.
        next = chosen
        autoRef.current = EMPTY
      }
      settle(next, outcome.kind === "conflict", { outcome, failed: false })
    }, () => {
      if (jobRef.current !== job) return
      jobRef.current = null
      // Sin respuesta no se envía solo: la persona ve el aviso y decide.
      resumeRef.current = null
      autoRef.current = EMPTY
      settle(chosen, false, { outcome: null, failed: true })
    })
  }

  /**
   * Para llamar al enviar. Devuelve true si por ahora NO hay que enviar:
   * porque se está comprobando el domicilio (repite el envío al terminar, una
   * sola vez) o porque se confirmó que el código postal no corresponde.
   */
  const resumeAfterLookup = (resume: () => void): boolean => {
    if (jobRef.current) {
      resumeRef.current = resume
      setState((current) => current && { ...current, waiting: true })
      return true
    }
    const address = read()
    const postalCode = normalizeArgentinePostalCode(address.postalCode)
    // Lo que falta lo marca la validación del formulario.
    if (!address.province.trim() || !address.locality.trim() || !isComplete(postalCode)) return false
    const verdict = verdictRef.current
    if (verdict?.key === postalAddressKey(address)) {
      if (verdict.blocks) setState((current) => current && { ...current, blocked: (current.blocked ?? 0) + 1 })
      return verdict.blocks
    }
    if (trusted?.(address)) return false
    start(postalCode, address, resume)
    return true
  }

  /** Al terminar de escribir la localidad a mano: comprueba el domicilio si quedó completo y es otro. */
  const verify = () => {
    const address = read()
    const postalCode = normalizeArgentinePostalCode(address.postalCode)
    if (jobRef.current || !address.province.trim() || !address.locality.trim() || !isComplete(postalCode)) return
    if (verdictRef.current?.key === postalAddressKey(address) || trusted?.(address)) return
    start(postalCode, address)
  }

  /** Cada cambio del código postal, completo o no. Sólo consulta con el código completo. */
  const typed = (value: string) => {
    const postalCode = normalizeArgentinePostalCode(value)
    if (!isComplete(postalCode)) {
      invalidate()
      typedRef.current = ""
      lookupRef.current = null
      setState(null)
      return
    }
    typedRef.current = postalCode
    start(postalCode, latest.current.read())
  }

  /**
   * La persona eligió provincia o localidad: se descarta lo que se estuviera
   * buscando para el destino anterior. Devuelve true si el código postal
   * escrito tiene que conservarse: porque es de ese destino, o porque se
   * escribió antes de elegirlo (ahí, si no coincide, se avisa).
   */
  const selected = (destination: PostalDestination, previous: PostalDestination): boolean => {
    const lookup = lookupRef.current, postalCode = typedRef.current
    const failed = state?.failed ? state : null
    invalidate()
    autoRef.current = EMPTY
    const replaced = Boolean(destination.locality ? previous.locality : previous.province)
    const discard = () => {
      typedRef.current = ""
      lookupRef.current = null
      setState(null)
      return false
    }
    if (!lookup) {
      if (!postalCode || replaced) return discard()
      if (failed) {
        // El catálogo ya falló: no se vuelve a esperar por cada campo. Se puede reintentar.
        verdictRef.current = { key: postalAddressKey({ ...destination, postalCode }), blocks: false }
        setState(failed)
      } else if (destination.locality) {
        start(postalCode, destination)
      } else {
        setState(null)
      }
      return true
    }
    const compatible = destination.locality
      ? lookupIncludes(lookup, destination)
      : lookup.provinces.some((province) => sameProvince(province, destination.province))
    if (!compatible && replaced) return discard()
    start(lookup.postalCode, destination)
    return true
  }

  /** Acepta uno de los destinos del código postal: es una elección, ya no se reemplaza sola. */
  const choose = (destination: PostalDestination) => {
    if (!state) return
    invalidate()
    autoRef.current = EMPTY
    verdictRef.current = { key: postalAddressKey({ ...destination, postalCode: state.postalCode }), blocks: false }
    latest.current.apply(destination)
    setState({ postalCode: state.postalCode, loading: false, outcome: { kind: "ok" }, failed: false })
  }

  /** Olvida lo buscado (destino escrito a mano, otro código elegido de la lista). Al enviar se comprueba de nuevo. */
  const reset = () => {
    invalidate()
    lookupRef.current = null
    typedRef.current = ""
    autoRef.current = EMPTY
    setState(null)
  }

  /** El catálogo ya confirmó este destino con su código postal: no hace falta volver a consultarlo. */
  const confirms = (destination: PostalDestination, postalCode: string) =>
    lookupRef.current?.postalCode === normalizeArgentinePostalCode(postalCode) && lookupIncludes(lookupRef.current, destination)

  /** Todavía no se sabe a qué destino corresponde el código, o se sabe que no es el escrito: no hay nada para cotizar. */
  const unsettled = state !== null && ((state.loading && !state.stable) || state.outcome?.kind === "conflict" || state.outcome?.kind === "choose")

  return {
    state: state?.failed ? { ...state, retry: () => start(state.postalCode, latest.current.read()) } : state,
    unsettled, verify, typed, selected, choose, reset, confirms, resumeAfterLookup,
  }
}

export type PostalCodeAssist = ReturnType<typeof usePostalCodeAssist>
