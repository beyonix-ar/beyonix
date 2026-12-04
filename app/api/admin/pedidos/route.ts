import { requireOperator } from "@/app/api/admin/clientes/_auth"
import type { createAdminClient } from "@/lib/supabase/admin"
import { ORDER_CLAIM_BUCKET } from "@/lib/order-claims"
import type { AdminPendingFacts } from "@/lib/orders/admin-pending-actions"
import { loadAdminPendingFacts } from "@/lib/orders/admin-pending-facts-server"
import { loadLocalDeliveryOutcomeSummaries } from "@/lib/orders/local-delivery-outcomes-server"
import type { CustomerLocalDeliveryOutcome } from "@/lib/shipping/local-delivery-outcome"
import {
  canViewUnconfirmedPaymentIncidents,
  filterAuditEventsForRole,
  getPaymentIncidentActionsForRole,
  getPaymentIncidents,
  isPaymentIncidentAction,
} from "@/lib/orders/payment-incidents"
import { loadOpenUnconfirmedPaymentOrderIds } from "@/lib/orders/unconfirmed-payment-incidents-server"
import { parseAdminArchiveFilter } from "@/lib/orders/order-visibility"
import type {
  SupabasePedido,
  SupabasePedidoItem,
  SupabaseOrderCreditNote,
  SupabaseOrderAuditEvent,
  SupabaseOrderRefundProof,
  SupabaseProducto,
  SupabaseProductoVariante,
} from "@/lib/supabase/types"
import { databaseErrorResponse } from "@/lib/admin/database-error-response"

function stripClaimBucket(path: string) {
  return path.startsWith(`${ORDER_CLAIM_BUCKET}/`)
    ? path.slice(ORDER_CLAIM_BUCKET.length + 1)
    : path
}

export async function GET(request: Request) {
  const auth = await requireOperator(request)
  if ("error" in auth) return auth.error

  const notificationView =
    new URL(request.url).searchParams.get("view") === "notifications"
  const url = new URL(request.url)
  const requestedLimit = Number(url.searchParams.get("limit") ?? 50)
  const requestedOffset = Number(url.searchParams.get("offset") ?? 0)
  const orderId = Number(url.searchParams.get("id"))
  const search = (url.searchParams.get("search") ?? "").trim()
  if (!Number.isFinite(requestedLimit) || !Number.isFinite(requestedOffset) || !Number.isSafeInteger(orderId) || orderId < 0) return Response.json({ error: "Los filtros del pedido no son válidos." }, { status: 400 })
  if (search.length > 160) return Response.json({ error: "La búsqueda es demasiado larga." }, { status: 400 })
  // Listado operativo: sin archivados (pruebas). La búsqueda, el detalle por id
  // y la campana no filtran archivados: nunca se pierde un pedido ni una alerta.
  const archiveFilter = parseAdminArchiveFilter(url.searchParams.get("archive"))
  if (!archiveFilter) return Response.json({ error: "El filtro de archivados no es válido." }, { status: 400 })
  let searchTotal: number | null = null
  let searchIds: number[] | null = null
  const limit = Math.min(100, Math.max(10, Math.floor(requestedLimit)))
  const offset = Math.max(0, Math.floor(requestedOffset))
  if (search.length > 0 && !notificationView && !orderId) {
    const { data, error } = await auth.admin.rpc("search_admin_orders", { p_search: search, p_limit: limit, p_offset: offset })
    if (error || !data || !Array.isArray(data.ids) || !data.ids.every((id: unknown) => typeof id === "number" && Number.isSafeInteger(id)) || !Number.isFinite(Number(data.total))) return Response.json({ error: "No se pudo realizar la búsqueda. Reintentá la consulta." }, { status: 500 })
    searchIds = data.ids as number[]
    searchTotal = Number(data.total)
    if (!searchIds.length) return Response.json({ pedidos: [], total: searchTotal })
  }
  const notificationColumns = [
    "id",
    "created_at",
    "admin_visible_at",
    "estado",
    "financial_status",
    "payment_method_id",
    "payment_id",
    "payment_status",
    "paid_at",
    "payment_confirmed_at",
    "payment_confirmed_amount",
    "total",
    "payment_proof_url",
    "payment_proof_uploaded_at",
    "invoice_status",
    "invoice_cae",
    "invoice_created_at",
    "credit_note_required",
    "cancelled_at",
    "cancellation_requested_at",
    // Quién canceló: la campana avisa "cancelado por el cliente".
    "usuario_id",
    "cancellation_requested_by",
    "refund_pending_at",
    "invoice_next_attempt_at",
    "invoice_queued_at",
    "auto_cancellation_next_attempt_at",
    "auto_cancellation_claimed_until",
    "auto_cancellation_error",
    "invoice_requested_at",
    "invoice_number",
    "invoice_arca_environment",
    "shipping_provider",
    "envio_proveedor",
    "andreani_handed_over_at",
    "return_status",
    "return_resolved_at",
    "transfer_verification_status",
  ].join(", ")

  // Mantenimiento (expirar transferencias vencidas sin comprobante) NO corre
  // acá: GET sólo lee. Lo cubre el cron /api/cron/expire-transfer-orders cada
  // 15 min (vercel.json), contra la misma lógica de vencimiento -- sin esto,
  // cada carga normal del panel esperaba una consulta Supabase extra sin
  // límite acotado en el camino caliente del admin (ver investigación
  // Gateway Timeout, 2026-09-11).
  // Pago aprobado en Mercado Pago que BEYONIX no confirmó: el pedido puede
  // seguir fuera del circuito operativo (admin_visible_at null, ver
  // set_order_admin_visibility) o haber quedado fuera de los 500 más
  // recientes. Sus pedidos se suman aparte según el estado REAL de la alerta
  // (abierta), no su antigüedad. Sólo Admin y Super Admin; nunca cambia nada.
  const unconfirmedPaymentIncidentsPromise = notificationView && canViewUnconfirmedPaymentIncidents(auth.profile.rol)
    ? loadOpenUnconfirmedPaymentOrderIds(auth.admin)
    : Promise.resolve(null)

  let ordersQuery = auth.admin
    .from("ordenes")
    .select(notificationView ? notificationColumns : "*", {
      count: notificationView ? undefined : "exact",
    })

  if (notificationView) {
    ordersQuery = ordersQuery
      .not("admin_visible_at", "is", null)
      .order("admin_visible_at", { ascending: false })
      .limit(500)
  } else if (Number.isInteger(orderId) && orderId > 0) {
    ordersQuery = ordersQuery.eq("id", orderId)
  } else if (searchIds) {
    ordersQuery = ordersQuery.in("id", searchIds).order("admin_visible_at", { ascending: false }).order("id", { ascending: false })
  } else {
    ordersQuery = ordersQuery.not("admin_visible_at", "is", null)
    if (archiveFilter === "active") ordersQuery = ordersQuery.is("archived_at", null)
    else if (archiveFilter === "archived") ordersQuery = ordersQuery.not("archived_at", "is", null)
    ordersQuery = ordersQuery
      .order("admin_visible_at", { ascending: false })
      .range(offset, offset + limit - 1)
  }

  // BLOQUEANTE 2 (auditoría Andreani Parte 3/4): "detección al abrir" -- cada
  // carga real del panel (no el polling liviano de notificaciones) barre
  // claims Andreani vencidos (>5 min, sin envío persistido) a
  // reconciliation_required. 100% local (sin llamar a Andreani), mismo
  // predicado que ya usaba claim_andreani_shipment_creation -- nunca deja un
  // pedido reclamable atascado en 'claimed' sólo porque nadie volvió a
  // intentar generar su envío.
  if (!notificationView) {
    const { error: sweepError } = await auth.admin.rpc("sweep_stale_andreani_claims")
    if (sweepError) {
      console.error("ANDREANI_STALE_CLAIM_SWEEP_ERROR", { message: sweepError.message })
    }
  }

  const { data: orderRows, error: ordersError, count } = await ordersQuery

  if (ordersError) {
    return databaseErrorResponse(ordersError, "No se pudieron cargar los pedidos. Intentá de nuevo.")
  }

  const pedidos = (orderRows ?? []) as unknown as SupabasePedido[]
  // Sólo Admin y Super Admin reciben el estado de la consulta: "unavailable"
  // = no se pudo verificar (nunca "cero alertas"). El resto de la campana
  // sigue funcionando y la próxima consulta recupera el estado real.
  let paymentIncidentsStatus: "ok" | "unavailable" | null = null
  const openIncidents = await unconfirmedPaymentIncidentsPromise
  if (openIncidents) {
    paymentIncidentsStatus = openIncidents.status
    const loadedIds = new Set(pedidos.map((pedido) => Number(pedido.id)))
    const missingIds = openIncidents.status === "ok" ? openIncidents.orderIds.filter((id) => !loadedIds.has(id)) : []
    for (let start = 0; start < missingIds.length; start += 200) {
      const { data: alertOrders, error: alertOrdersError } = await auth.admin
        .from("ordenes")
        .select(notificationColumns)
        .in("id", missingIds.slice(start, start + 200))
      if (alertOrdersError) {
        console.error("ADMIN_UNCONFIRMED_PAYMENT_ORDERS_ERROR", { code: alertOrdersError.code ?? null })
        paymentIncidentsStatus = "unavailable"
        break
      }
      pedidos.push(...((alertOrders ?? []) as unknown as SupabasePedido[]))
    }
  }
  const paymentIncidentsField = paymentIncidentsStatus ? { paymentIncidentsStatus } : {}
  if (!pedidos.length) {
    if (orderId > 0) return Response.json({ error: "El pedido no existe." }, { status: 404 })
    return Response.json({ pedidos, total: notificationView ? 0 : searchTotal ?? count ?? 0, ...paymentIncidentsField })
  }

  // Hechos de despacho y del orquestador financiero para las acciones
  // pendientes. Si fallan, el listado sigue con la lógica de cancelación previa.
  const pendingFactsPromise = loadAdminPendingFacts(auth.admin, pedidos, auth.profile.rol !== "operador")
    .catch((error: unknown) => {
      console.error("ADMIN_PENDING_FACTS_ERROR", { message: error instanceof Error ? error.message : String(error) })
      return new Map<number, AdminPendingFacts>()
    })
  // Envío BEYONIX: resultado del cadete (Regresando/Devuelto a BEYONIX, etc.)
  // para que la presentación no muestre "En camino" con ordenes.estado igual.
  // Si falla, el listado sigue con la presentación por estado.
  const localOutcomesPromise = loadLocalDeliveryOutcomeSummaries(auth.admin, pedidos)
    .catch((error: unknown) => {
      console.error("ADMIN_LOCAL_DELIVERY_OUTCOMES_ERROR", { message: error instanceof Error ? error.message : String(error) })
      return new Map<number, CustomerLocalDeliveryOutcome>()
    })

  if (notificationView) {
    const orderIds = pedidos.map((pedido) => pedido.id)
    const [claimsResult, creditNotesResult, mpRefundsResult, pendingFacts, localOutcomes] = await Promise.all([
      auth.admin
        .from("order_claims")
        .select("*, order_claim_messages(*)")
        .in("order_id", orderIds)
        .order("created_at", { ascending: false }),
      // Sólo lo que necesita getCancellationNextAction para decidir el
      // siguiente paso -- nunca datos fiscales/comerciales completos de la NC.
      auth.admin
        .from("order_credit_notes")
        .select("order_id, status, destination, settlement_status, total_amount, external_amount")
        .in("order_id", orderIds),
      // Mismas columnas que ya expone el listado completo (nunca payment_id
      // ni idempotency_key de Mercado Pago).
      auth.admin
        .from("mercadopago_order_refunds")
        .select("id, order_id, status, amount, error_code, created_at, completed_at")
        .in("order_id", orderIds)
        .order("created_at", { ascending: false }),
      pendingFactsPromise,
      localOutcomesPromise,
    ])
    // Sólo los incidentes de pago (con su resolución): la campana cuenta los
    // abiertos y deja de contarlos apenas se resuelven. El operador nunca
    // recibe la alerta de pago sin confirmar (datos financieros del pago).
    const { data: incidentRows, error: incidentsError } = await auth.admin
      .from("order_audit_events")
      .select("*")
      .in("order_id", orderIds)
      .in("action", getPaymentIncidentActionsForRole(auth.profile.rol))
      .order("created_at", { ascending: true })
    if (incidentsError) {
      return databaseErrorResponse(incidentsError, "No se pudieron cargar los incidentes de pago.")
    }
    const incidents = await attachIncidentResolutions(auth.admin, (incidentRows ?? []) as SupabaseOrderAuditEvent[])
    if ("error" in incidents) return incidents.error
    const incidentsByOrder = new Map<number, SupabaseOrderAuditEvent[]>()
    for (const event of incidents.events) {
      incidentsByOrder.set(event.order_id, [...(incidentsByOrder.get(event.order_id) ?? []), event])
    }

    if (claimsResult.error) {
      return Response.json({ error: claimsResult.error.message }, { status: 500 })
    }
    if (creditNotesResult.error) {
      return Response.json({ error: creditNotesResult.error.message }, { status: 500 })
    }
    if (mpRefundsResult.error) {
      return Response.json({ error: mpRefundsResult.error.message }, { status: 500 })
    }

    const claimsByOrder = new Map<number, typeof claimsResult.data>()
    for (const claim of claimsResult.data ?? []) {
      const current = claimsByOrder.get(claim.order_id) ?? []
      current.push(claim)
      claimsByOrder.set(claim.order_id, current)
    }
    const creditNotesByOrder = new Map<number, typeof creditNotesResult.data>()
    for (const note of creditNotesResult.data ?? []) {
      const current = creditNotesByOrder.get(note.order_id) ?? []
      current.push(note)
      creditNotesByOrder.set(note.order_id, current)
    }
    const mpRefundsByOrder = new Map<number, typeof mpRefundsResult.data>()
    for (const refund of mpRefundsResult.data ?? []) {
      const current = mpRefundsByOrder.get(refund.order_id) ?? []
      current.push(refund)
      mpRefundsByOrder.set(refund.order_id, current)
    }

    return Response.json({
      pedidos: pedidos.map((pedido) => ({
        ...pedido,
        total: auth.profile.rol === "operador" ? 0 : pedido.total,
        order_claims: claimsByOrder.get(pedido.id) ?? [],
        order_credit_notes: creditNotesByOrder.get(pedido.id) ?? [],
        mercadopago_order_refunds: mpRefundsByOrder.get(pedido.id) ?? [],
        orden_items: [],
        order_refund_proofs: [],
        order_audit_events: incidentsByOrder.get(pedido.id) ?? [],
        admin_pending_facts: pendingFacts.get(pedido.id) ?? null,
        local_delivery_outcome: localOutcomes.get(pedido.id) ?? null,
      })),
      total: pedidos.length,
      ...paymentIncidentsField,
    })
  }

  const userIds = [
    ...new Set(
      pedidos
        .map((pedido) => pedido.usuario_id)
        .filter((id): id is string => Boolean(id))
    ),
  ]
  const { data: itemRows, error: itemsError } = await auth.admin
    .from("orden_items")
    .select("*")
    .in(
      "orden_id",
      pedidos.map((pedido) => pedido.id)
    )

  if (itemsError) {
    return databaseErrorResponse(itemsError, "No se pudieron cargar los pedidos. Intentá de nuevo.")
  }

  const items = (itemRows ?? []) as SupabasePedidoItem[]
  const productIds = [...new Set(items.map((item) => item.producto_id))]
  const variantIds = [
    ...new Set(
      items
        .map((item) => item.variante_id)
        .filter((id): id is number => typeof id === "number")
    ),
  ]
  const [
    productsResult,
    variantsResult,
    profilesResult,
    claimsResult,
    refundProofsResult,
    auditEventsResult,
    creditNotesResult,
    mpRefundsResult,
    creditReversalsResult,
  ] = await Promise.all([
    productIds.length
      ? auth.admin.from("productos").select("*").in("id", productIds)
      : Promise.resolve({ data: [], error: null }),
    variantIds.length
      ? auth.admin.from("producto_variantes").select("*").in("id", variantIds)
      : Promise.resolve({ data: [], error: null }),
    userIds.length
      ? auth.admin.from("profiles").select("id, username, nombre, email").in("id", userIds)
      : Promise.resolve({ data: [], error: null }),
    auth.admin
      .from("order_claims")
      .select("*, order_claim_files(*), order_claim_messages(*), order_claim_shipments(*), order_claim_local_pickups(*), order_claim_units(*), order_claim_item_resolutions(*)")
      .in(
        "order_id",
        pedidos.map((pedido) => pedido.id)
      )
      .order("created_at", { ascending: false }),
    auth.admin
      .from("order_refund_proofs")
      .select("*")
      .in(
        "order_id",
        pedidos.map((pedido) => pedido.id)
      )
      .order("created_at", { ascending: false }),
    auth.admin
      .from("order_audit_events")
      .select("*")
      .in(
        "order_id",
        pedidos.map((pedido) => pedido.id)
      )
      .order("created_at", { ascending: true }),
    auth.admin
      .from("order_credit_notes")
      .select("*, order_credit_note_items(*)")
      .in(
        "order_id",
        pedidos.map((pedido) => pedido.id),
      )
      .order("created_at", { ascending: false }),
    // Sólo lo que necesita el badge/alerta admin -- nunca payment_id ni
    // idempotency_key (identificadores internos de Mercado Pago) al cliente.
    auth.admin
      .from("mercadopago_order_refunds")
      .select("id, order_id, status, amount, error_code, created_at, completed_at")
      .in(
        "order_id",
        pedidos.map((pedido) => pedido.id),
      )
      .order("created_at", { ascending: false }),
    // Fuente de verdad del saldo restaurado al cliente al cancelar: el
    // movimiento 'reversal' que reverse_customer_credit_for_order() persiste
    // (nunca una estimación derivada de total/externo -- ver
    // cancellation-panel-view.ts).
    auth.admin
      .from("customer_credit_movements")
      .select("order_id, amount, created_at")
      .eq("movement_type", "reversal")
      .in(
        "order_id",
        pedidos.map((pedido) => pedido.id),
      ),
  ])

  if (
    productsResult.error ||
    variantsResult.error ||
    profilesResult.error ||
    claimsResult.error ||
    refundProofsResult.error ||
    auditEventsResult.error
    || creditNotesResult.error
    || mpRefundsResult.error
    || creditReversalsResult.error
  ) {
    return Response.json(
      {
        error:
          productsResult.error?.message ||
          variantsResult.error?.message ||
          claimsResult.error?.message ||
          refundProofsResult.error?.message ||
          auditEventsResult.error?.message ||
          creditNotesResult.error?.message ||
          mpRefundsResult.error?.message ||
          creditReversalsResult.error?.message ||
          profilesResult.error?.message ||
          "No se pudo cargar el detalle de los productos.",
      },
      { status: 500 }
    )
  }

  const productsById = new Map(
    ((productsResult.data ?? []) as SupabaseProducto[]).map((product) => [
      product.id,
      product,
    ])
  )
  const variantsById = new Map(
    ((variantsResult.data ?? []) as SupabaseProductoVariante[]).map((variant) => [
      variant.id,
      variant,
    ])
  )
  const profilesById = new Map(
    ((profilesResult.data ?? []) as Array<{
      id: string
      username: string | null
      nombre: string | null
      email: string | null
    }>).map((profile) => [profile.id, profile])
  )
  const itemsByOrder = new Map<number, SupabasePedidoItem[]>()
  const claimsByOrder = new Map<number, any[]>()
  const refundProofsByOrder = new Map<number, SupabaseOrderRefundProof[]>()
  const auditEventsByOrder = new Map<number, SupabaseOrderAuditEvent[]>()
  const creditNotesByOrder = new Map<number, SupabaseOrderCreditNote[]>()

  for (const item of items) {
    const currentItems = itemsByOrder.get(item.orden_id) ?? []
    currentItems.push({
      ...item,
      productos: productsById.get(item.producto_id) ?? null,
      producto_variantes:
        typeof item.variante_id === "number"
          ? variantsById.get(item.variante_id) ?? null
          : null,
    })
    itemsByOrder.set(item.orden_id, currentItems)
  }

  const claimRows = claimsResult.data ?? []
  // Antes: una llamada a createSignedUrl por archivo (N+1 contra Supabase
  // Storage en cada carga/recarga del listado). createSignedUrls firma todos
  // los archivos de todos los reclamos de la página en una sola llamada.
  const claimFileEntries = claimRows.flatMap((claim) =>
    (claim.order_claim_files ?? []).map((file: any) => ({
      claimId: claim.id,
      file,
      path: stripClaimBucket(file.file_path),
    })),
  )
  const signedUrlByPath = new Map<string, string | null>()
  if (claimFileEntries.length) {
    const { data: signedUrls } = await auth.admin.storage
      .from(ORDER_CLAIM_BUCKET)
      .createSignedUrls(
        claimFileEntries.map((entry) => entry.path),
        300,
      )
    for (const signed of signedUrls ?? []) {
      if (signed.path) signedUrlByPath.set(signed.path, signed.signedUrl ?? null)
    }
  }

  const signedFilesByClaimId = new Map<number, any[]>()
  for (const entry of claimFileEntries) {
    const current = signedFilesByClaimId.get(entry.claimId) ?? []
    current.push({
      ...entry.file,
      signedUrl: signedUrlByPath.get(entry.path) ?? null,
    })
    signedFilesByClaimId.set(entry.claimId, current)
  }

  for (const claim of claimRows) {
    const currentClaims = claimsByOrder.get(claim.order_id) ?? []
    currentClaims.push({
      ...claim,
      order_claim_files: signedFilesByClaimId.get(claim.id) ?? [],
    })
    claimsByOrder.set(claim.order_id, currentClaims)
  }

  for (const proof of (refundProofsResult.data ?? []) as SupabaseOrderRefundProof[]) {
    const currentProofs = refundProofsByOrder.get(proof.order_id) ?? []
    currentProofs.push(proof)
    refundProofsByOrder.set(proof.order_id, currentProofs)
  }

  // Incidentes de pago (reintegro externo / contracargo): su resolución vive
  // aparte y el evento original no se toca. Sin resolución = alerta activa.
  // El operador conserva el historial, salvo la alerta de pago sin confirmar.
  const resolvedEvents = await attachIncidentResolutions(
    auth.admin,
    filterAuditEventsForRole((auditEventsResult.data ?? []) as SupabaseOrderAuditEvent[], auth.profile.rol),
  )
  if ("error" in resolvedEvents) return resolvedEvents.error
  for (const event of resolvedEvents.events) {
    const currentEvents = auditEventsByOrder.get(event.order_id) ?? []
    currentEvents.push(event)
    auditEventsByOrder.set(event.order_id, currentEvents)
  }

  for (const note of (creditNotesResult.data ?? []) as SupabaseOrderCreditNote[]) {
    const currentNotes = creditNotesByOrder.get(note.order_id) ?? []
    currentNotes.push(note)
    creditNotesByOrder.set(note.order_id, currentNotes)
  }

  // El más reciente primero (ya viene ordenado desc) -- el admin sólo
  // necesita el último intento para decidir qué mostrar/permitir.
  const mpRefundsByOrder = new Map<number, (typeof mpRefundsResult.data)[number][]>()
  for (const refund of mpRefundsResult.data ?? []) {
    const current = mpRefundsByOrder.get(refund.order_id) ?? []
    current.push(refund)
    mpRefundsByOrder.set(refund.order_id, current)
  }

  // source_key es único por pedido (ver 057_customer_credit_balance.sql), así
  // que a lo sumo hay una fila -- sumamos igual para no asumir cardinalidad.
  const creditReversalByOrder = new Map<number, number>()
  const creditReversalAtByOrder = new Map<number, string>()
  for (const movement of creditReversalsResult.data ?? []) {
    const current = creditReversalByOrder.get(movement.order_id) ?? 0
    creditReversalByOrder.set(movement.order_id, current + Number(movement.amount))
    if (!creditReversalAtByOrder.has(movement.order_id)) {
      creditReversalAtByOrder.set(movement.order_id, movement.created_at)
    }
  }

  const [pendingFacts, localOutcomes] = await Promise.all([pendingFactsPromise, localOutcomesPromise])

  return Response.json({
    pedidos: pedidos.map((pedido) => ({
      ...pedido,
      admin_pending_facts: pendingFacts.get(pedido.id) ?? null,
      local_delivery_outcome: localOutcomes.get(pedido.id) ?? null,
      total: auth.profile.rol === "operador" ? 0 : pedido.total,
      shipping_cost_real:
        auth.profile.rol === "operador" ? null : pedido.shipping_cost_real,
      shipping_cost_charged:
        auth.profile.rol === "operador" ? null : pedido.shipping_cost_charged,
      transfer_discount_amount:
        auth.profile.rol === "operador"
          ? null
          : pedido.transfer_discount_amount,
      cliente_username: pedido.usuario_id
        ? profilesById.get(pedido.usuario_id)?.username ?? null
        : null,
      cliente_nombre_completo: (() => {
        const profile = pedido.usuario_id
          ? profilesById.get(pedido.usuario_id)
          : null
        const profileName = profile?.nombre?.trim()

        return (
          profileName ||
          pedido.cliente_nombre?.trim() ||
          profile?.username?.trim() ||
          pedido.cliente_email?.trim() ||
          null
        )
      })(),
      orden_items: (itemsByOrder.get(pedido.id) ?? []).map((item) => ({
        ...item,
        precio: auth.profile.rol === "operador" ? 0 : item.precio,
      })),
      order_claims: claimsByOrder.get(pedido.id) ?? [],
      order_refund_proofs: refundProofsByOrder.get(pedido.id) ?? [],
      order_audit_events: auditEventsByOrder.get(pedido.id) ?? [],
      order_credit_notes: creditNotesByOrder.get(pedido.id) ?? [],
      mercadopago_order_refunds: mpRefundsByOrder.get(pedido.id) ?? [],
      customer_credit_restored_amount: creditReversalByOrder.get(pedido.id) ?? null,
      customer_credit_restored_at: creditReversalAtByOrder.get(pedido.id) ?? null,
    })),
    total: searchTotal ?? count ?? pedidos.length,
  })
}

/** Agrega a cada incidente de pago su resolución (null = alerta abierta). */
async function attachIncidentResolutions(
  admin: ReturnType<typeof createAdminClient>,
  events: SupabaseOrderAuditEvent[],
): Promise<{ events: SupabaseOrderAuditEvent[] } | { error: Response }> {
  const incidentIds = getPaymentIncidents(events).map((event) => Number(event.id))
  const resolutionsById = new Map<number, NonNullable<SupabaseOrderAuditEvent["audit_resolution"]>>()
  if (incidentIds.length) {
    const { data: resolutions, error: resolutionsError } = await admin
      .from("order_audit_incident_resolutions")
      .select("audit_event_id, resolution, note, resolved_at, resolved_by")
      .in("audit_event_id", incidentIds)
    if (resolutionsError) {
      return { error: databaseErrorResponse(resolutionsError, "No se pudieron cargar las resoluciones de incidentes de pago.") }
    }
    const resolverIds = [...new Set((resolutions ?? []).map((row) => row.resolved_by).filter(Boolean))]
    const { data: resolvers } = resolverIds.length
      ? await admin.from("profiles").select("id, email").in("id", resolverIds)
      : { data: [] as Array<{ id: string; email: string | null }> }
    const emails = new Map((resolvers ?? []).map((profile) => [profile.id, profile.email]))
    for (const row of resolutions ?? []) {
      resolutionsById.set(Number(row.audit_event_id), {
        resolution: row.resolution,
        note: row.note,
        resolved_at: row.resolved_at,
        resolved_by_email: emails.get(row.resolved_by) ?? null,
      })
    }
  }
  return {
    events: events.map((event) => isPaymentIncidentAction(event.action)
      ? { ...event, audit_resolution: resolutionsById.get(Number(event.id)) ?? null }
      : event),
  }
}
