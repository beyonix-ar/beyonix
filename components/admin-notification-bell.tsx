"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import { useRouter } from "next/navigation"
import { Bell } from "lucide-react"

import {
  isAdminActionNotification,
  markAdminNotificationRead,
  type AdminNotification,
  type AdminNotificationGroups,
  type AdminNotificationTone,
} from "@/lib/admin/admin-notifications"
import { PAYMENT_INCIDENTS_UNAVAILABLE_EVENT_KEY } from "@/lib/admin/admin-notification-rules"
import {
  ADMIN_ATTENTION_WARNING,
  ADMIN_SENSITIVE_DANGER,
  isAdminSensitiveNotification,
} from "@/lib/admin/admin-sensitive-visuals"
import {
  ACCOUNT_NOTIFICATION_DANGER,
  ACCOUNT_NOTIFICATION_SUCCESS,
  ACCOUNT_NOTIFICATION_WARNING,
} from "@/lib/account/account-notification-visuals"
import { AdminNotificationsPopover } from "@/components/admin-notifications-popover"
import { NotificationCountBadge } from "@/components/notification-count-badge"
import {
  countUnreadNotifications,
  getNotificationsButtonLabel,
} from "@/lib/notifications/notification-badge"
import { cn } from "@/lib/utils"

const ADMIN_NEUTRAL_BELL_STYLE =
  "admin-ds-notification-bell"
const ADMIN_NEUTRAL_BADGE_STYLE = "admin-ds-notification-count"
const ADMIN_INCOMING_PAYMENT_BELL_STYLE = "admin-ds-bell-button-payment"
const ADMIN_INCOMING_PAYMENT_BADGE_STYLE = "admin-ds-notification-count-payment"

// Variante "storefront": este mismo componente se reutiliza fuera del panel
// admin (SiteHeader, badge flotante de checkout) -- ahí NO está dentro de
// .beyonix-admin-shell, así que las clases admin-ds-* (pensadas y sólo
// themeadas para data-admin-theme) no tienen ningún override de light
// disponible en ese contexto y quedan con su valor base fijo. La variante
// "storefront" usa clases propias, themeadas con data-account-theme (el
// mismo mecanismo que header/carrito/dropdown de usuario), dejando
// admin-ds-* -- y por lo tanto el panel admin real -- completamente
// intactos.
// Estado neutro: mismo botón que la campana de cliente y el toggle de tema.
const STOREFRONT_NEUTRAL_BELL_STYLE = "beyonix-header-icon-button"
const STOREFRONT_NEUTRAL_BADGE_STYLE = "beyonix-header-notif-badge"

interface AdminNotificationBellProps {
  tone: AdminNotificationTone
  groups: AdminNotificationGroups
  notifications: AdminNotification[]
  loading?: boolean
  error?: string
  onRetry?: () => void
  align?: "start" | "end"
  variant?: "admin" | "storefront"
}

export function AdminNotificationBell({
  tone,
  groups,
  notifications: loadedNotifications,
  loading = false,
  error = "",
  onRetry,
  align = "end",
  variant = "admin",
}: AdminNotificationBellProps) {
  const isStorefront = variant === "storefront"
  const router = useRouter()
  const [open, setOpen] = useState(false)
  // Lectura optimista: la información leída sale de la lista (y del contador)
  // sin esperar la recarga; las acciones siguen hasta resolverse.
  const [readIds, setReadIds] = useState<ReadonlySet<string>>(() => new Set())
  const notifications = useMemo(
    () => loadedNotifications.filter((notification) => !readIds.has(`${notification.id}@${notification.eventAt}`)),
    [loadedNotifications, readIds],
  )
  // Misma lista que muestra el desplegable (acciones + información sin leer).
  const count = countUnreadNotifications(notifications, (notification) => notification.isRead)
  const rootRef = useRef<HTMLDivElement>(null)
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearCloseTimer = () => {
    if (!closeTimerRef.current) return
    clearTimeout(closeTimerRef.current)
    closeTimerRef.current = null
  }

  const openPopover = () => {
    clearCloseTimer()
    setOpen(true)
  }

  const scheduleClosePopover = () => {
    clearCloseTimer()
    closeTimerRef.current = setTimeout(() => {
      setOpen(false)
      closeTimerRef.current = null
    }, 500)
  }

  useEffect(() => {
    if (!open) return

    const handleOutside = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false)
    }

    document.addEventListener("mousedown", handleOutside)
    document.addEventListener("keydown", handleEscape)
    return () => {
      document.removeEventListener("mousedown", handleOutside)
      document.removeEventListener("keydown", handleEscape)
    }
  }, [open])

  useEffect(() => {
    return () => {
      clearCloseTimer()
    }
  }, [])

  const handleNotificationClick = async (notification: AdminNotification) => {
    clearCloseTimer()
    setOpen(false)
    // Incidencias de Mercado Pago sin verificar: "Actualizar" vuelve a consultar.
    if (notification.eventKey === PAYMENT_INCIDENTS_UNAVAILABLE_EVENT_KEY && onRetry) {
      onRetry()
      return
    }
    if (
      notification.type !== "payment" &&
      notification.type !== "shipping" &&
      notification.type !== "mercadolibre_return"
    ) {
      if (!isAdminActionNotification(notification)) {
        setReadIds((current) => new Set(current).add(`${notification.id}@${notification.eventAt}`))
      }
      await markAdminNotificationRead(notification)
    }
    router.push(notification.actionUrl)
  }

  const mercadoLibreReturnTone =
    tone === "mercadolibre_return" &&
    groups.mercadolibre_return > 0
  const sensitiveTone =
    !mercadoLibreReturnTone &&
    (tone === "cancellation" ||
      tone === "claim" ||
      notifications.some(
        (notification) =>
          notification.type !== "mercadolibre_return" &&
          isAdminSensitiveNotification(notification),
      ))
  const incomingPaymentTone = notifications.some((notification) =>
    notification.eventKey.startsWith("balance-topup:"),
  )

  return (
    <div
      ref={rootRef}
      className="relative"
      onMouseEnter={openPopover}
      onMouseLeave={scheduleClosePopover}
    >
      <button
        type="button"
        aria-label={error ? "No se pudieron cargar las alertas. Abrir para reintentar" : getNotificationsButtonLabel("Abrir notificaciones administrativas", count)}
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
        onFocus={openPopover}
        className={cn(
          isStorefront ? "beyonix-header-notif-trigger" : "admin-ds-bell-button",
          "relative flex size-11 cursor-pointer items-center justify-center rounded-full border transition-all",
          !isStorefront && "text-white",
          isStorefront && "focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-[var(--account-focus-ring)]",
          count > 0
            ? isStorefront
              ? mercadoLibreReturnTone
                ? ACCOUNT_NOTIFICATION_WARNING.trigger
                : sensitiveTone
                  ? ACCOUNT_NOTIFICATION_DANGER.trigger
                  : incomingPaymentTone
                    ? ACCOUNT_NOTIFICATION_SUCCESS.trigger
                    : STOREFRONT_NEUTRAL_BELL_STYLE
              : mercadoLibreReturnTone
                ? ADMIN_ATTENTION_WARNING.action
                : sensitiveTone
                  ? ADMIN_SENSITIVE_DANGER.action
                  : incomingPaymentTone
                    ? ADMIN_INCOMING_PAYMENT_BELL_STYLE
                    : ADMIN_NEUTRAL_BELL_STYLE
            : isStorefront
              ? STOREFRONT_NEUTRAL_BELL_STYLE
              : "admin-ds-bell-button-idle",
        )}
      >
        <Bell className="size-4.5" />
        {error && <span role="status" className="absolute -right-1 -top-1 rounded-full bg-red-600 px-1.5 text-xs text-white">!</span>}
        {!error && (
          <NotificationCountBadge
            count={count}
            className={cn(
              isStorefront
                ? mercadoLibreReturnTone
                  ? ACCOUNT_NOTIFICATION_WARNING.badge
                  : sensitiveTone
                    ? ACCOUNT_NOTIFICATION_DANGER.badge
                    : incomingPaymentTone
                      ? ACCOUNT_NOTIFICATION_SUCCESS.badge
                      : STOREFRONT_NEUTRAL_BADGE_STYLE
                : mercadoLibreReturnTone
                  ? `${ADMIN_ATTENTION_WARNING.dot} text-black`
                  : sensitiveTone
                    ? `${ADMIN_SENSITIVE_DANGER.dot} text-black`
                    : incomingPaymentTone
                      ? ADMIN_INCOMING_PAYMENT_BADGE_STYLE
                      : ADMIN_NEUTRAL_BADGE_STYLE,
            )}
          />
        )}
      </button>

      {open && (
        <div
          className={cn(
            isStorefront ? "beyonix-header-notif-position" : "admin-ds-popover-position",
            "absolute top-[52px] z-100 w-72 sm:w-80",
            align === "start" ? "left-0" : "right-0",
          )}
          onMouseEnter={openPopover}
          onMouseLeave={scheduleClosePopover}
        >
          <AdminNotificationsPopover
            notifications={notifications}
            loading={loading}
            error={error}
            onRetry={onRetry}
            variant={variant}
            onNotificationClick={(notification) => {
              void handleNotificationClick(notification)
            }}
          />
        </div>
      )}
    </div>
  )
}
