"use client"

import {
  type ReactNode,
  startTransition,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"

import Image from "next/image"
import Link from "next/link"
import dynamic from "next/dynamic"

import {
  useRouter,
} from "next/navigation"

import {
  AlertCircle,
  AlertTriangle,
  Check,
  ChevronDown,
  Clock3,
  CreditCard,
  Home,
  IdCard,
  Landmark,
  Loader2,
  Mail,
  MapPin,
  Minus,
  Plus,
  ShieldCheck,
  Smartphone,
  Trash2,
  Truck,
  UserRound,
  Wallet,
} from "lucide-react"

import {
  Button,
} from "@/components/ui/button"
import {
  useAuth,
} from "@/context/auth-context"
import { getCheckoutEntryHref } from "@/lib/cart/checkout-entry"
import {
  useCart,
} from "@/context/cart-context"
import { useCustomerCredit } from "@/context/customer-credit-context"

import {
  Input,
} from "@/components/ui/input"

import {
  Label,
} from "@/components/ui/label"
import { BeyonixButton } from "@/components/beyonix-ui"
import { CheckoutHeader } from "@/components/checkout/checkout-header"
import { checkoutSecondaryButtonClassName } from "@/components/checkout/checkout-button-styles"
import { GeographicSelect } from "@/components/checkout/geographic-select"
import { PostalCodeMessages, PostalCodeSuggestions } from "@/components/checkout/postal-code-assist"
import { usePostalCodeAssist } from "@/hooks/use-postal-code-assist"
import { localityToSelectOption } from "@/hooks/use-territorial-selector"
import {
  CheckoutBillingSection,
  getFirstInvalidBillingField,
  initialCheckoutBilling,
  isCheckoutBillingField,
  toCheckoutBillingPayload,
  type CheckoutBillingField,
  type CheckoutBillingState,
} from "@/components/checkout/checkout-billing-section"
import { PublicMinimalHeader } from "@/components/public-minimal-header"
import { ArgentinaPhoneInput } from "@/components/phone/argentina-phone-input"
import { PaymentInfoModal } from "@/components/checkout/payment-info-modal"
import { MercadoPagoCashMedia } from "@/components/checkout/mercadopago-cash-media"
import {
  CheckoutPaymentMediaPanel,
  CheckoutPaymentOptionCard,
  checkoutOptionClassName,
  checkoutOptionSelectedClassName,
  type CheckoutPaymentOption,
} from "@/components/checkout/checkout-payment-media-panel"
import {
  InsufficientStockModal,
  type InsufficientStockModalItem,
} from "@/components/checkout/insufficient-stock-modal"
import { storeGuestOrderToken } from "@/lib/orders/guest-order-token-client"
import { currentAnalyticsSessionId, trackCheckoutStarted } from "@/lib/analytics/track-commerce"

import {
  Separator,
} from "@/components/ui/separator"

import {
  CART_STOCK_ISSUES_MESSAGE,
  getCartStockIssueMessage,
  getCartStockIssues,
  getMaxPurchasableQuantity,
  getQuantityLimitMessage,
  RESERVATION_AUTH_REQUIRED_MESSAGE,
  RESERVATION_BLOCKED_MESSAGE,
  getStockStatus,
  getStockStatusLabel,
  type StockStatus,
} from "@/lib/cart/stock-status"

import {
  calculateCartTotals,
} from "@/lib/cart/cart-totals"
import {
  getCheckoutInstallmentsLabels,
  getCheckoutInstallmentsOptionCopy,
  getPriceWithoutNationalTaxes,
} from "@/lib/pricing/financed-pricing"
import {
  getInterestFreeMessage,
} from "@/lib/pricing/interest-free-communication"
import { getTransferSummaryBreakdown } from "@/lib/payments/transfer-checkout"
import {
  calculateMercadoPagoCheckoutPricing,
  getMercadoPagoModeQuote,
  getMercadoPagoSummaryBreakdown,
  getCheckoutSummaryLineAmounts,
  type CheckoutPricingLine,
  type MercadoPagoCheckoutMode,
  getMercadoPagoFinancingCandidates,
} from "@/lib/pricing/checkout-pricing"
import {
  buildPricingSelectionKey,
  finishPricingConflictSync,
  getCheckoutCommercialNotice,
  getDetectedCommercialChange,
  getPricingConflictStatus,
  getPricingConflictStatusMessage,
  pricingConflictBlocksPayment as isPricingConflictBlockingPayment,
  type DetectedCommercialChange,
  type PricingConflict,
} from "@/lib/cart/cart-catalog-refresh"
import { variantSwatchStyle } from "@/lib/products/variant-swatch"
import { isRandomColorName } from "@/lib/products/color-mode"
import {
  getCartStockReservation,
  reserveCartStock,
  type StockReservationItem,
  type StockReservationResult,
} from "@/lib/cart/stock-reservations"
import {
  CHECKOUT_RESERVATION_LOCKED_MESSAGE,
  CHECKOUT_STEP_RESERVATION_KEY,
  formatReservationCountdown,
  reservationItemsFromCart,
  reservationMatchesCart,
  reservationSecondsLeft,
} from "@/lib/cart/checkout-step-reservation"
import { useCommercialRefresh } from "@/hooks/use-commercial-refresh"
import {
  calculateStoreBenefitDiscount,
  getStoreBenefitLabel,
  type StoreBenefitType,
} from "@/lib/customer-store-benefits"
import {
  calculateCustomerShippingCost,
  calculateShippingBonus,
  hasShippingBonus,
} from "@/lib/store-config"
import {
  formatDeliveryAddress,
  parseDeliveryAddress,
} from "@/lib/delivery-address"
import {
  ARGENTINA_PROVINCES,
  FIELD_LIMITS,
  normalizeArgentineLocality,
  normalizeArgentineLocationKey,
} from "@/lib/validation/account-fields"
import {
  isValidArgentineNationalPhone,
  normalizeArgentineNationalPhone,
} from "@/lib/validation/phone-ar"
import {
  ANDREANI_LOCALITY_MAX_LENGTH,
  getAndreaniLocalityTooLongMessage,
} from "@/lib/andreani/shipment-limits"
import {
  ANDREANI_DESTINATION_UNAVAILABLE_MESSAGE,
  type AndreaniBranchWithDistance,
} from "@/lib/andreani/types"
import {
  buildShippingQuoteCacheKey,
  buildShippingQuoteKey,
  CheckoutCatalogError,
  findCanonicalLocality,
  getLocalitiesForProvince,
  getPostalCodesForLocality,
  getCorreoArgentinoQuoteOptions,
  getShippingQuoteOptions,
  isQuotableDestination,
  mapCartItemsToQuoteItems,
  peekLocalitiesForProvince,
  peekPostalCodesForLocality,
  peekCorreoArgentinoQuoteOptions,
  peekShippingQuoteOptions,
  resolvePostalCodeFromCatalog,
  type CheckoutLocalityOption,
  type CheckoutPostalCodeResult,
  type CheckoutQuoteDestinationInput,
  type CheckoutQuoteRawOption,
  type CorreoArgentinoQuoteRawOption,
} from "@/lib/andreani/checkout-quote-client"
import {
  CHECKOUT_SERVICE_LABELS,
  mapCorreoArgentinoCheckoutOptions,
  type CarrierCheckoutBranch,
} from "@/lib/shipping/carrier-checkout-options"
import { CarrierBranchList } from "@/components/checkout/carrier-branch-list"
import { anchorPromise, readClocks, useSameDayNote, type AnchoredPromise } from "@/components/checkout/local-delivery-promise"
import { ShippingSelector } from "@/components/checkout/shipping-selector"
import { ALL_QUOTE_CARRIERS, CENTRAL_QUOTE_TIMEOUT_MS, CENTRAL_QUOTE_VALIDITY_MS, centralQuoteNotice, fetchCentralQuote, type CarrierQuoteStatus } from "@/lib/shipping/multicarrier/central-quote-types"
import { buildShippingOptionGroups, etaFromCarrierDays, SHIPPING_PROVIDER_NAMES, type ShippingEta } from "@/lib/shipping/multicarrier/option-cards"
import {
  calculateTransferPaymentTotalAfterCustomerCredit,
} from "@/lib/payments/transfer"
import {
  calculateCustomerCreditApplication,
  getMaxApplicableCustomerCredit,
} from "@/lib/customer-credit"
import {
  PUBLIC_ERROR_MESSAGES,
  getPublicErrorMessage,
  toPublicMessage,
} from "@/lib/public-error-message"

import {
  cn,
} from "@/lib/utils"
import { FreeShippingBar } from "@/components/cart/free-shipping-bar"
import {
  LOCAL_DELIVERY_NAME,
  LOCAL_DELIVERY_PROVIDER,
  LOCAL_DELIVERY_SUBTITLE,
  quoteLocalDeliveryForDestination,
} from "@/lib/shipping/local-delivery"
import {
  getCheckoutShippingOptionKey,
  isCheckoutShippingSelectionLost,
  LOCAL_DELIVERY_OPTION_KEY,
  resolveCheckoutShippingSelection,
  sortCheckoutShippingOptions,
  type CheckoutShippingModality,
  type CheckoutShippingOptionKey,
  type CheckoutShippingProvider,
  type CheckoutShippingServiceKey,
} from "@/lib/shipping/checkout-shipping-options"
import { Footer } from "@/components/footer"
import { useSiteSettings } from "@/hooks/use-site-settings"
import { useScrollOnStepChange } from "@/hooks/use-scroll-on-step-change"
import {
  invalidateInterestFreeInstallments,
  readInterestFreeBrands,
  useInterestFreeInstallments,
} from "@/hooks/use-interest-free-installments"

// Leaflet (mapa de sucursales) sólo se descarga cuando el cliente elige
// "sucursal" -- este import dinámico mantiene ese bundle entero (leaflet +
// react-leaflet + su CSS) fuera del checkout de domicilio.
const BranchMapPicker = dynamic(
  () =>
    import("@/components/checkout/branch-map-picker").then(
      (module) => module.BranchMapPicker,
    ),
  {
    ssr: false,
    loading: () => (
      <div className="flex h-64 items-center justify-center rounded-2xl border border-beyonix-blue-light/16 bg-black/20 text-xs text-white/50 lg:h-[420px]">
        Cargando mapa de sucursales…
      </div>
    ),
  },
)

function formatPrice(
  price: number
): string {
  const safePrice = Number.isFinite(price) ? price : 0

  return new Intl.NumberFormat(
    "es-AR",
    {
      style: "currency",
      currency: "ARS",
      minimumFractionDigits: 0,
    }
  ).format(safePrice)
}

const cfteaPercentFormatter = new Intl.NumberFormat("es-AR", {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
})

function formatCfteaPercent(value: number) {
  return cfteaPercentFormatter.format(value)
}

function getShippingOptionLabel(type: ShippingType) {
  return type === "domicilio" ? "Envío a domicilio" : "Entrega en sucursal"
}

function getStockIndicatorClassName(status: StockStatus) {
  // Tokens semánticos (--account-warning/danger/success-text) en vez de
  // colores fijos de Tailwind: esos ya tienen su propia variante clara
  // (ámbar/rojo/verde oscuro, legible sobre fondo claro) y oscura (pastel,
  // legible sobre fondo oscuro) -- un color fijo de paleta como
  // text-amber-200 no reacciona al theme y sobre el Resumen del pedido en
  // Light quedaba prácticamente invisible.
  if (status === "low") {
    return "text-[var(--account-warning-text)]"
  }

  if (status === "out") {
    return "text-[var(--account-danger-text)]"
  }

  return "text-[var(--account-success-text)]"
}

function getStockIndicatorSymbol(status: StockStatus) {
  if (status === "available") return "✓"

  return ""
}

/**
 * Opciones de pago VISIBLES: el cliente elige una sola, ANTES de Mercado
 * Pago. "1 pago" = precio contado; "Cuotas sin interés" = UNA opción con el
 * precio financiado del tier (la cuota más alta que confirma Mercado Pago).
 * La cantidad de cuotas se elige dentro de Checkout Pro, hasta ese tier. Por
 * debajo se representan con medio `mercadopago` / `transferencia` +
 * modalidad `cash` / `financed`.
 */
const CHECKOUT_PAYMENT_METHOD_IDS = ["mercadopago", "transferencia"] as const

function getCheckoutPaymentOption(
  selectedPayment: string,
  mercadoPagoMode: MercadoPagoCheckoutMode,
): CheckoutPaymentOption | null {
  if (selectedPayment === "transferencia") return "transferencia"
  if (selectedPayment !== "mercadopago") return null
  return mercadoPagoMode === "financed" ? "mercadopago_installments" : "mercadopago_cash"
}

const checkoutInputClassName =
  "beyonix-checkout-input h-10 rounded-lg border-beyonix-blue-light/18 bg-[#10151C] font-heading text-sm font-semibold text-white placeholder:text-white/36 hover:border-beyonix-blue-light/35 focus-visible:border-beyonix-blue-light/65 focus-visible:ring-2 focus-visible:ring-beyonix-blue-light/18"

const checkoutPanelClassName =
  "checkout-panel relative overflow-hidden rounded-xl border border-beyonix-blue-light/18 bg-[#0B1118] shadow-[0_24px_70px_rgba(0,0,0,0.34)]"

const checkoutFormPanelClassName =
  "checkout-panel checkout-form-panel relative overflow-hidden rounded-xl border border-[#112A43] bg-[#070C12] shadow-[0_24px_70px_#000000]"

const checkoutSectionHeadingClassName =
  "border-l-4 border-beyonix-blue py-0.5 pl-3 text-lg font-bold text-white"

const checkoutDividerClassName =
  "h-px flex-1 bg-beyonix-blue-light/14"

const checkoutSectionKickerClassName =
  "shrink-0 text-9px font-bold uppercase tracking-[0.16em] text-white/46"

const checkoutManualToggleClassName =
  "text-11px font-bold text-[#4f8cc9]/85 underline-offset-2 hover:text-[#4f8cc9] hover:underline"

const checkoutPrimaryButtonClassName =
  "inline-flex cursor-pointer items-center justify-center gap-2 rounded-lg border border-beyonix-blue-light/42 bg-beyonix-blue font-black text-white shadow-[0_0_14px_rgba(47,111,163,0.16)] transition-all duration-200 hover:border-beyonix-blue-light/70 hover:bg-[#183B5E] hover:shadow-[0_0_18px_rgba(47,111,163,0.22)]"

const checkoutDisabledButtonClassName =
  "cursor-not-allowed border-white/10 bg-[#111820] text-white/45 shadow-none hover:border-white/10 hover:bg-[#111820] hover:text-white/45"

function CheckoutNotice({
  children,
  tone = "info",
  className,
}: {
  children: ReactNode
  tone?: "info" | "error" | "warning"
  className?: string
}) {
  return (
    <div
      className={cn(
        "checkout-note flex items-start gap-2.5 rounded-lg border px-3.5 py-3 text-sm leading-5",
        tone === "error"
          ? "beyonix-checkout-notice-error border-red-400/24 bg-red-500/10 text-red-200"
          : tone === "warning"
            ? "beyonix-checkout-notice-warning border-amber-300/22 bg-amber-300/[0.055] text-white/82"
            : "border-beyonix-blue-light/16 bg-[#10151C] text-white/68",
        className,
      )}
    >
      {tone === "error" ? (
        <AlertCircle className="beyonix-checkout-notice-error-icon mt-0.5 size-4 shrink-0 text-red-300" />
      ) : tone === "warning" ? (
        <Clock3 className="beyonix-checkout-notice-warning-icon mt-0.5 size-4 shrink-0 text-amber-300" />
      ) : null}
      <div className="min-w-0">{children}</div>
    </div>
  )
}

/**
 * Aclaración al confirmar cuotas: Checkout Pro no permite excluir Dinero en
 * cuenta ni fijar un mínimo de cuotas, así que dentro de Mercado Pago el
 * cliente todavía podría elegir 1 pago; el total es el financiado igual. El
 * precio contado se elige en BEYONIX ("Mercado Pago · 1 pago").
 */
const MERCADOPAGO_FINANCED_TOTAL_WARNING =
  "Mercado Pago puede mostrarte 1 pago o Dinero en cuenta: si los usás, se cobra este mismo total financiado. Para pagar el precio contado, volvé y elegí “Mercado Pago · 1 pago”."

const initialCheckoutFormData = {
  nombre: "",
  email: "",
  telefono: "",
  dni: "",
  direccion: "",
  calle: "",
  numero: "",
  piso: "",
  departamento: "",
  cpDestino: "",
  localidad: "",
  provincia: "",
  referencias: "",
}

type ShippingType = CheckoutShippingModality

interface ShippingOption {
  /** Identidad única proveedor:modalidad (Envío BEYONIX y Andreani domicilio son ambos "domicilio"). */
  key: CheckoutShippingOptionKey
  type: ShippingType
  label: string
  description?: string
  /** Transportista: precio logístico cotizado. Envío BEYONIX: importe final al cliente. */
  price: number
  quoteToken: string
  provider: CheckoutShippingProvider
  /** Servicio del transportista (Correo Argentino: clásico/expreso). Andreani y Envío BEYONIX no tienen. */
  service?: CheckoutShippingServiceKey
  quoteStatus: "quoted" | "pending"
  /** Sucursales Andreani reales disponibles para el destino cotizado, ordenadas por cercanía cuando se pudo geocodificar el domicilio. Sólo presente en la opción "sucursal". */
  branches?: AndreaniBranchWithDistance[]
  /** Sucursales de otro transportista (código propio, sin coordenadas). Sólo en "sucursal". */
  carrierBranches?: CarrierCheckoutBranch[]
  /** Plazo informado por el transportista (sólo lo muestra el selector multitransporte). */
  eta?: ShippingEta | null
  /** Selector multitransporte: importe final que calculó el servidor. */
  costCharged?: number
}

/** Envío BEYONIX tal como lo cotizó el servidor (selector multitransporte). */
interface ServerLocalQuote { price: number; listPrice: number; freeThreshold: number; anchored: AnchoredPromise | null }

interface CheckoutStoreBenefit {
  id: string
  benefit_type: StoreBenefitType
  code: string
  percent: number
}

type CheckoutStep = 1 | 2 | 3

const checkoutSteps = [
  {
    id: 1 as const,
    label: "Quién recibe",
  },
  {
    id: 2 as const,
    label: "Envío",
  },
  {
    id: 3 as const,
    label: "Pago",
  },
]

function hasLetters(value: string) {
  return /\p{L}/u.test(value)
}

type RequiredCheckoutField =
  | "nombre"
  | "email"
  | "telefono"
  | "dni"
  | "calle"
  | "numero"
  | "cpDestino"
  | "localidad"
  | "provincia"
  | CheckoutBillingField

function getFirstInvalidCheckoutField(
  data: typeof initialCheckoutFormData
): RequiredCheckoutField | null {
  const nombre = data.nombre.trim()
  const email = data.email.trim()
  const telefono = normalizeArgentineNationalPhone(data.telefono)
  const dni = data.dni.replace(/\D/g, "")
  const calle = data.calle.trim()
  const numero = data.numero.trim()
  const cpDestino = data.cpDestino.trim()
  const localidad = data.localidad.trim()
  const provincia = data.provincia.trim()

  if (nombre.length < 3 || !hasLetters(nombre)) return "nombre"
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return "email"
  if (!isValidArgentineNationalPhone(telefono)) return "telefono"
  if (!/^\d{7,8}$/.test(dni)) return "dni"
  if (calle.length < 2 || calle.length > FIELD_LIMITS.street || !hasLetters(calle)) return "calle"
  if (numero.length < 1) return "numero"
  if (!/^\d{4}$/.test(cpDestino)) return "cpDestino"
  // El límite de Andreani se informa acá, antes del envío y del pago (ver
  // getAndreaniLocalityTooLongMessage); la cuenta conserva el nombre oficial.
  if (
    localidad.length < 2 ||
    localidad.length > ANDREANI_LOCALITY_MAX_LENGTH ||
    !hasLetters(localidad)
  ) {
    return "localidad"
  }
  if (provincia.length < 2 || !hasLetters(provincia)) return "provincia"

  return null
}

function isValidCheckoutForm(data: typeof initialCheckoutFormData) {
  return getFirstInvalidCheckoutField(data) === null
}

export default function CheckoutPage() {
  const router = useRouter()
  const {
    user,
    isLoading,
  } = useAuth()
  useEffect(() => {
    if (!isLoading && !user) router.replace(getCheckoutEntryHref(false))
  }, [isLoading, user, router])
  const {
    cart: items,
    cartSessionId,
    isReady: isCartReady,
    trackPurchase,
    startNewCheckoutSession,
    increaseQuantity,
    decreaseQuantity,
    removeFromCart,
  } = useCart()
  const customerCredit = useCustomerCredit()
  const siteSettings = useSiteSettings()
  const hasCartItems = items.length > 0

  // Analítica: entrada real al checkout con carrito (nunca con el carrito
  // vacío o todavía sin cargar). Uno por sesión: ver trackCheckoutStarted.
  useEffect(() => {
    if (isCartReady && hasCartItems) trackCheckoutStarted()
  }, [isCartReady, hasCartItems])

  const [mounted, setMounted] =
    useState(false)

  const [
    selectedPayment,
    setSelectedPayment,
  ] = useState("")

  const [mercadoPagoMode, setMercadoPagoMode] =
    useState<MercadoPagoCheckoutMode>("cash")
  // Aceptación de términos ligada a la sesión de checkout (cartSessionId):
  // se conserva al cambiar de medio/modalidad y queda sin efecto sola en una
  // compra/sesión nueva (una compra confirmada genera otro id). Nunca se persiste.
  const [termsAcceptedSessionId, setTermsAcceptedSessionId] =
    useState<string | null>(null)
  const termsAccepted =
    Boolean(cartSessionId) && termsAcceptedSessionId === cartSessionId
  // Confirmación antes de ir a Mercado Pago (la preferencia se crea al confirmar).
  const [mercadoPagoConfirmOpen, setMercadoPagoConfirmOpen] = useState(false)
  // Último cambio detectado por el refresco en vivo: un total nunca cambia
  // en silencio (ver getCheckoutCommercialNotice).
  const [commercialChange, setCommercialChange] =
    useState<DetectedCommercialChange | null>(null)
  // 409 PRICING_CHANGED pendiente: su nuevo total manda en el aviso y no se
  // vuelve a pagar hasta que el resumen visible lo muestre.
  const [pricingConflict, setPricingConflict] =
    useState<PricingConflict | null>(null)
  const pricingConflictIdRef = useRef(0)

  const [
    isProcessing,
    setIsProcessing,
  ] = useState(false)

  const [formData, setFormData] =
    useState(initialCheckoutFormData)
  const [billing, setBilling] =
    useState<CheckoutBillingState>(initialCheckoutBilling)
  const [localityOptions, setLocalityOptions] =
    useState<CheckoutLocalityOption[]>([])
  const [postalCodeOptions, setPostalCodeOptions] = useState<string[]>([])
  const [localitiesLoading, setLocalitiesLoading] = useState(false)
  const [localityLoadError, setLocalityLoadError] = useState("")
  const [postalCodesLoading, setPostalCodesLoading] = useState(false)
  // Separado de "sin resultados" real: un timeout/error de red al pedir el
  // catálogo de CP no debe mostrarse como "sin códigos postales disponibles"
  // (ver showManualPostalCodeOption más abajo).
  const [postalCodeLoadError, setPostalCodeLoadError] = useState("")
  const [postalCodeRetryNonce, setPostalCodeRetryNonce] = useState(0)
  const [manualLocalityMode, setManualLocalityMode] = useState(false)
  /** Localidad cuyo catálogo de códigos postales ya respondió. */
  const [postalCodesLoadedFor, setPostalCodesLoadedFor] = useState("")
  const postalCodeAnchorRef = useRef<HTMLDivElement>(null)
  /** La persona vació el código postal: no se le vuelve a completar solo. */
  const postalCodeClearedRef = useRef(false)

  const [checkoutError, setCheckoutError] =
    useState("")
  const [insufficientStockItems, setInsufficientStockItems] =
    useState<InsufficientStockModalItem[]>([])
  const [reservationStockError, setReservationStockError] = useState(false)
  const [shippingMessage, setShippingMessage] =
    useState("")
  const [shippingMessageTone, setShippingMessageTone] =
    useState<"info" | "error">("info")
  const [shippingLoading, setShippingLoading] = useState(false)
  const [shippingQuoteCurrent, setShippingQuoteCurrent] = useState(false)
  const [
    selectedShippingKey,
    setSelectedShippingKey,
  ] = useState<CheckoutShippingOptionKey | null>(null)
  const [shippingOptions, setShippingOptions] =
    useState<ShippingOption[]>([])
  // Andreani identifica sucursales por número; otros transportistas, por código.
  const [selectedSucursalId, setSelectedSucursalId] =
    useState<number | string | null>(null)
  const [currentStep, setCurrentStep] =
    useState<CheckoutStep>(1)
  const checkoutTopRef = useRef<HTMLDivElement>(null)
  useScrollOnStepChange(currentStep, checkoutTopRef)
  const [stockReservation, setStockReservation] = useState<{
    expiresAt: string
    serverNow: string
    receivedAt: number
    items: ReturnType<typeof reservationItemsFromCart>
  } | null>(null)
  const [reservationSeconds, setReservationSeconds] = useState(0)
  const [reservationPending, setReservationPending] = useState(false)
  const [reservationExpired, setReservationExpired] = useState(false)
  const reservationExpiryHandledRef = useRef(false)
  const reservationActionInFlightRef = useRef(false)
  const reservationRevisionRef = useRef(0)
  const reservationRedirectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [invalidField, setInvalidField] =
    useState<RequiredCheckoutField | null>(null)
  const [shippingSelectionMissing, setShippingSelectionMissing] =
    useState(false)
  const [storeBenefits, setStoreBenefits] =
    useState<CheckoutStoreBenefit[]>([])
  const [selectedStoreBenefitId, setSelectedStoreBenefitId] =
    useState("")
  const hasEditedCheckoutFormRef = useRef(false)
  const submissionInFlightRef = useRef(false)
  const validationTimerRef =
    useRef<ReturnType<typeof setTimeout> | null>(null)
  // Identidad de request por efecto (no AbortController): la caché
  // compartida de `checkout-quote-client.ts` deja de depender del
  // AbortSignal de quien la disparó primero, así que "cancelar" acá ya no
  // significa abortar la request real -- significa ignorar su resultado si
  // llega para una selección que ya quedó vieja.
  const localityRequestIdRef = useRef(0)
  const postalCodeRequestIdRef = useRef(0)
  const shippingRequestIdRef = useRef(0)
  // Selector multitransporte: repite la consulta sin cambiar destino ni carrito.
  const [shippingRetryNonce, setShippingRetryNonce] = useState(0)
  const [shippingCanRetry, setShippingCanRetry] = useState(false)
  const [serverLocalQuote, setServerLocalQuote] = useState<ServerLocalQuote | null>(null)
  /** Aviso de que el envío elegido dejó de ofrecerse o cambió de precio; se va cuando el cliente vuelve a elegir. */
  const [shippingChangeNotice, setShippingChangeNotice] = useState("")
  /** Último importe mostrado del envío elegido, para avisar si cambia con el mismo destino y carrito. */
  const lastChargedRef = useRef<{ quoteKey: string; optionKey: CheckoutShippingOptionKey; charged: number } | null>(null)
  const selectedShippingKeyRef = useRef<CheckoutShippingOptionKey | null>(null)
  // Espejo en ref de `shippingQuoteCurrent`, legible desde los efectos de
  // catálogo territorial (que no lo tienen en sus dependencias) para no
  // dejar que una respuesta de catálogo le gane a un destino que la
  // cotización real ya confirmó válido.
  const shippingQuoteCurrentRef = useRef(false)
  // ¿Envío BEYONIX se ofrece en este render? Lo lee la cotización de Andreani
  // al elegir la opción sugerida (la primera del orden fijo).
  const localDeliveryAvailableRef = useRef(false)
  // La elección anterior (Envío BEYONIX) se limpió porque dejó de ofrecerse:
  // hasta que el cliente elija, no se sugiere sola otra modalidad con otro precio.
  const shippingSuggestionBlockedRef = useRef(false)
  // La opción vigente la eligió el cliente (no es la sugerida): se recuerda
  // mientras se corrige el domicilio y nunca se reemplaza sola por otra.
  const shippingChosenRef = useRef(false)
  const clearShippingSelection = (current: CheckoutShippingOptionKey | null) => {
    if (current === LOCAL_DELIVERY_OPTION_KEY) shippingSuggestionBlockedRef.current = true
    else if (shippingChosenRef.current) return current
    return null
  }
  // Localidad que se está escribiendo a mano: hasta salir del campo no es un destino.
  const [typingLocality, setTypingLocality] = useState(false)
  // Última calle/numero tipeados, leídos al momento de armar una cotización
  // real (no forman parte de la clave de caché ni disparan una cotización
  // nueva por sí solos -- ver `shippingQuoteDestination`/`buildShippingQuoteKey`).
  // Así, cuando el efecto sí se dispara por otro motivo (CP/localidad/carrito),
  // usa la dirección más actual sin geocodificar en cada tecla.
  const latestStreetAddressRef = useRef({ calle: "", numero: "" })
  // Destino real (sin normalizar) para el payload de la cotización: la clave
  // `shippingQuotePayload` sólo decide CUÁNDO cotizar, nunca QUÉ se envía.
  const latestShippingQuoteDestinationRef = useRef<CheckoutQuoteDestinationInput>({
    cpDestino: "",
    localidad: "",
    provincia: "",
    direccion: "",
    items: [],
  })
  const provinceSelectOptions = useMemo(
    () =>
      ARGENTINA_PROVINCES.map((province) => ({
        value: province.toLocaleUpperCase("es-AR"),
        label: province.toLocaleUpperCase("es-AR"),
      })),
    [],
  )
  const localitySelectOptions = useMemo(
    () =>
      localityOptions.map(localityToSelectOption),
    [localityOptions],
  )

  useEffect(() => {
    setMounted(true)

    return () => {
      if (validationTimerRef.current) {
        clearTimeout(validationTimerRef.current)
      }
      if (reservationRedirectTimerRef.current) {
        clearTimeout(reservationRedirectTimerRef.current)
      }
    }
  }, [])

  const expireStockReservation = useCallback(() => {
    if (reservationExpiryHandledRef.current) return
    reservationExpiryHandledRef.current = true
    sessionStorage.removeItem(CHECKOUT_STEP_RESERVATION_KEY)
    setReservationExpired(true)
    setStockReservation(null)
    setReservationSeconds(0)
    setMercadoPagoConfirmOpen(false)
    startNewCheckoutSession()
    reservationRedirectTimerRef.current = setTimeout(() => router.replace("/"), 2800)
  }, [router, startNewCheckoutSession])

  // La reserva de ESTA sesión ya quedó ligada a un pedido (p. ej. se inició
  // Mercado Pago y se volvió atrás). No venció: no se redirige ni se promete
  // un plazo. Se libera la identidad de checkout (el carrito se conserva) y el
  // cliente vuelve al Paso 2; "Continuar" reserva de nuevo desde cero.
  const releaseLockedCheckoutSession = useCallback(() => {
    sessionStorage.removeItem(CHECKOUT_STEP_RESERVATION_KEY)
    setStockReservation(null)
    setReservationSeconds(0)
    setMercadoPagoConfirmOpen(false)
    startNewCheckoutSession()
    setCurrentStep((step) => (step === 3 ? 2 : step))
    setCheckoutError(CHECKOUT_RESERVATION_LOCKED_MESSAGE)
  }, [startNewCheckoutSession])

  useEffect(() => {
    if (!mounted || !isCartReady || !cartSessionId) return
    if (sessionStorage.getItem(CHECKOUT_STEP_RESERVATION_KEY) !== cartSessionId) return
    let cancelled = false
    startTransition(() => {
      void getCartStockReservation(cartSessionId).then((snapshot) => {
        if (cancelled) return
        if (snapshot.status === "expired" || snapshot.status === "missing") {
          expireStockReservation()
        } else if (snapshot.status === "active") {
          const receivedAt = performance.now()
          setStockReservation({
            expiresAt: snapshot.expiresAt,
            serverNow: snapshot.serverNow,
            receivedAt,
            items: snapshot.items,
          })
          setReservationSeconds(reservationSecondsLeft(
            snapshot.expiresAt, snapshot.serverNow, receivedAt, receivedAt,
          ))
        } else if (snapshot.status === "error") {
          setCheckoutError("No pudimos comprobar tu reserva. Intentá nuevamente.")
        } else if (snapshot.status === "locked") {
          releaseLockedCheckoutSession()
        } else {
          sessionStorage.removeItem(CHECKOUT_STEP_RESERVATION_KEY)
          setCheckoutError("Tu reserva ya no está disponible. Volvé a revisar tu compra.")
        }
      }).catch(() => {
        if (!cancelled) setCheckoutError("No pudimos comprobar tu reserva. Intentá nuevamente.")
      })
    })
    return () => { cancelled = true }
  }, [mounted, isCartReady, cartSessionId, expireStockReservation, releaseLockedCheckoutSession])

  useEffect(() => {
    if (!stockReservation || reservationExpired || !cartSessionId) return
    let cancelled = false
    const synchronize = () => {
      if (reservationActionInFlightRef.current) return
      const revision = reservationRevisionRef.current
      startTransition(() => {
        void getCartStockReservation(cartSessionId).then((snapshot) => {
          if (cancelled || revision !== reservationRevisionRef.current) return
          if (snapshot.status === "expired" || snapshot.status === "missing") {
            expireStockReservation()
          } else if (snapshot.status === "active") {
            const receivedAt = performance.now()
            setStockReservation({
              expiresAt: snapshot.expiresAt,
              serverNow: snapshot.serverNow,
              receivedAt,
              items: snapshot.items,
            })
            if (!reservationMatchesCart(snapshot.items, reservationItemsFromCart(items))) {
              setCurrentStep(2)
              setMercadoPagoConfirmOpen(false)
              setCheckoutError("La reserva cambió en otra pestaña. Revisá tu carrito y volvé a continuar.")
            }
          } else if (snapshot.status === "locked" && !submissionInFlightRef.current) {
            // Otra pestaña inició el pago de esta reserva.
            releaseLockedCheckoutSession()
          }
        }).catch(() => {
          if (!cancelled) setCheckoutError("No pudimos comprobar tu reserva. Intentá nuevamente.")
        })
      })
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") synchronize()
    }
    window.addEventListener("focus", synchronize)
    document.addEventListener("visibilitychange", onVisibilityChange)
    return () => {
      cancelled = true
      window.removeEventListener("focus", synchronize)
      document.removeEventListener("visibilitychange", onVisibilityChange)
    }
  }, [stockReservation, reservationExpired, cartSessionId, items, expireStockReservation, releaseLockedCheckoutSession])

  useEffect(() => {
    if (!stockReservation || reservationExpired) return
    const tick = () => {
      const seconds = reservationSecondsLeft(
        stockReservation.expiresAt,
        stockReservation.serverNow,
        stockReservation.receivedAt,
        performance.now(),
      )
      setReservationSeconds(seconds)
      if (seconds === 0) expireStockReservation()
    }
    tick()
    const timer = window.setInterval(tick, 1000)
    return () => window.clearInterval(timer)
  }, [stockReservation, reservationExpired, expireStockReservation])

  // `useAuth().user` ya está poblado con el mismo perfil que antes se
  // volvía a pedir acá (login/restauración de sesión lo carga vía
  // `profileToUser`, y "Mi cuenta" lo mantiene sincronizado en la misma
  // sesión: `updateUser()` en auth-context.tsx hace `setUser` con la
  // respuesta confirmada del servidor apenas se guarda un cambio). Seedear
  // el checkout directamente desde memoria evita un round-trip a Supabase
  // redundante en cada mount, sin perder frescura.
  useEffect(() => {
    if (!user) return
    if (hasEditedCheckoutFormRef.current) return

    const currentUser = user
    const fallbackAddress = currentUser.address ?? ""
    const parsedAddress = parseDeliveryAddress(
      fallbackAddress,
      currentUser.province,
      currentUser.postalCode
    )

    setFormData((prev) => {
      const next = {
        ...prev,
      }
      const profileValues = {
        nombre: currentUser.name ?? "",
        email: currentUser.email ?? "",
        telefono: currentUser.phone ?? "",
        dni: (currentUser.dni ?? "").replace(/\D/g, "").slice(0, 8),
        direccion: fallbackAddress,
        calle: currentUser.street ?? parsedAddress.street,
        numero: currentUser.streetNumber ?? parsedAddress.streetNumber,
        piso: currentUser.floor ?? parsedAddress.floor,
        departamento: currentUser.apartment ?? parsedAddress.apartment,
        cpDestino: currentUser.postalCode ?? "",
        localidad: currentUser.city ?? parsedAddress.locality,
        provincia: currentUser.province ?? "",
        referencias: currentUser.references ?? "",
      }

      for (const [key, value] of Object.entries(profileValues)) {
        const field = key as keyof typeof initialCheckoutFormData
        const normalizedValue = String(value ?? "").trim()

        if (!next[field] && normalizedValue) {
          next[field] = String(value).toLocaleUpperCase("es-AR")
        }
      }

      if (!next.direccion && next.calle && next.numero) {
        next.direccion = formatDeliveryAddress({
          street: next.calle,
          streetNumber: next.numero,
          floor: next.piso,
          apartment: next.departamento,
          locality: next.localidad,
          region: next.provincia,
          postalCode: next.cpDestino,
        })
      }

      return next
    })
  }, [user])

  useEffect(() => {
    if (!user) {
      setStoreBenefits([])
      setSelectedStoreBenefitId("")
      return
    }

    let cancelled = false

    async function loadStoreBenefits() {
      try {
        const response = await fetch("/api/account/store-benefits")
        const data = (await response.json()) as {
          benefits?: CheckoutStoreBenefit[]
        }

        if (cancelled) return

        const benefits = data.benefits ?? []
        setStoreBenefits(benefits)
        setSelectedStoreBenefitId((current) =>
          benefits.some((benefit) => benefit.id === current)
            ? current
            : benefits[0]?.id ?? "",
        )
      } catch {
        if (!cancelled) {
          setStoreBenefits([])
          setSelectedStoreBenefitId("")
        }
      }
    }

    void loadStoreBenefits()

    return () => {
      cancelled = true
    }
  }, [user])

  const baseTotals = calculateCartTotals(items)
  const totalCartUnits = items.reduce(
    (total, item) => total + item.quantity,
    0,
  )
  // Bandera del servidor: apagada, el paso de envío es el de siempre.
  const shippingSelectorEnabled = siteSettings.shippingExperience?.selector === true
  // Con el selector, Envío BEYONIX sale de la cotización del servidor. Sin él,
  // sale de la configuración pública + CP + subtotal de
  // productos, sin esperar a Andreani (un error de Andreani no lo oculta).
  // Sólo UX: el servidor lo recalcula con la configuración fresca.
  const localDeliveryQuote =
    shippingSelectorEnabled
      ? serverLocalQuote && { costCharged: serverLocalQuote.price }
      : siteSettings.localDelivery && items.length > 0 && isQuotableDestination(formData)
      ? quoteLocalDeliveryForDestination(siteSettings.localDelivery, formData, baseTotals.productsTotal)
      : null
  const localDeliveryOption: ShippingOption | null = localDeliveryQuote
    ? {
        key: LOCAL_DELIVERY_OPTION_KEY,
        type: "domicilio",
        label: LOCAL_DELIVERY_NAME,
        description: LOCAL_DELIVERY_SUBTITLE,
        price: localDeliveryQuote.costCharged,
        quoteToken: "",
        provider: LOCAL_DELIVERY_PROVIDER,
        quoteStatus: "quoted",
      }
    : null
  localDeliveryAvailableRef.current = localDeliveryOption !== null
  const correoArgentinoCheckoutEnabled = siteSettings.checkoutCarriers.correoArgentino
  const primaryCarrier = siteSettings.checkoutCarriers.primaryCarrier
  const localPromise = serverLocalQuote?.anchored?.promise ?? null
  const sameDayNote = useSameDayNote(serverLocalQuote?.anchored ?? null)
  // Lo que cambia un precio o una cobertura: si varía, el selector vuelve a cotizar.
  const selectorContextKey = shippingSelectorEnabled
    ? JSON.stringify([siteSettings.shipping, siteSettings.localDelivery, siteSettings.shippingExperience, siteSettings.checkoutCarriers])
    : ""
  const visibleShippingOptions = sortCheckoutShippingOptions(
    localDeliveryOption ? [localDeliveryOption, ...shippingOptions] : shippingOptions,
    primaryCarrier,
  )
  const selectedShippingOption =
    selectedShippingKey
      ? visibleShippingOptions.find((option) => option.key === selectedShippingKey) ?? null
      : null
  const selectedShippingType = selectedShippingOption?.type ?? null
  const isLocalDeliverySelected = selectedShippingOption?.provider === LOCAL_DELIVERY_PROVIDER
  // Envío BEYONIX elegido que dejó de ofrecerse (CP, carrito o configuración):
  // queda sin selección y el cliente vuelve a elegir.
  // (El selector multitransporte lo resuelve cuando responde cada operador.)
  const localDeliverySelectionLost = !shippingSelectorEnabled && isCheckoutShippingSelectionLost(selectedShippingKey, visibleShippingOptions)
  useEffect(() => {
    selectedShippingKeyRef.current = selectedShippingKey
  }, [selectedShippingKey])
  useEffect(() => {
    // Envío BEYONIX elegido que dejó de ofrecerse (CP fuera de cobertura,
    // carrito o configuración): se limpia la elección, sin mensaje de error.
    if (!localDeliverySelectionLost) return
    shippingSuggestionBlockedRef.current = true
    setSelectedShippingKey(null)
    setSelectedSucursalId(null)
  }, [localDeliverySelectionLost])
  const shippingCostReal =
    isLocalDeliverySelected ? 0 : selectedShippingOption?.price ?? 0
  const hasAndreaniQuote = !isLocalDeliverySelected && selectedShippingOption?.quoteStatus === "quoted"
  const customerCreditIncludesShippingBenefit = customerCredit.balance > 0
  // El saldo a favor bonifica sólo el envío de Andreani (regla existente):
  // nunca vuelve gratis a Envío BEYONIX.
  const customerCreditCoversShipping =
    customerCreditIncludesShippingBenefit &&
    hasAndreaniQuote &&
    shippingCostReal > 0
  // Selector: el importe con la bonificación aplicada lo informa el servidor.
  const serverCostCharged = shippingSelectorEnabled ? selectedShippingOption?.costCharged : undefined
  const shippingBonus =
    hasAndreaniQuote
      ? customerCreditCoversShipping
        ? shippingCostReal
        : serverCostCharged !== undefined
        ? Math.max(0, shippingCostReal - serverCostCharged)
        : calculateShippingBonus(
            baseTotals.productsTotal,
            shippingCostReal,
            siteSettings.shipping,
          )
      : 0
  const shippingCostCharged =
    isLocalDeliverySelected && localDeliveryOption
      ? localDeliveryOption.price
      : selectedShippingOption && hasAndreaniQuote
      ? customerCreditCoversShipping
        ? 0
        : serverCostCharged !== undefined
        ? serverCostCharged
        : calculateCustomerShippingCost(
            baseTotals.productsTotal,
            shippingCostReal,
            siteSettings.shipping,
          )
      : 0
  const totals = calculateCartTotals(items, {
    shippingCost: shippingCostCharged,
  })
  // Precios del servidor; sólo el saldo a favor (del cliente) se aplica acá.
  const shippingOptionGroups = shippingSelectorEnabled
    ? buildShippingOptionGroups(visibleShippingOptions.map((option) => {
        const base = { key: option.key, provider: option.provider, modality: option.type }
        if (option.provider === LOCAL_DELIVERY_PROVIDER) {
          return {
            ...base,
            finalPrice: option.price,
            previousPrice: serverLocalQuote?.listPrice ?? null,
            etaLabel: localPromise?.shifted ? localPromise.usual : null,
            eta: localPromise && !localPromise.shifted ? { minDays: localPromise.minDays, maxDays: localPromise.maxDays, businessDays: true } : null,
            note: sameDayNote,
          }
        }
        const finalPrice = customerCreditIncludesShippingBenefit ? 0 : option.costCharged ?? option.price
        return {
          ...base,
          service: option.service ? CHECKOUT_SERVICE_LABELS[option.service] : null,
          finalPrice,
          // El subsidio chico (sin compra mínima) es sólo un precio final: no se tacha.
          previousPrice: customerCreditIncludesShippingBenefit || hasShippingBonus(baseTotals.productsTotal, siteSettings.shipping) ? option.price : null,
          eta: option.eta ?? null,
        }
      }))
    : []
  const summaryLocalDelivery = shippingSelectorEnabled
    ? serverLocalQuote && { customerPrice: serverLocalQuote.listPrice, freeThreshold: serverLocalQuote.freeThreshold }
    : siteSettings.localDelivery
  // Distingue las dos políticas de envío para la UI (nunca se acumulan, ver
  // calculateCustomerShippingCost): la política grande por compra mínima se
  // comunica con precio tachado + "Ahorrás" (GRATIS incluido); el subsidio
  // logístico chico para pedidos que no llegan al mínimo es sólo un precio
  // final ("Envío $X"), sin tachado ni promoción -- es lo que BEYONIX decide
  // cobrar por el servicio, no lo que "descontó" de la tarifa de Andreani.
  const qualifiesForMainShippingBonus = hasShippingBonus(
    baseTotals.productsTotal,
    siteSettings.shipping,
  )
  const selectedStoreBenefit =
    storeBenefits.find((benefit) => benefit.id === selectedStoreBenefitId) ??
    null
  const storeBenefitDiscountAmount = selectedStoreBenefit
    ? calculateStoreBenefitDiscount(
        totals.productsTotal,
        selectedStoreBenefit.percent,
      )
    : 0
  const productsTotalAfterStoreBenefit = Math.max(
    totals.productsTotal - storeBenefitDiscountAmount,
    0,
  )
  const isTransferPayment = selectedPayment === "transferencia"
  const isMercadoPagoPayment = selectedPayment === "mercadopago"
  // Mismo cálculo canónico que create-preference (lib/pricing/checkout-pricing.ts).
  // Acá es sólo informativo: el servidor recalcula TODO con datos actuales
  // de la base al presionar Pagar y nunca cobra lo que mande el navegador.
  const checkoutPricingLines: CheckoutPricingLine[] = items.map((item) => ({
    productId: item.product.id,
    variantId: item.variantId,
    conditionedStockId: item.conditionedStockId,
    quantity: item.quantity,
    unitPrice: item.unitPrice ?? item.product.precio,
    installments: item.product,
  }))
  const checkoutPricingSettings = {
    installmentsFinancing: siteSettings.installmentsFinancing,
    transferDiscountPercent: siteSettings.pricing.transferDiscountPercent,
    nationalTaxesIncidencePercent: siteSettings.pricing.nationalTaxesIncidencePercent,
    financedPricePolicy: siteSettings.financedPricePolicy,
  }
  // "sin interés" sólo con same_as_cash (total en cuotas = contado); con esa
  // política tampoco se presenta un "precio financiado".
  const installmentsLabels = getCheckoutInstallmentsLabels(siteSettings.financedPricePolicy)
  const financedPriceCopy = {
    badge: installmentsLabels.financedBadge,
    total: installmentsLabels.financedTotalLabel,
  }
  const mercadoPagoBaseInput = {
    lines: checkoutPricingLines,
    shippingCharged: totals.shipping,
    storeBenefitPercent: selectedStoreBenefit?.percent ?? null,
    settings: checkoutPricingSettings,
  }
  // Fase 1 (sin saldo): define el saldo aplicable. Las cuotas y el precio
  // financiado salen del TIER que Mercado Pago confirma para cada monto
  // (mismo cálculo que create-preference); mientras se consulta, no hay cuotas.
  const beforeCreditInput = { ...mercadoPagoBaseInput, requestedCustomerCredit: 0 }
  const beforeCreditCandidates = getMercadoPagoFinancingCandidates(beforeCreditInput)
  const interestFreeBeforeCredit = useInterestFreeInstallments(
    beforeCreditCandidates.map((candidate) => candidate.amount),
  )
  const mercadoPagoPricingBeforeCredit = calculateMercadoPagoCheckoutPricing({
    ...beforeCreditInput,
    interestFreeLookup: interestFreeBeforeCredit,
  })
  // Cuotas: sólo mientras Mercado Pago confirme al menos una cuota sin
  // interés; si deja de haber, vuelve a "1 pago" (precio contado).
  const effectiveMercadoPagoMode: MercadoPagoCheckoutMode =
    mercadoPagoMode === "financed" &&
    mercadoPagoPricingBeforeCredit.offeredInstallmentCount != null
      ? "financed"
      : "cash"
  const cashTotalBeforeCredit = mercadoPagoPricingBeforeCredit.cashTotal
  const totalBeforeCustomerCreditByMethod =
    isMercadoPagoPayment &&
    effectiveMercadoPagoMode === "financed" &&
    mercadoPagoPricingBeforeCredit.financedTotal != null
      ? mercadoPagoPricingBeforeCredit.financedTotal
      : cashTotalBeforeCredit
  const maxApplicableCustomerCredit = getMaxApplicableCustomerCredit(
    customerCredit.balance,
    totalBeforeCustomerCreditByMethod,
  )
  const transferPaymentTotals = calculateTransferPaymentTotalAfterCustomerCredit({
    productsTotal: productsTotalAfterStoreBenefit,
    shipping: totals.shipping,
    customerCreditAmount: maxApplicableCustomerCredit,
    transferDiscountPercent: siteSettings.pricing.transferDiscountPercent,
  })
  const transferDiscountAmount = isTransferPayment
    ? transferPaymentTotals.discount
    : 0
  const totalBeforeCustomerCredit = isTransferPayment
    ? totalBeforeCustomerCreditByMethod - transferDiscountAmount
    : totalBeforeCustomerCreditByMethod
  const customerCreditApplication = calculateCustomerCreditApplication({
    availableBalance: customerCredit.balance,
    eligibleTotal: totalBeforeCustomerCredit,
    requestedAmount: maxApplicableCustomerCredit,
  })
  const customerCreditCoversTotal =
    customerCreditApplication.appliedAmount > 0 &&
    customerCreditApplication.externalAmountDue === 0
  const isSelectedPaymentValid =
    customerCreditCoversTotal ||
    CHECKOUT_PAYMENT_METHOD_IDS.some((methodId) => methodId === selectedPayment)
  // El modal de "Stock insuficiente" solo puede aparecer como respuesta al
  // intento real de pago (ver handleSubmit): no hay ninguna validación
  // proactiva de stock mientras el cliente completa el Checkout.
  const hasKnownStockConflict = insufficientStockItems.length > 0
  // Con saldo a favor: mismo pedido de saldo que se envía al servidor
  // (customerCreditAmount), mismas dos modalidades calculadas con él.
  const mercadoPagoPricingInput = {
    ...mercadoPagoBaseInput,
    requestedCustomerCredit: customerCreditApplication.appliedAmount,
  }
  // Vista previa de las cuotas con el saldo que se aplicaría al elegirlas.
  const financedPreviewPricingInput = {
    ...mercadoPagoBaseInput,
    requestedCustomerCredit:
      mercadoPagoPricingBeforeCredit.financedTotal != null
        ? getMaxApplicableCustomerCredit(
            customerCredit.balance,
            mercadoPagoPricingBeforeCredit.financedTotal,
          )
        : 0,
  }
  // Fase 2 (con saldo): Mercado Pago confirma el monto REAL que se cobraría
  // (neto de saldo) en cada tier, nunca el precio de un producto suelto.
  const creditCandidates = [
    ...getMercadoPagoFinancingCandidates(mercadoPagoPricingInput),
    ...getMercadoPagoFinancingCandidates(financedPreviewPricingInput),
  ]
  const interestFreeWithCredit = useInterestFreeInstallments(
    creditCandidates.map((candidate) => candidate.amount),
  )
  const mercadoPagoPricing = calculateMercadoPagoCheckoutPricing({
    ...mercadoPagoPricingInput,
    interestFreeLookup: interestFreeWithCredit,
  })
  const quoteForMode = isMercadoPagoPayment
    ? getMercadoPagoModeQuote(mercadoPagoPricing, effectiveMercadoPagoMode)
    : null
  // Las cuotas tienen que seguir confirmadas para el monto con saldo; si no,
  // no se paga hasta revisar (nunca se manda otra condición).
  const financedSelectionUnavailable =
    effectiveMercadoPagoMode === "financed" && quoteForMode == null
  const mercadoPagoQuote = financedSelectionUnavailable
    ? isMercadoPagoPayment ? mercadoPagoPricing.cash : null
    : quoteForMode
  const isMercadoPagoFinanced = mercadoPagoQuote?.mode === "financed"
  const interestFreeConfirmationPending =
    beforeCreditCandidates.some((candidate) => interestFreeBeforeCredit(candidate.amount) === undefined) ||
    creditCandidates.some((candidate) => interestFreeWithCredit(candidate.amount) === undefined)
  // "1 pago" muestra su propio total (precio contado, neto del saldo aplicable).
  const cashOptionAmount = calculateCustomerCreditApplication({
    availableBalance: customerCredit.balance,
    eligibleTotal: mercadoPagoPricingBeforeCredit.cashTotal,
    requestedAmount: getMaxApplicableCustomerCredit(
      customerCredit.balance,
      mercadoPagoPricingBeforeCredit.cashTotal,
    ),
  }).externalAmountDue
  const finalTotal =
    mercadoPagoQuote?.externalAmountDue ?? customerCreditApplication.externalAmountDue
  // Con cuotas, el saldo aplicado se ajusta al múltiplo de las cuotas (ver
  // roundUpCheckoutTotalForInstallments); el mismo que aplica create-preference.
  const appliedCustomerCredit =
    mercadoPagoQuote?.customerCreditApplied ?? customerCreditApplication.appliedAmount
  // Opción visible elegida, derivada del estado existente.
  const selectedPaymentOption = getCheckoutPaymentOption(
    selectedPayment,
    effectiveMercadoPagoMode,
  )
  const selectPaymentOption = (option: CheckoutPaymentOption) => {
    if (option === "transferencia") {
      setSelectedPayment("transferencia")
      return
    }
    setSelectedPayment("mercadopago")
    setMercadoPagoMode(option === "mercadopago_installments" ? "financed" : "cash")
  }
  // Filas del resumen: Productos − Beneficio + Envío = Total, exacto y con
  // los valores canónicos de la modalidad elegida (contado, financiado o
  // con descuento por transferencia).
  const checkoutSummary = isTransferPayment
    ? getTransferSummaryBreakdown({
        productsTotal: totals.productsTotal,
        storeBenefitDiscountAmount,
        shipping: totals.shipping,
        transferDiscountAmount,
      })
    : getMercadoPagoSummaryBreakdown(
        mercadoPagoPricing,
        isMercadoPagoPayment ? effectiveMercadoPagoMode : "cash",
      )
  // Importe de cada línea del resumen en la modalidad elegida: suma
  // exactamente la fila "Productos" (cálculo canónico, sólo presentación).
  const summaryLineAmounts = getCheckoutSummaryLineAmounts({
    lines: checkoutPricingLines,
    mode: isTransferPayment
      ? "transfer"
      : isMercadoPagoPayment && effectiveMercadoPagoMode === "financed"
        ? "financed"
        : "cash",
    installmentsFinancing: siteSettings.installmentsFinancing,
    financingCount: mercadoPagoPricing.offeredInstallmentCount,
    financedPricePolicy: siteSettings.financedPricePolicy,
    productsSubtotal: checkoutSummary.productsSubtotal,
  })
  // Opciones de cuotas con el MISMO saldo a favor que se aplicaría al
  // elegirlas: coinciden con lo que se va a cobrar, estén elegidas o no.
  // Idéntico a mercadoPagoPricing cuando una cuota ya está seleccionada.
  const financedPreviewPricing = calculateMercadoPagoCheckoutPricing({
    ...financedPreviewPricingInput,
    interestFreeLookup: interestFreeWithCredit,
  })
  const financedPreviewQuote = financedPreviewPricing.financed
  // Disclosure CFTEA compacto: sólo presentación de los valores canónicos
  // (calculateCftea sin cambios), 1 decimal es-AR como en el resto del sitio.
  const cfteaSummary = financedPreviewPricing.installmentPlans
    .flatMap((plan) =>
      plan.cfteaPercent != null
        ? [`${plan.count} cuotas ${formatCfteaPercent(plan.cfteaPercent)}%`]
        : [],
    )
    .join(" · ")
  // Sólo cuotas confirmadas sin interés por Mercado Pago: sin confirmación
  // no hay opción de cuotas, sólo "1 pago" a precio contado.
  const offeredInstallmentPlans = financedPreviewPricing.installmentPlans
  const installmentsOptionCopy = getCheckoutInstallmentsOptionCopy(
    offeredInstallmentPlans.map((plan) => plan.count),
    siteSettings.financedPricePolicy,
    financedPreviewQuote?.externalAmountDue ?? null,
  )
  // Comunicación GLOBAL vigente (la misma del carrito): mantiene la opción
  // de cuotas en pantalla de forma estable aunque el total todavía no alcance.
  // Lo que se cobra lo decide siempre la consulta en vivo sobre el total real.
  const globalInterestFreeMessage = getInterestFreeMessage(siteSettings.interestFreeOffer, siteSettings.financedPricePolicy)
  // Marcas con las que Mercado Pago confirmó EN VIVO la cuota máxima para
  // este total: nunca se presenta compatibilidad universal si no existe.
  const financedPreviewTier = financedPreviewPricing.offeredInstallmentCount
  const liveMaxCountBrands =
    financedPreviewQuote && financedPreviewTier != null
      ? readInterestFreeBrands(financedPreviewQuote.externalAmountDue)[financedPreviewTier] ?? []
      : []
  // Copy de la modalidad ya elegida (con el saldo que efectivamente aplica).
  const selectedInstallmentsCopy = isMercadoPagoFinanced
    ? getCheckoutInstallmentsOptionCopy(
        mercadoPagoPricing.interestFreeInstallmentCounts,
        siteSettings.financedPricePolicy,
        finalTotal,
      )
    : null
  // Total que se envía como `expectedTotal` (Mercado Pago y transferencia):
  // siempre el MISMO que muestra el resumen, sólo para que el servidor
  // rechace (409) si recalcula otro monto; nunca se usa para cobrar.
  const expectedCheckoutTotal = finalTotal
  const priceWithoutNationalTaxesTotal = getPriceWithoutNationalTaxes(
    finalTotal,
    siteSettings.pricing.nationalTaxesIncidencePercent,
  )

  // Cambios administrativos (precio, stock, cuotas, fees, transferencia,
  // envío) mientras el checkout está abierto: se refrescan carrito y
  // configuración y se avisa según la causa. Cotizar el envío del destino
  // elegido no pasa por acá: es un paso normal y el resumen ya lo refleja.
  // Sólo UX -- Pagar revalida todo server-side.
  const refreshCommercialData = useCommercialRefresh({
    enabled: mounted && isCartReady && items.length > 0,
    onChange: (result) => setCommercialChange(getDetectedCommercialChange(result)),
  })

  useEffect(() => {
    if (customerCredit.loading) return

    if (
      Math.abs(customerCredit.appliedAmount - maxApplicableCustomerCredit) >
      0.009
    ) {
      customerCredit.setAppliedAmount(maxApplicableCustomerCredit)
    }
  }, [
    customerCredit.loading,
    customerCredit.appliedAmount,
    customerCredit.setAppliedAmount,
    maxApplicableCustomerCredit,
  ])

  const postalAssist = usePostalCodeAssist({
    read: () => ({ province: formData.provincia, locality: formData.localidad, postalCode: formData.cpDestino }),
    // El catálogo de la localidad ya incluye ese código.
    trusted: ({ locality, postalCode }) => postalCodesLoadedFor === locality.trim() && postalCodeOptions.includes(postalCode),
    apply: ({ province, locality }) => {
      hasEditedCheckoutFormRef.current = true
      setInvalidField((current) => (current === "provincia" || current === "localidad" ? null : current))
      setLocalityLoadError("")
      setPostalCodeOptions([])
      setPostalCodeLoadError("")
      setManualLocalityMode(false)
      setFormData((prev) => {
        const next = {
          ...prev,
          provincia: province.toLocaleUpperCase("es-AR"),
          localidad: normalizeArgentineLocality(locality),
        }
        next.direccion = formatDeliveryAddress({
          street: next.calle,
          streetNumber: next.numero,
          floor: next.piso,
          apartment: next.departamento,
          locality: next.localidad,
          region: next.provincia,
          postalCode: next.cpDestino,
        })
        return next
      })
    },
  })
  const { confirms: confirmsDestination } = postalAssist
  const confirmsDestinationRef = useRef(confirmsDestination)
  const cpDestinoRef = useRef(formData.cpDestino)
  useEffect(() => {
    confirmsDestinationRef.current = confirmsDestination
    cpDestinoRef.current = formData.cpDestino
  })

  useEffect(() => {
    const province = formData.provincia.trim()
    if (!province) {
      setLocalityOptions([])
      setLocalitiesLoading(false)
      setLocalityLoadError("")
      return
    }
    if (manualLocalityMode) {
      setLocalitiesLoading(false)
      return
    }

    const cacheKey = normalizeArgentineLocationKey(province)
    const requestId = ++localityRequestIdRef.current
    const isStale = () => localityRequestIdRef.current !== requestId

    const applyLocalities = (localities: CheckoutLocalityOption[]) => {
      setLocalityOptions(localities)

      // Si ya tenemos una cotización vigente para el destino actual (fast
      // path desde el perfil guardado, o una cotización manual ya
      // confirmada), Andreani ya validó ese destino de verdad -- el
      // catálogo de Georef no debe pisarlo aunque no encuentre un match
      // textual exacto.
      if (shippingQuoteCurrentRef.current) return

      // Localidad guardada que no está en el catálogo: se conserva y pasa a
      // modo manual (mismo criterio que Registro y Mi cuenta), no se borra.
      const saved = latestShippingQuoteDestinationRef.current
      if (saved.localidad && normalizeArgentineLocationKey(saved.provincia) === cacheKey && !findCanonicalLocality(localities, saved.localidad)) {
        setManualLocalityMode(true)
        return
      }

      setFormData((prev) => {
        if (normalizeArgentineLocationKey(prev.provincia) !== cacheKey) return prev
        if (!prev.localidad) return prev

        const canonical = findCanonicalLocality(localities, prev.localidad)
        if (
          (canonical?.name ?? "") === prev.localidad &&
          (canonical || !prev.cpDestino)
        ) {
          return prev
        }

        const next = {
          ...prev,
          localidad: canonical?.name ?? "",
          cpDestino: canonical ? prev.cpDestino : "",
        }
        next.direccion = formatDeliveryAddress({
          street: next.calle,
          streetNumber: next.numero,
          floor: next.piso,
          apartment: next.departamento,
          locality: next.localidad,
          region: next.provincia,
          postalCode: next.cpDestino,
        })
        return next
      })
    }

    const cached = peekLocalitiesForProvince(province)
    if (cached) {
      setLocalityLoadError("")
      applyLocalities(cached)
      setLocalitiesLoading(false)
      return
    }

    setLocalitiesLoading(true)
    setLocalityLoadError("")
    getLocalitiesForProvince(province)
      .then((localities) => {
        if (isStale()) return
        setLocalityLoadError("")
        applyLocalities(localities)
      })
      .catch((error: unknown) => {
        if (isStale()) return
        setLocalityOptions([])
        setLocalityLoadError("No pudimos cargar las localidades. Intentá nuevamente.")
        setShippingMessageTone("error")
        setShippingMessage(
          getPublicErrorMessage(error, "No pudimos cargar las localidades."),
        )
      })
      .finally(() => {
        if (!isStale()) setLocalitiesLoading(false)
      })
  }, [formData.provincia, manualLocalityMode])

  useEffect(() => {
    const province = formData.provincia.trim()
    const locality = formData.localidad.trim()
    if (!province || !locality) {
      setPostalCodeOptions([])
      setPostalCodesLoading(false)
      setPostalCodeLoadError("")
      return
    }
    const requestId = ++postalCodeRequestIdRef.current
    if (manualLocalityMode || confirmsDestinationRef.current({ province, locality }, cpDestinoRef.current)) {
      // Confirmado por el código postal: no hace falta traer los demás (CABA tarda 15-20 s).
      setPostalCodesLoading(false)
      return
    }

    const provinceKey = normalizeArgentineLocationKey(province)
    const localityKey = normalizeArgentineLocationKey(locality)
    const isStale = () => postalCodeRequestIdRef.current !== requestId

    const applyPostalCodes = (result: CheckoutPostalCodeResult) => {
      const postalCodes = result.postalCodes.filter((code) => /^\d{4}$/.test(code))
      setPostalCodeOptions(postalCodes)
      setPostalCodesLoadedFor(locality)

      // Igual que en el efecto de localidades: no pisar un destino que la
      // cotización real ya confirmó válido (fast path desde el perfil
      // guardado). El catálogo sigue sirviendo para poblar el selector.
      if (shippingQuoteCurrentRef.current) return


      setFormData((prev) => {
        if (
          normalizeArgentineLocationKey(prev.provincia) !== provinceKey ||
          normalizeArgentineLocationKey(prev.localidad) !== localityKey
        ) {
          return prev
        }

        const next = {
          ...prev,
          localidad: normalizeArgentineLocality(result.locality),
          // Un código postal ya escrito nunca se pisa en silencio: el servidor lo valida al cotizar.
          cpDestino: prev.cpDestino || (postalCodeClearedRef.current ? "" : resolvePostalCodeFromCatalog(postalCodes, "")),
        }
        if (
          next.localidad === prev.localidad &&
          next.cpDestino === prev.cpDestino
        ) {
          return prev
        }
        next.direccion = formatDeliveryAddress({
          street: next.calle,
          streetNumber: next.numero,
          floor: next.piso,
          apartment: next.departamento,
          locality: next.localidad,
          region: next.provincia,
          postalCode: next.cpDestino,
        })
        return next
      })

    }

    const cached = peekPostalCodesForLocality(province, locality)
    if (cached) {
      setPostalCodeLoadError("")
      applyPostalCodes(cached)
      setPostalCodesLoading(false)
      return
    }

    setPostalCodesLoading(true)
    setPostalCodeLoadError("")
    getPostalCodesForLocality(province, locality)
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
    formData.localidad,
    formData.provincia,
    manualLocalityMode,
  ])

  const shippingQuoteDestination = {
    cpDestino: formData.cpDestino.trim(),
    localidad: formData.localidad.trim(),
    provincia: formData.provincia.trim(),
    direccion: formData.direccion,
    items: mapCartItemsToQuoteItems(items),
  }
  // Huella UX (ignora tildes): SÓLO para comparar la selección del 409. La
  // cotización envía los datos reales.
  const shippingQuotePayload = buildShippingQuoteKey(shippingQuoteDestination)
  // Clave estricta (misma regla que la firma del token): dispara la
  // cotización, así "Colón" -> "Colon" nunca conserva un token incompatible.
  const shippingQuoteCacheKey = buildShippingQuoteCacheKey(shippingQuoteDestination)
  latestShippingQuoteDestinationRef.current = shippingQuoteDestination
  latestStreetAddressRef.current = {
    calle: formData.calle.trim(),
    numero: formData.numero.trim(),
  }
  // Fast path: un destino con provincia + localidad + CP de 4 dígitos ya es
  // apto para intentar cotizar directamente, sin esperar a que el catálogo
  // de localidades/CP termine de descargarse ni validarse -- ese catálogo
  // es una herramienta de edición aparte (ver los dos efectos anteriores).
  // El backend (`/api/andreani/cotizar`) valida el destino real por su
  // cuenta y es la autoridad final.
  // Mientras se escribe la localidad, se busca el código postal o ya se sabe
  // que no corresponde, todavía no hay un destino: no se cotiza.
  const isDestinationSettling = typingLocality || postalAssist.unsettled
  const isDestinationQuotable = isQuotableDestination(shippingQuoteDestination) && !isDestinationSettling

  // Lo que eligió el cliente al recibir un 409 (incluido el destino canónico
  // de la cotización): si lo cambia, el total del servidor ya no corresponde
  // a lo que ve y el próximo intento revalida.
  const pricingSelectionKey = buildPricingSelectionKey({
    paymentOption: selectedPaymentOption,
    shippingProvider: selectedShippingOption?.provider,
    shippingType: selectedShippingOption?.type,
    shippingService: selectedShippingOption?.service,
    sucursalId: selectedSucursalId,
    storeBenefitId: selectedStoreBenefitId,
    destinationKey: shippingQuotePayload,
    items,
  })
  const pricingConflictStatus = getPricingConflictStatus({
    conflict: pricingConflict,
    selectionKey: pricingSelectionKey,
    visibleTotal: finalTotal,
    installmentsPending: isMercadoPagoPayment && interestFreeConfirmationPending,
  })
  // Con un 409 vigente no se vuelve a pagar mientras se sincroniza, si no se
  // pudo releer el saldo o si el resumen no muestra el total del servidor.
  const pricingConflictBlocksPayment = isPricingConflictBlockingPayment(pricingConflictStatus)
  const pricingConflictStatusMessage = getPricingConflictStatusMessage(pricingConflictStatus)
  const commercialUpdateNotice = getCheckoutCommercialNotice({
    change: commercialChange,
    conflict: pricingConflictStatus === "none" ? null : pricingConflict,
  })
  const retryPricingConflictCredit = (conflictId: number) => {
    void customerCredit.reload().then((creditReloaded) => {
      setPricingConflict((conflict) => finishPricingConflictSync(conflict, conflictId, { creditReloaded }))
    })
  }

  useEffect(() => {
    shippingQuoteCurrentRef.current = shippingQuoteCurrent
  }, [shippingQuoteCurrent])

  useEffect(() => {
    // Datos reales del destino (dirección con tildes y puntuación tal como
    // la tiene el checkout): nunca se reconstruyen desde la clave normalizada,
    // porque el token se firma con lo que se envía y el pedido lo valida
    // contra la dirección real.
    const payload = latestShippingQuoteDestinationRef.current
    const requestId = ++shippingRequestIdRef.current
    const isStale = () => shippingRequestIdRef.current !== requestId

    if (!isDestinationQuotable) {
      setShippingLoading(false)
      setShippingQuoteCurrent(false)
      setShippingOptions([])
      // Destino incompleto: no hay opciones. Si la elección era Envío BEYONIX,
      // el cliente vuelve a elegir (nunca se cambia sola a otra modalidad).
      // El selector multitransporte recuerda la elección hasta volver a cotizar.
      setServerLocalQuote(null)
      if (!shippingSelectorEnabled) setSelectedShippingKey(clearShippingSelection)
      setSelectedSucursalId(null)
      setShippingMessageTone("info")
      setShippingMessage(
        !payload.provincia
          ? "Seleccioná una provincia."
          : !payload.localidad
            ? "Seleccioná una localidad."
            : payload.cpDestino.length === 4
              ? "Confirmá tu domicilio para calcular el envío."
              : "Seleccioná un código postal.",
      )
      return
    }
    if (payload.items.length === 0) {
      setServerLocalQuote(null)
      setShippingLoading(false)
      setShippingQuoteCurrent(false)
      setShippingOptions([])
      setSelectedShippingKey(clearShippingSelection)
      setSelectedSucursalId(null)
      setShippingMessage("")
      return
    }

    const toShippingOptions = (
      rawOptions: CheckoutQuoteRawOption[],
      correoRawOptions: CorreoArgentinoQuoteRawOption[],
    ): ShippingOption[] => {
      const andreaniOptions = rawOptions.flatMap<ShippingOption>((option) => {
        const price = Number(option.price)
        if (
          (option.type !== "domicilio" && option.type !== "sucursal") ||
          !Number.isFinite(price) ||
          price <= 0 ||
          typeof option.quoteToken !== "string" ||
          !option.quoteToken
        ) {
          return []
        }
        return [{
          key: getCheckoutShippingOptionKey("andreani", option.type),
          type: option.type,
          label: getShippingOptionLabel(option.type),
          price,
          quoteToken: option.quoteToken,
          provider: "andreani" as const,
          quoteStatus: "quoted" as const,
          branches: option.type === "sucursal" ? option.branches : undefined,
        }]
      })
      return [
        ...andreaniOptions,
        ...mapCorreoArgentinoCheckoutOptions(correoRawOptions).map((option) => ({
          ...option,
          quoteStatus: "quoted" as const,
          eta: etaFromCarrierDays(correoRawOptions.find((raw) => raw.service === option.service && raw.type === option.type)?.deliveryDays),
        })),
      ]
    }

    const applyRawOptions = (
      rawOptions: CheckoutQuoteRawOption[],
      correoRawOptions: CorreoArgentinoQuoteRawOption[] = [],
    ) => {
      const options = toShippingOptions(rawOptions, correoRawOptions)
      if (!options.length) {
        throw new Error(ANDREANI_DESTINATION_UNAVAILABLE_MESSAGE)
      }

      setShippingOptions(options)
      setShippingQuoteCurrent(true)
      // El destino pudo haber cambiado: si la sucursal elegida antes ya no
      // está en la lista real recién cotizada, se descarta -- nunca se
      // arrastra una sucursal de otro destino.
      setSelectedSucursalId((current) =>
        current !== null &&
        options.some((option) =>
          option.type === "sucursal" &&
          (option.branches?.some((branch) => branch.id === current) ||
            option.carrierBranches?.some((branch) => branch.id === current)),
        )
          ? current
          : null,
      )
      // Envío BEYONIX (si se ofrece) primero, después Andreani domicilio.
      const selectable = localDeliveryAvailableRef.current
        ? [{ key: LOCAL_DELIVERY_OPTION_KEY }, ...options]
        : options
      const chosen = shippingChosenRef.current ? selectedShippingKeyRef.current : null
      if (chosen && chosen !== LOCAL_DELIVERY_OPTION_KEY && !selectable.some((option) => option.key === chosen)) {
        shippingChosenRef.current = false
        shippingSuggestionBlockedRef.current = true
        setSelectedShippingKey(null)
        setShippingChangeNotice("La opción de envío que habías elegido ya no está disponible para esta compra. Elegí otra.")
        setCurrentStep((step) => (step > 2 ? 2 : step))
      } else setSelectedShippingKey((current) => {
        const next = resolveCheckoutShippingSelection(current, selectable, {
          suggest: !shippingSuggestionBlockedRef.current,
          primaryCarrier,
        })
        if (current === LOCAL_DELIVERY_OPTION_KEY && next === null) shippingSuggestionBlockedRef.current = true
        return next
      })
      // La cotización quedó validada internamente (shippingQuoteCurrent ya
      // lo refleja) -- no hace falta mostrarle al cliente una confirmación
      // técnica neutra. Los mensajes de error reales siguen su propio
      // camino en handleQuoteFailure, sin tocar este componente.
      setShippingMessageTone("info")
      setShippingMessage("")
    }

    const handleQuoteFailure = (error: unknown, timedOut = false) => {
      const errorMessage =
        error instanceof Error ? error.message : "QUOTE_FAILED"
      if (process.env.NODE_ENV === "development") {
        console.info("[Andreani checkout] cotización no disponible", {
          reason: errorMessage.slice(0, 120),
        })
      }
      setShippingQuoteCurrent(false)
      setShippingMessageTone("error")
      setShippingMessage(
        timedOut
          ? "La cotización tardó demasiado. Intentá nuevamente."
          : getPublicErrorMessage(error, PUBLIC_ERROR_MESSAGES.shippingQuote),
      )
    }

    // La calle/numero actuales se suman acá (nunca en la clave de caché ni
    // en las dependencias del efecto): sólo se usan para geocodificar y
    // ordenar sucursales por cercanía cuando de cualquier forma ya toca
    // cotizar por otro motivo.
    const requestPayload = { ...payload, ...latestStreetAddressRef.current }

    if (shippingSelectorEnabled) {
      // Un pedido por operador: cada uno aparece cuando responde y el más lento
      // no demora al resto. Se cancelan de verdad al cambiar destino, carrito o
      // condiciones, sin dejar a la vista precios anteriores.
      const controller = new AbortController()
      let timedOut = false
      const timeout = setTimeout(() => { timedOut = true; controller.abort() }, CENTRAL_QUOTE_TIMEOUT_MS)
      const anchor = readClocks()
      setShippingLoading(true)
      setShippingQuoteCurrent(false)
      setShippingOptions([])
      setServerLocalQuote(null)
      setShippingCanRetry(false)
      setShippingMessage("")

      // El operador de la opción elegida ya respondió y no la ofrece: se avisa
      // y elige el comprador. Nunca se reemplaza sola por otra.
      const settleSelection = (
        carrier: CheckoutShippingProvider,
        options: ReadonlyArray<Pick<ShippingOption, "key" | "type" | "branches" | "carrierBranches"> & { costCharged: number }>,
      ) => {
        const current = selectedShippingKeyRef.current
        if (!current?.startsWith(`${carrier}:`)) return
        const kept = options.find((option) => option.key === current)
        if (!kept) {
          shippingSuggestionBlockedRef.current = true
          selectedShippingKeyRef.current = null
          setSelectedShippingKey(null)
          setSelectedSucursalId(null)
          setShippingChangeNotice(`${SHIPPING_PROVIDER_NAMES[carrier]} ya no está disponible para esta compra. Elegí otra opción de envío.`)
          // Desde el pago se vuelve al paso de envío, donde está el aviso.
          setCurrentStep((step) => (step > 2 ? 2 : step))
          return
        }
        const last = lastChargedRef.current
        if (last && last.quoteKey === shippingQuoteCacheKey && last.optionKey === current && last.charged !== kept.costCharged) {
          setShippingChangeNotice(`El costo de ${SHIPPING_PROVIDER_NAMES[carrier]} cambió: ahora es ${kept.costCharged === 0 ? "gratis" : formatPrice(kept.costCharged)}. Revisá el total antes de continuar.`)
        }
        lastChargedRef.current = { quoteKey: shippingQuoteCacheKey, optionKey: current, charged: kept.costCharged }
        if (kept.type !== "sucursal") return
        setSelectedSucursalId((branchId) =>
          branchId !== null && (kept.branches?.some((branch) => branch.id === branchId) || kept.carrierBranches?.some((branch) => branch.id === branchId)) ? branchId : null)
      }

      const quoteCarrier = async (carrier: CheckoutShippingProvider): Promise<{ status: CarrierQuoteStatus; keys: CheckoutShippingOptionKey[] }> => {
        try {
          const quote = await fetchCentralQuote(requestPayload, carrier, controller.signal)
          if (isStale()) return { status: "not_requested", keys: [] }
          if (carrier === LOCAL_DELIVERY_PROVIDER) {
            const { beyonix } = quote
            const local: ServerLocalQuote | null = beyonix.price === null ? null : {
              price: beyonix.price, listPrice: beyonix.listPrice, freeThreshold: beyonix.freeThreshold,
              anchored: beyonix.promise ? anchorPromise(beyonix.promise, anchor) : null,
            }
            setServerLocalQuote(local)
            settleSelection(carrier, local ? [{ key: LOCAL_DELIVERY_OPTION_KEY, type: "domicilio", costCharged: local.price }] : [])
            return { status: beyonix.status, keys: local ? [LOCAL_DELIVERY_OPTION_KEY] : [] }
          }
          const raw: Array<CheckoutQuoteRawOption | CorreoArgentinoQuoteRawOption> = carrier === "andreani" ? quote.andreani.options : quote.correoArgentino.options
          const options = toShippingOptions(quote.andreani.options, quote.correoArgentino.options).flatMap((option) => {
            const costCharged = raw.find((item) => item.type === option.type && (!("service" in item) || item.service === option.service))?.costCharged
            // Sin importe final del servidor no se ofrece: el navegador no lo calcula.
            return typeof costCharged === "number" && Number.isFinite(costCharged) && costCharged >= 0 ? [{ ...option, costCharged }] : []
          })
          setShippingOptions((current) => [...current.filter((option) => option.provider !== carrier), ...options])
          if (options.length) setShippingQuoteCurrent(true)
          settleSelection(carrier, options)
          const { status } = carrier === "andreani" ? quote.andreani : quote.correoArgentino
          return { status: status === "quoted" && options.length === 0 ? "error" : status, keys: options.map((option) => option.key) }
        } catch {
          if (!isStale()) settleSelection(carrier, [])
          return { status: timedOut ? "timeout" : "error", keys: [] }
        }
      }

      void Promise.all(ALL_QUOTE_CARRIERS.map(quoteCarrier)).then((results) => {
        clearTimeout(timeout)
        if (isStale()) return
        setShippingLoading(false)
        const notice = centralQuoteNotice(results.map((result) => result.status))
        if (notice) {
          setShippingMessageTone(notice.tone)
          setShippingMessage(notice.message)
          setShippingCanRetry(notice.canRetry)
        }
        // Sugerencia inicial, sólo si todavía no hubo ninguna elección.
        if (selectedShippingKeyRef.current === null && !shippingSuggestionBlockedRef.current) {
          setSelectedShippingKey(resolveCheckoutShippingSelection(null, results.flatMap((result) => result.keys.map((key) => ({ key }))), { primaryCarrier }))
        }
      })

      // Los precios tienen vigencia: con la página abierta se vuelven a consultar.
      const requote = () => setShippingRetryNonce((value) => value + 1)
      const validity = setTimeout(requote, CENTRAL_QUOTE_VALIDITY_MS)
      const onVisible = () => {
        const now = readClocks()
        if (document.visibilityState === "visible" && Math.max(now.wall - anchor.wall, now.monotonic - anchor.monotonic) >= CENTRAL_QUOTE_VALIDITY_MS) requote()
      }
      document.addEventListener("visibilitychange", onVisible)
      return () => {
        clearTimeout(timeout)
        clearTimeout(validity)
        document.removeEventListener("visibilitychange", onVisible)
        controller.abort()
      }
    }

    // Si ya hay una cotización vigente para este destino+carrito exactos
    // (precargada al abrir el carrito o al hacer click en "Finalizar
    // compra"), se usa de inmediato: sin fetch ni parpadeo de "Calculando…".
    const cachedOptions = peekShippingQuoteOptions(requestPayload)
    const cachedCorreoOptions = correoArgentinoCheckoutEnabled
      ? peekCorreoArgentinoQuoteOptions(requestPayload)
      : []
    if (cachedOptions && cachedCorreoOptions) {
      setShippingLoading(false)
      try {
        applyRawOptions(cachedOptions, cachedCorreoOptions)
      } catch (error) {
        handleQuoteFailure(error)
      }
      return
    }

    setShippingLoading(true)
    setShippingQuoteCurrent(false)
    setShippingMessageTone("info")
    setShippingMessage("")

    // Timer puramente informativo: no cancela nada. Si esta selección deja de
    // ser la vigente, `isStale()` ignora el resultado y la request compartida
    // (`getShippingQuoteOptions`) se cancela, salvo que alguien más la espere.
    const slowNoticeTimer = setTimeout(() => {
      if (isStale()) return
      setShippingMessageTone("info")
      setShippingMessage("Esto está tardando más de lo normal…")
    }, 8_000)

    // Un transportista adicional que falla no afecta al resto: sus opciones
    // simplemente no se muestran.
    const obsolete = new AbortController()
    const correoRequest: Promise<CorreoArgentinoQuoteRawOption[]> = correoArgentinoCheckoutEnabled
      ? getCorreoArgentinoQuoteOptions(requestPayload, obsolete.signal).catch(() => [])
      : Promise.resolve([])

    Promise.all([
      getShippingQuoteOptions(requestPayload, obsolete.signal).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      ),
      correoRequest,
    ])
      .then(([andreani, correoRawOptions]) => {
        if (isStale()) return
        try {
          applyRawOptions(andreani.ok ? andreani.value : [], correoRawOptions)
        } catch (error) {
          const failure = andreani.ok ? error : andreani.error
          const timedOut =
            failure instanceof CheckoutCatalogError && failure.reason === "timeout"
          handleQuoteFailure(failure, timedOut)
        }
      })
      .finally(() => {
        clearTimeout(slowNoticeTimer)
        if (!isStale()) setShippingLoading(false)
      })
    return () => {
      clearTimeout(slowNoticeTimer)
      obsolete.abort()
    }
  }, [isDestinationQuotable, shippingQuoteCacheKey, correoArgentinoCheckoutEnabled, primaryCarrier, shippingSelectorEnabled, selectorContextKey, shippingRetryNonce])

  const handleInputChange = (
    e: React.ChangeEvent<HTMLInputElement>
  ) => {
    const { name, value } =
      e.target
    let normalizedValue =
      value.toLocaleUpperCase(
        "es-AR"
      )

    if (name === "email") {
      normalizedValue = value.trim().toLowerCase()
    }

    if (name === "dni") {
      normalizedValue = value.replace(/\D/g, "").slice(0, 8)
    }

    if (name === "numero") {
      normalizedValue = value.replace(/\D/g, "").slice(0, 8)
    }

    // Localidad escrita a mano: el aviso del código postal anterior ya no aplica.
    if (name === "localidad") {
      postalAssist.reset()
      setTypingLocality(true)
    }

    if (name === "calle") {
      normalizedValue = normalizedValue.slice(0, FIELD_LIMITS.street)
    }

    if (name === "departamento") {
      normalizedValue = normalizedValue.toLocaleUpperCase("es-AR")
    }

    hasEditedCheckoutFormRef.current = true

    if (invalidField === name) {
      setInvalidField(null)
    }

    setFormData((prev) => {
      const next = {
        ...prev,
        [name]: normalizedValue,
      }

      if (
        [
          "calle",
          "numero",
          "piso",
          "departamento",
          "localidad",
          "provincia",
          "cpDestino",
        ].includes(name)
      ) {
        next.direccion = formatDeliveryAddress({
          street: next.calle,
          streetNumber: next.numero,
          floor: next.piso,
          apartment: next.departamento,
          locality: next.localidad,
          region: next.provincia,
          postalCode: next.cpDestino,
        })
      }

      return next
    })
  }

  const handlePhoneChange = (nationalDigits: string) => {
    hasEditedCheckoutFormRef.current = true

    if (invalidField === "telefono") {
      setInvalidField(null)
    }

    setFormData((prev) => ({ ...prev, telefono: nationalDigits }))
  }

  const handleProvinceChange = (value: string) => {
    const normalizedValue = value.toLocaleUpperCase("es-AR")

    hasEditedCheckoutFormRef.current = true

    if (invalidField === "provincia") {
      setInvalidField(null)
    }

    setLocalityOptions([])
    setLocalityLoadError("")
    setPostalCodeOptions([])
    setPostalCodeLoadError("")
    setManualLocalityMode(false)

    const previous = { province: formData.provincia, locality: formData.localidad }
    setFormData((prev) => {
      const next = {
        ...prev,
        provincia: normalizedValue,
        localidad: "",
      }

      next.direccion = formatDeliveryAddress({
        street: next.calle,
        streetNumber: next.numero,
        floor: next.piso,
        apartment: next.departamento,
        locality: next.localidad,
        region: next.provincia,
        postalCode: next.cpDestino,
      })

      return next
    })
    if (!postalAssist.selected({ province: normalizedValue, locality: "" }, previous)) setPostalCode("")
  }

  const isRecipientStepValid =
    isValidCheckoutForm(formData) &&
    getFirstInvalidBillingField(billing) === null
  const areCriticalCheckoutStatesReady =
    !isLoading &&
    !customerCredit.loading &&
    !siteSettings.loading
  // Envío BEYONIX no depende de la cotización de Andreani (ni de que termine
  // de cargar): se valida contra la configuración vigente.
  const isShippingStepValid =
    Boolean(
      selectedShippingOption &&
        // El selector sólo muestra opciones ya cotizadas: no hace falta esperar a los demás operadores.
        (isLocalDeliverySelected || shippingSelectorEnabled || (shippingQuoteCurrent && !shippingLoading)) &&
        isDestinationQuotable &&
        (selectedShippingType !== "sucursal" ||
          (selectedSucursalId !== null &&
            Boolean(
              selectedShippingOption?.carrierBranches?.some((branch) => branch.id === selectedSucursalId) ||
                selectedShippingOption?.branches?.some((branch) => branch.id === selectedSucursalId),
            ))),
    )
  // Sólo domicilio en el paso de envío no necesita la altura reservada para
  // el selector de sucursales (listado + mapa) -- el resto de los pasos, y
  // sucursal, conservan el panel alto habitual.
  const isCompactShippingStep =
    currentStep === 2 && selectedShippingType === "domicilio"
  const isFormValid = Boolean(
    areCriticalCheckoutStatesReady &&
      isRecipientStepValid &&
      isShippingStepValid
  )
  const isCurrentStepValid =
    areCriticalCheckoutStatesReady &&
    (currentStep === 1
      ? isRecipientStepValid
      : isShippingStepValid)
  const cartStockIssues = getCartStockIssues(items)
  const hasCartStockIssues = cartStockIssues.length > 0
  const cartReservationItems = reservationItemsFromCart(items)
  const hasMatchingStockReservation = Boolean(
    stockReservation &&
    reservationSeconds > 0 &&
    reservationMatchesCart(stockReservation.items, cartReservationItems),
  )

  const showReservationFailure = (
    result: Extract<StockReservationResult, { success: false }>,
    requestedItems: StockReservationItem[],
  ) => {
    if (result.code === "RESERVATION_EXPIRED") {
      expireStockReservation()
      return
    }
    if (result.code === "RESERVATION_LOCKED_TO_ORDER") {
      releaseLockedCheckoutSession()
      return
    }
    if (result.code === "OUT_OF_STOCK") {
      const affected = (result.conflicts ?? []).flatMap((conflict) => {
        const cartItem = items.find((item) =>
          item.product.id === conflict.productId &&
          item.variantId === (conflict.variantId ?? null) &&
          item.conditionedStockId === (conflict.conditionedStockId ?? null),
        )
        const requested = requestedItems.find((item) =>
          item.productId === conflict.productId &&
          (item.variantId ?? null) === (conflict.variantId ?? null) &&
          (item.conditionedStockId ?? null) === (conflict.conditionedStockId ?? null),
        )
        return cartItem && requested ? [{
          productId: conflict.productId,
          variantId: conflict.variantId ?? null,
          conditionedStockId: conflict.conditionedStockId ?? null,
          displayName: cartItem.product.nombre,
          variantName: cartItem.variantName,
          requestedQuantity: requested.quantity,
        }] : []
      })
      if (affected.length) {
        setReservationStockError(true)
        setInsufficientStockItems(affected)
      }
      // Trae el disponible vigente para marcar las líneas a corregir.
      void refreshCommercialData(true)
      setCheckoutError("Uno de los productos de tu compra acaba de quedarse sin stock. Revisá las cantidades antes de continuar.")
      return
    }
    if (result.code === "RESERVATION_BLOCKED") {
      setCheckoutError(RESERVATION_BLOCKED_MESSAGE)
      return
    }
    if (result.code === "AUTH_REQUIRED") {
      setCheckoutError(RESERVATION_AUTH_REQUIRED_MESSAGE)
      return
    }
    setCheckoutError(result.code === "INVALID_QUANTITY"
      ? "Revisá las cantidades de tu carrito e intentá nuevamente."
      : "No pudimos reservar los productos. Revisá tu carrito e intentá nuevamente.")
  }

  const reserveCheckoutItems = async (
    requestedItems: StockReservationItem[],
    onSuccess: () => void,
  ) => {
    if (reservationActionInFlightRef.current || reservationExpired || !cartSessionId) return
    reservationActionInFlightRef.current = true
    reservationRevisionRef.current += 1
    setReservationPending(true)
    setCheckoutError("")
    try {
      const result = await reserveCartStock({ sessionId: cartSessionId, items: requestedItems })
      if (!result.success) {
        showReservationFailure(result, requestedItems)
        return
      }
      const receivedAt = performance.now()
      if (reservationSecondsLeft(result.expiresAt, result.serverNow, receivedAt, receivedAt) === 0) {
        expireStockReservation()
        return
      }
      setStockReservation({
        expiresAt: result.expiresAt,
        serverNow: result.serverNow,
        receivedAt,
        items: requestedItems,
      })
      setReservationSeconds(reservationSecondsLeft(
        result.expiresAt, result.serverNow, receivedAt, receivedAt,
      ))
      sessionStorage.setItem(CHECKOUT_STEP_RESERVATION_KEY, cartSessionId)
      onSuccess()
    } catch {
      setCheckoutError("No pudimos comprobar el stock. Intentá nuevamente.")
    } finally {
      reservationActionInFlightRef.current = false
      setReservationPending(false)
    }
  }

  const changeCheckoutCartItem = (
    index: number,
    quantity: number | null,
    applyChange: () => void,
  ) => {
    if (!stockReservation) {
      applyChange()
      return
    }
    const requestedItems = cartReservationItems.flatMap((item, itemIndex) =>
      itemIndex !== index ? [item] : quantity === null ? [] : [{ ...item, quantity }],
    )
    void reserveCheckoutItems(requestedItems, applyChange)
  }
  const getCheckoutInputClassName = (
    field: RequiredCheckoutField
  ) =>
    cn(
      checkoutInputClassName,
      invalidField === field &&
        "border-red-400/70 shadow-[0_0_0_2px_rgba(248,113,113,0.1)]"
    )

  const goToNextStep = () => {
    if (!areCriticalCheckoutStatesReady) return
    // Orientación previa a la reserva: con cantidades sobre el disponible no
    // se avanza. reserve_cart_stock (Paso 2 -> 3) sigue siendo la autoridad.
    if (hasCartStockIssues) {
      setCheckoutError(CART_STOCK_ISSUES_MESSAGE)
      return
    }

    if (
      currentStep === 1 &&
      !isRecipientStepValid
    ) {
      const firstInvalidField =
        getFirstInvalidCheckoutField(formData) ??
        getFirstInvalidBillingField(billing)

      if (firstInvalidField) {
        setInvalidField(firstInvalidField)

        if (validationTimerRef.current) {
          clearTimeout(validationTimerRef.current)
        }

        requestAnimationFrame(() => {
          const field = document.getElementById(firstInvalidField)
          field?.scrollIntoView({
            behavior: "smooth",
            block: "center",
          })
          field?.focus({
            preventScroll: true,
          })
        })

        validationTimerRef.current = setTimeout(() => {
          setInvalidField(null)
        }, 1400)
      }

      return
    }

    if (
      currentStep === 2 &&
      !isShippingStepValid
    ) {
      setShippingSelectionMissing(true)

      if (validationTimerRef.current) {
        clearTimeout(validationTimerRef.current)
      }

      validationTimerRef.current = setTimeout(() => {
        setShippingSelectionMissing(false)
      }, 1400)
      return
    }

    setInvalidField(null)
    setShippingSelectionMissing(false)
    if (currentStep === 2) {
      void reserveCheckoutItems(cartReservationItems, () => setCurrentStep(3))
      return
    }
    setCurrentStep(2)
  }

  const canSubmitCheckout =
    isFormValid &&
    !isProcessing &&
    !reservationPending &&
    hasMatchingStockReservation &&
    !reservationExpired &&
    !hasKnownStockConflict &&
    isSelectedPaymentValid &&
    termsAccepted &&
    !pricingConflictBlocksPayment

  // "Pagar": valida y, si es Mercado Pago, primero abre la confirmación. La
  // preferencia se crea recién en submitCheckout (al confirmar): cancelar el
  // modal no crea ni reutiliza ningún intento de pago.
  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()

    if (currentStep !== 3) return
    if (submissionInFlightRef.current) return
    if (!hasMatchingStockReservation || reservationPending || reservationExpired) return
    if (!isFormValid || !selectedShippingOption || !isSelectedPaymentValid) return
    if (!termsAccepted) return
    if (pricingConflictBlocksPayment) return

    if (!customerCreditCoversTotal && selectedPayment === "mercadopago") {
      setMercadoPagoConfirmOpen(true)
      return
    }

    void submitCheckout()
  }

  const submitCheckout = async () => {
    if (currentStep !== 3) return
    if (submissionInFlightRef.current) return
    if (!hasMatchingStockReservation || reservationPending || reservationExpired) return
    if (!isFormValid || !selectedShippingOption || !isSelectedPaymentValid || !termsAccepted) return
    if (pricingConflictBlocksPayment) return

    submissionInFlightRef.current = true
    setIsProcessing(true)
    setCheckoutError("")
    // Con el pedido creado sigue bloqueado hasta salir de la pantalla.
    let leaving = false

    try {
      const liveReservation = await getCartStockReservation(cartSessionId)
      if (liveReservation.status === "expired") {
        expireStockReservation()
        return
      }
      if (liveReservation.status === "locked") {
        releaseLockedCheckoutSession()
        return
      }
      if (liveReservation.status !== "active" ||
          !reservationMatchesCart(liveReservation.items, cartReservationItems)) {
        setCheckoutError("Tu reserva cambió o ya no está disponible. Revisá tu compra antes de continuar.")
        return
      }
      const customerData = {
        ...formData,
        billing: toCheckoutBillingPayload(billing),
        direccion: [
          formData.direccion,
          formData.referencias.trim()
            ? `Referencias: ${formData.referencias.trim()}`
            : "",
        ]
          .filter(Boolean)
          .join(". "),
      }
      const endpoint =
        customerCreditCoversTotal
          ? "/api/customer-credit/create-order"
          : selectedPayment === "transferencia"
          ? "/api/transferencia/create-order"
          : "/api/mercadopago/create-preference"

      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          reservationSessionId: cartSessionId,
          customer: customerData,
          shipping: isLocalDeliverySelected
            ? {
                // Sin token: el servidor recalcula todo con la configuración
                // fresca; el importe visto sólo sirve para exigir revisar (409).
                provider: selectedShippingOption.provider,
                type: selectedShippingOption.type,
                expectedCostCharged: selectedShippingOption.price,
              }
            : {
                provider: selectedShippingOption.provider,
                service: selectedShippingOption.service,
                type: selectedShippingOption.type,
                quoteToken: selectedShippingOption.type === "sucursal"
                  ? (selectedShippingOption.carrierBranches ?? selectedShippingOption.branches)?.find((branch) => branch.id === selectedSucursalId)?.quoteToken
                  : selectedShippingOption.quoteToken,
                sucursalId:
                  selectedShippingOption.type === "sucursal"
                    ? selectedSucursalId
                    : undefined,
              },
          storeBenefitId: selectedStoreBenefit?.id ?? null,
          paymentMethodId: selectedPayment || "customer_credit",
          customerCreditAmount: customerCreditApplication.appliedAmount,
          mercadoPagoMode: effectiveMercadoPagoMode,
          termsAccepted: true,
          // Sólo para atribuir la compra en Analítica (no es la sesión de reserva).
          analyticsSessionId: currentAnalyticsSessionId(),
          expectedTotal: customerCreditCoversTotal ? undefined : expectedCheckoutTotal,
          // Cuota máxima sin interés que vio el cliente: si Mercado Pago ya no
          // la confirma, el servidor rechaza (409) en vez de cobrar otra cosa.
          expectedMaxInstallments:
            mercadoPagoQuote?.mode === "financed" ? mercadoPagoQuote.preferenceMaxInstallments : undefined,
          expectedFinancedPricePolicy: siteSettings.financedPricePolicy,
          items: items.map((item) => ({
            productId: item.product.id,
            quantity: item.quantity,
            variantId: item.variantId,
            conditionedStockId: item.conditionedStockId,
            color: item.color,
          })),
        }),
      })

      const data = await response.json()

      if (!response.ok && data?.code === "RESERVATION_EXPIRED") {
        expireStockReservation()
        return
      }
      if (!response.ok && data?.code === "RESERVATION_LOCKED") {
        releaseLockedCheckoutSession()
        return
      }

      if (
        !response.ok &&
        data?.code === "INSUFFICIENT_STOCK" &&
        Array.isArray(data.items)
      ) {
        setReservationStockError(false)
        setInsufficientStockItems(data.items)
        return
      }

      // Envío BEYONIX ya no vale como se mostró (configuración, CP o carrito
      // cambiaron): se relee la configuración para recalcular la opción y el
      // cliente revisa antes de reintentar. Nunca se crea el pedido igual.
      if (response.status === 409 && isLocalDeliverySelected && !data?.code) {
        setCheckoutError(toPublicMessage(data?.error, PUBLIC_ERROR_MESSAGES.generic))
        if (shippingSelectorEnabled) setShippingRetryNonce((value) => value + 1)
        void refreshCommercialData(true)
        return
      }
      // Selector multitransporte: el envío del transportista dejó de valer
      // (modalidad, sucursal, importe o vigencia): se vuelve a consultar solo.
      if (response.status === 409 && shippingSelectorEnabled && !data?.code) {
        setCheckoutError(toPublicMessage(data?.error, PUBLIC_ERROR_MESSAGES.generic))
        setShippingRetryNonce((value) => value + 1)
        return
      }

      // El servidor recalculó con datos actuales y el total no coincide con
      // el que estaba en pantalla: no se redirige a pagar. Se refrescan
      // catálogo/configuración y se muestra el nuevo total antes de reintentar.
      if (response.status === 409 && data?.code === "PRICING_CHANGED") {
        const parsedTotal = Number(data.total)
        const serverTotal = Number.isFinite(parsedTotal) ? parsedTotal : null
        const conflictId = ++pricingConflictIdRef.current
        // El servidor sólo informa el nuevo total: sin causa detectada no se
        // afirma cuál fue. Un refresco (el forzado o uno que ya estaba en
        // curso) puede precisar la causa, pero el nuevo total se conserva.
        setCommercialChange(null)
        setPricingConflict({
          id: conflictId,
          serverTotal,
          newTotalLabel: serverTotal === null ? null : formatPrice(serverTotal),
          selectionKey: pricingSelectionKey,
          syncing: true,
          creditSyncFailed: false,
        })
        // También pueden haber cambiado las cuotas sin interés confirmadas.
        invalidateInterestFreeInstallments()
        // Si ya había un refresco en curso, el forzado se encadena después:
        // la sincronización termina con datos leídos luego del 409. Si el
        // saldo no se pudo releer, no se da por sincronizado.
        void Promise.allSettled([refreshCommercialData(true), customerCredit.reload()]).then(([, credit]) => {
          const creditReloaded = credit.status === "fulfilled" && credit.value
          setPricingConflict((conflict) => finishPricingConflictSync(conflict, conflictId, { creditReloaded }))
        })
        return
      }

      if (customerCreditCoversTotal) {
        if (!response.ok || !data.order_id || !data.redirect_url) {
          setCheckoutError(
            toPublicMessage(data.error, PUBLIC_ERROR_MESSAGES.generic),
          )
          return
        }

        // Pagado con saldo: el servidor ya lo confirmó; /checkout/success lo
        // verifica y descuenta sólo estos productos del carrito.
        trackPurchase(data.order_id, data.guest_token)
        leaving = true
        customerCredit.clearAppliedAmount()
        await customerCredit.reload()
        storeGuestOrderToken(data.order_id, data.guest_token)
        window.location.href = data.redirect_url
        return
      }

      if (selectedPayment === "transferencia") {
        if (!response.ok || !data.order_id || !data.redirect_url) {
          setCheckoutError(
            toPublicMessage(data.error, PUBLIC_ERROR_MESSAGES.generic),
          )
          return
        }

        // El carrito se conserva hasta que el pago se confirme (Admin o
        // verificación automática): recién ahí se descuentan estos productos.
        // Si la reserva de 20 minutos vence, el carrito queda intacto. La
        // sesión comprometida con el pedido no se reutiliza.
        trackPurchase(data.order_id, data.guest_token)
        leaving = true
        customerCredit.clearAppliedAmount()
        await customerCredit.reload()
        storeGuestOrderToken(data.order_id, data.guest_token)
        sessionStorage.removeItem(CHECKOUT_STEP_RESERVATION_KEY)
        startNewCheckoutSession()
        window.location.href = data.redirect_url
        return
      }

      if (!response.ok || !data.init_point) {
        setCheckoutError(
          toPublicMessage(data.error, PUBLIC_ERROR_MESSAGES.generic),
        )
        return
      }

      // Mercado Pago: el carrito se descuenta cuando el webhook confirme el
      // pago (al volver, o en cualquier visita posterior), nunca antes.
      if (data.order_id) trackPurchase(data.order_id, data.guest_token)
      leaving = true
      window.location.href = data.init_point
    } catch {
      setCheckoutError(PUBLIC_ERROR_MESSAGES.generic)
    } finally {
      if (!leaving) {
        submissionInFlightRef.current = false
        setIsProcessing(false)
      }
      setMercadoPagoConfirmOpen(false)
    }
  }

  const handleLocalityChange = (value: string) => {
    const normalizedValue = normalizeArgentineLocality(value)
    hasEditedCheckoutFormRef.current = true

    if (invalidField === "localidad") setInvalidField(null)
    setPostalCodeOptions([])
    setPostalCodeLoadError("")

    const previous = { province: formData.provincia, locality: formData.localidad }
    setFormData((prev) => {
      const next = {
        ...prev,
        localidad: normalizedValue,
      }
      next.direccion = formatDeliveryAddress({
        street: next.calle,
        streetNumber: next.numero,
        floor: next.piso,
        apartment: next.departamento,
        locality: next.localidad,
        region: next.provincia,
        postalCode: next.cpDestino,
      })
      return next
    })
    postalCodeClearedRef.current = false
    if (!postalAssist.selected({ province: formData.provincia, locality: normalizedValue }, previous)) setPostalCode("")
  }

  const setPostalCode = (value: string) => {
    hasEditedCheckoutFormRef.current = true
    if (invalidField === "cpDestino") setInvalidField(null)

    setFormData((prev) => {
      const next = { ...prev, cpDestino: value }
      next.direccion = formatDeliveryAddress({
        street: next.calle,
        streetNumber: next.numero,
        floor: next.piso,
        apartment: next.departamento,
        locality: next.localidad,
        region: next.provincia,
        postalCode: next.cpDestino,
      })
      return next
    })
  }

  /** Escrito: al completarse, busca su provincia y localidad. */
  const handlePostalCodeInputChange = (
    e: React.ChangeEvent<HTMLInputElement>
  ) => {
    const value = e.target.value.replace(/\D/g, "").slice(0, 4)
    postalCodeClearedRef.current = value === ""
    setPostalCode(value)
    postalAssist.typed(value)
    // Sin código, se ofrecen los de la localidad.
    if (value === "" && postalCodeOptions.length === 0) setPostalCodeRetryNonce((current) => current + 1)
  }

  /** Elegido entre los de la localidad: ya es compatible. */
  const handlePostalCodeSelect = (value: string) => {
    setPostalCode(value)
    postalAssist.reset()
  }

  const handleEnableManualLocality = () => {
    hasEditedCheckoutFormRef.current = true
    postalAssist.reset()
    setManualLocalityMode(true)
    setLocalityLoadError("")
    setLocalitiesLoading(false)
    setLocalityOptions([])
    setPostalCodesLoading(false)
    setPostalCodeOptions([])
    setPostalCodeLoadError("")
  }

  const handleDisableManualLocality = () => {
    setTypingLocality(false)
    postalAssist.reset()
    setManualLocalityMode(false)

    setFormData((prev) => {
      const next = { ...prev, localidad: "", cpDestino: "" }
      next.direccion = formatDeliveryAddress({
        street: next.calle,
        streetNumber: next.numero,
        floor: next.piso,
        apartment: next.departamento,
        locality: next.localidad,
        region: next.provincia,
        postalCode: next.cpDestino,
      })
      return next
    })
  }

  // Solo para el resultado real y válido de cero CP -- si la request falló
  // (timeout, red, servicio no disponible), `postalCodeLoadError` lo
  // intercepta antes.
  const noPostalCodes =
    !manualLocalityMode &&
    Boolean(formData.localidad) &&
    postalCodesLoadedFor === formData.localidad.trim() &&
    !postalCodesLoading &&
    !postalCodeLoadError &&
    !formData.cpDestino &&
    postalCodeOptions.length === 0

  if (isLoading || !user) return null

  if (!mounted || !isCartReady) {
    return null
  }

  if (reservationExpired) {
    return (
      <main className="checkout-page flex min-h-screen flex-col items-center justify-center bg-[#05070A] px-4 font-heading text-white">
        <div role="alert" data-stock-reservation-expired className="max-w-md rounded-xl border border-beyonix-blue-light/25 bg-[#0B1118] p-6 text-center">
          <Clock3 className="mx-auto mb-3 size-8 text-beyonix-sky" />
          <h1 className="text-xl font-bold">Tu reserva venció.</h1>
          <p className="mt-2 text-sm leading-6 text-white/70">
            Pasaron los 20 minutos disponibles para completar la compra y liberamos los productos reservados.
          </p>
          <p className="mt-3 text-xs text-white/50">Te estamos llevando al inicio.</p>
        </div>
      </main>
    )
  }

  if (items.length === 0) {
    return (
      <>
        <main className="checkout-page min-h-screen bg-[#05070A] px-4 py-6 font-heading text-white sm:py-8">
          <PublicMinimalHeader className="mx-auto mb-10 max-w-md sm:mb-14" />
          <div className="mx-auto max-w-md rounded-xl border border-beyonix-blue-light/18 bg-[#0B1118] p-6 text-center shadow-2xl shadow-black/45">
            <h1 className="mb-3 text-2xl font-bold text-white">
              Tu carrito está vacío
            </h1>
            <p className="mb-5 text-sm leading-6 text-white/58">
              Agregá productos para continuar con la compra.
            </p>

            <Button
              type="button"
              aria-label="Volver a la tienda"
              title="Volver a la tienda"
              onClick={() =>
                router.push("/")
              }
              className={cn("h-10 px-5 text-sm", checkoutPrimaryButtonClassName)}
            >
              Volver a la tienda
            </Button>
          </div>
        </main>
        <Footer />
      </>
    )
  }

  return (
    <>
      <main className="checkout-page min-h-screen bg-[#05070A] font-heading text-white">
      <CheckoutHeader />

      <div className="beyonix-checkout-container py-5 lg:py-7">
        <div className="mx-auto max-w-none">
          {/* Destino del scroll al cambiar de paso; scroll-mt deja libre el
              header sticky (h-16 / lg:h-20) más un respiro. */}
          <div
            ref={checkoutTopRef}
            data-checkout-top
            className="checkout-heading-row mb-4 flex scroll-mt-20 items-end justify-between gap-4 lg:scroll-mt-24"
          >
            <div>
              <p className="text-10px font-semibold uppercase tracking-[0.2em] text-beyonix-cyan/75">
                Compra segura
              </p>
              <h1 className="mt-1 text-2xl font-bold text-foreground lg:text-3xl">
                Checkout
              </h1>
            </div>

            <span className="hidden text-sm text-white/45 sm:block">
              Paso {currentStep} de 3
            </span>
          </div>

          <div className="checkout-progress mb-3 grid grid-cols-3 gap-2 lg:gap-3" aria-label="Progreso del checkout">
            {checkoutSteps.map((step) => {
              const active =
                currentStep === step.id
              const complete =
                currentStep > step.id

              return (
                <div
                  key={step.id}
                  className={cn(
                    "flex min-h-12 min-w-0 items-center gap-2 rounded-lg border px-3 py-2 text-left transition-all",
                    complete
                      ? "checkout-step-complete border-beyonix-blue-light/38 bg-beyonix-blue/55 text-white/88"
                      : active
                        ? "checkout-step-active border-beyonix-blue-light/70 bg-beyonix-blue text-white shadow-[0_0_18px_rgba(47,111,163,0.16)]"
                        : "checkout-step-pending border-beyonix-blue-light/12 bg-[#10151C] text-white/44"
                  )}
                >
                  <span
                    className={cn(
                      "checkout-step-icon flex size-6 shrink-0 items-center justify-center rounded-full border text-xs font-bold",
                      complete
                        ? "border-beyonix-blue-light/36 bg-beyonix-blue/40 text-beyonix-sky"
                        : active
                          ? "border-beyonix-sky/35 bg-[#0B1118] text-beyonix-sky"
                          : "border-white/10 bg-black/35 text-white/45"
                    )}
                  >
                    {complete ? (
                      <Check className="size-3.5" />
                    ) : (
                      step.id
                    )}
                  </span>
                  <span className="truncate text-xs font-semibold sm:text-sm">
                    {step.label}
                  </span>
                </div>
              )
            })}
          </div>

          <form
            id="checkout-form"
            onSubmit={handleSubmit}
            data-checkout-step={currentStep}
            className={cn(
              "checkout-layout grid gap-5 lg:grid-cols-[minmax(0,1.65fr)_minmax(22rem,0.85fr)] lg:gap-4 2xl:gap-5",
              isCompactShippingStep ? "items-start" : "items-stretch",
            )}
          >
            <section
              className={cn(
                checkoutFormPanelClassName,
                "checkout-main-panel flex flex-col px-4 pb-3 pt-4 sm:px-5 sm:pb-4 sm:pt-5",
                !isCompactShippingStep && "min-h-[clamp(440px,52vh,560px)]",
              )}
            >
              {stockReservation && !reservationExpired && (
                <div
                  data-stock-reservation-countdown
                  role="status"
                  className="mb-4 flex items-center justify-between gap-3 rounded-lg border border-beyonix-blue-light/30 bg-beyonix-blue/15 px-4 py-3 text-sm text-white/80"
                >
                  <span className="text-beyonix-sky">Productos reservados para completar tu compra</span>
                  <span className="font-bold tabular-nums text-beyonix-sky">
                    {formatReservationCountdown(reservationSeconds)}
                  </span>
                </div>
              )}
              {stockReservation && !hasMatchingStockReservation && !reservationPending && (
                <CheckoutNotice tone="warning" className="mb-4">
                  Tu carrito cambió. Volvé a continuar desde el paso de envío para actualizar la reserva.
                </CheckoutNotice>
              )}
              {currentStep === 1 && (
                <div className="checkout-receiver-step animate-in fade-in slide-in-from-right-2 space-y-3 duration-300 [&_label]:text-[13px]">
                  <h2 className={checkoutSectionHeadingClassName}>
                    Datos de quien recibe
                  </h2>

                  <div className="space-y-3">
                    <div className="space-y-2">
                      <div className="flex items-center gap-3">
                        <p className={checkoutSectionKickerClassName}>
                          Datos personales
                        </p>
                        <span className={checkoutDividerClassName} />
                      </div>

                      <div className="grid gap-x-3 gap-y-2.5 sm:grid-cols-2">
                        <div className="space-y-0.5">
                          <Label htmlFor="nombre" className="text-white/75">
                            <UserRound aria-hidden="true" className="size-3.5 text-[#4f8cc9]/65" />
                            Nombre completo *
                          </Label>
                          <Input id="nombre" name="nombre" className={getCheckoutInputClassName("nombre")} value={formData.nombre} onChange={handleInputChange} required />
                        </div>
                        <div className="space-y-0.5">
                          <Label htmlFor="email" className="text-white/75">
                            <Mail aria-hidden="true" className="size-3.5 text-[#4f8cc9]/65" />
                            Email *
                          </Label>
                          <Input id="email" name="email" type="email" className={getCheckoutInputClassName("email")} value={formData.email} onChange={handleInputChange} maxLength={FIELD_LIMITS.email} required />
                        </div>
                        <div className="space-y-0.5">
                          <Label htmlFor="telefono" className="text-white/75">
                            <Smartphone aria-hidden="true" className="size-3.5 text-[#4f8cc9]/65" />
                            Teléfono *
                          </Label>
                          <ArgentinaPhoneInput
                            id="telefono"
                            name="telefono"
                            label={null}
                            value={formData.telefono}
                            onChange={handlePhoneChange}
                            heightClassName="h-10"
                            outerClassName={cn(
                              "beyonix-checkout-input border rounded-lg border-beyonix-blue-light/18 hover:border-beyonix-blue-light/35 focus-within:border-beyonix-blue-light/65 focus-within:ring-beyonix-blue-light/18",
                              invalidField === "telefono" &&
                                "border-red-400/70 shadow-[0_0_0_2px_rgba(248,113,113,0.1)]",
                            )}
                            prefixClassName="border-r border-beyonix-blue-light/18 text-white/45"
                            inputClassName="font-heading text-sm font-semibold text-white placeholder:text-white/36"
                            helperClassName="text-11px text-white/40"
                          />
                        </div>
                        <div className="space-y-0.5">
                          <Label htmlFor="dni" className="text-white/75">
                            <IdCard aria-hidden="true" className="size-3.5 text-[#4f8cc9]/65" />
                            DNI *
                          </Label>
                          <Input id="dni" name="dni" type="tel" inputMode="numeric" className={getCheckoutInputClassName("dni")} value={formData.dni} onChange={handleInputChange} maxLength={FIELD_LIMITS.dni} required />
                        </div>
                      </div>
                    </div>

                    <div className="space-y-2">
                      <div className="flex items-center gap-3">
                        <p className={checkoutSectionKickerClassName}>
                          Dirección de entrega
                        </p>
                        <span className={checkoutDividerClassName} />
                      </div>

                      <div className="grid gap-x-3 gap-y-2.5 sm:grid-cols-2">
                        <div className="space-y-0.5">
                          <Label htmlFor="calle" className="text-white/75">
                            <Home aria-hidden="true" className="size-3.5 text-[#4f8cc9]/65" />
                            Calle *
                          </Label>
                          <Input id="calle" name="calle" className={getCheckoutInputClassName("calle")} value={formData.calle} onChange={handleInputChange} maxLength={FIELD_LIMITS.street} required />
                        </div>
                        <div className="space-y-0.5">
                          <Label htmlFor="numero" className="text-white/75">
                            <Home aria-hidden="true" className="size-3.5 text-[#4f8cc9]/65" />
                            Número *
                          </Label>
                          <Input id="numero" name="numero" inputMode="numeric" className={getCheckoutInputClassName("numero")} value={formData.numero} onChange={handleInputChange} maxLength={8} required />
                        </div>
                        <div className="grid grid-cols-2 gap-3 sm:col-span-2">
                          <div className="space-y-0.5">
                            <Label htmlFor="piso" className="text-white/75">Piso opcional</Label>
                            <Input id="piso" name="piso" className={checkoutInputClassName} value={formData.piso} onChange={handleInputChange} />
                          </div>
                          <div className="space-y-0.5">
                            <Label htmlFor="departamento" className="text-white/75">Departamento opcional</Label>
                            <Input id="departamento" name="departamento" className={checkoutInputClassName} value={formData.departamento} onChange={handleInputChange} />
                          </div>
                        </div>
                        <div className="space-y-0.5">
                          <Label htmlFor="cpDestino" className="text-white/75">
                            <MapPin aria-hidden="true" className="size-3.5 text-[#4f8cc9]/65" />
                            Código postal *
                          </Label>
                          <div ref={postalCodeAnchorRef} className="relative">
                            <Input
                              id="cpDestino"
                              name="cpDestino"
                              inputMode="numeric"
                              className={getCheckoutInputClassName("cpDestino")}
                              value={formData.cpDestino}
                              onChange={handlePostalCodeInputChange}
                              placeholder="Ej: 9410"
                              maxLength={4}
                              required
                            />
                            <div className="absolute inset-y-0 right-0.5 flex items-center">
                              <PostalCodeSuggestions id="cpDestino" anchorRef={postalCodeAnchorRef} value={formData.cpDestino} codes={postalCodeOptions} loading={postalCodesLoading} onSelect={handlePostalCodeSelect} />
                            </div>
                          </div>
                          <PostalCodeMessages
                            state={postalAssist.state}
                            current={{ province: formData.provincia, locality: formData.localidad }}
                            onChoose={postalAssist.choose}
                            loadError={postalCodeLoadError}
                            onRetry={() => setPostalCodeRetryNonce((current) => current + 1)}
                            noCodes={noPostalCodes}
                          />
                        </div>
                        <div className="space-y-0.5">
                          <Label htmlFor="provincia" className="text-white/75">
                            <MapPin aria-hidden="true" className="size-3.5 text-[#4f8cc9]/65" />
                            Provincia *
                          </Label>
                          <GeographicSelect
                            id="provincia"
                            value={formData.provincia}
                            options={provinceSelectOptions}
                            onChange={handleProvinceChange}
                            placeholder="Seleccioná una provincia"
                            ariaLabel="Seleccionar provincia"
                            invalid={invalidField === "provincia"}
                          />
                          {invalidField === "provincia" && (
                            <p className="text-xs font-semibold text-red-300">
                              Seleccioná una provincia.
                            </p>
                          )}
                        </div>
                        <div className="space-y-0.5 sm:col-span-2">
                          <Label htmlFor="localidad" className="text-white/75">
                            <MapPin aria-hidden="true" className="size-3.5 text-[#4f8cc9]/65" />
                            Localidad *
                          </Label>
                          {manualLocalityMode ? (
                            <>
                              <Input
                                id="localidad"
                                name="localidad"
                                className={getCheckoutInputClassName("localidad")}
                                value={formData.localidad}
                                onChange={handleInputChange}
                                onBlur={() => {
                                  setTypingLocality(false)
                                  postalAssist.verify()
                                }}
                                placeholder="Ingresá tu localidad"
                                maxLength={80}
                                required
                              />
                              <button
                                type="button"
                                onClick={handleDisableManualLocality}
                                className={checkoutManualToggleClassName}
                              >
                                Volver a selección automática
                              </button>
                            </>
                          ) : (
                            <>
                              <GeographicSelect
                                id="localidad"
                                value={formData.localidad}
                                options={localitySelectOptions}
                                onChange={handleLocalityChange}
                                placeholder="Seleccioná una localidad"
                                loading={localitiesLoading}
                                loadingLabel="Cargando localidades…"
                                disabled={!formData.provincia || localitiesLoading}
                                searchable
                                emptyLabel="No hay localidades disponibles para esta provincia."
                                errorMessage={localityLoadError}
                                ariaLabel="Seleccionar localidad"
                                invalid={invalidField === "localidad"}
                              />
                              {localityLoadError && (
                                <p className="text-xs font-semibold text-red-300">
                                  {localityLoadError}
                                </p>
                              )}
                              {formData.provincia && (
                                <button
                                  type="button"
                                  onClick={handleEnableManualLocality}
                                  className={checkoutManualToggleClassName}
                                >
                                  ¿No encontrás tu localidad? Ingresar manualmente
                                </button>
                              )}
                            </>
                          )}
                          {formData.localidad.trim().length > ANDREANI_LOCALITY_MAX_LENGTH && (
                            <p role="alert" className="text-xs font-semibold text-red-300">
                              {getAndreaniLocalityTooLongMessage(formData.localidad)}
                            </p>
                          )}
                        </div>
                        <div className="space-y-0.5 sm:col-span-2">
                          <Label htmlFor="referencias" className="text-white/75">Referencias opcionales</Label>
                          <Input id="referencias" name="referencias" className={checkoutInputClassName} value={formData.referencias} onChange={handleInputChange} />
                        </div>
                      </div>
                    </div>

                    <CheckoutBillingSection
                      value={billing}
                      onChange={(next) => {
                        hasEditedCheckoutFormRef.current = true
                        if (isCheckoutBillingField(invalidField)) setInvalidField(null)
                        setBilling(next)
                      }}
                      invalidField={isCheckoutBillingField(invalidField) ? invalidField : null}
                      inputClassName={checkoutInputClassName}
                      kickerClassName={checkoutSectionKickerClassName}
                      dividerClassName={checkoutDividerClassName}
                    />
                  </div>
                </div>
              )}

              {currentStep === 2 && (
                <div className="animate-in fade-in slide-in-from-right-2 space-y-4 duration-300">
                  <h2 className={checkoutSectionHeadingClassName}>
                    Método de envío
                  </h2>

                  {shippingChangeNotice ? (
                    <CheckoutNotice tone="error">{shippingChangeNotice}</CheckoutNotice>
                  ) : null}
                  {shippingSelectorEnabled ? (
                    <ShippingSelector
                      groups={shippingOptionGroups}
                      selectedKey={selectedShippingKey}
                      loading={shippingLoading}
                      invalid={shippingSelectionMissing}
                      onSelect={(key) => {
                        // Elección explícita: si deja de existir se vuelve a preguntar, nunca se reemplaza sola.
                        shippingSuggestionBlockedRef.current = true
                        if (key !== selectedShippingKey) setSelectedSucursalId(null)
                        setSelectedShippingKey(key)
                        setShippingSelectionMissing(false)
                        setShippingChangeNotice("")
                        lastChargedRef.current = null
                      }}
                    />
                  ) : <div
                    className={cn(
                      "grid gap-3 rounded-2xl transition-shadow",
                      shippingSelectionMissing &&
                        "shadow-[0_0_0_2px_rgba(248,113,113,0.12)]"
                    )}
                  >
                    {shippingLoading && shippingOptions.length === 0 && (
                      <p
                        role="status"
                        className="flex items-center gap-2 text-xs font-semibold text-white/55"
                      >
                        <Loader2 className="size-3.5 animate-spin text-beyonix-sky" />
                        Consultando tarifa de envío…
                      </p>
                    )}
                    {shippingLoading && shippingOptions.length > 0 && (
                      <p
                        role="status"
                        className="flex items-center gap-2 text-xs font-semibold text-white/55"
                      >
                        <Loader2 className="size-3.5 animate-spin text-beyonix-sky" />
                        Actualizando tarifa…
                      </p>
                    )}
                    {visibleShippingOptions.map((option) => {
                      const selected =
                        selectedShippingKey === option.key
                      const isLocalOption = option.provider === LOCAL_DELIVERY_PROVIDER
                      const optionHasQuote = option.quoteStatus === "quoted"
                      // La bonificación por saldo a favor es sólo de Andreani.
                      const optionShippingCoveredByBeyonix =
                        !isLocalOption && optionHasQuote && customerCreditIncludesShippingBenefit
                      const optionShippingCostCharged =
                        isLocalOption
                          ? option.price
                          : !optionHasQuote
                          ? 0
                          : optionShippingCoveredByBeyonix
                          ? 0
                          : calculateCustomerShippingCost(
                              baseTotals.productsTotal,
                              option.price,
                              siteSettings.shipping,
                            )

                      return (
                        <button
                          key={option.key}
                          type="button"
                          data-shipping-option={option.key}
                          onClick={() => {
                            shippingSuggestionBlockedRef.current = false
                            setSelectedShippingKey(option.key)
                            shippingChosenRef.current = true
                            setShippingChangeNotice("")
                            setShippingSelectionMissing(false)
                            // Otra opción (domicilio u otro transportista/servicio)
                            // no arrastra la sucursal elegida antes: cada opción
                            // tiene su propio listado y su propio token.
                            if (option.type !== "sucursal" || option.key !== selectedShippingKey) {
                              setSelectedSucursalId(null)
                            }
                          }}
                          className={cn(
                            checkoutOptionClassName,
                            "items-center gap-4 px-4 py-3",
                            selected
                              ? checkoutOptionSelectedClassName
                              : "border-beyonix-blue-light/16 bg-[#10151C]"
                          )}
                        >
                          <span className={cn(
                            "flex size-10 shrink-0 items-center justify-center rounded-xl border",
                            selected
                              ? "border-beyonix-sky/35 bg-beyonix-blue/55 text-beyonix-sky"
                              : "border-white/8 bg-black/30 text-white/55"
                          )}>
                            <Truck className="size-4" />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block text-sm font-semibold text-white">
                              {option.label}
                            </span>
                            {option.description && (
                              <span className="block text-xs text-white/55">
                                {option.description}
                              </span>
                            )}
                          </span>
                          <span className="flex shrink-0 items-center gap-2 text-right">
                            {selected && (
                              <span className="flex size-5 items-center justify-center rounded-full border border-beyonix-blue-light/35 bg-beyonix-blue/50 text-beyonix-sky">
                                <Check className="size-3" />
                              </span>
                            )}
                            <span className={optionShippingCostCharged === 0 ? "text-sm font-semibold text-emerald-400" : "text-sm font-semibold text-white"}>
                              {!optionHasQuote
                                ? "A confirmar"
                                : optionShippingCoveredByBeyonix ||
                                    (isLocalOption && optionShippingCostCharged === 0)
                                ? "GRATIS"
                                : optionShippingCostCharged === 0
                                  ? "Sin cargo"
                                  : formatPrice(optionShippingCostCharged)}
                            </span>
                          </span>
                        </button>
                      )
                    })}
                  </div>}

                  {selectedShippingType === "sucursal" && hasAndreaniQuote && selectedShippingOption?.carrierBranches?.length ? (
                    <div className="space-y-2">
                      <p className="text-sm font-semibold text-white">
                        Elegí la sucursal donde vas a retirar tu pedido
                      </p>
                      <CarrierBranchList
                        branches={selectedShippingOption.carrierBranches}
                        selectedId={typeof selectedSucursalId === "string" ? selectedSucursalId : null}
                        hasSelectionError={shippingSelectionMissing}
                        onSelect={(branchId) => {
                          setSelectedSucursalId(branchId)
                          setShippingSelectionMissing(false)
                        }}
                      />
                      {typeof selectedSucursalId === "string" && (
                        <p className="text-xs font-semibold text-beyonix-sky">
                          Sucursal seleccionada:{" "}
                          {selectedShippingOption.carrierBranches.find((branch) => branch.id === selectedSucursalId)?.nombre}
                        </p>
                      )}
                    </div>
                  ) : selectedShippingType === "sucursal" && hasAndreaniQuote && (
                    <div className="space-y-2">
                      <div>
                        <p className="text-sm font-semibold text-white">
                          Elegí la sucursal donde vas a retirar tu pedido
                        </p>
                        {Boolean(selectedShippingOption?.branches?.length) && (
                          <p className="text-xs text-white/50">
                            Te mostramos primero las más cercanas a tu domicilio.
                          </p>
                        )}
                      </div>
                      {!selectedShippingOption?.branches?.length ? (
                        <div className="space-y-2 rounded-2xl border border-beyonix-blue-light/16 p-4">
                          <p className="text-xs text-white/55">
                            No encontramos sucursales disponibles en tu localidad.
                          </p>
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedShippingKey(getCheckoutShippingOptionKey("andreani", "domicilio"))
                              setSelectedSucursalId(null)
                            }}
                            className="text-xs font-semibold text-beyonix-sky hover:underline"
                          >
                            Volver a envío a domicilio
                          </button>
                        </div>
                      ) : (
                        <BranchMapPicker
                          branches={selectedShippingOption.branches}
                          selectedId={typeof selectedSucursalId === "number" ? selectedSucursalId : null}
                          hasSelectionError={shippingSelectionMissing}
                          onSelect={(branchId) => {
                            setSelectedSucursalId(branchId)
                            setShippingSelectionMissing(false)
                          }}
                        />
                      )}
                      {typeof selectedSucursalId === "number" && (
                        <p className="text-xs font-semibold text-beyonix-sky">
                          Sucursal seleccionada:{" "}
                          {
                            selectedShippingOption?.branches?.find(
                              (branch) => branch.id === selectedSucursalId,
                            )?.descripcion
                          }
                        </p>
                      )}
                    </div>
                  )}

                  {shippingMessage && (
                    <CheckoutNotice tone={shippingMessageTone}>
                      {shippingMessage}
                    </CheckoutNotice>
                  )}
                  {shippingSelectorEnabled && shippingCanRetry && !shippingLoading && (
                    <button
                      type="button"
                      onClick={() => setShippingRetryNonce((value) => value + 1)}
                      className="cursor-pointer text-sm font-semibold text-beyonix-sky hover:underline"
                    >
                      Volver a consultar envíos
                    </button>
                  )}
                </div>
              )}

              {currentStep === 3 && (
                <div className="animate-in fade-in slide-in-from-right-2 space-y-4 duration-300">
                  <h2 className={checkoutSectionHeadingClassName}>
                    Método de pago
                  </h2>

                  <div className="checkout-payment-layout grid min-w-0 gap-3 xl:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
                    <div className="min-w-0 space-y-2.5">
                  {/* Tres opciones con radio nativo; el detalle de medios se
                      presenta a la derecha y debajo en mobile. */}
                  <fieldset className="grid gap-2" data-payment-options>
                    <legend className="sr-only">Elegí cómo pagar</legend>

                    <CheckoutPaymentOptionCard
                      option="transferencia"
                      checked={selectedPaymentOption === "transferencia"}
                      onSelect={selectPaymentOption}
                      icon={Landmark}
                      title="Transferencia bancaria"
                      description="Datos bancarios al confirmar"
                      badge={siteSettings.pricing.transferDiscountPercent > 0 ? <span className="checkout-badge checkout-badge-success" data-transfer-discount-highlight>{siteSettings.pricing.transferDiscountPercent}% OFF</span> : undefined}
                      amountLabel="Total transferencia"
                      amount={isTransferPayment ? formatPrice(finalTotal) : undefined}
                    />

                    {/* 1 pago (cualquier medio) = precio CONTADO. */}
                    <CheckoutPaymentOptionCard
                      option="mercadopago_cash"
                      checked={selectedPaymentOption === "mercadopago_cash"}
                      onSelect={selectPaymentOption}
                      icon={Wallet}
                      title="Mercado Pago · 1 pago"
                      description="Precio contado"
                      amountLabel="Total"
                      amount={formatPrice(cashOptionAmount)}
                    />

                    {/* Cuotas: UNA sola opción con las cuotas que Mercado Pago
                        confirma para el total real. Todas cobran el mismo
                        total financiado (costo del tier más alto confirmado);
                        la cantidad se elige en Mercado Pago. */}
                    {installmentsOptionCopy && financedPreviewQuote ? (
                      <CheckoutPaymentOptionCard
                        option="mercadopago_installments"
                        checked={selectedPaymentOption === "mercadopago_installments"}
                        onSelect={selectPaymentOption}
                        icon={CreditCard}
                        title={installmentsLabels.optionTitle}
                        description={installmentsOptionCopy.headline}
                        badge={<span className="checkout-badge checkout-badge-info">{financedPriceCopy.badge}</span>}
                        highlight={
                          <span data-installments-available>{installmentsOptionCopy.available}</span>
                        }
                        amountLabel={financedPriceCopy.total}
                        amount={formatPrice(financedPreviewQuote.externalAmountDue)}
                      />
                    ) : (
                      // Mismo lugar y misma tarjeta (sin saltos de layout):
                      // la regla vigente, todavía no disponible para este total.
                      <CheckoutPaymentOptionCard
                        option="mercadopago_installments"
                        checked={false}
                        onSelect={selectPaymentOption}
                        icon={CreditCard}
                        title={installmentsLabels.optionTitle}
                        description={globalInterestFreeMessage?.text ?? installmentsLabels.unavailable}
                        highlight={
                          <span data-installments-global-pending>
                            {interestFreeConfirmationPending
                              ? "Consultando disponibilidad para tu total…"
                              : "No disponible para el total actual."}
                          </span>
                        }
                        disabled
                      />
                    )}

                    {interestFreeConfirmationPending && !globalInterestFreeMessage && (
                      <p data-installments-pending className="text-xs font-medium text-white/55">
                        {installmentsLabels.pending}
                      </p>
                    )}
                  </fieldset>

                  {/* Disclosure legal (CFTEA): discreto, junto a las cuotas. */}
                  {offeredInstallmentPlans.length > 0 && cfteaSummary && (
                    <p
                      data-cftea-disclosure
                      className="text-[11px] leading-4 text-white/45"
                    >
                      Mismo total en cualquier cantidad de cuotas. CFTEA: {cfteaSummary}
                    </p>
                  )}
                    </div>
                    <CheckoutPaymentMediaPanel
                      option={selectedPaymentOption}
                      installmentBrands={liveMaxCountBrands}
                      installmentsLabels={installmentsLabels}
                      transferDiscountPercent={siteSettings.pricing.transferDiscountPercent}
                    />
                  </div>

                  {isMercadoPagoPayment && (
                    <p className="flex items-center gap-1.5 text-11px font-medium text-white/45">
                      <ShieldCheck className="size-3.5 shrink-0 text-white/45" />
                      Pago protegido por Mercado Pago
                    </p>
                  )}

                  {/* Obligatorio para las 3 opciones: sin aceptar, "Pagar"
                      queda deshabilitado (y el servidor exige el flag). Va
                      justo encima del botón para que se lea como el último
                      paso antes de pagar. */}
                  <label
                    data-terms-acceptance
                    data-accepted={termsAccepted ? "true" : "false"}
                    className="checkout-terms flex cursor-pointer items-start gap-3 rounded-xl px-4 py-3.5"
                  >
                    <input
                      type="checkbox"
                      name="checkout-terms-accepted"
                      checked={termsAccepted}
                      onChange={(event) =>
                        setTermsAcceptedSessionId(event.target.checked ? cartSessionId : null)
                      }
                      className="mt-px size-5 shrink-0 cursor-pointer rounded accent-[var(--checkout-choice-indicator)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--checkout-choice-indicator)]"
                    />
                    <span className="min-w-0">
                      <span className="block text-sm font-medium leading-5 text-white">
                        Al comprar, aceptás los{" "}
                        <Link
                          href="/terminos"
                          target="_blank"
                          rel="noopener noreferrer"
                          className="font-semibold text-beyonix-sky underline decoration-2 underline-offset-[3px]"
                        >
                          términos y condiciones
                        </Link>
                        .
                      </span>
                      <span className="mt-0.5 block text-xs leading-5 text-white/55">
                        Obligatorio para continuar con el pago.
                      </span>
                    </span>
                  </label>
                </div>
              )}

              <div
                className={cn(
                  "checkout-actions flex items-center gap-3 pt-3",
                  isCompactShippingStep ? "mt-0" : "mt-auto",
                  currentStep === 1 ? "justify-end" : "justify-between",
                )}
              >
                {currentStep > 1 && (
                  <button
                    type="button"
                    disabled={reservationPending}
                    onClick={() =>
                      setCurrentStep(
                        Math.max(
                          currentStep - 1,
                          1
                        ) as CheckoutStep
                      )
                    }
                    className={cn("h-10 min-w-110px px-4 text-sm", checkoutSecondaryButtonClassName)}
                  >
                    Anterior
                  </button>
                )}

                {currentStep < 3 ? (
                  <button
                    type="button"
                    onClick={({ currentTarget, detail }) => {
                      // El segundo clic de un doble clic no avanza otro paso.
                      if (detail > 1) return
                      if (currentStep === 1 && postalAssist.resumeAfterLookup(() => currentTarget.click())) return
                      goToNextStep()
                    }}
                    disabled={!areCriticalCheckoutStatesReady || reservationPending || reservationExpired}
                    className={cn(
                      "h-10 min-w-140px px-5 text-sm",
                      isCurrentStepValid && !hasCartStockIssues
                        ? checkoutPrimaryButtonClassName
                        : cn(checkoutSecondaryButtonClassName, checkoutDisabledButtonClassName)
                    )}
                  >
                    {reservationPending ? "Reservando productos..." : "Continuar"}
                  </button>
                ) : (
                  <Button
                    type="submit"
                    className={cn(
                      "h-10 min-w-180px px-5 text-sm",
                      canSubmitCheckout
                        ? checkoutPrimaryButtonClassName
                        : cn(checkoutSecondaryButtonClassName, checkoutDisabledButtonClassName)
                    )}
                    disabled={!canSubmitCheckout}
                  >
                    {isProcessing ? (
                      <>
                        <Loader2 className="size-4 animate-spin" />
                        Procesando...
                      </>
                    ) : (
                      customerCreditCoversTotal ? "Confirmar compra" : "Pagar"
                    )}
                  </Button>
                )}
              </div>
            </section>

            <aside className={cn(checkoutPanelClassName, "checkout-summary h-fit self-start px-4 py-3 lg:sticky lg:top-24")}>
              <div className="pointer-events-none absolute inset-x-0 top-0 h-px bg-linear-to-r from-transparent via-beyonix-blue-light/75 to-transparent" />
              <div className="flex items-center justify-between gap-3">
                <h2 className={checkoutSectionHeadingClassName}>
                  Resumen del pedido
                </h2>
                <span className="rounded-full border border-beyonix-blue-light/25 bg-[#10151C] px-2.5 py-1 text-10px font-semibold uppercase tracking-widest text-white/60">
                  {totalCartUnits} {totalCartUnits === 1 ? "UNIDAD" : "UNIDADES"}
                </span>
              </div>

              <div className="my-2.5 rounded-lg border border-beyonix-blue-light/14 bg-[#10151C] px-3 py-2 shadow-inner shadow-black/20">
                {isLocalDeliverySelected && summaryLocalDelivery ? (
                  // Envío BEYONIX: su propio umbral (independiente de Andreani) y
                  // sin la bonificación por saldo a favor.
                  <FreeShippingBar
                    subtotal={baseTotals.productsTotal}
                    settings={{
                      ...siteSettings.shipping,
                      freeShippingMode: "full",
                      freeShippingMinAmount: summaryLocalDelivery.freeThreshold,
                    }}
                    shippingCostReal={summaryLocalDelivery.customerPrice}
                    shippingBonus={Math.max(0, summaryLocalDelivery.customerPrice - shippingCostCharged)}
                  />
                ) : (
                  <FreeShippingBar
                    subtotal={baseTotals.productsTotal}
                    coveredByBeyonix={customerCreditIncludesShippingBenefit}
                    settings={siteSettings.shipping}
                    shippingCostReal={hasAndreaniQuote ? shippingCostReal : undefined}
                    shippingBonus={hasAndreaniQuote ? shippingBonus : undefined}
                  />
                )}
              </div>

              <div className="custom-scrollbar max-h-[clamp(300px,38vh,390px)] space-y-1.5 overflow-y-auto pr-1">
                {items.map((item, itemIndex) => {
                  const maxQuantity = getMaxPurchasableQuantity(item.product, item.color)
                  const isMaxQuantity = item.quantity >= maxQuantity
                  const stockIssue = cartStockIssues.find((issue) =>
                    issue.productId === item.product.id && issue.color === item.color,
                  )
                  const limitMessage = isMaxQuantity && !stockIssue
                    ? getQuantityLimitMessage(item.product, item.color, item.quantity)
                    : null
                  const stockStatus = getStockStatus(item.product, item.color)
                  const showStockIndicator = stockStatus !== "out"
                  const stockSymbol = getStockIndicatorSymbol(stockStatus)

                  return (
                    <div
                      key={`${item.product.id}-${item.variantId ?? item.color}`}
                      className="checkout-order-item group grid grid-cols-[56px_minmax(0,1fr)] items-center gap-2.5 overflow-hidden rounded-lg border border-beyonix-blue-light/14 bg-[#10151C] px-2 py-1.5 transition-all hover:border-beyonix-blue-light/40 hover:shadow-lg hover:shadow-black/20"
                    >
                    <div className="relative size-14 shrink-0 overflow-hidden rounded-lg border border-white/8 bg-white">
                      <Image
                        src={item.image}
                        alt={`${item.product.nombre} en carrito`}
                        fill
                        sizes="56px"
                        className="object-contain p-1 transition-transform duration-300 group-hover:scale-[1.025]"
                      />
                    </div>

                    <div className="flex min-w-0 flex-col justify-between py-0.5">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p
                            title={item.product.nombre}
                            className="truncate whitespace-nowrap text-sm font-bold text-foreground"
                          >
                            {item.product.nombre}
                          </p>
                          <div className="mt-1 flex min-w-0 flex-col items-start gap-0.5">
                            {(item.variantName || item.colorHex) && (
                              <div className="flex max-w-full items-center gap-1.5">
                                {(item.colorHex || isRandomColorName(item.variantName)) && (
                                  <span
                                    className="size-2.5 shrink-0 rounded-full border border-white/35 shadow-sm shadow-black"
                                    style={variantSwatchStyle(item.colorHex, item.secondaryColorHex, item.variantName)}
                                  />
                                )}
                                <span className="truncate text-xs capitalize text-white/60">
                                  {item.variantName || item.color}
                                </span>
                              </div>
                            )}
                            {showStockIndicator && (
                              <span
                                style={{
                                  display: "inline-flex",
                                  alignItems: "center",
                                  gap: "4px",
                                  marginTop: "2px",
                                  marginBottom: "2px",
                                  fontSize: "12px",
                                  fontWeight: 400,
                                  lineHeight: 1.1,
                                  letterSpacing: "normal",
                                }}
                                className={cn(
                                  "truncate text-[12px] font-normal leading-[1.1] tracking-normal",
                                  getStockIndicatorClassName(stockStatus),
                                )}
                              >
                                {stockSymbol && (
                                  <span aria-hidden="true" className="shrink-0">
                                    {stockSymbol}
                                  </span>
                                )}
                                <span className="truncate">
                                  {getStockStatusLabel(stockStatus)}
                                </span>
                              </span>
                            )}
                            {stockIssue && (
                              <span
                                role="alert"
                                data-cart-stock-issue
                                className="beyonix-cart-stock-issue whitespace-normal text-[12px] font-semibold leading-4 text-red-300"
                              >
                                {getCartStockIssueMessage(stockIssue)}
                              </span>
                            )}
                          </div>
                        </div>
                        <span className="shrink-0 text-sm font-semibold text-white">
                          {/* Importe de la línea en la modalidad elegida: las
                              líneas suman exactamente la fila "Productos". */}
                          {formatPrice(summaryLineAmounts[itemIndex] ?? item.unitPrice * item.quantity)}
                        </span>
                      </div>

                      <div className="mt-1 flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span className="text-11px font-medium text-white/55">Cant.</span>
                          <div className="inline-flex h-7 items-center overflow-hidden rounded-full border border-beyonix-blue-light/35 bg-black/40">
                            <button
                              type="button"
                              aria-label="Disminuir cantidad"
                              onClick={() =>
                                item.quantity > 1 && changeCheckoutCartItem(
                                  itemIndex,
                                  item.quantity - 1,
                                  () => decreaseQuantity(item.product.id, item.color),
                                )
                              }
                              disabled={item.quantity <= 1 || reservationPending || reservationExpired}
                              className="flex h-full w-7 items-center justify-center border-r border-white/10 text-white/65 transition-colors enabled:cursor-pointer enabled:hover:bg-beyonix-blue/45 enabled:hover:text-white disabled:cursor-not-allowed disabled:opacity-35"
                            >
                              <Minus className="size-3" />
                            </button>
                            <span className="flex h-full min-w-8 items-center justify-center px-1.5 text-xs font-bold tabular-nums text-white">
                              {item.quantity}
                            </span>
                            <span
                              title={limitMessage ?? undefined}
                              className={cn("flex h-full", limitMessage && "cursor-not-allowed")}
                            >
                              <button
                                type="button"
                                aria-label="Agregar una unidad"
                                onClick={() => changeCheckoutCartItem(
                                  itemIndex,
                                  item.quantity + 1,
                                  () => increaseQuantity(item.product.id, item.color),
                                )}
                                disabled={isMaxQuantity || reservationPending || reservationExpired}
                                className={cn(
                                  "flex h-full w-7 items-center justify-center border-l border-white/10 text-white/65 transition-colors enabled:cursor-pointer enabled:hover:bg-beyonix-blue/45 enabled:hover:text-white disabled:cursor-not-allowed disabled:opacity-35",
                                  limitMessage && "disabled:pointer-events-none",
                                )}
                              >
                                <Plus className="size-3" />
                              </button>
                            </span>
                          </div>
                        </div>

                        <button
                          type="button"
                          aria-label="Eliminar producto"
                          onClick={() => changeCheckoutCartItem(
                            itemIndex,
                            null,
                            () => removeFromCart(item.product.id, item.color),
                          )}
                          disabled={reservationPending || reservationExpired}
                          className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-red-500/25 bg-red-950/25 text-red-400 transition-colors hover:border-red-400/55 hover:bg-red-500/20 hover:text-red-300"
                        >
                          <Trash2 className="size-3.5" />
                        </button>
                      </div>
                      {limitMessage && (
                        <p
                          role="status"
                          data-quantity-limit-message
                          className="mt-1 text-[11px] leading-4 text-white/55"
                        >
                          {limitMessage}
                        </p>
                      )}
                    </div>
                    </div>
                  )
                })}
              </div>

              {storeBenefits.length > 0 && (
                <div className="mt-2 rounded-lg border border-beyonix-blue-light/18 bg-[#10151C] px-3 py-2.5">
                  <label
                    htmlFor="store-benefit"
                    className="mb-1 block text-10px font-bold uppercase tracking-widest text-white/62"
                  >
                    Beneficio disponible
                  </label>
                  <div className="relative">
                    <select
                      id="store-benefit"
                      value={selectedStoreBenefitId}
                      onChange={(event) =>
                        setSelectedStoreBenefitId(event.target.value)
                      }
                      className="h-10 w-full appearance-none rounded-lg border border-beyonix-blue-light/24 bg-[#0B1118] px-3 pr-9 text-xs font-bold text-white outline-none transition-colors focus:border-beyonix-blue-light/70 focus:ring-2 focus:ring-beyonix-blue-light/18"
                    >
                      {storeBenefits.map((benefit) => (
                        <option key={benefit.id} value={benefit.id}>
                          {getStoreBenefitLabel()}{" "}
                          {benefit.percent}% · {benefit.code}
                        </option>
                      ))}
                    </select>
                    <ChevronDown className="pointer-events-none absolute right-3 top-1/2 size-4 -translate-y-1/2 text-white/45" />
                  </div>
                  <p className="mt-1.5 text-11px font-semibold leading-5 text-white/56">
                    Se aplica una sola vez y queda consumido al confirmar la compra.
                  </p>
                </div>
              )}

              <Separator className="my-2 bg-beyonix-blue-light/12" />

              <div className="space-y-1 rounded-lg border border-beyonix-blue-light/14 bg-[#0B1118] px-3 py-2.5 text-sm shadow-inner shadow-black/20">
                {/* Productos − Beneficio + Envío (− Saldo) = Total, con el
                    precio de productos de la modalidad elegida: contado,
                    financiado (Mercado Pago con crédito) o con descuento por
                    transferencia. El envío nunca se financia ni se descuenta. */}
                <div className="space-y-0.5">
                  <div className="flex justify-between" data-summary-row="products">
                    <span className="text-muted-foreground">Productos</span>
                    <span className="text-white">
                      {formatPrice(checkoutSummary.productsSubtotal)}
                    </span>
                  </div>
                  {isTransferPayment && transferDiscountAmount > 0 && (
                    <p className="text-right text-11px font-semibold text-[var(--checkout-offer-text)]">
                      Incluye {siteSettings.pricing.transferDiscountPercent}% OFF por transferencia
                    </p>
                  )}
                </div>
                {selectedStoreBenefit && checkoutSummary.storeBenefitDiscount > 0 && (
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">
                      {getStoreBenefitLabel()}{" "}
                      {selectedStoreBenefit.percent}%
                    </span>
                    <span className="font-semibold text-emerald-400">
                      -{formatPrice(checkoutSummary.storeBenefitDiscount)}
                    </span>
                  </div>
                )}
                <div className="space-y-0.5">
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">
                      {customerCreditCoversShipping
                        ? "Envío"
                        : qualifiesForMainShippingBonus && shippingBonus > 0
                          ? "Envío bonificado"
                          : "Envío"}
                    </span>
                    <span className={
                      !selectedShippingOption &&
                        shippingMessage === ANDREANI_DESTINATION_UNAVAILABLE_MESSAGE
                        ? "font-semibold text-red-400"
                        : customerCreditCoversShipping
                          ? "font-semibold text-[var(--checkout-offer-text)]"
                        : !selectedShippingOption
                        ? "text-white/45"
                        : totals.shipping === 0 &&
                            (shippingBonus > 0 || customerCreditCoversShipping || isLocalDeliverySelected)
                          ? "font-semibold text-[var(--checkout-offer-text)]"
                          : "text-white"
                    }>
                      {selectedShippingOption?.quoteStatus === "pending"
                        ? "A confirmar"
                        : !selectedShippingOption &&
                            shippingMessage === ANDREANI_DESTINATION_UNAVAILABLE_MESSAGE
                          ? "No disponible"
                        : customerCreditCoversShipping
                        ? "GRATIS"
                        : !selectedShippingOption && shippingLoading
                        ? "Calculando…"
                        : !selectedShippingOption
                        ? "A definir"
                        : totals.shipping === 0 &&
                            (shippingBonus > 0 || customerCreditCoversShipping || isLocalDeliverySelected)
                          ? "GRATIS"
                          : qualifiesForMainShippingBonus && shippingBonus > 0
                            ? (
                              <span className="inline-flex items-baseline gap-1.5">
                                <span className="text-11px font-medium text-white/40 line-through">
                                  {formatPrice(shippingCostReal)}
                                </span>
                                <span className="font-semibold">
                                  {formatPrice(totals.shipping)}
                                </span>
                              </span>
                            )
                            : formatPrice(totals.shipping)}
                    </span>
                  </div>
                  {qualifiesForMainShippingBonus &&
                    shippingBonus > 0 &&
                    totals.shipping > 0 &&
                    selectedShippingOption && (
                    <p className="text-right text-11px font-semibold text-[var(--checkout-offer-text)]">
                      Ahorrás {formatPrice(shippingBonus)} en tu envío
                    </p>
                  )}
                </div>
                {appliedCustomerCredit > 0 && (
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">
                      Saldo a favor
                    </span>
                    <span className="font-semibold text-emerald-400">
                      -{formatPrice(appliedCustomerCredit)}
                    </span>
                  </div>
                )}
                <Separator className="bg-beyonix-blue-light/12" />
                <div className="flex items-end justify-between pt-0.5 font-heading text-white">
                  <span className="font-bold">
                    {appliedCustomerCredit > 0
                      ? "Total a pagar"
                      : "Total"}
                  </span>
                  <span className="text-xl font-bold">
                    {formatPrice(finalTotal)}
                  </span>
                </div>
                {mercadoPagoQuote && (
                  <p
                    className="text-right text-11px font-semibold text-beyonix-sky"
                    data-mercadopago-summary={mercadoPagoQuote.mode}
                  >
                    {isMercadoPagoFinanced && selectedInstallmentsCopy
                      ? `Tarjeta de crédito · ${selectedInstallmentsCopy.headline}`
                      : "Mercado Pago · 1 pago · precio contado"}
                  </p>
                )}
                <p className="text-right text-10px font-medium text-white/40">
                  Precio sin impuestos nacionales: {formatPrice(priceWithoutNationalTaxesTotal)}
                </p>
              </div>

              {commercialUpdateNotice && (
                <CheckoutNotice tone="warning" className="mt-4">
                  <span role="status">
                    {commercialUpdateNotice}
                    {pricingConflictStatusMessage && ` ${pricingConflictStatusMessage}`}
                  </span>{" "}
                  {pricingConflictStatus === "credit_failed" && pricingConflict && (
                    <button
                      type="button"
                      onClick={() => retryPricingConflictCredit(pricingConflict.id)}
                      disabled={customerCredit.loading}
                      className="cursor-pointer text-xs font-semibold underline underline-offset-2 disabled:cursor-default disabled:opacity-60"
                    >
                      Reintentar
                    </button>
                  )}
                  {/* Con un 409 sin resolver el aviso no se descarta: explica por qué Pagar está bloqueado. */}
                  {!pricingConflictBlocksPayment && (
                    <button
                      type="button"
                      onClick={() => {
                        setCommercialChange(null)
                        setPricingConflict(null)
                      }}
                      className="cursor-pointer text-xs font-semibold underline underline-offset-2"
                    >
                      Entendido
                    </button>
                  )}
                </CheckoutNotice>
              )}

              {checkoutError &&
                // El aviso de cantidades se retira solo cuando el cliente las corrige.
                !(checkoutError === CART_STOCK_ISSUES_MESSAGE && !hasCartStockIssues) && (
                <CheckoutNotice tone="error" className="mt-4">
                  {checkoutError}
                </CheckoutNotice>
              )}

            </aside>
          </form>
        </div>
      </div>
      </main>
      <Footer />
      {/* Confirmación ANTES de ir a Mercado Pago: la preferencia se crea
          recién al confirmar (submitCheckout). "Volver" no llama al servidor. */}
      {mercadoPagoConfirmOpen && mercadoPagoQuote && (
        <PaymentInfoModal
          title="Vas a continuar a Mercado Pago"
          onClose={() => {
            if (!isProcessing) setMercadoPagoConfirmOpen(false)
          }}
          footer={
            <div className="grid gap-2">
              <BeyonixButton
                variant="primary"
                size="md"
                className="w-full"
                data-confirm-mercadopago
                // Cuotas: primero la confirmación de Mercado Pago, y las
                // cuotas tienen que seguir disponibles para este total.
                disabled={
                  isProcessing ||
                  financedSelectionUnavailable ||
                  (isMercadoPagoFinanced && interestFreeConfirmationPending) ||
                  pricingConflictBlocksPayment
                }
                onClick={() => void submitCheckout()}
              >
                {isProcessing ? (
                  <>
                    <Loader2 className="size-4 animate-spin" />
                    Redirigiendo…
                  </>
                ) : (
                  "Continuar a Mercado Pago"
                )}
              </BeyonixButton>
              <BeyonixButton
                variant="outline"
                size="md"
                className="w-full"
                disabled={isProcessing}
                onClick={() => setMercadoPagoConfirmOpen(false)}
              >
                Volver
              </BeyonixButton>
            </div>
          }
        >
          {isMercadoPagoFinanced ? (
            <div data-mercadopago-confirm="financed">
              <p className="beyonix-modal-body text-[13px] leading-5 text-white/65">
                {installmentsLabels.confirmation}
              </p>
              <p className="beyonix-modal-title mt-2 text-[15px] font-bold text-white">
                {financedPriceCopy.total}: {formatPrice(finalTotal)}
              </p>
              {selectedInstallmentsCopy && (
                <p className="beyonix-modal-body mt-0.5 text-[13px] text-white/65" data-selected-installments>
                  {selectedInstallmentsCopy.headline}. {selectedInstallmentsCopy.available}: elegís la cantidad en Mercado Pago.
                </p>
              )}
              <div
                role="note"
                aria-labelledby="financed-total-warning-title"
                data-financed-total-warning
                className="checkout-financed-warning mt-3 flex gap-2.5 px-3 py-2.5"
              >
                <AlertTriangle
                  aria-hidden="true"
                  className="checkout-financed-warning-icon mt-0.5 size-4 shrink-0"
                />
                <div className="min-w-0">
                  <p
                    id="financed-total-warning-title"
                    data-financed-total-warning-title
                    className="checkout-financed-warning-title text-[12px] font-black tracking-wide"
                  >
                    Importante
                  </p>
                  <p className="checkout-financed-warning-text mt-0.5 text-[13px] font-semibold leading-5">
                    {MERCADOPAGO_FINANCED_TOTAL_WARNING}
                  </p>
                </div>
              </div>
            </div>
          ) : (
            <div data-mercadopago-confirm="cash">
              <p className="beyonix-modal-body text-[13px] leading-5 text-white/65">
                Elegiste pagar en 1 pago a precio contado.
              </p>
              <p className="beyonix-modal-title mt-2 text-[15px] font-bold text-white">
                Total: {formatPrice(finalTotal)}
              </p>
              <div className="mt-3">
                <MercadoPagoCashMedia />
              </div>
            </div>
          )}
        </PaymentInfoModal>
      )}
      {insufficientStockItems.length > 0 && (
        <InsufficientStockModal
          items={insufficientStockItems}
          reservationAttempt={reservationStockError}
          onClose={() => setInsufficientStockItems([])}
        />
      )}
    </>
  )
}
