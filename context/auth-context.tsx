"use client"

import {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  useRef,
  type ReactNode,
} from "react"

import { normalizeUsername } from "@/lib/auth/username"
import {
  clearSupabaseBrowserSession,
  getSafeSupabaseSession,
  supabase,
} from "@/lib/supabase/client"

import type {
  SupabaseProfile,
} from "@/lib/supabase/types"

import type {
  User,
} from "@supabase/supabase-js"
import {
  normalizeArgentinePostalCode,
  normalizeDni,
  validateRegisterPayload,
  type RegisterField,
} from "@/lib/validation/account-fields"
import { normalizeArgentineNationalPhone } from "@/lib/validation/phone-ar"
import {
  SIGNUP_CONNECTIVITY_ERROR,
  SIGNUP_EXISTING_EMAIL_ERROR,
  mapSignupError,
} from "@/lib/auth/signup-errors"
const PASSWORD_RECOVERY_KEY = "beyonix-password-recovery"
const AUTH_LAST_ACTIVITY_KEY = "beyonix-auth-last-activity"
const AUTH_SESSION_STARTED_KEY = "beyonix-auth-session-started"
const AUTH_ADMIN_INACTIVITY_LIMIT_MS = 30 * 60 * 1000
const AUTH_ADMIN_WARNING_THRESHOLD_MS = 2 * 60 * 1000
const AUTH_CLIENT_SESSION_LIMIT_MS = 7 * 24 * 60 * 60 * 1000
const AUTH_ACTIVITY_WRITE_INTERVAL_MS = 15 * 1000
const AUTH_INITIALIZATION_TIMEOUT_MS = 5 * 1000

function isAdminSessionRole(role?: string | null) {
  return role === "admin" || role === "super_admin"
}

function getLastAuthActivity() {
  if (typeof window === "undefined") return null

  const storedValue = Number(localStorage.getItem(AUTH_LAST_ACTIVITY_KEY))

  return Number.isFinite(storedValue) && storedValue > 0
    ? storedValue
    : null
}

function hasAdminSessionExpired() {
  const lastActivity = getLastAuthActivity()

  return (
    lastActivity === null ||
    Date.now() - lastActivity >= AUTH_ADMIN_INACTIVITY_LIMIT_MS
  )
}

function getAdminSessionRemainingMs() {
  const lastActivity = getLastAuthActivity()

  if (lastActivity === null) return 0

  return AUTH_ADMIN_INACTIVITY_LIMIT_MS - (Date.now() - lastActivity)
}

function getSessionStartedAt() {
  if (typeof window === "undefined") return null

  const storedValue = Number(localStorage.getItem(AUTH_SESSION_STARTED_KEY))

  return Number.isFinite(storedValue) && storedValue > 0
    ? storedValue
    : null
}

function ensureSessionStartedAt() {
  if (typeof window === "undefined") return

  if (!getSessionStartedAt()) {
    localStorage.setItem(AUTH_SESSION_STARTED_KEY, String(Date.now()))
  }
}

function recordSessionStartedAt() {
  if (typeof window === "undefined") return

  localStorage.setItem(AUTH_SESSION_STARTED_KEY, String(Date.now()))
}

function hasPersistentSessionExpired() {
  const startedAt = getSessionStartedAt()

  if (!startedAt) {
    ensureSessionStartedAt()
    return false
  }

  return Date.now() - startedAt >= AUTH_CLIENT_SESSION_LIMIT_MS
}

function recordAuthActivity() {
  if (typeof window === "undefined") return

  localStorage.setItem(AUTH_LAST_ACTIVITY_KEY, String(Date.now()))
}

function clearAuthActivity() {
  if (typeof window === "undefined") return

  localStorage.removeItem(AUTH_LAST_ACTIVITY_KEY)
  localStorage.removeItem(AUTH_SESSION_STARTED_KEY)
}

function redirectToLoginWithCurrentPath() {
  if (
    typeof window === "undefined" ||
    window.location.pathname.startsWith("/login") ||
    !requiresAuthRedirect(window.location.pathname)
  ) {
    return
  }

  const redirect = `${window.location.pathname}${window.location.search}`
  window.location.href = `/login?redirect=${encodeURIComponent(redirect)}`
}

function requiresAuthRedirect(pathname: string) {
  return pathname.startsWith("/admin") || pathname.startsWith("/cuenta")
}

function isPasswordRecoveryInProgress() {
  if (typeof window === "undefined") return false

  return localStorage.getItem(PASSWORD_RECOVERY_KEY) === "true"
}

function isResetPasswordPage() {
  if (typeof window === "undefined") return false

  return window.location.pathname.startsWith("/reset-password")
}

function isTemporaryAuthPage() {
  if (typeof window === "undefined") return false

  return (
    window.location.pathname.startsWith("/confirmar-email") ||
    isResetPasswordPage()
  )
}

function shouldHideRecoverySession() {
  return isPasswordRecoveryInProgress() && !isResetPasswordPage()
}

function isEmailConfirmed(supabaseUser: User) {
  return Boolean(
    supabaseUser.email_confirmed_at ||
      supabaseUser.confirmed_at
  )
}

function isAccountActivated(supabaseUser: User) {
  const requiresManualActivation =
    supabaseUser.user_metadata?.pending_activation === true

  return (
    !requiresManualActivation ||
    supabaseUser.app_metadata?.account_activated === true
  )
}

function getSupabaseErrorDetails(error: unknown) {
  const candidate =
    typeof error === "object" && error !== null
      ? (error as {
          message?: unknown
          details?: unknown
          hint?: unknown
          code?: unknown
        })
      : null

  return {
    message:
      typeof candidate?.message === "string"
        ? candidate.message
        : error instanceof Error
          ? error.message
          : String(error),
    details: candidate?.details,
    hint: candidate?.hint,
    code: candidate?.code,
    error,
  }
}

// Types

export interface BeyonixUser {
  id: string

  username?: string

  name: string

  email: string

  rol: "cliente" | "operador" | "admin" | "super_admin"

  phone?: string

  dni?: string

  city?: string

  province?: string

  address?: string

  street?: string

  streetNumber?: string

  floor?: string

  apartment?: string

  postalCode?: string

  references?: string

  avatarUrl?: string

  blockedAt?: string

  createdAt: string
}

export interface RegisterPayload {
  username: string
  name: string
  email: string
  dni: string
  password: string
  address?: string
  street?: string
  streetNumber?: string
  floor?: string
  apartment?: string
  locality?: string
  postalCode?: string
  phone?: string
  province?: string
  references?: string
}

export interface RegisterResult {
  ok: boolean
  error?: string
  /** Campo del formulario al que corresponde el error, cuando es inequívoco. */
  field?: RegisterField
  /** Con `ok`: falta confirmar el correo (true) o ya se puede iniciar sesión (false). */
  requiresConfirmation?: boolean
  pendingUserId?: string
  confirmationHandoff?: string
}

interface AuthContextType {
  user: BeyonixUser | null

  isLoading: boolean
  hasSession: boolean

  isAdmin: boolean
  isInternal: boolean
  isOperator: boolean
  isSuperAdmin: boolean

  login: (
    identifier: string,
    password: string
  ) => Promise<{
    ok: boolean
    error?: string
  }>

  register: (
    data: RegisterPayload
  ) => Promise<RegisterResult>

  logout: () => Promise<void>

  updateUser: (
    data: Partial<BeyonixUser>
  ) => Promise<void>
}
// Mapper

function profileToUser(
  profile: SupabaseProfile,
  email: string,
  metadataUsername?: string
): BeyonixUser {
  return {
    id: profile.id,

    username:
      profile.username ?? metadataUsername,

    name: profile.nombre,

    email,

    rol:
      profile.rol === "operador" ||
      profile.rol === "admin" ||
      profile.rol === "super_admin"
        ? profile.rol
        : "cliente",

    createdAt:
      profile.created_at,

    phone:
      profile.telefono ?? undefined,

    dni:
      profile.dni ?? undefined,

    province:
      profile.provincia ?? undefined,

    street:
      profile.calle ?? undefined,

    streetNumber:
      profile.numero ?? undefined,

    floor:
      profile.piso ?? undefined,

    apartment:
      profile.departamento ?? undefined,

    city:
      profile.localidad ?? undefined,

    postalCode:
      profile.codigo_postal ?? undefined,

    references:
      profile.referencias ?? undefined,

    avatarUrl:
      profile.avatar_url ?? undefined,

    blockedAt:
      profile.blocked_at ?? undefined,
  }
}
// Context

function authUserToFallbackUser(
  supabaseUser: User,
  currentUser: BeyonixUser | null
): BeyonixUser {
  if (currentUser?.id === supabaseUser.id) return currentUser

  const metadata = supabaseUser.user_metadata ?? {}
  const metadataRole =
    supabaseUser.app_metadata?.rol ??
    supabaseUser.app_metadata?.role ??
    metadata.rol
  const role =
    metadataRole === "operador" ||
    metadataRole === "admin" ||
    metadataRole === "super_admin"
      ? metadataRole
      : "cliente"

  return {
    id: supabaseUser.id,
    username: metadata.username ?? undefined,
    name:
      metadata.nombre ??
      metadata.name ??
      supabaseUser.email?.split("@")[0] ??
      "Usuario",
    email: supabaseUser.email ?? metadata.email ?? "",
    rol: role,
    phone: metadata.telefono ?? undefined,
    city: metadata.localidad ?? undefined,
    province: metadata.provincia ?? undefined,
    street: metadata.calle ?? undefined,
    streetNumber: metadata.numero ?? undefined,
    floor: metadata.piso ?? undefined,
    apartment: metadata.departamento ?? undefined,
    postalCode: metadata.codigo_postal ?? undefined,
    references: metadata.referencias ?? undefined,
    createdAt: supabaseUser.created_at,
  }
}

const AuthContext =
  createContext<AuthContextType | null>(
    null
  )
// Provider

export function AuthProvider({
  children,
}: {
  children: ReactNode
}) {
  const [user, setUser] =
    useState<BeyonixUser | null>(
      null
    )

  const [isLoading, setIsLoading] =
    useState(true)
  const [hasSession, setHasSession] =
    useState(false)
  const registrationInProgress = useRef(false)
  const loginInProgress = useRef(false)
  const hasAuthenticatedSession = useRef(false)
  const lastActivityWrite = useRef(0)
  const currentRoleRef = useRef<BeyonixUser["rol"] | null>(null)
  const profileLoadInFlight = useRef<Promise<void> | null>(null)
  const lastProfileLoad = useRef<{ userId: string; at: number } | null>(null)
  const [adminInactivityWarning, setAdminInactivityWarning] = useState(false)
  // Load profile

  const loadProfile =
    useCallback(
      (
        supabaseUser: User,
        accessToken: string
      ) => {
        if (profileLoadInFlight.current) {
          return profileLoadInFlight.current
        }
        if (
          lastProfileLoad.current?.userId === supabaseUser.id &&
          Date.now() - lastProfileLoad.current.at < 2_000
        ) {
          return Promise.resolve()
        }

        const request = (async () => {
        let profile: SupabaseProfile | undefined

        const fetchProfile = (bearer: string) =>
          fetch("/api/auth/profile", {
            headers: {
              Authorization: `Bearer ${bearer}`,
            },
            cache: "no-store",
          })

        try {
          let response = await fetchProfile(accessToken)
          let data = (await response.json()) as {
            profile?: SupabaseProfile
            error?: string
          }

          // Un 401 acá ("Sesión inválida" en /api/auth/profile, ver esa
          // ruta) no siempre significa que el usuario deslogueó -- justo
          // después de un window.location.href (ej. volviendo del checkout
          // por transferencia/Mercado Pago, ver app/checkout/page.tsx), el
          // cliente recién se inicializa y getSession() puede haber
          // devuelto, desde localStorage, un access_token a punto de
          // vencer mientras el refresh automático en background todavía no
          // terminó -- el server sí valida el JWT contra Supabase y lo
          // rechaza aunque la sesión sea, en los hechos, válida. Un solo
          // reintento con un getSession() fresco (dispara el refresh si
          // hace falta) resuelve esa carrera puntual sin enmascarar un 401
          // legítimo: si el token no cambió o el segundo intento también
          // falla, cae exactamente al mismo log/fallback de siempre.
          if (response.status === 401) {
            const { data: { session: freshSession } } =
              await supabase.auth.getSession()

            if (
              freshSession?.access_token &&
              freshSession.access_token !== accessToken
            ) {
              response = await fetchProfile(freshSession.access_token)
              data = (await response.json()) as {
                profile?: SupabaseProfile
                error?: string
              }
            }
          }

          if (!response.ok || !data.profile) {
            console.error("LOAD_PROFILE_API_ERROR", {
              status: response.status,
              error: data.error,
            })
          } else {
            profile = data.profile
          }
        } catch (profileLoadError) {
          console.error(
            "LOAD_PROFILE_ERROR",
            getSupabaseErrorDetails(profileLoadError)
          )
        }

        if (!profile) {
          setUser((currentUser) => {
            const fallbackUser = authUserToFallbackUser(
              supabaseUser,
              currentUser
            )

            currentRoleRef.current = fallbackUser.rol

            if (isAdminSessionRole(fallbackUser.rol)) {
              if (!getLastAuthActivity()) recordAuthActivity()
              if (hasAdminSessionExpired()) {
                void supabase.auth.signOut({ scope: "local" })
                currentRoleRef.current = null
                redirectToLoginWithCurrentPath()
                return null
              }
            }

            return fallbackUser
          })
          return
        }

        if (profile.blocked_at) {
          await supabase.auth.signOut()
          setUser(null)
          return
        }

        const nextUser = profileToUser(
          profile,
          supabaseUser.email ?? "",
          supabaseUser.user_metadata?.username ?? undefined
        )

        currentRoleRef.current = nextUser.rol

        if (isAdminSessionRole(nextUser.rol)) {
          if (!getLastAuthActivity()) recordAuthActivity()
          if (hasAdminSessionExpired()) {
            await supabase.auth.signOut({ scope: "local" })
            currentRoleRef.current = null
            setUser(null)
            redirectToLoginWithCurrentPath()
            return
          }
        }

        setUser(nextUser)
        })()

        profileLoadInFlight.current = request
        void request.finally(() => {
          lastProfileLoad.current = {
            userId: supabaseUser.id,
            at: Date.now(),
          }
          if (profileLoadInFlight.current === request) {
            profileLoadInFlight.current = null
          }
        })

        return request
      },
      []
    )
  // Session listener

  useEffect(() => {
    let inactivityLogoutInProgress = false
    const initializationTimeout = window.setTimeout(() => {
      setIsLoading(false)
    }, AUTH_INITIALIZATION_TIMEOUT_MS)

    function clearAuthenticatedUser() {
      hasAuthenticatedSession.current = false
      currentRoleRef.current = null
      setAdminInactivityWarning(false)
      clearAuthActivity()
      setUser(null)
      setHasSession(false)
    }

    async function logoutExpiredSession() {
      if (inactivityLogoutInProgress) return

      inactivityLogoutInProgress = true
      clearAuthenticatedUser()

      try {
        await supabase.auth.signOut({ scope: "local" })
      } finally {
        setIsLoading(false)
        inactivityLogoutInProgress = false

        redirectToLoginWithCurrentPath()
      }
    }

    function acceptAuthenticatedSession() {
      hasAuthenticatedSession.current = true
      setHasSession(true)
    }

    function validatePersistentSession() {
      if (!hasAuthenticatedSession.current) return true

      if (hasPersistentSessionExpired()) {
        void logoutExpiredSession()
        return false
      }

      return true
    }

    function validateAdminActivity() {
      if (
        hasAuthenticatedSession.current &&
        isAdminSessionRole(currentRoleRef.current)
      ) {
        const remainingMs = getAdminSessionRemainingMs()

        if (remainingMs <= 0) {
          void logoutExpiredSession()
          return false
        }

        setAdminInactivityWarning(
          remainingMs <= AUTH_ADMIN_WARNING_THRESHOLD_MS
        )
      }

      return true
    }

    function trackActivity() {
      if (
        !hasAuthenticatedSession.current ||
        !isAdminSessionRole(currentRoleRef.current)
      ) {
        validatePersistentSession()
        return
      }

      const now = Date.now()

      if (
        now - lastActivityWrite.current <
        AUTH_ACTIVITY_WRITE_INTERVAL_MS
      ) {
        return
      }

      lastActivityWrite.current = now
      recordAuthActivity()
      setAdminInactivityWarning(false)
    }

    function recordPageClose() {
      if (
        hasAuthenticatedSession.current &&
        isAdminSessionRole(currentRoleRef.current) &&
        !hasAdminSessionExpired()
      ) {
        recordAuthActivity()
      }
    }

    function hideRecoverySessionOutsideReset() {
      if (shouldHideRecoverySession()) {
        setUser(null)
        return
      }

      if (!validatePersistentSession()) return
      validateAdminActivity()
    }

    if (!isTemporaryAuthPage() && hasPersistentSessionExpired()) {
      clearSupabaseBrowserSession()
      clearAuthenticatedUser()
      setIsLoading(false)
    } else {
      getSafeSupabaseSession().then(
        (session) => {
          if (
            session?.user
          ) {
            if (isTemporaryAuthPage()) {
              setUser(null)
              setIsLoading(false)
              return
            }

            ensureSessionStartedAt()

            if (hasPersistentSessionExpired()) {
              void logoutExpiredSession()
              return
            }

            if (shouldHideRecoverySession()) {
              setUser(null)
              setIsLoading(false)
              return
            }

            if (!isEmailConfirmed(session.user)) {
              setUser(null)
              setIsLoading(false)
              return
            }

            if (!isAccountActivated(session.user)) {
              setUser(null)
              setIsLoading(false)
              return
            }

            acceptAuthenticatedSession()

            loadProfile(
              session.user,
              session.access_token
            ).finally(() =>
              setIsLoading(
                false
              )
            )
          } else {
            clearAuthenticatedUser()
            setIsLoading(
              false
            )
          }
        }
      ).catch(() => {
        setUser(null)
        setIsLoading(false)
      })
    }

    const {
      data: {
        subscription,
      },
    } =
      supabase.auth.onAuthStateChange(
        (
          event,
          session
        ) => {
          if (event === "PASSWORD_RECOVERY") {
            localStorage.setItem(PASSWORD_RECOVERY_KEY, "true")
          }

          if (event === "SIGNED_OUT") {
            clearAuthenticatedUser()
            setIsLoading(false)
            return
          }

          if (registrationInProgress.current) {
            setUser(null)
            setIsLoading(false)
            return
          }

          if (
            session?.user
          ) {
            // Toda sesión recién emitida inicia su propio período de
            // actividad. Esto incluye confirmaciones abiertas en otra pestaña.
            if (event === "SIGNED_IN") {
              recordSessionStartedAt()
              recordAuthActivity()
              lastActivityWrite.current = Date.now()
            }

            if (isTemporaryAuthPage()) {
              setUser(null)
              setIsLoading(false)
              return
            }

            if (
              event !== "SIGNED_IN" &&
              hasPersistentSessionExpired()
            ) {
              void logoutExpiredSession()
              return
            }

            if (shouldHideRecoverySession()) {
              setUser(null)
              setIsLoading(false)
              return
            }

            if (!isEmailConfirmed(session.user)) {
              setUser(null)
              setIsLoading(false)
              return
            }

            if (!isAccountActivated(session.user)) {
              setUser(null)
              setIsLoading(false)
              return
            }

            acceptAuthenticatedSession()

            loadProfile(
              session.user,
              session.access_token
            ).finally(() => setIsLoading(false))
          } else {
            clearAuthenticatedUser()
            setIsLoading(false)
          }
        }
      )

    const activityEvents = [
      "keydown",
      "click",
      "mousemove",
      "pointerdown",
      "scroll",
      "touchstart",
    ] as const
    const inactivityCheck = window.setInterval(
      () => {
        if (!validatePersistentSession()) return
        validateAdminActivity()
      },
      60 * 1000
    )

    activityEvents.forEach((eventName) => {
      window.addEventListener(eventName, trackActivity, {
        passive: true,
      })
    })
    window.addEventListener("focus", hideRecoverySessionOutsideReset)
    window.addEventListener("storage", hideRecoverySessionOutsideReset)
    window.addEventListener("pagehide", recordPageClose)
    document.addEventListener(
      "visibilitychange",
      hideRecoverySessionOutsideReset
    )

    return () => {
      window.clearTimeout(initializationTimeout)
      window.clearInterval(inactivityCheck)
      activityEvents.forEach((eventName) => {
        window.removeEventListener(eventName, trackActivity)
      })
      window.removeEventListener("focus", hideRecoverySessionOutsideReset)
      window.removeEventListener("storage", hideRecoverySessionOutsideReset)
      window.removeEventListener("pagehide", recordPageClose)
      document.removeEventListener(
        "visibilitychange",
        hideRecoverySessionOutsideReset
      )
      subscription.unsubscribe()
    }
  }, [loadProfile])
  // Login

  const login =
    useCallback(
      async (
        identifier: string,
        password: string
      ): Promise<{
        ok: boolean
        error?: string
      }> => {
        localStorage.removeItem(PASSWORD_RECOVERY_KEY)

        loginInProgress.current = true

        // Resolución identificador (email o username) -> cuenta y
        // verificación de contraseña, 100% server-side (ver
        // lib/auth/login.ts). Antes esto llamaba a
        // supabase.rpc("get_profile_email_by_username", ...) directo desde
        // acá con la anon key: esa función estaba otorgada a
        // anon/authenticated, así que cualquiera podía resolver el email
        // real de cualquier username sin autenticarse (ver migración
        // 20260912120000_lock_username_email_rpc_and_unique_username). El
        // navegador ahora nunca ve el email resuelto ni puede distinguir
        // "no existe" de "contraseña incorrecta".
        let response: Response

        try {
          response = await fetch("/api/auth/login", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ identifier, password }),
          })
        } catch {
          loginInProgress.current = false
          return {
            ok: false,
            error: "No se pudo iniciar sesión. Revisá tu conexión.",
          }
        }

        const data = (await response.json().catch(() => null)) as {
          ok?: boolean
          error?: string
          session?: { access_token: string; refresh_token: string }
        } | null

        if (!response.ok || !data?.ok || !data.session) {
          loginInProgress.current = false
          return {
            ok: false,
            error: data?.error || "Ocurrió un error al iniciar sesión.",
          }
        }

        recordSessionStartedAt()
        recordAuthActivity()

        const { data: sessionData, error: setSessionError } =
          await supabase.auth.setSession(data.session)

        if (setSessionError || !sessionData.user) {
          loginInProgress.current = false
          clearAuthActivity()

          return {
            ok: false,
            error: "Ocurrió un error al iniciar sesión.",
          }
        }

        const supabaseUser = sessionData.user

        if (!isEmailConfirmed(supabaseUser)) {
          await supabase.auth.signOut()
          loginInProgress.current = false
          clearAuthActivity()
          setUser(null)

          return {
            ok: false,
            error:
              "Tenés que confirmar tu correo antes de iniciar sesión.",
          }
        }

        if (!isAccountActivated(supabaseUser)) {
          await supabase.auth.signOut()
          loginInProgress.current = false
          clearAuthActivity()
          setUser(null)

          return {
            ok: false,
            error:
              "Tenés que completar la activación desde el botón del correo antes de iniciar sesión.",
          }
        }

        await loadProfile(
          supabaseUser,
          sessionData.session!.access_token
        )

        loginInProgress.current = false

        return {
          ok: true,
        }
      },
      [loadProfile]
    )
  // Register

  const register =
    useCallback(
      async (
        form: RegisterPayload
      ): Promise<RegisterResult> => {
        localStorage.removeItem(PASSWORD_RECOVERY_KEY)

        const validationError =
          validateRegisterPayload({
            username:
              form.username,
            name:
              form.name,
            email:
              form.email,
            dni:
              form.dni,
            address:
              form.address ?? "",
            street:
              form.street ?? "",
            streetNumber:
              form.streetNumber ?? "",
            locality:
              form.locality ?? "",
            province:
              form.province ?? "",
            postalCode:
              form.postalCode ?? "",
            phone:
              form.phone ?? "",
            password:
              form.password,
            references:
              form.references,
          })

        if (validationError) {
          return {
            ok: false,
            error:
              validationError,
          }
        }

        const { data: isBlocked } =
          await supabase.rpc(
            "is_client_registration_blocked",
            {
              email_input:
                form.email.trim().toLowerCase(),
              username_input:
                normalizeUsername(form.username) ?? "",
              phone_input:
                form.phone?.trim() ?? "",
            }
          )

        if (isBlocked) {
          return {
            ok: false,
            error:
              "No podemos crear una cuenta con esos datos.",
          }
        }

        // El servidor confirma que el código postal corresponda ANTES de crear
        // la cuenta: signUp crea usuario y perfil juntos.
        const address: { field?: unknown; error?: unknown; ok?: unknown } | null = await fetch("/api/auth/register/address", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ province: form.province, locality: form.locality, postalCode: form.postalCode }),
          signal: AbortSignal.timeout(15_000),
        }).then((response) => response.json()).catch(() => null)
        if (address?.ok !== true) {
          return address?.field === "postalCode" && typeof address.error === "string"
            ? { ok: false, field: "postalCode", error: address.error }
            : { ok: false, error: SIGNUP_CONNECTIVITY_ERROR }
        }

        registrationInProgress.current = true
        // Misma normalización (trim + lowercase) que app/api/auth/profile/route.ts
        // (PATCH) y que get_profile_email_by_username()/el índice
        // profiles_username_lower_unique -- ver lib/auth/username.ts.
        const username = normalizeUsername(form.username) ?? ""
        const email = form.email.trim().toLowerCase()
        const emailRedirectTo =
          typeof window !== "undefined"
            ? window.location.origin
            : undefined
        const confirmationHandoff = crypto.randomUUID()
        const profilePayload = {
          email,
          username,
          nombre: form.name.trim(),
          dni: normalizeDni(form.dni),
          telefono: normalizeArgentineNationalPhone(form.phone) || null,
          calle: form.street?.trim() || null,
          numero: form.streetNumber?.trim() || null,
          piso: form.floor?.trim() || null,
          departamento: form.apartment?.trim().toLocaleUpperCase("es-AR") || null,
          localidad: form.locality?.trim() || null,
          codigo_postal: normalizeArgentinePostalCode(form.postalCode ?? "") || null,
          provincia: form.province?.trim() || null,
          referencias: form.references?.trim() || null,
          confirmation_handoff: confirmationHandoff,
          confirmation_handoff_created_at: new Date().toISOString(),
        }

        const executeSignup = () =>
          supabase.auth.signUp({
            email,
            password: form.password,
            options: {
              emailRedirectTo,
              data: {
                ...profilePayload,
              },
            },
          })
        let signupResult: Awaited<ReturnType<typeof executeSignup>>

        try {
          signupResult = await executeSignup()
        } catch (signupError) {
          registrationInProgress.current = false
          const signupDetails = getSupabaseErrorDetails(signupError)

          console.error("AUTH_SIGNUP_THROWN_ERROR", {
            ...signupDetails,
            status:
              typeof signupError === "object" &&
              signupError !== null &&
              "status" in signupError
                ? signupError.status
                : undefined,
            name:
              signupError instanceof Error
                ? signupError.name
                : undefined,
            cause:
              signupError instanceof Error
                ? signupError.cause
                : undefined,
          })

          return {
            ok: false,
            error:
              SIGNUP_CONNECTIVITY_ERROR,
          }
        }

        const { data, error } = signupResult

        if (error) {
          registrationInProgress.current = false
          console.error("AUTH_SIGNUP_ERROR", {
            message: error.message,
            status: error.status,
            name: error.name,
            cause: error.cause,
            code: error.code,
            error,
          })

          return {
            ok: false,
            ...mapSignupError(error),
          }
        }

        if (!data.user) {
          registrationInProgress.current = false
          console.error("AUTH_SIGNUP_MISSING_USER", {
            data,
          })

          return {
            ok: false,
            error:
              "No pudimos crear la cuenta. Revisá los datos o intentá nuevamente en unos minutos.",
          }
        }

        if (
          Array.isArray(data.user.identities) &&
          data.user.identities.length === 0
        ) {
          registrationInProgress.current = false
          setUser(null)

          return {
            ok: false,
            field: "email",
            error:
              SIGNUP_EXISTING_EMAIL_ERROR,
          }
        }

        if (
          data.session ||
          isEmailConfirmed(data.user)
        ) {
          // Confirmación automática: la cuenta YA existe, así que es un alta
          // correcta; informarla como error habilitaba una segunda solicitud.
          // La sesión que entrega el alta no se usa: se ingresa con la contraseña.
          if (data.session) {
            const { error: signOutError } = await supabase.auth
              .signOut()
              .catch((error: unknown) => ({ error }))

            // Si el cierre falla, supabase-js conserva la sesión guardada.
            if (signOutError) clearSupabaseBrowserSession()
          }

          registrationInProgress.current = false
          setUser(null)

          return {
            ok: true,
            requiresConfirmation: false,
          }
        }

        setUser(null)
        registrationInProgress.current = false

        return {
          ok: true,
          requiresConfirmation: true,
          pendingUserId: data.user.id,
          confirmationHandoff,
        }
      },
      [loadProfile]
    )
  // Logout

  const logout =
    useCallback(
      async () => {
        await supabase.auth.signOut()

        localStorage.removeItem(PASSWORD_RECOVERY_KEY)
        clearAuthActivity()
        localStorage.removeItem("beyonix-cart")
        sessionStorage.removeItem("beyonix-cart")

        setUser(null)
      },
      []
    )

  const keepAdminSessionAlive =
    useCallback(() => {
      if (!isAdminSessionRole(currentRoleRef.current)) return

      recordAuthActivity()
      lastActivityWrite.current = Date.now()
      setAdminInactivityWarning(false)
    }, [])
  // Update user

  const updateUser =
    useCallback(
      async (
        data: Partial<BeyonixUser>
      ) => {
        if (!user) {
          return
        }

        const session = await getSafeSupabaseSession()

        if (!session?.access_token) {
          throw new Error("No se pudo validar la sesión.")
        }

        const response = await fetch("/api/auth/profile", {
          method: "PATCH",
          headers: {
            Authorization: `Bearer ${session.access_token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(data),
        })
        const result = await response.json().catch(() => ({}))

        if (!response.ok || !result.profile) {
          throw new Error(result.error || "No se pudo guardar el perfil.")
        }

        const nextProfile = result.profile as SupabaseProfile

        setUser(
          profileToUser(
            nextProfile,
            nextProfile.email ?? user.email,
            user.username,
          )
        )
      },
      [user]
    )
  // Admin

  const isSuperAdmin =
    user?.rol?.toLowerCase() ===
    "super_admin"

  const isAdmin =
    user?.rol?.toLowerCase() ===
      "admin" ||
    isSuperAdmin
  const isOperator =
    user?.rol?.toLowerCase() ===
    "operador"
  const isInternal =
    isOperator ||
    isAdmin
  // Provider

  return (
    <AuthContext.Provider
      value={{
        user,

        isLoading,
        hasSession,

        isAdmin,
        isInternal,
        isOperator,
        isSuperAdmin,

        login,

        register,

        logout,

        updateUser,
      }}
    >
      {children}
      {adminInactivityWarning && isAdminSessionRole(user?.rol) && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-5 right-5 z-200 w-[min(360px,calc(100vw-2rem))] rounded-2xl border border-beyonix-blue-light/30 bg-[#0B1118]/95 p-4 font-heading text-white shadow-2xl shadow-black/55 backdrop-blur-md"
        >
          <p className="text-sm font-semibold">
            Tu sesión se cerrará pronto por inactividad.
          </p>
          <button
            type="button"
            onClick={keepAdminSessionAlive}
            className="mt-3 h-9 cursor-pointer rounded-xl border border-beyonix-blue-light/35 bg-beyonix-blue/45 px-3 text-sm font-semibold text-white transition-colors hover:bg-beyonix-blue"
          >
            Mantener sesión
          </button>
        </div>
      )}
    </AuthContext.Provider>
  )
}
// Hook

export function useAuth(): AuthContextType {
  const ctx =
    useContext(AuthContext)

  if (!ctx) {
    throw new Error(
      "useAuth debe usarse dentro de <AuthProvider>"
    )
  }

  return ctx
}
