"use client"

/**
 * Selector Provincia -> Localidad -> Código postal reutilizable fuera de
 * Checkout (hoy: registro en `app/login/page.tsx`). Deliberadamente NO
 * reimplementa la resolución territorial: delega en las mismas funciones
 * compartidas que usa `app/checkout/page.tsx`
 * (`lib/andreani/checkout-quote-client.ts`, que a su vez cachea contra
 * `/api/andreani/destinos` -- Georef + catálogo de Andreani), así que ambos
 * flujos quedan atados a una única fuente de verdad territorial y no pueden
 * divergir en qué provincia/localidad/CP se consideran válidos.
 *
 * Es un subconjunto intencional del efecto de Checkout: no conoce cotización
 * de envío ni compone una dirección completa (eso es responsabilidad de
 * quien consuma el hook), sólo resuelve el trío provincia/localidad/CP con
 * el mismo comportamiento (caché, fallback manual, canonicalización).
 */

import { useEffect, useMemo, useRef, useState } from "react"

import {
  ARGENTINA_PROVINCES,
  normalizeArgentineLocality,
} from "@/lib/validation/account-fields"
import {
  findCanonicalLocality,
  getLocalitiesForProvince,
  getPostalCodesForLocality,
  peekLocalitiesForProvince,
  peekPostalCodesForLocality,
  resolvePostalCodeFromCatalog,
  type CheckoutLocalityOption,
  type CheckoutPostalCodeResult,
} from "@/lib/andreani/checkout-quote-client"
import { getPublicErrorMessage } from "@/lib/public-error-message"
import { homonymDetail } from "@/lib/validation/locality-search"
import { postalAddressKey, usePostalCodeAssist } from "@/hooks/use-postal-code-assist"

export interface TerritorialSelectOption {
  value: string
  label: string
  detail?: string
}

export const localityToSelectOption = ({ name, departments }: CheckoutLocalityOption): TerritorialSelectOption =>
  ({ value: name, label: name, detail: homonymDetail(departments) })

export const TERRITORIAL_PROVINCE_OPTIONS: TerritorialSelectOption[] =
  ARGENTINA_PROVINCES.map((province) => {
    const value = province.toLocaleUpperCase("es-AR")
    return { value, label: value }
  })

export interface TerritorialSelectorInitialValue {
  province?: string
  locality?: string
  postalCode?: string
}

export function useTerritorialSelector(
  initial?: TerritorialSelectorInitialValue,
) {
  // Sólo se lee en el primer render (mismo contrato que useState): sirve
  // para hidratar el selector con datos históricos ya guardados (ver
  // components/account/profile-sections.tsx MisDatos), nunca para
  // resincronizar en caliente si el valor inicial cambia después.
  const [province, setProvinceValue] = useState(initial?.province ?? "")
  const [locality, setLocalityValue] = useState(initial?.locality ?? "")
  const [postalCode, setPostalCodeValue] = useState(
    initial?.postalCode ?? "",
  )

  const provinceRef = useRef(province)
  const localityRef = useRef(locality)
  const postalCodeRef = useRef(postalCode)

  const setProvince = (value: string) => {
    provinceRef.current = value
    setProvinceValue(value)
  }
  const setLocality = (value: string) => {
    localityRef.current = value
    setLocalityValue(value)
  }
  const setPostalCode = (value: string) => {
    postalCodeRef.current = value
    setPostalCodeValue(value)
  }

  const [localityOptions, setLocalityOptions] = useState<
    CheckoutLocalityOption[]
  >([])
  const [localitiesLoading, setLocalitiesLoading] = useState(false)
  const [localityLoadError, setLocalityLoadError] = useState("")

  const [postalCodeOptions, setPostalCodeOptions] = useState<string[]>([])
  const [postalCodesLoading, setPostalCodesLoading] = useState(false)
  const [postalCodeLoadError, setPostalCodeLoadError] = useState("")
  const [postalCodeRetryNonce, setPostalCodeRetryNonce] = useState(0)
  /** Localidad cuyo catálogo de códigos postales ya respondió. */
  const [postalCodesLoadedFor, setPostalCodesLoadedFor] = useState("")

  const [manualLocalityMode, setManualLocalityMode] = useState(false)

  /** Domicilio con el que llegó el formulario: mientras no se cambie, no se vuelve a comprobar. */
  const [initialKey] = useState(() => postalAddressKey({ province, locality, postalCode }))
  const assist = usePostalCodeAssist({
    read: () => ({ province: provinceRef.current, locality: localityRef.current, postalCode: postalCodeRef.current }),
    trusted: (address) => postalAddressKey(address) === initialKey ||
      (postalCodesLoadedFor === address.locality.trim() && postalCodeOptions.includes(address.postalCode)),
    apply: (destination) => {
      setLocalityLoadError("")
      setPostalCodeOptions([])
      setPostalCodeLoadError("")
      setManualLocalityMode(false)
      setProvince(destination.province.toLocaleUpperCase("es-AR"))
      setLocality(normalizeArgentineLocality(destination.locality))
    },
  })
  const { confirms } = assist
  const confirmsRef = useRef(confirms)
  useEffect(() => { confirmsRef.current = confirms })

  /** false mientras el formulario sigue como llegó (precargado). */
  const editedRef = useRef(false)
  /** La persona vació el código postal: no se le vuelve a completar solo. */
  const clearedRef = useRef(false)
  const localityRequestIdRef = useRef(0)
  const postalCodeRequestIdRef = useRef(0)

  // Provincia -> catálogo de localidades.
  useEffect(() => {
    const currentProvince = province.trim()
    if (!currentProvince) {
      setLocalityOptions([])
      setLocalitiesLoading(false)
      setLocalityLoadError("")
      return
    }
    if (manualLocalityMode) {
      setLocalitiesLoading(false)
      return
    }

    const requestId = ++localityRequestIdRef.current
    const isStale = () => localityRequestIdRef.current !== requestId

    const applyLocalities = (localities: CheckoutLocalityOption[]) => {
      setLocalityOptions(localities)

      const prevLocality = localityRef.current
      if (!prevLocality) return

      const canonical = findCanonicalLocality(localities, prevLocality)

      if (!canonical) {
        // Valor existente (por ejemplo, histórico) que no aparece en el
        // catálogo de esta provincia -- nunca se pisa en silencio: se
        // conserva tal cual estaba y pasa a modo manual (mismo criterio que
        // enableManualLocality, pero sin vaciar el valor).
        setManualLocalityMode(true)
        setLocalityLoadError("")
        setLocalitiesLoading(false)
        return
      }

      if (canonical.name !== prevLocality) {
        setLocality(canonical.name)
      }
    }

    const cached = peekLocalitiesForProvince(currentProvince)
    if (cached) {
      setLocalityLoadError("")
      applyLocalities(cached)
      setLocalitiesLoading(false)
      return
    }

    setLocalitiesLoading(true)
    setLocalityLoadError("")
    getLocalitiesForProvince(currentProvince)
      .then((localities) => {
        if (isStale()) return
        setLocalityLoadError("")
        applyLocalities(localities)
      })
      .catch(() => {
        if (isStale()) return
        setLocalityOptions([])
        setLocalityLoadError(
          "No pudimos cargar las localidades. Intentá nuevamente.",
        )
      })
      .finally(() => {
        if (!isStale()) setLocalitiesLoading(false)
      })
  }, [province, manualLocalityMode])

  // Provincia + localidad -> catálogo de códigos postales.
  useEffect(() => {
    const currentProvince = province.trim()
    const currentLocality = locality.trim()
    if (!currentProvince || !currentLocality) {
      setPostalCodeOptions([])
      setPostalCodesLoading(false)
      setPostalCodeLoadError("")
      return
    }
    const requestId = ++postalCodeRequestIdRef.current
    const known = postalCodeRef.current && (
      confirmsRef.current({ province: currentProvince, locality: currentLocality }, postalCodeRef.current) || !editedRef.current
    )
    if (manualLocalityMode || known) {
      // Precargado o confirmado por el código postal: no hace falta traer los
      // demás (CABA tarda 15-20 s). Se piden si la persona lo borra.
      setPostalCodesLoading(false)
      return
    }
    const isStale = () => postalCodeRequestIdRef.current !== requestId

    const applyPostalCodes = (result: CheckoutPostalCodeResult) => {
      const postalCodes = result.postalCodes.filter((code) =>
        /^\d{4}$/.test(code),
      )
      setPostalCodeOptions(postalCodes)
      setPostalCodesLoadedFor(currentLocality)

      const canonicalLocality = normalizeArgentineLocality(result.locality)
      if (canonicalLocality !== localityRef.current) setLocality(canonicalLocality)
      // Un código postal ya escrito (o histórico) nunca se pisa en silencio.
      if (!postalCodeRef.current && !clearedRef.current) setPostalCode(resolvePostalCodeFromCatalog(postalCodes, ""))
    }

    const cached = peekPostalCodesForLocality(currentProvince, currentLocality)
    if (cached) {
      setPostalCodeLoadError("")
      applyPostalCodes(cached)
      setPostalCodesLoading(false)
      return
    }

    setPostalCodesLoading(true)
    setPostalCodeLoadError("")
    getPostalCodesForLocality(currentProvince, currentLocality)
      .then((result) => {
        if (isStale()) return
        setPostalCodeLoadError("")
        applyPostalCodes(result)
      })
      .catch((error: unknown) => {
        if (isStale()) return
        setPostalCodeOptions([])
        setPostalCodeLoadError(
          getPublicErrorMessage(error, "No pudimos cargar los códigos postales."),
        )
      })
      .finally(() => {
        if (!isStale()) setPostalCodesLoading(false)
      })
  }, [
    postalCodeRetryNonce,
    province,
    locality,
    manualLocalityMode,
  ])

  const handleProvinceChange = (value: string) => {
    const normalizedValue = value.toLocaleUpperCase("es-AR")
    const previous = { province: provinceRef.current, locality: localityRef.current }

    setLocalityOptions([])
    setLocalityLoadError("")
    setPostalCodeOptions([])
    setPostalCodeLoadError("")
    setManualLocalityMode(false)
    editedRef.current = true
    clearedRef.current = false

    setProvince(normalizedValue)
    setLocality("")
    if (!assist.selected({ province: normalizedValue, locality: "" }, previous)) setPostalCode("")
  }

  const handleLocalityChange = (value: string) => {
    const normalizedValue = normalizeArgentineLocality(value)
    const previous = { province: provinceRef.current, locality: localityRef.current }

    setPostalCodeOptions([])
    setPostalCodeLoadError("")
    editedRef.current = true
    clearedRef.current = false

    setLocality(normalizedValue)
    if (!assist.selected({ province: provinceRef.current, locality: normalizedValue }, previous)) setPostalCode("")
  }

  /** Código postal escrito: al completarse, busca su provincia y localidad. */
  const handlePostalCodeChange = (value: string) => {
    editedRef.current = true
    clearedRef.current = value === ""
    setPostalCode(value)
    assist.typed(value)
    // Sin código, se ofrecen los de la localidad.
    if (value === "" && postalCodeOptions.length === 0) setPostalCodeRetryNonce((current) => current + 1)
  }

  /** Código postal elegido entre los de la localidad: ya es compatible. */
  const handlePostalCodeSelect = (value: string) => {
    setPostalCode(value)
    assist.reset()
  }

  const handleManualLocalityChange = (value: string) => {
    setLocality(value)
    assist.reset()
  }

  const enableManualLocality = () => {
    assist.reset()
    setManualLocalityMode(true)
    setLocalityLoadError("")
    setLocalitiesLoading(false)
    setLocalityOptions([])
    setPostalCodesLoading(false)
    setPostalCodeOptions([])
    setPostalCodeLoadError("")
  }

  const disableManualLocality = () => {
    assist.reset()
    setManualLocalityMode(false)
    setLocality("")
    setPostalCode("")
  }

  const retryPostalCodes = () => {
    setPostalCodeRetryNonce((current) => current + 1)
  }

  const localitySelectOptions = useMemo(
    () => localityOptions.map(localityToSelectOption),
    [localityOptions],
  )

  // Sólo para el resultado real de cero CP -- si la request falló,
  // `postalCodeLoadError` lo intercepta antes (mismo criterio que Checkout).
  const noPostalCodes =
    !manualLocalityMode &&
    Boolean(locality) &&
    postalCodesLoadedFor === locality.trim() &&
    !postalCodesLoading &&
    !postalCodeLoadError &&
    !postalCode &&
    postalCodeOptions.length === 0

  return {
    province,
    locality,
    postalCode,
    provinceOptions: TERRITORIAL_PROVINCE_OPTIONS,
    localityOptions: localitySelectOptions,
    postalCodeOptions,
    localitiesLoading,
    localityLoadError,
    postalCodesLoading,
    postalCodeLoadError,
    manualLocalityMode,
    noPostalCodes,
    postalAssist: assist.state,
    choosePostalDestination: assist.choose,
    resumeAfterPostalLookup: assist.resumeAfterLookup,
    handleProvinceChange,
    handleLocalityChange,
    handlePostalCodeChange,
    handlePostalCodeSelect,
    enableManualLocality,
    disableManualLocality,
    retryPostalCodes,
    setLocality: handleManualLocalityChange,
  }
}

export type TerritorialSelector = ReturnType<typeof useTerritorialSelector>
