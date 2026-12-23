import type { CustomerLocalDeliveryOutcome } from "../shipping/local-delivery-outcome.ts"
import type {
  ClaimShipmentCreationStatus,
  ClaimShipmentCustomerSource,
  ClaimShipmentStatus,
  ClaimUnitSource,
} from "../orders/claim-shipment-view.ts"
import type { AdminPendingFacts } from "../orders/admin-pending-actions.ts"
import type { ClaimItemResolutionRow } from "../orders/claim-policy.ts"
import type { ClaimLocalPickupSource } from "../orders/claim-local-pickup.ts"
import type { DispatchProgress } from "../orders/shipping-stage.ts"
import type { ProductColorMode } from "../products/color-mode.ts"

// ─────────────────────────────────────────────────────────────
// Categorías
// ─────────────────────────────────────────────────────────────

export interface SupabaseCategoria {
  id: number
  nombre: string
  slug: string
  descripcion?: string | null
  imagen?: string | null
  destacado?: boolean
  posicion_destacada?: 1 | 2 | 3 | null
  created_at: string
}

// ─────────────────────────────────────────────────────────────
// Imágenes producto
// ─────────────────────────────────────────────────────────────

export interface SupabaseImagenProducto {
  id: number
  producto_id: number
  url: string
  orden: number
  created_at: string
}

export interface SupabaseProductoVariante {
  id: number
  producto_id: number
  nombre: string
  sku?: string | null
  codigo_barra?: string | null
  peso_empaquetado_kg?: number | null
  alto_paquete_cm?: number | null
  ancho_paquete_cm?: number | null
  largo_paquete_cm?: number | null
  color_hex: string
  /** Segundo color de una variante bicolor (Azul / Rosa). */
  color_hex_secundario?: string | null
  stock: number | null
  /** Ver SupabaseProducto.physical_stock. */
  physical_stock?: number
  reserved_stock?: number
  foreign_reserved_stock?: number
  imagenes: string[]
  activo: boolean
  orden: number
  created_at: string
}

export interface SupabaseConditionedStock {
  id: string
  product_id: number
  variant_id: number | null
  original_quantity: number
  sold_quantity: number
  quantity: number
  /** Ver SupabaseProducto.physical_stock. */
  physical_quantity?: number
  reserved_quantity?: number
  foreign_reserved_quantity?: number
  discount_percent: number
  reason: string | null
  non_sellable_quantity: number
  non_sellable_reason: string | null
  active: boolean
  approved_at: string
  conditioned_name: string | null
  conditioned_sku: string | null
  conditioned_color_hex: string | null
  conditioned_images: string[]
}

export interface SupabaseInventoryStockSummary {
  normal: number
  discounted: number
  non_sellable: number
  pending_review: number
  sellable: number
  quarantine: number
  physical: number
}

export interface SupabaseProductoEspecificacion {
  id: number
  producto_id: number
  icono: string
  texto: string
  orden: number
  activo: boolean
  created_at: string
}

// ─────────────────────────────────────────────────────────────
// Productos
// ─────────────────────────────────────────────────────────────

export interface SupabaseProducto {
  id: number
  /** El cliente no elige color: BEYONIX cumple con una variante física con stock. */
  venta_aleatoria?: boolean | null
  /** Venta por color (lib/products/color-mode.ts). Ausente = derivado de venta_aleatoria. */
  modo_color?: ProductColorMode | null

  nombre: string
  slug: string
  descripcion: string | null

  precio: number
  precio_anterior: number | null
  descuento: number | null
  // La financiación ya no es una propiedad del producto: las columnas legacy
  // `cuotas_2/3/6_habilitadas`, `cuotas_sin_recargo` y
  // `promo_original_cuotas_*` siguen en la base pero no se leen ni escriben.
  promo_event_id?: string | null
  promo_original_precio?: number | null
  promo_original_precio_anterior?: number | null
  promo_original_descuento?: number | null

  stock: number
  /**
   * Fase 5 (lib/inventory/sellable-stock.ts). Presentes cuando el producto se
   * leyó con reservas activas: `physical_stock` es el stock físico derivado y
   * `reserved_stock` lo reservado por checkouts vigentes. En el catálogo
   * público `stock` ya es el DISPONIBLE (físico - reservado, nunca negativo);
   * en Admin `stock` sigue siendo el físico. `foreign_reserved_stock` es la
   * parte de lo reservado que es, con certeza, de otra cuenta (0 si no se
   * puede saber).
   */
  physical_stock?: number
  reserved_stock?: number
  foreign_reserved_stock?: number

  categoria_id: number | null

  destacado: boolean
  /** Posición manual en Home (1 = primero); `null` = destacado sin posición. Ver lib/products/featured-products.ts. */
  featured_position?: number | null
  activo: boolean

  imagen_principal: string | null
  video_url: string | null
  sku?: string | null
  codigo_barra?: string | null
  created_from_costs?: boolean
  peso_empaquetado_kg?: number | null
  alto_paquete_cm?: number | null
  ancho_paquete_cm?: number | null
  largo_paquete_cm?: number | null
  /** Sube cada vez que cambia la ficha comercial (control de lost updates). */
  catalog_revision?: number

  created_at: string

  average_rating?: number | null
  reviews_count?: number

  categorias?: SupabaseCategoria | null

  imagenes_producto?: SupabaseImagenProducto[]
  producto_variantes?: SupabaseProductoVariante[]
  conditioned_stock?: SupabaseConditionedStock[]
  inventory_stock_summary?: SupabaseInventoryStockSummary
  producto_especificaciones?: SupabaseProductoEspecificacion[]
}

// ─────────────────────────────────────────────────────────────
// Profiles
// ─────────────────────────────────────────────────────────────

export interface SupabaseProfile {
  id: string
  email?: string | null
  username?: string | null
  nombre: string
  telefono?: string | null
  dni?: string | null
  direccion?: string | null
  calle?: string | null
  numero?: string | null
  piso?: string | null
  departamento?: string | null
  localidad?: string | null
  codigo_postal?: string | null
  provincia?: string | null
  referencias?: string | null
  avatar_url?: string | null
  rol: "cliente" | "operador" | "admin" | "super_admin"
  client_risk_status?: "normal" | "tedioso" | "complicado"
  admin_note?: string | null
  blocked_at?: string | null
  blocked_reason?: string | null
  blocked_by?: string | null
  created_at: string
}

// Auditoria

export interface SupabaseAuditLog {
  id: number
  table_name: string
  action: "INSERT" | "UPDATE" | "DELETE"
  record_id: string | null
  actor_user_id: string | null
  actor_email: string | null
  before_data: Record<string, unknown> | null
  after_data: Record<string, unknown> | null
  created_at: string
  undone_at: string | null
  undone_by: string | null
}

// ─────────────────────────────────────────────────────────────
// Pedidos
// ─────────────────────────────────────────────────────────────

export type OrderFinancialStatus =
  | "pending_payment"
  | "payment_submitted"
  | "payment_confirmed"
  | "cancellation_requested"
  | "refund_pending"
  | "refunded"
  | "cancelled"
  /** Devolución posterior al despacho inspeccionada y con el dinero rechazado. */
  | "refund_rejected"

export interface SupabasePedido {
  id: number
  usuario_id: string | null
  cliente_username?: string | null
  cliente_nombre?: string | null
  cliente_nombre_completo?: string | null
  cliente_email?: string | null
  cliente_telefono?: string | null
  cliente_dni?: string | null
  cliente_direccion?: string | null
  cp_destino?: string | null
  localidad?: string | null
  provincia?: string | null
  shipping_provider?: string | null
  shipping_type?: "sucursal" | "domicilio" | null
  shipping_cost_real?: number | null
  shipping_cost_charged?: number | null
  free_shipping_applied?: boolean
  /** Snapshot de la cotización (tarifa Andreani, recargo, ajuste, beneficio). */
  shipping_provider_quote_amount?: number | null
  shipping_markup_percent?: number | null
  shipping_markup_amount?: number | null
  shipping_rounding_amount?: number | null
  shipping_benefit_amount?: number | null
  estado: string
  total: number
  original_total?: number | null
  credit_balance_used?: number | null
  store_benefit_id?: string | null
  external_amount_due?: number | null
  /** Derivado (no es columna): expires_at original de la reserva de un pedido por transferencia que espera el pago. */
  transfer_reservation_expires_at?: string | null
  payment_composition?: {
    credit_balance_used?: number
    external_amount_due?: number
    parts?: Array<{
      type: string
      label: string
      amount: number
    }>
  } | null
  credit_balance_movement_id?: string | null
  payment_id?: string | null
  payment_status?: string | null
  payment_method_id?: string | null
  payment_type_id?: string | null
  checkout_idempotency_key?: string | null
  mercadopago_checkout_fingerprint?: string | null
  mercadopago_reservation_session_id?: string | null
  mercadopago_reference?: string | null
  mercadopago_reference_assigned_at?: string | null
  mercadopago_request_fingerprint?: string | null
  customer_checkout_fingerprint?: string | null
  mercadopago_preference_id?: string | null
  mercadopago_init_point?: string | null
  mercadopago_preference_expires_at?: string | null
  mercadopago_preference_claim_token?: string | null
  mercadopago_preference_claimed_at?: string | null
  mercadopago_preference_generation?: number
  admin_visible_at?: string | null
  transfer_alias?: string | null
  transfer_discount_percent?: number | null
  transfer_discount_amount?: number | null
  installments_count?: 2 | 3 | 6 | null
  installments_percent?: number | null
  installments_products_base_amount?: number | null
  installments_surcharge_amount?: number | null
  installments_max_eligible_count?: 2 | 3 | 6 | null
  pricing_snapshot?: {
    cashPriceTotal?: number | null
    transferPriceTotal?: number | null
    financedPriceTotal?: number | null
    maxInstallmentCount?: 2 | 3 | 6 | null
    transferDiscountPercent?: number | null
    nationalTaxesIncidencePercent?: number | null
    cftea?: { monthlyRate: number; annualPercent: number } | null
    installmentsRoundingAdjustment?: number | null
    priceWithoutNationalTaxes?: { cash: number; financed: number | null } | null
  } | null
  mercadopago_payment_snapshot?: {
    installments?: number | null
    transaction_amount?: number | null
    fee_details?: Array<{ type?: string | null; amount?: number | null }> | null
    transaction_details?: {
      net_received_amount?: number | null
      total_paid_amount?: number | null
    } | null
    /** Cargos reales de Mercado Pago (tasa y monto por concepto), tal como los informó. */
    charges_details?: Array<{
      name?: string | null
      type?: string | null
      rate?: number | null
      amounts?: { original?: number | null; refunded?: number | null } | null
    }> | null
    /** Fecha real de liberación del dinero informada por Mercado Pago. */
    money_release_date?: string | null
    money_release_status?: string | null
    /** Tipo real de Mercado Pago (credit_card, debit_card, account_money…). */
    payment_type_id?: string | null
    /** Medio/marca real de Mercado Pago (visa, master, account_money…). */
    payment_method_id?: string | null
    /** Modalidad elegida en BEYONIX al crear la preferencia. */
    checkout_modality?: "mercadopago_cash" | "mercadopago_financed" | null
    /** Si el tipo real corresponde a la modalidad (null si no se puede saber). */
    matches_checkout_modality?: boolean | null
  } | null
  payment_proof_url?: string | null
  payment_proof_file_name?: string | null
  payment_proof_uploaded_at?: string | null
  transfer_verification_status?: "pending" | "checking" | "auto_verified" | "manual_review" | null
  transfer_payer_first_name?: string | null
  transfer_payer_last_name?: string | null
  transfer_payer_dni?: string | null
  transfer_amount_declared?: number | null
  transfer_verification_attempts?: number | null
  transfer_last_verification_at?: string | null
  transfer_verification_failure_reason?: string | null
  transfer_matched_payment_id?: string | null
  transfer_verification_lease_id?: string | null
  transfer_match_snapshot?: {
    operationType?: string | null
    paymentMethodId?: string | null
    identificationType?: string | null
    identificationNumber?: string | null
    dniDerivado?: string | null
    bankTransferId?: string | null
    dateCreated?: string | null
    dateApproved?: string | null
  } | null
  financial_status?: OrderFinancialStatus | null
  payment_confirmed_by?: string | null
  payment_confirmed_at?: string | null
  payment_confirmed_amount?: number | null
  payment_confirmation_observation?: string | null
  cancellation_requested_by?: string | null
  cancellation_requested_at?: string | null
  refund_pending_at?: string | null
  refund_proof_url?: string | null
  refund_proof_file_name?: string | null
  refund_proof_mime_type?: string | null
  refund_proof_file_size?: number | null
  refund_amount?: number | null
  refund_method?: string | null
  refund_observation?: string | null
  refund_internal_note?: string | null
  refund_uploaded_by?: string | null
  refund_uploaded_at?: string | null
  refunded_at?: string | null
  refunded_by?: string | null
  credit_note_required?: boolean | null
  credit_note_issued?: boolean | null
  credit_note_number?: string | null
  credit_note_issued_at?: string | null
  credit_note_status?: "pending" | "processing" | "authorized" | "error" | null
  credit_note_point?: number | null
  credit_note_cae?: string | null
  credit_note_cae_due?: string | null
  credit_note_created_at?: string | null
  credit_note_amount?: number | null
  credit_note_error?: string | null
  paid_at?: string | null
  tracking_number?: string | null
  tracking_url?: string | null
  envio_proveedor?: string | null
  andreani_estado?: string | null
  andreani_tracking?: string | null
  /** idgla de la sucursal Andreani elegida por el cliente para entrega. No es andreani_envio_id -- ver lib/andreani/order-shipment.ts. */
  andreani_sucursal_id?: string | null
  andreani_sucursal_codigo?: string | null
  andreani_sucursal_nombre?: string | null
  andreani_sucursal_direccion?: string | null
  andreani_sucursal_localidad?: string | null
  andreani_sucursal_provincia?: string | null
  andreani_sucursal_cp?: string | null
  andreani_envio_id?: string | null
  andreani_etiqueta_url?: string | null
  andreani_costo?: number | null
  andreani_error?: string | null
  andreani_contrato?: string | null
  andreani_creation_status?: "claimed" | "created" | "failed" | "rejected" | "reconciliation_required" | null
  andreani_creation_environment?: "QA" | "PROD" | null
  andreani_creation_claim_token?: string | null
  andreani_creation_claimed_at?: string | null
  andreani_creation_attempts?: number | null
  andreani_created_at?: string | null
  andreani_tracking_checked_at?: string | null
  andreani_tracking_event_at?: string | null
  /** Primer evento de tracking Andreani no reconocido (código · texto crudos): pide revisión. Sólo Admin. */
  andreani_tracking_review_event?: string | null
  andreani_tracking_review_at?: string | null
  order_change_used?: boolean | null
  order_change_status?: "change_requested" | "change_approved" | "extra_payment_pending" | "rejected" | null
  order_change_extra_amount?: number | null
  invoice_number?: number | null
  invoice_point?: number | null
  invoice_arca_environment?: "homologation" | "production" | null
  invoice_cae?: string | null
  invoice_cae_due?: string | null
  invoice_status?: "pending" | "processing" | "authorized" | "error" | null
  invoice_error?: string | null
  invoice_created_at?: string | null
  /** Facturación automática (20260927100000): cola, reintentos y reconciliación. */
  invoice_attempts?: number | null
  invoice_next_attempt_at?: string | null
  invoice_requested_number?: number | null
  return_status?:
    | "solicitada"
    | "en_revision"
    | "aprobada"
    | "rechazada"
    | "resuelta"
    | null
  return_reason?: string | null
  return_requested_at?: string | null
  return_resolved_at?: string | null
  return_admin_note?: string | null
  delivered_at?: string | null
  cancelled_at?: string | null
  created_at: string
  orden_items?: SupabasePedidoItem[]
  order_claims?: SupabaseOrderClaim[]
  order_refund_proofs?: SupabaseOrderRefundProof[]
  order_audit_events?: SupabaseOrderAuditEvent[]
  order_credit_notes?: SupabaseOrderCreditNote[]
  mercadopago_order_refunds?: SupabaseMercadoPagoOrderRefund[]
  /** Monto real restaurado en customer_credit_movements (movement_type='reversal') al cancelar -- fuente de verdad, nunca una estimación. null si no hubo saldo a favor usado en el pedido. */
  customer_credit_restored_amount?: number | null
  /** created_at del mismo movimiento 'reversal' -- sólo para mostrar la fecha real en el historial, nunca para decidir nada. */
  customer_credit_restored_at?: string | null
  andreani_handed_over_at?: string | null
  /** Hechos server-side para las acciones pendientes (despacho y orquestador financiero). */
  admin_pending_facts?: AdminPendingFacts | null
  /**
   * Calculado por el servidor para el cliente (lib/orders/dispatch-cutoff):
   * el pedido ya salió de BEYONIX (QR final del Bulto) y no puede cancelarse.
   */
  dispatch_cutoff_reached?: boolean
  /** Calculado por el servidor para el cliente (lib/orders/shipping-stage): pickeo, listo o QR final. */
  dispatch_progress?: DispatchProgress | null
  /** Calculado por el servidor (Envío BEYONIX): resultado del cadete, retorno y reserva. */
  local_delivery_outcome?: CustomerLocalDeliveryOutcome | null
  /** Plazo definitivo de Envío BEYONIX desde la acreditación (sólo con Transportistas activo). */
  local_delivery_estimate?: string
  /** Archivo de pedidos (fuera del listado operativo; nunca implica borrado). */
  archived_at?: string | null
  archived_by?: string | null
  archive_reason?: string | null
  customer_hidden_at?: string | null
  /** Compra de prueba interna: fuera de las estadísticas comerciales. */
  test_order_at?: string | null
  test_order_by?: string | null
  test_order_reason?: string | null
}

export interface SupabaseMercadoPagoOrderRefund {
  id: string
  order_id: number
  status: "requested" | "processing" | "confirmed" | "failed" | "needs_reconciliation"
  amount: number
  error_code: string | null
  created_at: string
  completed_at: string | null
}

export interface SupabaseOrderCreditNoteItem {
  id: number
  credit_note_id: string
  order_item_id: number
  quantity: number
  unit_amount: number
  total_amount: number
  product_name: string
  variant_name?: string | null
  return_status?: string
  received_quantity?: number
  approved_quantity?: number
  rejected_quantity?: number
  stock_processed_at?: string | null
  created_at: string
}

export interface SupabaseOrderCreditNote {
  id: string
  order_id: number
  claim_id?: number | null
  status: "processing" | "authorized" | "error"
  destination: "external_refund" | "customer_balance" | "none"
  reason: string
  operation_type?: string
  reason_code?: string
  reason_detail?: string | null
  resolution_type?: string
  management_status?: string
  reception_status?: string
  reception_exception?: boolean
  reception_date?: string | null
  reception_notes?: string | null
  physical_condition?: string | null
  accessories_complete?: boolean | null
  original_packaging?: string | null
  original_shipping_paid?: number
  original_shipping_discounted?: number
  original_shipping_refunded?: number
  return_shipping_party?: string
  return_shipping_provider?: string | null
  return_shipping_tracking?: string | null
  return_shipping_cost?: number
  new_shipping_party?: string
  new_shipping_cost?: number
  other_adjustment_amount?: number
  stock_destination?: string
  stock_reviewed_by?: string | null
  stock_reviewed_at?: string | null
  settlement_status?: string
  settlement_reference?: string | null
  settlement_date?: string | null
  items_amount: number
  manual_amount: number
  /** Importe fiscal de la NC (≤ lo facturado). */
  total_amount: number
  /** Dinero externo que mueve la NC; null = NC previa a 20261014130000 (todo el total). */
  external_amount?: number | null
  /** Saldo a favor usado en la compra que restituye esta NC. */
  customer_credit_amount?: number | null
  invoice_point: number
  invoice_number: number
  voucher_point?: number | null
  voucher_number?: number | null
  arca_environment?: "homologation" | "production" | null
  cae?: string | null
  cae_due?: string | null
  error?: string | null
  created_by?: string | null
  created_at: string
  authorized_at?: string | null
  updated_at: string
  order_credit_note_items?: SupabaseOrderCreditNoteItem[]
}

export interface SupabaseOrderRefundProof {
  id: number
  order_id: number
  uploaded_by?: string | null
  file_name: string | null
  file_path: string | null
  mime_type: string | null
  file_size: number | null
  amount: number
  method?: string | null
  observation?: string | null
  bank_reference?: string | null
  refund_date?: string | null
  signedUrl?: string | null
  created_at: string
}

export interface SupabaseOrderAuditEvent {
  id: number
  order_id: number
  /** `courier`: cadete de Envío BEYONIX desde el QR de la etiqueta (sin login). */
  actor_type: "customer" | "admin" | "system" | "courier"
  actor_id?: string | null
  action: string
  previous_status?: string | null
  new_status?: string | null
  metadata?: Record<string, unknown> | null
  created_at: string
  /** Sólo incidentes de pago: resolución registrada aparte (el evento no se modifica). */
  audit_resolution?: {
    resolution: string
    note: string | null
    resolved_at: string | null
    resolved_by_email: string | null
  } | null
}

export interface SupabaseCustomerNotification {
  id: string
  user_id: string
  type: string
  title: string
  body: string
  action_url: string | null
  order_id: number | null
  is_read: boolean
  source_key?: string | null
  target_items?: Array<{
    type: "category" | "product"
    label: string
    url: string
  }> | null
  starts_at?: string | null
  ends_at?: string | null
  dismissed_at?: string | null
  created_at: string
}

export type SupabaseCustomerCreditMovementType =
  | "credit"
  | "debit"
  | "reversal"
  | "adjustment"
  | "expiration"

export interface SupabaseCustomerCreditMovement {
  id: string
  user_id: string
  movement_type: SupabaseCustomerCreditMovementType
  amount: number
  description: string
  source_type: string
  source_id?: string | null
  order_id?: number | null
  claim_id?: number | null
  credit_note_id?: string | null
  created_by?: string | null
  related_movement_id?: string | null
  expires_at?: string | null
  created_at: string
  metadata?: Record<string, unknown> | null
  source_key?: string | null
  resulting_balance?: number | null
}

export type SupabaseCustomerNotificationCampaignStatus =
  | "draft"
  | "published"

export type SupabaseCustomerNotificationCampaignType =
  | "promocion"
  | "descuento"
  | "evento"
  | "oferta"
  | "cuotas"
  | "producto_destacado"
  | "mensaje"

export interface SupabaseCustomerNotificationCampaign {
  id: string
  type: SupabaseCustomerNotificationCampaignType
  title: string
  body: string
  action_url: string | null
  target_scope?: "store" | "category" | "product" | "general" | null
  target_items?: Array<{
    type: "category" | "product"
    label: string
    url: string
  }> | null
  starts_at?: string | null
  ends_at?: string | null
  status: SupabaseCustomerNotificationCampaignStatus
  created_by: string | null
  updated_by: string | null
  published_at: string | null
  created_at: string
  updated_at: string
}

/** `draft`/`active`: eventos manuales previos; el resto, eventos programados. */
export type SupabaseProductBulkEventStatus = "draft" | "active" | "scheduled" | "finished" | "cancelled" | "error"

export type SupabaseProductBulkEventActionKind =
  | "discount_percent"
  | "price_decrease_percent"
  | "price_increase_percent"
  | "price_decrease_amount"
  | "price_increase_amount"
  | "installments"
  | "clear_offer"

export interface SupabaseProductBulkEvent {
  id: string
  internal_name: string
  starts_on: string | null
  duration_days: number | null
  scope: "store" | "category" | "product"
  target_items: Array<{
    type: "category" | "product"
    label: string
    url: string
  }>
  action_kind: SupabaseProductBulkEventActionKind
  value: number | null
  installments: number | null
  status: SupabaseProductBulkEventStatus
  activated_at: string | null
  created_by: string | null
  updated_by: string | null
  created_at: string
  updated_at: string
}

export interface SupabasePedidoItem {
  id: number
  orden_id: number
  producto_id: number
  variante_id?: number | null
  conditioned_stock_id?: string | null
  conditioned_name?: string | null
  conditioned_sku?: string | null
  conditioned_color_hex?: string | null
  conditioned_images?: string[] | null
  conditioned_discount_percent?: number | null
  conditioned_reason?: string | null
  cantidad: number
  precio: number
  return_restocked_quantity?: number | null
  return_written_off_quantity?: number | null
  return_inventory_note?: string | null
  return_inventory_processed_at?: string | null
  return_inventory_processed_by?: string | null
  warranty_started_at?: string | null
  warranty_expires_at?: string | null
  warranty_months?: number | null
  warranty_status?: "pending_delivery" | "active" | "expired" | "voided" | null
  /**
   * Costo unitario histórico congelado la primera vez que se reportó esta
   * venta (ver migración 20260918140000). `null` = todavía sin congelar,
   * se sigue recalculando dinámicamente contra `product_cost_entries`.
   */
  costo_unitario_historico?: number | null
  productos?: SupabaseProducto | null
  producto_variantes?: SupabaseProductoVariante | null
}

// ─────────────────────────────────────────────────────────────
// Resumen liviano de pedidos para "Mis compras" (lista del cliente)
// ─────────────────────────────────────────────────────────────

export interface CustomerOrderSummaryItem {
  id: number
  orden_id: number
  producto_id: number
  cantidad: number
  conditioned_images?: string[] | null
  productos?: {
    nombre: string
    imagen_principal: string | null
    imagenes_producto?: { url: string }[] | null
  } | null
  producto_variantes?: { imagenes: string[] } | null
}

export interface CustomerOrderSummaryClaim {
  id?: number
  status?: string | null
  failure_type?: string | null
  created_at: string
  /** Mínimo para contar respuestas de BEYONIX sin leer (badge de "Ver reclamo"). */
  order_claim_messages?: Array<{ id?: number; author_role?: string | null; created_at: string }> | null
  /** Última lectura del cliente (order_claim_customer_reads); null = nunca leyó. */
  customer_last_read_at?: string | null
}

export interface CustomerOrderSummary {
  id: number
  created_at: string
  total: number
  estado: string
  payment_status?: string | null
  payment_method_id?: string | null
  /** Derivado (no es columna): expires_at original de la reserva de un pedido por transferencia que espera el pago. */
  transfer_reservation_expires_at?: string | null
  financial_status?: OrderFinancialStatus | null
  delivered_at?: string | null
  payment_proof_url?: string | null
  payment_proof_uploaded_at?: string | null
  /** Proveedor del envío: con Envío BEYONIX ("beyonix") se ignora cualquier dato Andreani residual. */
  shipping_provider?: string | null
  envio_proveedor?: string | null
  shipping_type?: "sucursal" | "domicilio" | null
  tracking_number?: string | null
  tracking_url?: string | null
  andreani_tracking?: string | null
  andreani_estado?: string | null
  /** Accesos directos a los documentos fiscales (sin URLs ni PDF). */
  invoice_status?: SupabasePedido["invoice_status"]
  credit_note_status?: SupabasePedido["credit_note_status"]
  credit_note_number?: string | null
  credit_note_point?: number | null
  credit_note_cae?: string | null
  orden_items?: CustomerOrderSummaryItem[]
  order_claims?: CustomerOrderSummaryClaim[]
  order_audit_events?: SupabaseOrderAuditEvent[]
  cancellation_requested_by?: string | null
}

export type OrderClaimType = "transporte_48hs" | "garantia_beyonix"
export type OrderClaimStatus =
  | "recibido"
  | "en_revision"
  | "falta_informacion"
  | "aprobado"
  | "reintegro_pendiente"
  | "cambio_pendiente"
  | "cupon_pendiente"
  | "reemplazo_enviado"
  | "rechazado"
  | "cerrado"
export type OrderClaimResolution =
  | "cambio_producto"
  | "envio_unidad_faltante"
  | "reintegro_total"
  | "reintegro_parcial"
  | "saldo_a_favor"
  | "cupon_descuento"
  | "rechazado"
  | "otro"
  /** Reclamo mixto: la solución se define por producto/unidad (order_claim_item_resolutions). */
  | "mixta"

export interface SupabaseOrderClaimFile {
  id: number
  claim_id: number
  uploaded_by?: string | null
  file_role: string
  file_name: string
  file_path: string
  mime_type: string
  file_size: number
  signedUrl?: string | null
  created_at: string
}

export interface SupabaseOrderClaimMessage {
  id: number
  claim_id: number
  author_user_id?: string | null
  author_role: "cliente" | "operador" | "admin" | "super_admin"
  message: string
  created_at: string
  /** Mensaje automático de un hito (idempotente); null = escrito por una persona. */
  system_key?: string | null
}

export interface SupabaseOrderClaimAffectedItem {
  order_item_id: number
  quantity: number
}

export interface SupabaseOrderClaim {
  id: number
  order_id: number
  user_id: string
  claim_type: OrderClaimType
  status: OrderClaimStatus
  failure_type?: string | null
  description: string
  started_at?: string | null
  admin_response?: string | null
  rejection_reason?: string | null
  resolution?: OrderClaimResolution | null
  offered_resolutions?: OrderClaimResolution[]
  customer_selected_resolution?: OrderClaimResolution | null
  refund_account_holder?: string | null
  refund_account_identifier?: string | null
  refund_bank?: string | null
  refund_amount_confirmed?: string | null
  refund_details_submitted_at?: string | null
  refund_completed_at?: string | null
  refund_completed_by?: string | null
  replacement_original_product?: string | null
  replacement_original_order_item_id?: number | null
  replacement_original_variant?: string | null
  replacement_original_price?: number | null
  replacement_requested_product_id?: number | null
  replacement_requested_product?: string | null
  replacement_requested_variant_id?: number | null
  replacement_requested_variant?: string | null
  replacement_requested_quantity?: number | null
  replacement_requested_stock?: number | null
  replacement_requested_price?: number | null
  replacement_price_difference?: number | null
  replacement_change_reason?: string | null
  replacement_customer_selected_at?: string | null
  replacement_product?: string | null
  replacement_extra_cost?: number | null
  replacement_payment_link?: string | null
  replacement_shipping_company?: string | null
  replacement_tracking?: string | null
  replacement_sent_at?: string | null
  coupon_code?: string | null
  coupon_created_at?: string | null
  /** jsonb congelado al cerrar/rechazar; leer con getClaimResolutionView (lib/orders/claim-resolution). */
  resolution_summary?: unknown
  closed_at?: string | null
  created_at: string
  updated_at: string
  first_reviewed_at?: string | null
  first_reviewed_by?: string | null
  last_customer_message_at?: string | null
  /** Sólo en la API del cliente: última lectura de las respuestas de BEYONIX. */
  customer_last_read_at?: string | null
  last_admin_response_at?: string | null
  admin_needs_action?: boolean
  affected_items?: SupabaseOrderClaimAffectedItem[]
  affected_items_updated_at?: string | null
  affected_items_updated_by?: string | null
  order_claim_files?: SupabaseOrderClaimFile[]
  order_claim_messages?: SupabaseOrderClaimMessage[]
  /** Operaciones Andreani del reclamo (cambio, devolución, reemplazo). El cliente recibe sólo campos seguros. */
  order_claim_shipments?: SupabaseOrderClaimShipment[] | null
  /** Envío BEYONIX: retiro por cadete de la devolución. El cliente recibe sólo campos seguros. */
  order_claim_local_pickups?: ClaimLocalPickupSource[] | null
  /** Sólo Admin: paradero lógico de cada unidad (original y reemplazo). */
  order_claim_units?: SupabaseOrderClaimUnit[] | null
  /** Reclamo mixto: unidades de cada ítem por solución (reemplazo, reintegro, saldo). */
  order_claim_item_resolutions?: SupabaseOrderClaimItemResolution[] | null
  /** Reclamo anterior al circuito logístico por sucursal (sin unidades). */
  logistics_legacy?: boolean
  /** Reclamo cancelado por BEYONIX (status 'cerrado' + estos datos): se muestra como "Cancelado". */
  cancelled_at?: string | null
  cancelled_by?: string | null
  cancellation_reason?: string | null
}

export interface SupabaseOrderClaimShipment extends ClaimShipmentCustomerSource {
  /** Sólo Admin. */
  id: number
  claim_id?: number
  created_at?: string | null
  andreani_envio_id?: string | null
  andreani_estado?: string | null
  andreani_last_event?: string | null
  andreani_last_event_at?: string | null
  incident_event?: string | null
  branch_custody_since?: string | null
  environment?: "QA" | "PROD" | null
  contract?: string | null
  cost_amount?: number | string | null
  creation_status?: ClaimShipmentCreationStatus | null
  creation_error?: string | null
  creation_started_at?: string | null
  last_checked_at?: string | null
  manual_status_override?: ClaimShipmentStatus | null
  manual_status_override_kind?: "qa_simulation" | "admin_override" | null
  manual_status_override_at?: string | null
  manual_status_override_note?: string | null
  review_required?: boolean | null
  /** Fila del modelo inicial (20260928100000), sin sucursal ni unidades. */
  legacy?: boolean
}

export type SupabaseOrderClaimUnit = ClaimUnitSource

export type SupabaseOrderClaimItemResolution = ClaimItemResolutionRow

export interface SupabaseReview {
  id: number
  user_id: string
  order_id: number
  product_id?: number | null
  rating: number
  comment: string
  nickname: string
  city: string
  province: string
  approved: boolean
  created_at: string
}

// ─────────────────────────────────────────────────────────────
// Clientes
// ─────────────────────────────────────────────────────────────

export interface SupabaseCliente {
  id: string
  nombre: string
  apellido?: string | null
  username?: string | null
  email?: string | null
  telefono?: string | null
  dni?: string | null
  direccion?: string | null
  calle?: string | null
  numero?: string | null
  piso?: string | null
  departamento?: string | null
  localidad?: string | null
  codigo_postal?: string | null
  provincia?: string | null
  referencias?: string | null
  avatar_url?: string | null
  rol?: "cliente" | "operador" | "admin" | "super_admin"
  client_risk_status?: "normal" | "tedioso" | "complicado"
  admin_note?: string | null
  blocked_at?: string | null
  blocked_reason?: string | null
  blocked_by?: string | null
  created_at: string
  last_seen_at?: string | null
  is_active?: boolean
  current_cart?: Record<string, unknown> | unknown[] | null
  last_order?: SupabasePedido | null
  total_spent: number
  order_count: number
  customer_credit_balance?: number
  status: "activo" | "inactivo" | "sin_compras"
}
