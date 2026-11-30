"use client"
// @refresh reset

import { Suspense, useCallback, useEffect, useRef, useState } from "react"
import type { InputHTMLAttributes } from "react"
import Link from "next/link"
import { useRouter, useSearchParams } from "next/navigation"
import {
  ArrowLeft,
  BadgeCheck,
  Check,
  CheckCircle2,
  Eye,
  EyeOff,
  Loader2,
  LockKeyhole,
  PackageCheck,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  UserRoundPlus,
} from "lucide-react"

import { AccountThemeToggle } from "@/components/account/account-theme-toggle"
import { BeyonixLogoLink } from "@/components/beyonix-logo-link"
import { ArgentinaPhoneInput } from "@/components/phone/argentina-phone-input"
import { PasswordRequirements } from "@/components/password-requirements"
import { GeographicSelect } from "@/components/checkout/geographic-select"
import { useAuth, type RegisterResult } from "@/context/auth-context"
import { useBackNavigation } from "@/hooks/use-back-navigation"
import { useTerritorialSelector } from "@/hooks/use-territorial-selector"
import {
  getConfirmationDestinationLabel,
  getConfirmationWaitMode,
  shouldLeaveLoginWithSession,
} from "@/lib/auth/confirmation-wait"
import { buildLoginHref, getSafeRedirect } from "@/lib/auth/safe-redirect"
import { supabase } from "@/lib/supabase/client"
import {
  FIELD_LIMITS,
  REGISTER_FIELD_LABELS,
  REGISTER_FIELD_ORDER,
  getFirstFieldError,
  normalizeArgentinePostalCode,
  normalizeDni,
  validateRegisterFields,
  type RegisterField,
  type RegisterFormValues,
} from "@/lib/validation/account-fields"
import {
  USERNAME_EXAMPLE,
  USERNAME_MAX_LENGTH,
  USERNAME_MIN_LENGTH,
  getUsernameCharacterError,
} from "@/lib/validation/content-filter"
import { formatDeliveryAddress } from "@/lib/delivery-address"

// id del elemento enfocable de cada campo del registro (input, textarea o
// el botón del selector territorial).
const REGISTER_FIELD_INPUT_IDS: Record<RegisterField, string> = {
  username: "register-username",
  password: "password",
  confirmPassword: "confirm-password",
  firstName: "first-name",
  lastName: "last-name",
  dni: "dni",
  email: "email",
  phone: "phone",
  street: "street",
  streetNumber: "street-number",
  floor: "floor",
  apartment: "apartment",
  province: "provincia",
  locality: "localidad",
  postalCode: "cpDestino",
  references: "references",
}

function getFieldErrorId(inputId: string) {
  return `${inputId}-error`
}

/**
 * Lleva al cliente hasta el campo con error: lo centra en pantalla (el header
 * de /login no es fijo, y centrar deja margen sobre el teclado del celular) y
 * lo enfoca. Se espera un frame para que los mensajes ya estén renderizados.
 */
function focusRegisterField(field: RegisterField) {
  window.requestAnimationFrame(() => {
    const element = document.getElementById(REGISTER_FIELD_INPUT_IDS[field])
    if (!element) return

    const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
    element.scrollIntoView({ block: "center", behavior: reduceMotion ? "auto" : "smooth" })

    if (!(element instanceof HTMLButtonElement && element.disabled)) {
      element.focus({ preventScroll: true })
    }
  })
}

function FieldMessages({
  inputId,
  hint,
  error,
}: {
  inputId: string
  hint?: string
  error?: string
}) {
  return (
    <>
      {hint && (
        <p id={`${inputId}-hint`} className="mt-1 text-[11px] leading-4 text-white/48">
          {hint}
        </p>
      )}
      {error && (
        <p
          id={getFieldErrorId(inputId)}
          className="mt-1 text-[11px] font-semibold leading-4 text-[var(--account-danger-text)]"
        >
          {error}
        </p>
      )}
    </>
  )
}

function describedBy(inputId: string, hint?: string, error?: string) {
  return (
    [hint ? `${inputId}-hint` : "", error ? getFieldErrorId(inputId) : ""]
      .filter(Boolean)
      .join(" ") || undefined
  )
}

// Sin `border-white/*` en estado de error: en tema claro esa clase recibe un
// borde forzado (globals.css, .login-light-scope) que taparía el resaltado.
function loginInputStateClassName(error?: string) {
  return error
    ? "border-[var(--account-danger-text)] focus:border-[var(--account-danger-text)] focus:ring-2 focus:ring-[var(--account-danger-border)]"
    : "border-white/10 hover:border-beyonix-blue-light/45 focus:border-beyonix-sky/70 focus:ring-2 focus:ring-beyonix-blue-light/24"
}

// Cooldown del botón "Reenviar correo de confirmación": el mínimo real de
// abuso lo aplica el servidor (ver lib/auth/resend-confirmation-rate-limit.ts);
// esto es sólo la cuenta regresiva visible, persistida en localStorage para
// sobrevivir un refresh o quedar sincronizada entre pestañas con el mismo
// email pendiente.
const RESEND_CONFIRMATION_COOLDOWN_SECONDS = 30
const RESEND_CONFIRMATION_COOLDOWN_STORAGE_PREFIX =
  "beyonix-resend-confirmation-cooldown:"

function getResendCooldownStorageKey(email: string) {
  return `${RESEND_CONFIRMATION_COOLDOWN_STORAGE_PREFIX}${email}`
}

function readStoredResendCooldownSeconds(email: string): number {
  if (typeof window === "undefined" || !email) return 0

  try {
    const raw = window.localStorage.getItem(getResendCooldownStorageKey(email))
    if (!raw) return 0

    const deadline = Number(raw)
    if (!Number.isFinite(deadline)) return 0

    return Math.max(0, Math.ceil((deadline - Date.now()) / 1000))
  } catch {
    return 0
  }
}

function persistResendCooldown(email: string, seconds: number) {
  if (typeof window === "undefined" || !email) return

  try {
    window.localStorage.setItem(
      getResendCooldownStorageKey(email),
      String(Date.now() + seconds * 1000)
    )
  } catch {
    // Sin localStorage disponible, el cooldown sigue funcionando en memoria
    // para esta pestaña (el rate limit real de todos modos es server-side).
  }
}

function Field({
  name,
  label,
  type,
  value,
  onChange,
  placeholder,
  maxLength,
  inputMode,
  autoComplete,
  showPasswordToggle,
  required = true,
  onFocus,
  onBlur,
  error,
  hint,
  inputProps,
}: {
  name: string
  label: string
  type: string
  value: string
  onChange: (value: string) => void
  placeholder?: string
  maxLength?: number
  inputMode?: InputHTMLAttributes<HTMLInputElement>["inputMode"]
  autoComplete?: string
  showPasswordToggle?: boolean
  required?: boolean
  onFocus?: () => void
  onBlur?: () => void
  error?: string
  hint?: string
  inputProps?: Pick<
    InputHTMLAttributes<HTMLInputElement>,
    "autoCapitalize" | "autoCorrect" | "spellCheck"
  > & { "data-1p-ignore"?: boolean; "data-lpignore"?: string }
}) {
  const [passwordVisible, setPasswordVisible] = useState(false)
  const inputType = showPasswordToggle && type === "password" && passwordVisible
    ? "text"
    : type

  return (
    <div className="min-w-0">
      <label htmlFor={name} className="mb-1.5 block text-xs font-semibold text-white/72">
        {label}
      </label>
      <div className="relative">
        <input
          id={name}
          name={name}
          type={inputType}
          aria-label={label}
          required={required}
          value={value}
          placeholder={placeholder}
          maxLength={maxLength}
          inputMode={inputMode}
          autoComplete={autoComplete}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy(name, hint, error)}
          {...inputProps}
          onFocus={onFocus}
          onBlur={onBlur}
          onChange={(e) => onChange(e.target.value)}
          className={`beyonix-login-input h-11 w-full rounded-xl border bg-[#0b1118] px-3.5 text-sm text-white outline-none transition-all placeholder:text-white/32 ${loginInputStateClassName(error)} ${
            showPasswordToggle ? "pr-12" : ""
          }`}
        />
        {showPasswordToggle && type === "password" && (
          <button
            type="button"
            aria-label={passwordVisible ? "Ocultar contraseña" : "Mostrar contraseña"}
            onClick={() => setPasswordVisible((current) => !current)}
            className="absolute right-1.5 top-1/2 flex size-8 -translate-y-1/2 cursor-pointer items-center justify-center rounded-lg text-white/55 transition hover:bg-white/5 hover:text-white"
          >
            {passwordVisible ? (
              <EyeOff className="size-4" />
            ) : (
              <Eye className="size-4" />
            )}
          </button>
        )}
      </div>
      <FieldMessages inputId={name} hint={hint} error={error} />
    </div>
  )
}
function TextareaField({
  name,
  label,
  value,
  onChange,
  placeholder,
  error,
  hint,
  onBlur,
}: {
  name: string
  label: string
  value: string
  onChange: (value: string) => void
  placeholder?: string
  error?: string
  hint?: string
  onBlur?: () => void
}) {
  return (
    <div className="md:col-span-2">
      <label htmlFor={name} className="mb-1.5 block text-xs font-semibold text-white/72">
        {label}
      </label>
      <textarea
        id={name}
        name={name}
        aria-label={label}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy(name, hint, error)}
        value={value}
        placeholder={placeholder}
        onBlur={onBlur}
        onChange={(e) => onChange(e.target.value)}
        className={`beyonix-login-textarea min-h-20 w-full resize-none rounded-xl border bg-[#0b1118] px-3.5 py-3 text-sm leading-5 text-white outline-none transition-all placeholder:text-white/32 ${loginInputStateClassName(error)}`}
      />
      <FieldMessages inputId={name} hint={hint} error={error} />
    </div>
  )
}

function AuthTransitionScreen({ message }: { message: string }) {
  return (
    <div className="login-page flex min-h-screen flex-col text-white">
      <header className="login-light-scope relative z-20 border-b border-beyonix-blue-light/16 bg-black/72 backdrop-blur-xl">
        <nav className="container mx-auto px-4 lg:px-8">
          <div className="flex h-16 items-center justify-center lg:h-18">
            <BeyonixLogoLink />
          </div>
        </nav>
      </header>

      <main className="relative flex flex-1 items-center justify-center px-4">
        <div className="login-light-scope login-card relative z-10 flex w-full max-w-sm flex-col items-center rounded-3xl border border-beyonix-blue-light/24 bg-[linear-gradient(145deg,rgba(12,19,28,0.96),rgba(7,12,18,0.98))] px-6 py-9 text-center shadow-[0_28px_80px_rgba(0,0,0,0.48)]">
          <span className="flex size-12 items-center justify-center rounded-2xl border border-beyonix-sky/24 bg-beyonix-blue/42 text-beyonix-sky">
            <Loader2 className="size-6 animate-spin" />
          </span>
          <p className="mt-5 font-heading text-lg font-bold text-white">
            {message}
          </p>
          <p className="mt-2 text-sm leading-6 text-white/48">
            Estamos preparando tu experiencia BEYONIX.
          </p>
        </div>
      </main>
    </div>
  )
}

function LoginContent() {
  const router = useRouter()
  const { back } = useBackNavigation()
  const searchParams = useSearchParams()
  const { login, register, user, isLoading } = useAuth()

  const [mode, setMode] = useState<"login" | "register">("login")
  const [username, setUsername] = useState("")
  const [firstName, setFirstName] = useState("")
  const [lastName, setLastName] = useState("")
  const [dni, setDni] = useState("")
  const [identifier, setIdentifier] = useState("")
  const [email, setEmail] = useState("")
  const [street, setStreet] = useState("")
  const [streetNumber, setStreetNumber] = useState("")
  const [floor, setFloor] = useState("")
  const [apartment, setApartment] = useState("")
  const territorial = useTerritorialSelector()
  const [phone, setPhone] = useState("")
  const [password, setPassword] = useState("")
  const [confirmPassword, setConfirmPassword] = useState("")
  const [passwordFocused, setPasswordFocused] = useState(false)
  const [references, setReferences] = useState("")
  const [error, setError] = useState("")
  const [success, setSuccess] = useState("")
  const [loading, setLoading] = useState(false)
  const [redirecting, setRedirecting] = useState(false)
  const [confirmationEmail, setConfirmationEmail] = useState("")
  const [confirmationUserId, setConfirmationUserId] = useState("")
  const [confirmationHandoff, setConfirmationHandoff] = useState("")
  const [confirmationValidated, setConfirmationValidated] = useState(false)
  const [finishingConfirmation, setFinishingConfirmation] = useState(false)
  const [resendingEmail, setResendingEmail] = useState(false)
  const [resendMessage, setResendMessage] = useState("")
  const [resendMessageIsError, setResendMessageIsError] = useState(false)
  const [resendCooldown, setResendCooldown] = useState(0)
  const resendInFlight = useRef(false)
  // Errores por campo del registro: se muestran al salir de un campo con
  // contenido o, para todos los campos, después del primer intento de envío.
  // Se derivan siempre de los valores actuales, así que cada error desaparece
  // apenas su campo queda bien.
  const [registerSubmitAttempted, setRegisterSubmitAttempted] = useState(false)
  const [touchedRegisterFields, setTouchedRegisterFields] = useState<
    ReadonlySet<RegisterField>
  >(() => new Set())
  // Error del proveedor asociable a un campo (email existente, usuario en
  // uso): vale mientras el campo conserve el valor que se envió.
  const [providerFieldError, setProviderFieldError] = useState<{
    field: RegisterField
    message: string
    value: string
  } | null>(null)
  const submitInFlight = useRef(false)
  // pointerdown sobre "Crear cuenta" ocurre antes del blur del campo activo.
  const submitPressInProgress = useRef(false)

  const redirect = getSafeRedirect(searchParams.get("redirect"))
  const recoverPasswordHref =
    redirect === "/"
      ? "/recuperar-contrasena"
      : `/recuperar-contrasena?${new URLSearchParams({ redirect })}`
  const confirmationDestination = getConfirmationDestinationLabel(redirect)
  const confirmationWaitMode = getConfirmationWaitMode(confirmationHandoff)
  // Sin inicio automático, esta es la forma de seguir: se nombra como tal.
  const confirmationExitLabel =
    confirmationWaitMode === "manual" && !confirmationValidated
      ? "Ya confirmé, iniciar sesión"
      : "Volver al inicio de sesión"
  const verificationEmail = searchParams.get("verificar-email")
  const requestedMode = searchParams.get("mode")
  const confirmationPollInProgress = useRef(false)
  const confirmationCompletionStarted = useRef(false)
  const registerRedirectTimeout = useRef<number | null>(null)
  const redirectFallbackTimeout = useRef<number | null>(null)
  const navigationStarted = useRef(false)

  useEffect(() => {
    return () => {
      if (registerRedirectTimeout.current) {
        window.clearTimeout(registerRedirectTimeout.current)
      }
      if (redirectFallbackTimeout.current) {
        window.clearTimeout(redirectFallbackTimeout.current)
      }
    }
  }, [])

  useEffect(() => {
    router.prefetch(redirect)
  }, [redirect, router])

  const beginAuthenticatedRedirect = useCallback(() => {
    if (navigationStarted.current) return

    navigationStarted.current = true
    setRedirecting(true)
    router.replace(redirect)

    redirectFallbackTimeout.current = window.setTimeout(() => {
      if (window.location.pathname.startsWith("/login")) {
        window.location.replace(redirect)
      }
    }, 6_000)
  }, [redirect, router])

  useEffect(() => {
    if (searchParams.get("reset") !== "success") return

    setSuccess("Contraseña actualizada correctamente. Ya podés iniciar sesión.")
    router.replace(buildLoginHref(redirect), { scroll: false })
  }, [redirect, router, searchParams])

  useEffect(() => {
    if (searchParams.get("auth-error") !== "confirmation") return

    setError(
      "El enlace de confirmación no es válido o ya fue utilizado. Solicitá un nuevo correo."
    )
    router.replace(buildLoginHref(redirect), { scroll: false })
  }, [redirect, router, searchParams])

  useEffect(() => {
    if (searchParams.get("email-confirmed") !== "1") return

    setSuccess("Email confirmado correctamente. Ya podés iniciar sesión.")
    router.replace(buildLoginHref(redirect), { scroll: false })
  }, [redirect, router, searchParams])

  useEffect(() => {
    const hashParams = new URLSearchParams(window.location.hash.slice(1))

    if (hashParams.get("error_code") !== "otp_expired") return

    setError(
      "El enlace de confirmación venció o ya fue utilizado. Solicitá un correo nuevo."
    )
    window.history.replaceState(
      null,
      "",
      buildLoginHref(new URLSearchParams(window.location.search).get("redirect"))
    )
  }, [])

  useEffect(() => {
    if (!verificationEmail?.includes("@")) return

    const normalizedEmail = verificationEmail.trim().toLowerCase()
    setConfirmationEmail(normalizedEmail)
    setResendMessage("")
    setMode("login")
    setError("")
    setSuccess("")
  }, [verificationEmail])

  const lastRequestedMode = useRef<string | null>(null)
  useEffect(() => {
    if (verificationEmail) return
    const previousRequestedMode = lastRequestedMode.current
    lastRequestedMode.current = requestedMode

    if (requestedMode === "register") {
      setMode("register")
      setError("")
      setSuccess("")
      return
    }

    // La URL dejó de pedir el registro sin desmontar la página (p. ej.
    // "atrás" de /login?mode=register a /login): vuelve el inicio de sesión.
    // Antes el formulario quedaba en registro, con sus reglas de creación de
    // contraseña, aunque la persona quisiera ingresar.
    if (previousRequestedMode === "register") {
      setMode("login")
      setError("")
      setSuccess("")
    }
  }, [requestedMode, verificationEmail])

  useEffect(() => {
    if (resendCooldown <= 0) return

    const timeout = window.setTimeout(() => {
      setResendCooldown((current) => Math.max(0, current - 1))
    }, 1000)

    return () => window.clearTimeout(timeout)
  }, [resendCooldown])

  // Sincroniza el cooldown del reenvío con localStorage: sobrevive a un
  // refresh y queda al día si otra pestaña con el mismo email pendiente
  // dispara un reenvío mientras esta sigue abierta.
  useEffect(() => {
    if (!confirmationEmail) return

    setResendCooldown(readStoredResendCooldownSeconds(confirmationEmail))

    const handleStorage = (event: StorageEvent) => {
      if (event.key !== getResendCooldownStorageKey(confirmationEmail)) return
      setResendCooldown(readStoredResendCooldownSeconds(confirmationEmail))
    }

    window.addEventListener("storage", handleStorage)
    return () => window.removeEventListener("storage", handleStorage)
  }, [confirmationEmail])

  useEffect(() => {
    if (
      !confirmationEmail ||
      !confirmationUserId ||
      !confirmationHandoff
    ) {
      return
    }

    let cancelled = false
    let timeout: number | undefined

    const checkConfirmation = async () => {
      if (cancelled || confirmationPollInProgress.current) return

      confirmationPollInProgress.current = true

      try {
        const response = await fetch("/api/auth/confirmation-status", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            userId: confirmationUserId,
            handoff: confirmationHandoff,
          }),
          cache: "no-store",
        })
        const data = (await response.json()) as {
          confirmed?: boolean
          tokenHash?: string
          error?: string
        }

        if (!cancelled && response.ok && data.confirmed) {
          setConfirmationValidated(true)

          if (!data.tokenHash) {
            setResendMessageIsError(Boolean(data.error))
            setResendMessage(
              data.error ||
                "Cuenta confirmada. Estamos preparando tu sesión..."
            )
            return
          }

          if (confirmationCompletionStarted.current) return

          confirmationCompletionStarted.current = true
          setFinishingConfirmation(true)
          setResendMessageIsError(false)
          setResendMessage("Email confirmado. Iniciando sesión...")

          localStorage.setItem(
            "beyonix-auth-last-activity",
            String(Date.now())
          )
          const { error: sessionError } = await supabase.auth.verifyOtp({
            token_hash: data.tokenHash,
            type: "magiclink",
          })

          if (cancelled) return

          if (!sessionError) {
            setResendMessageIsError(false)
            setResendMessage(
              redirect === "/"
                ? "Email confirmado. Te llevaremos al Home en un segundo..."
                : "Email confirmado. Te llevamos de vuelta en un segundo..."
            )
            timeout = window.setTimeout(() => {
              window.location.assign(redirect)
            }, 1000)
            return
          }

          confirmationCompletionStarted.current = false
          setFinishingConfirmation(false)
          setResendMessageIsError(true)
          setResendMessage(
            "La cuenta fue confirmada, pero no pudimos iniciar sesión automáticamente."
          )
        } else if (!cancelled && !response.ok && data.error) {
          setResendMessageIsError(true)
          setResendMessage(data.error)
        }
      } catch {
        // La pestaña seguirá consultando mientras permanezca abierta.
      } finally {
        confirmationPollInProgress.current = false
      }

      if (!cancelled && !confirmationCompletionStarted.current) {
        timeout = window.setTimeout(checkConfirmation, 1000)
      }
    }

    void checkConfirmation()

    return () => {
      cancelled = true
      if (timeout) window.clearTimeout(timeout)
    }
  }, [
    confirmationEmail,
    confirmationHandoff,
    confirmationUserId,
    redirect,
  ])

  useEffect(() => {
    if (
      !shouldLeaveLoginWithSession({
        isLoading,
        hasUser: Boolean(user),
        confirmationEmail,
        confirmationHandoff,
      })
    ) {
      return
    }
    beginAuthenticatedRedirect()
  }, [
    beginAuthenticatedRedirect,
    confirmationEmail,
    confirmationHandoff,
    isLoading,
    user,
  ])

  if (isLoading) {
    return <AuthTransitionScreen message="Verificando tu sesión" />
  }

  if (redirecting || user) {
    return <AuthTransitionScreen message="Ingreso confirmado" />
  }

  const handleModeChange = (nextMode: "login" | "register") => {
    setMode(nextMode)
    setError("")
    setSuccess("")
    setRegisterSubmitAttempted(false)
    setTouchedRegisterFields(new Set())
    setProviderFieldError(null)
    setConfirmationEmail("")
    setConfirmationUserId("")
    setConfirmationHandoff("")
    setConfirmationValidated(false)
    setFinishingConfirmation(false)
    setResendMessage("")
    setResendMessageIsError(false)
    setRedirecting(false)
    navigationStarted.current = false
    confirmationCompletionStarted.current = false
    if (registerRedirectTimeout.current) {
      window.clearTimeout(registerRedirectTimeout.current)
      registerRedirectTimeout.current = null
    }
    // La URL refleja el modo visible (recargar o compartir el link muestra el
    // mismo formulario) y conserva el regreso seguro (?redirect=). `replace`:
    // cambiar de pestaña no apila entradas en el historial.
    router.replace(
      buildLoginHref(redirect, nextMode === "register" ? { mode: "register" } : {}),
      { scroll: false }
    )
  }

  const getRegisterDeliveryAddress = () => {
    const locality = territorial.locality
    const province = territorial.province
    const postalCode = normalizeArgentinePostalCode(territorial.postalCode)
    const hasDeliveryData = [
      street,
      streetNumber,
      floor,
      apartment,
      locality,
      province,
      postalCode,
    ].some((value) => value.trim())

    if (!hasDeliveryData) return ""

    return street.trim() && streetNumber.trim()
      ? formatDeliveryAddress({
          street,
          streetNumber,
          floor,
          apartment,
          locality,
          region: province,
          postalCode,
        })
      : [
          street.trim(),
          streetNumber.trim(),
          floor.trim() ? `Piso ${floor.trim()}` : "",
          apartment.trim() ? `Depto ${apartment.trim().toLocaleUpperCase("es-AR")}` : "",
          locality.trim(),
          province.trim(),
          postalCode.trim() ? `CP ${postalCode.trim()}` : "",
        ]
          .filter(Boolean)
          .join(", ")
  }

  const registerDeliveryAddress = getRegisterDeliveryAddress()
  const registerFullName = `${firstName.trim()} ${lastName.trim()}`.trim()
  const registerValues: RegisterFormValues = {
    username,
    password,
    confirmPassword,
    firstName,
    lastName,
    dni,
    email,
    phone,
    street,
    streetNumber,
    floor,
    apartment,
    province: territorial.province,
    locality: territorial.locality,
    postalCode: territorial.postalCode,
    references,
  }
  const registerFieldErrors =
    mode === "register" ? validateRegisterFields(registerValues) : {}
  const isRegisterReady =
    mode === "register" && Object.keys(registerFieldErrors).length === 0

  const getVisibleRegisterError = (field: RegisterField) => {
    if (
      providerFieldError?.field === field &&
      registerValues[field] === providerFieldError.value
    ) {
      return providerFieldError.message
    }

    const message = registerFieldErrors[field]
    if (!message) return ""
    if (registerSubmitAttempted || touchedRegisterFields.has(field)) return message
    // Espacios, "@" o invisibles en el usuario se avisan mientras se escribe.
    if (field === "username" && getUsernameCharacterError(username)) return message
    return ""
  }
  const visibleRegisterErrorFields = REGISTER_FIELD_ORDER.filter((field) =>
    Boolean(getVisibleRegisterError(field))
  )

  // Al salir de un campo con contenido se valida ese campo; los vacíos
  // obligatorios recién se marcan al intentar enviar. Si el foco sale porque
  // se está pulsando "Crear cuenta", no se marca: el mensaje nuevo correría el
  // botón entre el mousedown y el mouseup y ese primer click no enviaría (el
  // envío valida todos los campos igual).
  const markRegisterFieldTouched = (field: RegisterField) => {
    if (submitPressInProgress.current) return
    if (!registerValues[field].trim()) return
    setTouchedRegisterFields((current) =>
      current.has(field) ? current : new Set(current).add(field)
    )
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    submitPressInProgress.current = false
    // Guard sincrónico contra doble envío (Enter + click, doble toque):
    // `loading` recién deshabilita el botón en el próximo render.
    if (submitInFlight.current) return

    setError("")
    setSuccess("")

    if (mode === "login") {
      submitInFlight.current = true
      setLoading(true)
      navigationStarted.current = true
      const result = await login(identifier, password)
      submitInFlight.current = false
      setLoading(false)

      if (!result.ok) {
        navigationStarted.current = false
        setError(result.error || "Error al iniciar sesión")
        return
      }

      navigationStarted.current = false
      beginAuthenticatedRedirect()
      return
    }

    // Todos los errores en una sola pasada, cada uno junto a su campo.
    const registerSubmitErrors = validateRegisterFields(registerValues)
    const firstInvalidField = getFirstFieldError(registerSubmitErrors, REGISTER_FIELD_ORDER)
    setRegisterSubmitAttempted(true)

    if (firstInvalidField) {
      focusRegisterField(firstInvalidField)
      return
    }

    submitInFlight.current = true
    setLoading(true)
    setProviderFieldError(null)

    const result = await register({
      username,
      name: registerFullName,
      email,
      dni: normalizeDni(dni),
      password,
      address: registerDeliveryAddress,
      street,
      streetNumber,
      floor,
      apartment: apartment.trim().toLocaleUpperCase("es-AR"),
      locality: territorial.locality,
      postalCode: normalizeArgentinePostalCode(territorial.postalCode),
      phone,
      province: territorial.province,
      references,
    }).catch((): RegisterResult => ({
      ok: false,
      error:
        "No pudimos conectarnos para crear la cuenta. Revisá tu conexión e intentá nuevamente; tus datos siguen cargados.",
    }))

    submitInFlight.current = false
    setLoading(false)

    if (!result.ok && result.field) {
      const field = result.field
      setProviderFieldError({
        field,
        message: result.error || "Revisá este dato.",
        value: registerValues[field],
      })
      focusRegisterField(field)
      return
    }

    if (!result.ok) {
      setError(result.error || "Error al crear cuenta")
      return
    }

    if (result.requiresConfirmation) {
      const normalizedEmail = email.trim().toLowerCase()

      setSuccess("Cuenta creada con éxito!")
      registerRedirectTimeout.current = window.setTimeout(() => {
        setConfirmationEmail(normalizedEmail)
        setConfirmationUserId(result.pendingUserId ?? "")
        setConfirmationHandoff(result.confirmationHandoff ?? "")
        setConfirmationValidated(false)
        confirmationCompletionStarted.current = false
        setMode("login")
        window.history.replaceState(
          null,
          "",
          buildLoginHref(redirect, { "verificar-email": normalizedEmail })
        )
        registerRedirectTimeout.current = null
      }, 900)
      return
    }

    setSuccess("Cuenta creada con éxito!")
    registerRedirectTimeout.current = window.setTimeout(() => {
      router.replace(redirect)
      registerRedirectTimeout.current = null
    }, 900)
  }

  const handleResendConfirmation = async () => {
    if (
      !confirmationEmail ||
      resendingEmail ||
      resendCooldown > 0 ||
      resendInFlight.current
    ) {
      return
    }

    // Guard sincrónico contra doble click: `resendingEmail` recién se
    // refleja en `disabled` después del próximo render, así que dos clicks
    // en el mismo tick todavía podrían pasar el chequeo de arriba.
    resendInFlight.current = true
    setResendingEmail(true)
    setResendMessage("")
    setResendMessageIsError(false)

    try {
      const response = await fetch("/api/auth/resend-confirmation", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: confirmationEmail }),
      })
      const data = (await response.json().catch(() => null)) as
        | { message?: string; error?: string }
        | null

      // La protección real contra abuso (piso de 30s + topes por hora/día,
      // por email e IP) es server-side -- ver
      // lib/auth/resend-confirmation.ts. La respuesta pública es siempre el
      // mismo mensaje genérico, exista o no la cuenta, esté o no ya
      // confirmada, o esté rate-limited.
      if (!response.ok) {
        setResendMessageIsError(true)
        setResendMessage(
          data?.error || "No pudimos reenviar el correo de confirmación."
        )
        return
      }

      persistResendCooldown(
        confirmationEmail,
        RESEND_CONFIRMATION_COOLDOWN_SECONDS
      )
      setResendCooldown(RESEND_CONFIRMATION_COOLDOWN_SECONDS)
      setResendMessage(
        data?.message || "Correo reenviado. Puede demorar unos minutos en llegar."
      )
    } catch {
      setResendMessageIsError(true)
      setResendMessage(
        "No pudimos reenviar el correo. Revisá tu conexión e intentá nuevamente."
      )
    } finally {
      setResendingEmail(false)
      resendInFlight.current = false
    }
  }

  return (
    <div className="login-page flex min-h-screen flex-col text-white">
      <header className="login-light-scope relative z-20 border-b border-beyonix-blue-light/16 bg-black/72 backdrop-blur-xl">
        <nav className="container mx-auto px-4 lg:px-8">
          <div className="flex h-16 items-center justify-between lg:h-18">
            <BeyonixLogoLink />
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => back("/")}
                className="group inline-flex h-10 cursor-pointer items-center gap-2 rounded-xl border border-white/8 bg-white/[0.03] px-3.5 text-xs font-semibold text-white/62 transition hover:border-beyonix-blue-light/36 hover:bg-beyonix-blue/16 hover:text-white sm:text-sm"
              >
                <ArrowLeft className="size-4 transition-transform group-hover:-translate-x-0.5" />
                <span className="hidden sm:inline">Volver a la tienda</span>
                <span className="sm:hidden">Volver</span>
              </button>
              <AccountThemeToggle className="size-10" />
            </div>
          </div>
        </nav>
      </header>

      <main
        className={`relative flex flex-1 justify-center overflow-hidden px-4 sm:px-6 lg:px-8 ${
          mode === "register"
            ? "beyonix-register-main items-start py-4 sm:py-5 lg:py-6"
            : "items-center py-8 lg:py-12"
        }`}
      >
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_18%_24%,rgba(30,77,123,0.2),transparent_33%),radial-gradient(circle_at_84%_72%,rgba(74,144,184,0.08),transparent_28%)]"
        />
        {confirmationEmail ? (
          <div className="login-light-scope login-card relative z-10 w-full max-w-lg overflow-hidden rounded-3xl border border-beyonix-blue-light/26 bg-[linear-gradient(145deg,rgba(12,22,33,0.98),rgba(5,10,16,0.98))] p-6 text-center shadow-[0_30px_90px_rgba(0,0,0,0.5)] sm:p-9">
            <div className="pointer-events-none absolute inset-x-12 top-0 h-px bg-gradient-to-r from-transparent via-beyonix-sky/70 to-transparent" />
            <div className="mx-auto flex size-16 items-center justify-center rounded-2xl border border-[var(--account-success-border)] bg-[var(--account-success-bg)] shadow-[0_0_28px_rgba(52,211,153,0.1)]">
              <CheckCircle2 className="size-10 text-[var(--account-success-text)]" strokeWidth={2.25} />
            </div>

            <h1 className="mt-5 text-2xl font-bold text-white sm:text-3xl">
              {confirmationValidated
                ? "Cuenta confirmada"
                : "Usuario creado con éxito"}
            </h1>

            <p className="mt-3 text-sm leading-6 text-white/68">
              {confirmationValidated
                ? `Estamos iniciando tu sesión y te llevaremos ${confirmationDestination} automáticamente.`
                : "Te enviamos un correo de confirmación. Revisá tu email para activar la cuenta."}
            </p>

            {!confirmationValidated && (
              <>
                <p className="login-light-scope mt-2 rounded-xl border border-[var(--account-border)] bg-[var(--account-surface-raised)] px-4 py-3 text-sm font-semibold text-[var(--account-text-primary)]">
                  {confirmationEmail}
                </p>

                <p className="mt-4 text-sm leading-6 text-white/58">
                  Para verificar la cuenta y poder comprar en nuestra tienda,
                  tenés que abrir el correo de confirmación y validar tu email.
                </p>

                <p className="mt-3 text-xs leading-5 font-medium text-[var(--account-success-text)]">
                  {confirmationWaitMode === "automatic"
                    ? `Dejá esta pestaña abierta. Cuando confirmes el correo, iniciaremos tu sesión automáticamente y te llevaremos ${confirmationDestination}.`
                    : "Cuando confirmes el correo, volvé a esta pantalla e iniciá sesión para continuar."}
                </p>

                <p className="mt-3 text-xs leading-5 text-white/42">
                  Si no lo encontrás, revisá spam, promociones o correo no
                  deseado.
                </p>

                <button
                  type="button"
                  onClick={handleResendConfirmation}
                  disabled={resendingEmail || resendCooldown > 0}
                  className="mt-5 flex h-11 w-full cursor-pointer items-center justify-center gap-2 rounded-xl border border-[var(--account-border)] bg-[var(--account-surface-raised)] text-sm font-semibold text-[var(--account-text-primary)] transition-colors duration-200 hover:border-[var(--account-accent)] hover:bg-[var(--account-accent)] hover:text-white active:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-beyonix-blue-light/25 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:border-[var(--account-border)] disabled:hover:bg-[var(--account-surface-raised)] disabled:hover:text-[var(--account-text-primary)]"
                >
                  {resendingEmail ? (
                    <Loader2 className="size-4 animate-spin" />
                  ) : (
                    <RefreshCw className="size-4" />
                  )}
                  {resendingEmail
                    ? "Reenviando..."
                    : resendCooldown > 0
                      ? `Reenviar en ${resendCooldown}s`
                      : "Reenviar correo de confirmación"}
                </button>
              </>
            )}

            {resendMessage && (
              <p
                role="status"
                className={`mt-3 text-xs leading-5 font-medium ${
                  resendMessageIsError
                    ? "text-[var(--account-danger-text)]"
                    : "text-[var(--account-success-text)]"
                }`}
              >
                {resendMessage}
              </p>
            )}

            <button
              type="button"
              aria-label={confirmationExitLabel}
              disabled={finishingConfirmation}
              onClick={() => {
                setIdentifier((current) => current || confirmationEmail)
                setConfirmationEmail("")
                setConfirmationUserId("")
                setConfirmationHandoff("")
                setConfirmationValidated(false)
                setFinishingConfirmation(false)
                confirmationCompletionStarted.current = false
                setMode("login")
                router.replace(buildLoginHref(redirect), { scroll: false })
              }}
              className="mt-3 flex h-11 w-full cursor-pointer items-center justify-center rounded-xl text-sm font-semibold text-[var(--account-text-secondary)] underline decoration-2 decoration-transparent underline-offset-4 transition-colors duration-200 hover:text-[var(--account-accent)] hover:decoration-[var(--account-accent)] active:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-beyonix-blue-light/25 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {confirmationExitLabel}
            </button>
          </div>
        ) : (
          <div
            className={`login-card relative z-10 grid min-w-0 w-full overflow-hidden rounded-3xl border border-beyonix-blue-light/28 bg-[#070c12]/96 shadow-[0_34px_100px_rgba(0,0,0,0.56)] backdrop-blur-xl ${
              mode === "login"
                ? "max-w-6xl lg:grid-cols-[minmax(20rem,0.9fr)_minmax(28rem,1.1fr)]"
                : "max-w-6xl lg:grid-cols-[22rem_minmax(0,1fr)]"
            }`}
          >
            <aside className="relative hidden overflow-hidden border-r border-beyonix-blue-light/18 bg-[linear-gradient(155deg,rgba(17,42,67,0.96)_0%,rgba(8,21,34,0.98)_46%,rgba(4,10,16,1)_100%)] p-8 lg:flex lg:flex-col xl:p-10">
              <div
                aria-hidden="true"
                className="pointer-events-none absolute -left-28 top-10 size-72 rounded-full border border-beyonix-sky/10"
              />
              <div
                aria-hidden="true"
                className="pointer-events-none absolute -left-14 top-24 size-48 rounded-full border border-beyonix-sky/10"
              />
              <div className="relative">
                <span className="beyonix-login-hero-badge inline-flex items-center gap-2 text-[11px] font-bold uppercase tracking-[0.2em] text-beyonix-sky">
                  <Sparkles className="size-3.5" />
                  Experiencia BEYONIX
                </span>
                <p
                  className={`mt-5 max-w-md font-heading font-bold leading-[1.12] tracking-tight text-white ${
                    mode === "login" ? "text-3xl xl:text-4xl" : "text-3xl"
                  }`}
                >
                  {mode === "login"
                    ? "Tecnología para tu comodidad, en un solo lugar."
                    : "Tu experiencia BEYONIX empieza acá."}
                </p>
                <p className="mt-4 max-w-sm text-sm leading-6 text-white/58">
                  {mode === "login"
                    ? "Ingresá para continuar tu compra, revisar pedidos y gestionar tus datos con tranquilidad."
                    : "Creá tu cuenta para comprar más rápido y acompañar cada pedido de principio a fin."}
                </p>
              </div>

              <div
                className={`relative space-y-3 ${
                  mode === "login" ? "mt-10 xl:mt-12" : "mt-10"
                }`}
              >
                {[
                  {
                    icon: ShieldCheck,
                    title: "Compra protegida",
                    text: "Tus datos y operaciones, siempre seguros.",
                  },
                  {
                    icon: PackageCheck,
                    title: "Seguimiento simple",
                    text: "Revisá el estado de tus pedidos cuando quieras.",
                  },
                  {
                    icon: BadgeCheck,
                    title: "Atención personalizada",
                    text: "Estamos para ayudarte antes y después de comprar.",
                  },
                ].map((item) => {
                  const Icon = item.icon

                  return (
                    <div
                      key={item.title}
                      className="flex items-center gap-3 rounded-2xl border border-white/8 bg-white/[0.035] p-3.5"
                    >
                      <span className="flex size-9 shrink-0 items-center justify-center rounded-xl border border-beyonix-sky/20 bg-beyonix-blue-light/20 text-white">
                        <Icon className="size-4.5" />
                      </span>
                      <div>
                        <p className="text-sm font-semibold text-white">
                          {item.title}
                        </p>
                        <p className="mt-0.5 text-[11px] leading-4 text-white/46">
                          {item.text}
                        </p>
                      </div>
                    </div>
                  )
                })}
              </div>

              {mode === "register" && (
                <div className="relative mt-auto pt-8">
                  <div className="flex items-center gap-3 border-t border-white/8 pt-5">
                    <span className="flex size-10 shrink-0 items-center justify-center rounded-xl border border-beyonix-sky/22 bg-beyonix-blue-light/18 text-white">
                      <UserRoundPlus className="size-5" />
                    </span>
                    <div>
                      <p className="text-sm font-semibold text-white">
                        Una cuenta, todo más simple
                      </p>
                      <p className="mt-1 text-[11px] leading-4 text-white/46">
                        Comprá, seguí tus pedidos y gestioná tus datos desde un
                        solo lugar.
                      </p>
                    </div>
                  </div>
                </div>
              )}
            </aside>

            <section
              className={`login-light-scope relative min-w-0 bg-[linear-gradient(145deg,rgba(12,19,28,0.98),rgba(7,12,18,0.99))] ${
                mode === "login"
                  ? "p-5 sm:p-8 lg:p-10 xl:p-12"
                  : "p-4 sm:p-5 lg:px-6 lg:py-4"
              }`}
            >
              <div className="pointer-events-none absolute inset-x-10 top-0 h-px bg-gradient-to-r from-transparent via-beyonix-sky/55 to-transparent" />

              <div className="min-w-0">
                <div
                  className={`mx-auto grid max-w-md grid-cols-2 rounded-2xl border border-beyonix-blue-light/20 bg-black/24 p-1.5 ${
                    mode === "login" ? "mb-7" : "mb-4"
                  }`}
                >
                  <button
                    type="button"
                    aria-label="Iniciar sesión"
                    onClick={() => handleModeChange("login")}
                    className={`flex h-10 min-w-0 cursor-pointer items-center justify-center gap-1.5 rounded-xl px-2 text-xs font-semibold transition-all sm:gap-2 sm:px-4 sm:text-sm ${
                      mode === "login"
                        ? "border border-beyonix-blue-light/52 bg-beyonix-blue text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.08),0_8px_24px_rgba(0,0,0,0.24)]"
                        : "text-white/48 hover:bg-white/[0.04] hover:text-white/82"
                    }`}
                  >
                    <LockKeyhole className="size-4" />
                    Iniciar sesión
                  </button>

                  <button
                    type="button"
                    aria-label="Registrarme"
                    onClick={() => handleModeChange("register")}
                    className={`flex h-10 min-w-0 cursor-pointer items-center justify-center gap-1.5 rounded-xl px-2 text-xs font-semibold transition-all sm:gap-2 sm:px-4 sm:text-sm ${
                      mode === "register"
                        ? "border border-beyonix-blue-light/52 bg-beyonix-blue text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.08),0_8px_24px_rgba(0,0,0,0.24)]"
                        : "text-white/48 hover:bg-white/[0.04] hover:text-white/82"
                    }`}
                  >
                    <UserRoundPlus className="size-4" />
                    Registrarme
                  </button>
                </div>

                <div className={mode === "login" ? "mx-auto mb-7 max-w-md" : "mb-4"}>
                  <p className="text-[11px] font-bold uppercase tracking-[0.18em] text-beyonix-cyan">
                    {mode === "login" ? "Qué bueno verte de nuevo" : "Creá tu perfil"}
                  </p>
                  <h1 className="mt-2 font-heading text-2xl font-bold tracking-tight text-white sm:text-3xl">
                    {mode === "login" ? "Iniciar sesión" : "Crear cuenta"}
                  </h1>
                  <p className="mt-2 text-sm leading-6 text-white/52">
                    {mode === "login"
                      ? "Accedé a tu cuenta para continuar donde lo dejaste."
                      : "Completá tus datos una sola vez y disfrutá una compra más ágil."}
                  </p>
                </div>

                <div className={mode === "login" ? "mx-auto max-w-md" : ""}>
                <form
          key={mode}
          onSubmit={handleSubmit}
          autoComplete="on"
          // El registro valida y muestra sus propios errores por campo: sin
          // esto, el globo nativo de `required` aparecía de a uno y sin estilo.
          noValidate={mode === "register"}
          className={mode === "register" ? "beyonix-register-form space-y-3" : "space-y-5"}
        >
          {mode === "register" && (
            <>
              <fieldset className="min-w-0 rounded-2xl border border-white/8 bg-black/18 p-3 sm:p-4">
                <legend className="px-2 text-[11px] font-bold uppercase tracking-[0.16em] text-beyonix-sky">
                  Datos de acceso
                </legend>
                <div className="grid gap-2.5 md:grid-cols-2">
                  {/* Sin autocomplete="username": los gestores de contraseñas
                      y el autocompletado del navegador ponían acá el email. */}
                  <Field
                    name={REGISTER_FIELD_INPUT_IDS.username}
                    label="Usuario*"
                    type="text"
                    value={username}
                    onChange={setUsername}
                    onBlur={() => markRegisterFieldTouched("username")}
                    placeholder={USERNAME_EXAMPLE}
                    autoComplete="off"
                    inputProps={{
                      autoCapitalize: "none",
                      autoCorrect: "off",
                      spellCheck: false,
                      "data-1p-ignore": true,
                      "data-lpignore": "true",
                    }}
                    hint={`Entre ${USERNAME_MIN_LENGTH} y ${USERNAME_MAX_LENGTH} caracteres, sin espacios: letras, números, punto, guion o guion bajo. Ej.: ${USERNAME_EXAMPLE}`}
                    error={getVisibleRegisterError("username")}
                  />
                  <div className="relative">
                    <Field
                      name={REGISTER_FIELD_INPUT_IDS.password}
                      label="Contraseña*"
                      type="password"
                      value={password}
                      onChange={setPassword}
                      placeholder="Creá una contraseña segura"
                      autoComplete="new-password"
                      showPasswordToggle
                      onFocus={() => setPasswordFocused(true)}
                      onBlur={() => {
                        setPasswordFocused(false)
                        markRegisterFieldTouched("password")
                      }}
                      error={getVisibleRegisterError("password")}
                    />
                    {passwordFocused && (
                      <div className="absolute left-0 top-[calc(100%+0.35rem)] z-30 w-full">
                        <PasswordRequirements password={password} />
                      </div>
                    )}
                  </div>
                  <Field
                    name={REGISTER_FIELD_INPUT_IDS.confirmPassword}
                    label="Confirmar contraseña*"
                    type="password"
                    value={confirmPassword}
                    onChange={setConfirmPassword}
                    onBlur={() => markRegisterFieldTouched("confirmPassword")}
                    placeholder="Repetí la contraseña"
                    autoComplete="new-password"
                    showPasswordToggle
                    error={getVisibleRegisterError("confirmPassword")}
                  />
                </div>
              </fieldset>

              <fieldset className="min-w-0 rounded-2xl border border-white/8 bg-black/18 p-3 sm:p-4">
                <legend className="px-2 text-[12px] font-bold uppercase tracking-[0.16em] text-beyonix-sky">
                  Datos personales
                </legend>
                <div className="grid gap-2.5 md:grid-cols-2">
                  <Field name={REGISTER_FIELD_INPUT_IDS.firstName} label="Nombre*" type="text" value={firstName} onChange={setFirstName} onBlur={() => markRegisterFieldTouched("firstName")} placeholder="Juan" autoComplete="given-name" error={getVisibleRegisterError("firstName")} />
                  <Field name={REGISTER_FIELD_INPUT_IDS.lastName} label="Apellido*" type="text" value={lastName} onChange={setLastName} onBlur={() => markRegisterFieldTouched("lastName")} placeholder="Pérez" autoComplete="family-name" error={getVisibleRegisterError("lastName")} />
                  <Field name={REGISTER_FIELD_INPUT_IDS.dni} label="DNI*" type="tel" value={dni} onChange={setDni} onBlur={() => markRegisterFieldTouched("dni")} placeholder="12345678" inputMode="numeric" autoComplete="off" error={getVisibleRegisterError("dni")} />
                  <Field name={REGISTER_FIELD_INPUT_IDS.email} label="Email*" type="email" value={email} onChange={setEmail} onBlur={() => markRegisterFieldTouched("email")} placeholder="nombre@email.com" autoComplete="email" inputProps={{ autoCapitalize: "none", autoCorrect: "off", spellCheck: false }} error={getVisibleRegisterError("email")} />
                  <ArgentinaPhoneInput
                    id={REGISTER_FIELD_INPUT_IDS.phone}
                    name="phone"
                    label="Teléfono*"
                    value={phone}
                    onChange={setPhone}
                    error={getVisibleRegisterError("phone") || undefined}
                    labelClassName="mb-1.5 block text-xs font-semibold text-white/72"
                    outerClassName={`beyonix-login-input rounded-xl border ${
                      getVisibleRegisterError("phone")
                        ? "border-[var(--account-danger-text)]"
                        : "border-white/10 hover:border-beyonix-blue-light/45 focus-within:border-beyonix-sky/70"
                    }`}
                    prefixClassName="border-r border-white/10 text-white/58"
                    inputClassName="text-white placeholder:text-white/32"
                    helperClassName="text-11px text-white/42"
                    errorClassName="text-[11px] font-semibold leading-4 text-[var(--account-danger-text)]"
                  />
                </div>
              </fieldset>

              <fieldset className="min-w-0 rounded-2xl border border-white/8 bg-black/18 p-3 sm:p-4">
                <legend className="px-2 text-[12px] font-bold uppercase tracking-[0.16em] text-beyonix-sky">
                  Dirección de entrega
                </legend>
                <div className="space-y-2.5">
                  <div className="grid grid-cols-[repeat(2,minmax(0,1fr))] gap-2.5 min-[360px]:grid-cols-[repeat(3,minmax(0,1fr))] sm:grid-cols-[minmax(9rem,2.2fr)_minmax(4rem,0.85fr)_minmax(3.5rem,0.65fr)_minmax(3.5rem,0.65fr)]">
                    <div className="col-span-2 min-w-0 min-[360px]:col-span-3 sm:col-span-1">
                      <Field name={REGISTER_FIELD_INPUT_IDS.street} label="Calle*" type="text" value={street} onChange={setStreet} onBlur={() => markRegisterFieldTouched("street")} placeholder="San Martín" autoComplete="address-line1" error={getVisibleRegisterError("street")} />
                    </div>
                    <Field name={REGISTER_FIELD_INPUT_IDS.streetNumber} label="Número*" type="tel" value={streetNumber} onChange={setStreetNumber} onBlur={() => markRegisterFieldTouched("streetNumber")} placeholder="1234" inputMode="numeric" autoComplete="address-line2" error={getVisibleRegisterError("streetNumber")} />
                    <Field name={REGISTER_FIELD_INPUT_IDS.floor} label="Piso" type="text" value={floor} onChange={setFloor} onBlur={() => markRegisterFieldTouched("floor")} placeholder="3 o PB" autoComplete="off" required={false} error={getVisibleRegisterError("floor")} />
                    <Field name={REGISTER_FIELD_INPUT_IDS.apartment} label="Dpto" type="text" value={apartment} onChange={(value) => setApartment(value.toLocaleUpperCase("es-AR"))} onBlur={() => markRegisterFieldTouched("apartment")} placeholder="B" autoComplete="off" required={false} error={getVisibleRegisterError("apartment")} />
                  </div>
                  <div className="grid gap-2.5 md:grid-cols-2">
                    <div>
                      <label htmlFor={REGISTER_FIELD_INPUT_IDS.province} className="mb-1.5 block text-xs font-semibold text-white/72">
                        Provincia*
                      </label>
                      <GeographicSelect
                        id={REGISTER_FIELD_INPUT_IDS.province}
                        value={territorial.province}
                        options={territorial.provinceOptions}
                        onChange={territorial.handleProvinceChange}
                        placeholder="Seleccioná una provincia"
                        ariaLabel="Seleccionar provincia"
                        invalid={Boolean(getVisibleRegisterError("province"))}
                        describedBy={describedBy(REGISTER_FIELD_INPUT_IDS.province, undefined, getVisibleRegisterError("province"))}
                      />
                      <FieldMessages inputId={REGISTER_FIELD_INPUT_IDS.province} error={getVisibleRegisterError("province")} />
                    </div>
                    <div>
                      <label htmlFor={REGISTER_FIELD_INPUT_IDS.locality} className="mb-1.5 block text-xs font-semibold text-white/72">
                        Localidad*
                      </label>
                      {territorial.manualLocalityMode ? (
                        <>
                          <input
                            id={REGISTER_FIELD_INPUT_IDS.locality}
                            name="localidad"
                            type="text"
                            aria-label="Localidad"
                            aria-invalid={getVisibleRegisterError("locality") ? true : undefined}
                            aria-describedby={describedBy(REGISTER_FIELD_INPUT_IDS.locality, "manual", getVisibleRegisterError("locality"))}
                            required
                            value={territorial.locality}
                            onChange={(event) => territorial.setLocality(event.target.value)}
                            onBlur={() => markRegisterFieldTouched("locality")}
                            placeholder="Ingresá tu localidad"
                            className={`beyonix-login-input h-11 w-full rounded-xl border bg-[#0b1118] px-3.5 text-sm text-white outline-none transition-all placeholder:text-white/32 ${loginInputStateClassName(getVisibleRegisterError("locality"))}`}
                          />
                          <FieldMessages
                            inputId={REGISTER_FIELD_INPUT_IDS.locality}
                            hint={`Hasta ${FIELD_LIMITS.locality} caracteres.`}
                            error={getVisibleRegisterError("locality")}
                          />
                          <button
                            type="button"
                            onClick={territorial.disableManualLocality}
                            className="mt-1 cursor-pointer text-[11px] font-semibold text-beyonix-cyan transition-colors hover:text-white"
                          >
                            Volver a selección automática
                          </button>
                        </>
                      ) : (
                        <>
                          <GeographicSelect
                            id={REGISTER_FIELD_INPUT_IDS.locality}
                            value={territorial.locality}
                            options={territorial.localityOptions}
                            onChange={territorial.handleLocalityChange}
                            placeholder="Seleccioná una localidad"
                            loading={territorial.localitiesLoading}
                            loadingLabel="Cargando localidades…"
                            disabled={!territorial.province || territorial.localitiesLoading}
                            searchable
                            emptyLabel="No hay localidades disponibles para esta provincia."
                            errorMessage={territorial.localityLoadError}
                            ariaLabel="Seleccionar localidad"
                            invalid={Boolean(getVisibleRegisterError("locality"))}
                            describedBy={describedBy(REGISTER_FIELD_INPUT_IDS.locality, undefined, getVisibleRegisterError("locality"))}
                          />
                          <FieldMessages inputId={REGISTER_FIELD_INPUT_IDS.locality} error={getVisibleRegisterError("locality")} />
                          {territorial.localityLoadError && (
                            <p className="mt-1 text-[11px] font-semibold text-red-300">
                              {territorial.localityLoadError}
                            </p>
                          )}
                          {territorial.province && (
                            <button
                              type="button"
                              onClick={territorial.enableManualLocality}
                              className="mt-1 cursor-pointer text-[11px] font-semibold text-beyonix-cyan transition-colors hover:text-white"
                            >
                              ¿No encontrás tu localidad? Ingresar manualmente
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                  <div className="grid gap-2.5 md:grid-cols-2">
                    <div>
                      <label htmlFor={REGISTER_FIELD_INPUT_IDS.postalCode} className="mb-1.5 block text-xs font-semibold text-white/72">
                        Código postal*
                      </label>
                      {territorial.cpEntryIsManual ? (
                        <>
                          <input
                            id={REGISTER_FIELD_INPUT_IDS.postalCode}
                            name="cpDestino"
                            type="tel"
                            aria-label="Código postal"
                            aria-invalid={getVisibleRegisterError("postalCode") ? true : undefined}
                            aria-describedby={describedBy(REGISTER_FIELD_INPUT_IDS.postalCode, "manual", getVisibleRegisterError("postalCode"))}
                            required
                            inputMode="numeric"
                            value={territorial.postalCode}
                            onChange={(event) =>
                              territorial.handlePostalCodeChange(event.target.value)
                            }
                            onBlur={() => markRegisterFieldTouched("postalCode")}
                            placeholder="Ej: 9410"
                            className={`beyonix-login-input h-11 w-full rounded-xl border bg-[#0b1118] px-3.5 text-sm text-white outline-none transition-all placeholder:text-white/32 ${loginInputStateClassName(getVisibleRegisterError("postalCode"))}`}
                          />
                          <FieldMessages
                            inputId={REGISTER_FIELD_INPUT_IDS.postalCode}
                            hint={
                              !getVisibleRegisterError("postalCode") &&
                              normalizeArgentinePostalCode(territorial.postalCode) !== territorial.postalCode.trim()
                                ? `Se guardará como ${normalizeArgentinePostalCode(territorial.postalCode)}.`
                                : "4 números (ej.: 9120). También aceptamos el CPA completo."
                            }
                            error={getVisibleRegisterError("postalCode")}
                          />
                        </>
                      ) : (
                        <>
                          <GeographicSelect
                            id={REGISTER_FIELD_INPUT_IDS.postalCode}
                            value={territorial.postalCode}
                            options={territorial.postalCodeOptions}
                            onChange={territorial.handlePostalCodeChange}
                            placeholder={
                              territorial.postalCodeLoadError
                                ? "No disponible"
                                : territorial.showManualPostalCodeOption
                                  ? "Sin códigos postales disponibles"
                                  : "Seleccioná un código postal"
                            }
                            loading={territorial.postalCodesLoading}
                            loadingLabel="Cargando códigos postales…"
                            disabled={
                              !territorial.locality ||
                              territorial.postalCodesLoading ||
                              territorial.postalCodeOptions.length === 0
                            }
                            locked={territorial.postalCodeOptions.length === 1}
                            compact
                            errorMessage={territorial.postalCodeLoadError}
                            ariaLabel="Seleccionar código postal"
                            invalid={Boolean(getVisibleRegisterError("postalCode"))}
                            describedBy={describedBy(REGISTER_FIELD_INPUT_IDS.postalCode, undefined, getVisibleRegisterError("postalCode"))}
                          />
                          <FieldMessages inputId={REGISTER_FIELD_INPUT_IDS.postalCode} error={getVisibleRegisterError("postalCode")} />
                          {territorial.postalCodeLoadError && (
                            <div className="mt-1 space-y-0.5">
                              <p className="text-[11px] font-semibold text-red-300">
                                {territorial.postalCodeLoadError}
                              </p>
                              <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
                                <button
                                  type="button"
                                  onClick={territorial.retryPostalCodes}
                                  className="cursor-pointer text-[11px] font-semibold text-beyonix-cyan transition-colors hover:text-white"
                                >
                                  Reintentar
                                </button>
                                <button
                                  type="button"
                                  onClick={territorial.enableManualPostalCode}
                                  className="cursor-pointer text-[11px] font-semibold text-beyonix-cyan transition-colors hover:text-white"
                                >
                                  Ingresar código postal manualmente
                                </button>
                              </div>
                            </div>
                          )}
                          {territorial.showManualPostalCodeOption && (
                            <div className="mt-1 space-y-0.5">
                              <p className="text-[11px] leading-4 text-white/48">
                                No encontramos códigos postales para esta localidad.
                              </p>
                              <button
                                type="button"
                                onClick={territorial.enableManualPostalCode}
                                className="cursor-pointer text-[11px] font-semibold text-beyonix-cyan transition-colors hover:text-white"
                              >
                                Ingresar código postal manualmente
                              </button>
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                  <TextareaField
                    name={REGISTER_FIELD_INPUT_IDS.references}
                    label={`Referencias / Anotaciones (máximo ${FIELD_LIMITS.references} caracteres)`}
                    value={references}
                    onChange={setReferences}
                    onBlur={() => markRegisterFieldTouched("references")}
                    placeholder="Ej.: Casa (portón negro). Timbre 2, departamento B."
                    hint={`${references.trim().length}/${FIELD_LIMITS.references}`}
                    error={getVisibleRegisterError("references")}
                  />
                </div>
              </fieldset>
            </>
          )}

          {mode === "login" && (
            <>
              <Field name="username" label="Email o usuario" type="text" value={identifier} onChange={setIdentifier} placeholder="usuario.tech o nombre@email.com" maxLength={FIELD_LIMITS.loginIdentifier} autoComplete="username" />
              <Field name="password" label="Contraseña" type="password" value={password} onChange={setPassword} placeholder="Contraseña" autoComplete="current-password" showPasswordToggle />
            </>
          )}

          {mode === "login" && (
            <div className="flex justify-end">
              <Link
                href={recoverPasswordHref}
                className="beyonix-login-forgot-link inline-flex min-h-9 cursor-pointer items-center text-sm font-semibold text-beyonix-sky transition-colors hover:text-white sm:min-h-0"
              >
                ¿Olvidaste tu contraseña?
              </Link>
            </div>
          )}

          {mode === "register" && registerSubmitAttempted && visibleRegisterErrorFields.length > 0 && (
            <div
              role="alert"
              className="rounded-xl border border-[var(--account-danger-border)] bg-[var(--account-danger-bg)] px-4 py-3 text-sm font-medium text-[var(--account-danger-text)]"
            >
              <p>
                {visibleRegisterErrorFields.length === 1
                  ? "Revisá el campo marcado:"
                  : `Revisá los ${visibleRegisterErrorFields.length} campos marcados:`}
              </p>
              <ul className="mt-1 flex flex-wrap gap-x-3 gap-y-1">
                {visibleRegisterErrorFields.map((field) => (
                  <li key={field}>
                    <button
                      type="button"
                      onClick={() => focusRegisterField(field)}
                      className="cursor-pointer font-semibold underline underline-offset-2"
                    >
                      {REGISTER_FIELD_LABELS[field]}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {error && (
            <div
              role="alert"
              className="rounded-xl border border-[var(--account-danger-border)] bg-[var(--account-danger-bg)] px-4 py-3 text-sm font-medium text-[var(--account-danger-text)] md:col-span-2"
            >
              {error}
            </div>
          )}

          {success && (
            <div className="rounded-xl border border-[var(--account-success-border)] bg-[var(--account-success-bg)] px-4 py-3 text-sm font-medium text-[var(--account-success-text)] md:col-span-2">
              {success}
            </div>
          )}

          <div className={mode === "register" ? "flex justify-center" : ""}>
            <button
              type="submit"
              aria-label={mode === "login" ? "Ingresar" : "Crear cuenta"}
              disabled={loading}
              onPointerDown={() => {
                // En pantallas táctiles el blur llega recién con los eventos
                // de mouse de compatibilidad, después de soltar: se libera
                // con el envío o, si no hubo envío, al rato.
                submitPressInProgress.current = true
                window.setTimeout(() => {
                  submitPressInProgress.current = false
                }, 1000)
              }}
              onPointerCancel={() => {
                submitPressInProgress.current = false
              }}
              className={`flex cursor-pointer items-center justify-center gap-2 rounded-xl border px-10 font-heading text-sm font-semibold text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.08),0_14px_34px_rgba(0,0,0,0.35)] transition-all hover:-translate-y-0.5 focus-visible:ring-2 disabled:cursor-not-allowed disabled:opacity-50 ${
                mode === "login" ? "w-full" : "w-full sm:max-w-xs"
              } ${mode === "login" ? "h-12" : "h-11"} ${
                isRegisterReady
                  ? "border-emerald-400/55 bg-emerald-600 text-white hover:border-emerald-300/75 hover:bg-emerald-500 focus-visible:ring-emerald-300/25"
                  : "border-beyonix-blue-light/48 bg-beyonix-blue text-white hover:border-beyonix-blue-light/75 hover:bg-beyonix-blue-hover focus-visible:ring-beyonix-blue-light/25"
              }`}
            >
              {loading ? (
                <Loader2 className="size-5 animate-spin" />
              ) : mode === "login" ? (
                "Ingresar"
              ) : isRegisterReady ? (
                <>
                  <Check className="size-4 stroke-[2.6]" />
                  Crear cuenta
                </>
              ) : (
                "Crear cuenta"
              )}
            </button>
          </div>
                </form>
                {mode === "login" && (
                  <div className="beyonix-login-secure-note mt-6 flex items-center justify-center gap-2 border-t border-white/8 pt-5 text-xs text-white/38">
                    <ShieldCheck className="size-4 text-beyonix-cyan" />
                    Acceso seguro. Tus datos están protegidos.
                  </div>
                )}
                </div>
              </div>
            </section>
          </div>
        )}
      </main>
    </div>
  )
}

export default function LoginPage() {
  return (
    <Suspense fallback={null}>
      <LoginContent />
    </Suspense>
  )
}
