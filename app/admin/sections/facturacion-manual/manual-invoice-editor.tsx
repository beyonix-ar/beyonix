"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import { Eye, LoaderCircle, Plus, Search, Trash2 } from "lucide-react"

import { PostalCodeMessages } from "@/components/checkout/postal-code-assist"
import { ProvinceSelect } from "@/components/province-select"
import { postalAddressKey, usePostalCodeAssist } from "@/hooks/use-postal-code-assist"
import {
  CLASS_C_RECEIVER_VAT_CONDITIONS,
  CONSUMER_FINAL_IDENTIFICATION_THRESHOLD,
  CONSUMIDOR_FINAL_VAT_CONDITION,
  FISCAL_RECEIVER_ERROR_MESSAGES,
  RECEIVER_DOC_TYPE,
  receiverDocTypeLabel,
  validateFiscalReceiver,
} from "@/lib/arca/fiscal-receiver"
import {
  MANUAL_INVOICE_CHANNELS,
  MANUAL_INVOICE_CHANNEL_LABELS,
  MANUAL_INVOICE_PAYMENT_LABELS,
  MANUAL_INVOICE_PAYMENT_METHODS,
  externalSaleLine,
  manualInvoiceCode,
  manualInvoiceLineTotals,
  type ManualInvoiceChannel,
  type ManualInvoicePaymentMethod,
  type ManualInvoiceRow,
} from "@/lib/arca/manual-invoice"
import {
  AdminFormField,
  AdminInfoBlock,
  AdminModal,
  AdminPrimaryButton,
  AdminSecondaryButton,
  AdminSelect,
  AdminTextInput,
  AdminTextarea,
} from "../../components/admin-controls"
import { formatPrice } from "../productos/helpers"
import {
  RequestError,
  adminJson,
  argentinaTodayIso,
  newIdempotencyKey,
  openPdf,
  type CatalogProduct,
  type EmissionResponse,
  type ManualInvoiceDetail,
  type RegisteredExternalSale,
} from "./manual-invoice-client"

interface DraftLine {
  key: string
  kind: "catalog" | "custom"
  productId: number | null
  variantId: number | null
  description: string
  variantName: string | null
  quantity: string
  unitPrice: string
  discount: string
}

const DOC_TYPES = [
  RECEIVER_DOC_TYPE.dni,
  RECEIVER_DOC_TYPE.cuil,
  RECEIVER_DOC_TYPE.cuit,
  RECEIVER_DOC_TYPE.cdi,
  RECEIVER_DOC_TYPE.anonymous,
] as const

let lineSequence = 0
function lineKey() {
  lineSequence += 1
  return `line-${lineSequence}`
}

function moneyInput(value: number | string | null | undefined) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? String(Math.round(parsed * 100) / 100) : ""
}

function parseAmount(value: string) {
  const normalized = value.trim().replace(/\./g, "").replace(",", ".")
  if (!normalized) return 0
  return /^\d+(\.\d{1,2})?$/.test(normalized) ? Number(normalized) : Number.NaN
}

function initialLines(detail: ManualInvoiceDetail | null): DraftLine[] {
  if (!detail || detail.invoice.sale_mode !== "new_sale") return []
  return detail.items.map((item) => ({
    key: lineKey(),
    kind: item.kind === "catalog" ? "catalog" : "custom",
    productId: item.product_id,
    variantId: item.variant_id,
    description: item.description,
    variantName: item.variant_name,
    quantity: String(item.quantity),
    unitPrice: moneyInput(item.unit_price),
    discount: Number(item.discount_amount) ? moneyInput(item.discount_amount) : "",
  }))
}

/**
 * Alta o edición de un borrador de factura manual. Guardar NO toca stock ni
 * ARCA; la emisión requiere una confirmación explícita con el total que
 * calculó el servidor.
 */
export function ManualInvoiceEditor({
  initial,
  onClose,
  onIssued,
}: {
  initial: ManualInvoiceDetail | null
  onClose: () => void
  onIssued: (invoiceId: string, message: string, ok: boolean) => void
}) {
  const invoice = initial?.invoice ?? null
  const [saleMode, setSaleMode] = useState<"new_sale" | "existing_sale">(invoice?.sale_mode ?? "new_sale")
  const [stockEffect, setStockEffect] = useState(invoice ? invoice.stock_effect === "consume" : true)
  const [saleDate, setSaleDate] = useState(invoice?.sale_date ?? argentinaTodayIso())
  const [channel, setChannel] = useState<ManualInvoiceChannel>(invoice?.channel ?? "in_person")
  const [channelLabel, setChannelLabel] = useState(invoice?.channel_label ?? "")
  const [paymentMethod, setPaymentMethod] = useState<ManualInvoicePaymentMethod>(invoice?.payment_method ?? "cash")
  const [paymentLabel, setPaymentLabel] = useState(invoice?.payment_label ?? "")
  const [notes, setNotes] = useState(invoice?.notes ?? "")
  const [docType, setDocType] = useState(String(invoice?.receiver_doc_type ?? RECEIVER_DOC_TYPE.dni))
  const [docNumber, setDocNumber] = useState(invoice && Number(invoice.receiver_doc_number) ? String(invoice.receiver_doc_number) : "")
  const [name, setName] = useState(invoice?.receiver_name ?? "")
  const [vatCondition, setVatCondition] = useState(String(invoice?.receiver_vat_condition ?? CONSUMIDOR_FINAL_VAT_CONDITION))
  const [email, setEmail] = useState(invoice?.receiver_email ?? "")
  const [includeAddress, setIncludeAddress] = useState(invoice?.include_address ?? false)
  const [street, setStreet] = useState(invoice?.address_street ?? "")
  const [streetNumber, setStreetNumber] = useState(invoice?.address_number ?? "")
  const [floor, setFloor] = useState(invoice?.address_floor ?? "")
  const [apartment, setApartment] = useState(invoice?.address_apartment ?? "")
  const [locality, setLocality] = useState(invoice?.address_locality ?? "")
  const [province, setProvince] = useState(invoice?.address_province ?? "")
  const [postalCode, setPostalCode] = useState(invoice?.address_postal_code ?? "")
  const [lines, setLines] = useState<DraftLine[]>(() => initialLines(initial))
  const [selectedSales, setSelectedSales] = useState<string[]>(
    () => initial?.items.map((item) => item.external_sale_id).filter((id): id is string => !!id && invoice?.sale_mode === "existing_sale") ?? [],
  )

  const [catalog, setCatalog] = useState<CatalogProduct[] | null>(null)
  const [catalogError, setCatalogError] = useState("")
  const [productSearch, setProductSearch] = useState("")
  const [sales, setSales] = useState<RegisteredExternalSale[] | null>(null)
  const [salesSearch, setSalesSearch] = useState("")
  const [salesError, setSalesError] = useState("")
  // Se incrementa para volver a leer las ventas registradas (p. ej. si cambiaron desde el borrador).
  const [salesReload, setSalesReload] = useState(0)

  const [saved, setSaved] = useState<ManualInvoiceRow | null>(invoice)
  const [dirty, setDirty] = useState(!invoice)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")
  const [confirming, setConfirming] = useState(false)
  const [emitting, setEmitting] = useState(false)
  const createKey = useRef<string | null>(null)
  // Guard síncrono: dos clicks en el mismo frame no envían dos pedidos.
  const inFlight = useRef(false)
  const draftId = saved?.id ?? null

  const touch = <T,>(setter: (value: T) => void) => (value: T) => {
    setter(value)
    setDirty(true)
  }
  // El domicilio con el que ya estaba guardado el borrador no se vuelve a comprobar.
  const [initialAddressKey] = useState(() => postalAddressKey({ province, locality, postalCode }))
  const postalAssist = usePostalCodeAssist({
    read: () => ({ province, locality, postalCode }),
    trusted: (address) => postalAddressKey(address) === initialAddressKey,
    apply: (destination) => { setProvince(destination.province); setLocality(destination.locality); setDirty(true) },
  })

  useEffect(() => {
    if (saleMode !== "new_sale" || catalog) return
    let active = true
    adminJson<{ products: CatalogProduct[] }>("/api/admin/manual-invoices/catalog")
      .then((data) => { if (active) setCatalog(data.products) })
      .catch((cause: unknown) => { if (active) setCatalogError(cause instanceof Error ? cause.message : "No se pudo cargar el catálogo.") })
    return () => { active = false }
  }, [catalog, saleMode])

  useEffect(() => {
    if (saleMode !== "existing_sale") return
    let active = true
    const timer = window.setTimeout(() => {
      const params = new URLSearchParams()
      if (salesSearch.trim()) params.set("q", salesSearch.trim())
      if (draftId) params.set("exclude", draftId)
      adminJson<{ sales: RegisteredExternalSale[] }>(`/api/admin/manual-invoices/external-sales?${params}`)
        .then((data) => { if (active) { setSales(data.sales); setSalesError("") } })
        .catch((cause: unknown) => { if (active) setSalesError(cause instanceof Error ? cause.message : "No se pudieron cargar las ventas.") })
    }, 250)
    return () => { active = false; window.clearTimeout(timer) }
  }, [draftId, saleMode, salesSearch, salesReload])

  const productMatches = useMemo(() => {
    const query = productSearch.trim().toLocaleLowerCase("es-AR")
    if (!catalog || query.length < 2) return []
    return catalog
      .filter((product) => `${product.nombre} ${product.sku ?? ""}`.toLocaleLowerCase("es-AR").includes(query))
      .slice(0, 8)
  }, [catalog, productSearch])

  const lineTotals = lines.map((line) => manualInvoiceLineTotals({
    quantity: Number(line.quantity),
    unit_price: parseAmount(line.unitPrice),
    discount_amount: parseAmount(line.discount),
  }))
  const selectedSaleRows = (sales ?? []).filter((sale) => selectedSales.includes(sale.id))
  const localTotalCents = saleMode === "new_sale"
    ? lineTotals.every(Boolean) ? lineTotals.reduce((sum, line) => sum + (line?.totalCents ?? 0), 0) : Number.NaN
    : selectedSaleRows.reduce((sum, sale) => sum + externalSaleLine(sale).totalCents, 0)
  const localTotal = localTotalCents / 100

  const receiverDocType = Number(docType)
  const anonymous = receiverDocType === RECEIVER_DOC_TYPE.anonymous
  const receiverError = Number.isFinite(localTotal) ? validateFiscalReceiver({
    docType: receiverDocType,
    docNumber: anonymous ? 0 : Number(docNumber.replace(/\D/g, "")) || -1,
    name: anonymous ? null : name,
    vatCondition: Number(vatCondition),
  }, localTotal) : null
  const nearThreshold = Number.isFinite(localTotal) && localTotal >= CONSUMER_FINAL_IDENTIFICATION_THRESHOLD

  const addProduct = (product: CatalogProduct, variantId: number | null) => {
    const variant = product.producto_variantes?.find((entry) => entry.id === variantId) ?? null
    setLines((current) => [...current, {
      key: lineKey(), kind: "catalog", productId: product.id, variantId, description: product.nombre,
      variantName: variant?.nombre ?? null, quantity: "1", unitPrice: moneyInput(product.precio), discount: "",
    }])
    setProductSearch("")
    setDirty(true)
  }

  const addCustom = () => {
    setLines((current) => [...current, {
      key: lineKey(), kind: "custom", productId: null, variantId: null, description: "", variantName: null,
      quantity: "1", unitPrice: "", discount: "",
    }])
    setDirty(true)
  }

  const updateLine = (key: string, patch: Partial<DraftLine>) => {
    setLines((current) => current.map((line) => line.key === key ? { ...line, ...patch } : line))
    setDirty(true)
  }

  const payload = () => ({
    sale_mode: saleMode,
    stock_effect: saleMode === "new_sale" && stockEffect ? "consume" : "none",
    sale_date: saleDate,
    channel,
    channel_label: channel === "other" ? channelLabel : null,
    payment_method: paymentMethod,
    payment_label: paymentMethod === "other" ? paymentLabel : null,
    notes,
    receiver: {
      doc_type: receiverDocType,
      doc_number: anonymous ? "0" : docNumber,
      name: anonymous ? null : name,
      vat_condition: Number(vatCondition),
      email,
    },
    include_address: includeAddress,
    address: includeAddress ? {
      street, number: streetNumber, floor, apartment, locality, province, postal_code: postalCode,
    } : null,
    ...(saleMode === "new_sale"
      ? {
          items: lines.map((line) => ({
            kind: line.kind,
            product_id: line.productId,
            variant_id: line.variantId,
            description: line.description,
            quantity: Number(line.quantity),
            unit_price: parseAmount(line.unitPrice),
            discount_amount: parseAmount(line.discount),
          })),
        }
      : { external_sale_ids: selectedSales }),
  })

  const validationError = () => {
    if (saleMode === "new_sale") {
      if (!lines.length) return "Agregá al menos un producto o concepto."
      const invalid = lines.findIndex((line, index) => !lineTotals[index] || (line.kind === "custom" && !line.description.trim()))
      if (invalid >= 0) return `Línea ${invalid + 1}: revisá descripción, cantidad, precio y descuento.`
    } else if (!selectedSales.length) {
      return "Elegí al menos una venta registrada."
    }
    if (!(localTotal > 0)) return "El total de la factura debe ser mayor a cero."
    if (receiverError) return FISCAL_RECEIVER_ERROR_MESSAGES[receiverError]
    if (includeAddress && (!street.trim() || !locality.trim() || !province.trim())) {
      return "Para incluir el domicilio completá calle, localidad y provincia."
    }
    return ""
  }

  const save = async (button: HTMLButtonElement) => {
    if (saving || inFlight.current) return
    if (includeAddress && postalAssist.resumeAfterLookup(() => button.click())) return
    const problem = validationError()
    if (problem) { setError(problem); return }
    inFlight.current = true
    setSaving(true)
    setError("")
    try {
      let data: { invoice: ManualInvoiceRow }
      if (saved) {
        data = await adminJson(`/api/admin/manual-invoices/${saved.id}`, {
          method: "PATCH",
          body: JSON.stringify({ ...payload(), expected_version: saved.version }),
        })
      } else {
        createKey.current ??= newIdempotencyKey("manual-invoice-draft")
        try {
          data = await adminJson("/api/admin/manual-invoices", {
            method: "POST",
            headers: { "Idempotency-Key": createKey.current },
            body: JSON.stringify(payload()),
          })
        } catch (cause) {
          // Respuesta definitiva: la próxima vez es otra operación. Sin
          // respuesta (red), se reintenta con la misma clave sin duplicar.
          if (cause instanceof RequestError && cause.status < 500) createKey.current = null
          throw cause
        }
      }
      setSaved(data.invoice)
      setDirty(false)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "No se pudo guardar el borrador.")
    } finally {
      inFlight.current = false
      setSaving(false)
    }
  }

  const confirmAndEmit = async () => {
    if (!saved || emitting || inFlight.current) return
    inFlight.current = true
    setEmitting(true)
    setError("")
    try {
      const result = await adminJson<EmissionResponse>(`/api/admin/manual-invoices/${saved.id}/confirm`, {
        method: "POST",
        body: JSON.stringify({ expected_version: saved.version, expected_total: Number(saved.total) }),
      })
      onIssued(saved.id, result.status === "authorized" || result.status === "already_authorized"
        ? "Factura C autorizada por ARCA." : result.error ?? "Factura confirmada.", true)
    } catch (cause) {
      const body = cause instanceof RequestError ? cause.body as EmissionResponse : null
      // Con respuesta de emisión la factura ya quedó confirmada: se muestra el detalle.
      if (body?.status) {
        onIssued(saved.id, body.error ?? "La factura quedó confirmada pero ARCA no la autorizó.", false)
        return
      }
      setError(cause instanceof Error ? cause.message : "No se pudo confirmar la factura.")
      setConfirming(false)
      // El borrador sigue sin confirmar: si una venta registrada cambió, se
      // vuelven a leer las ventas y se habilita guardar para tomar sus datos actuales.
      if (cause instanceof RequestError && cause.status === 409 && saleMode === "existing_sale") {
        setSalesReload((current) => current + 1)
        setDirty(true)
      }
    } finally {
      inFlight.current = false
      setEmitting(false)
    }
  }

  const previewDisabled = !saved || dirty
  const savedTotal = saved ? Number(saved.total) : null
  const totalChanged = saved && !dirty && Number.isFinite(localTotal) && Math.round(localTotal * 100) !== Math.round(Number(saved.total) * 100)

  return (
    <>
    <AdminModal
      open
      extraWide
      title={saved ? `Factura manual ${manualInvoiceCode(saved.invoice_code)}` : "Nueva factura manual"}
      eyebrow="Facturación manual · Venta externa"
      description="Factura C para una venta sin pedido ni cuenta de cliente. Guardar el borrador no toca stock ni ARCA."
      onClose={emitting ? () => undefined : onClose}
      footer={
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="text-sm text-white/70">
            Total: <strong className="text-lg text-white">{Number.isFinite(localTotal) ? formatPrice(localTotal) : "-"}</strong>
            {saved && !dirty && <span className="ml-2 text-xs text-emerald-200">Borrador guardado · calculado por el servidor</span>}
            {dirty && saved && <span className="ml-2 text-xs text-amber-200">Cambios sin guardar</span>}
          </div>
          <div className="flex flex-wrap justify-end gap-2">
            <AdminSecondaryButton onClick={onClose} disabled={saving || emitting}>Cerrar</AdminSecondaryButton>
            <AdminSecondaryButton onClick={({ currentTarget }) => void save(currentTarget)} disabled={saving || emitting || (!!saved && !dirty)}>
              {saving && <LoaderCircle className="size-4 animate-spin" />}
              {saved ? "Guardar cambios" : "Guardar borrador"}
            </AdminSecondaryButton>
            <AdminSecondaryButton
              disabled={previewDisabled}
              title={previewDisabled ? "Guardá el borrador para ver la vista previa." : undefined}
              onClick={() => saved && void openPdf(`/api/admin/manual-invoices/${saved.id}/pdf?kind=preview`, "view").catch((cause: unknown) => setError(cause instanceof Error ? cause.message : "No se pudo abrir la vista previa."))}
            >
              <Eye className="size-4" />
              Vista previa
            </AdminSecondaryButton>
            <AdminPrimaryButton disabled={previewDisabled || saving || emitting || !!totalChanged} onClick={() => setConfirming(true)}>
              Emitir Factura C
            </AdminPrimaryButton>
          </div>
        </div>
      }
    >
      <div className="space-y-5">
        <div className="grid gap-3 sm:grid-cols-2">
          <button
            type="button"
            aria-pressed={saleMode === "new_sale"}
            disabled={!!saved}
            onClick={() => { setSaleMode("new_sale"); setDirty(true) }}
            className={`admin-ds-card p-3 text-left text-sm transition ${saleMode === "new_sale" ? "ring-2 ring-beyonix-sky" : "opacity-70"}`}
          >
            <strong className="block text-white">Registrar y facturar una venta nueva</strong>
            <span className="text-white/60">Productos del catálogo o conceptos personalizados.</span>
          </button>
          <button
            type="button"
            aria-pressed={saleMode === "existing_sale"}
            disabled={!!saved}
            onClick={() => { setSaleMode("existing_sale"); setDirty(true) }}
            className={`admin-ds-card p-3 text-left text-sm transition ${saleMode === "existing_sale" ? "ring-2 ring-beyonix-sky" : "opacity-70"}`}
          >
            <strong className="block text-white">Facturar una venta ya registrada</strong>
            <span className="text-white/60">De Ventas externas. No vuelve a mover stock.</span>
          </button>
        </div>

        <section aria-label="Receptor" className="space-y-3">
          <h3 className="text-sm font-black uppercase tracking-widest text-white/60">Receptor</h3>
          <div className="grid gap-3 md:grid-cols-4">
            <AdminFormField label="Documento">
              <AdminSelect title="Tipo de documento" value={docType} onChange={touch(setDocType)}>
                {DOC_TYPES.map((type) => (
                  <option key={type} value={String(type)}>{type === RECEIVER_DOC_TYPE.anonymous ? "Consumidor final sin identificar" : receiverDocTypeLabel(type)}</option>
                ))}
              </AdminSelect>
            </AdminFormField>
            {!anonymous && (
              <AdminFormField label="Número" help={receiverDocType === RECEIVER_DOC_TYPE.dni ? "Sólo números." : "11 dígitos."}>
                <AdminTextInput placeholder="" title="Número de documento" inputMode="numeric" maxLength={13} autoComplete="off" value={docNumber} onChange={touch(setDocNumber)} />
              </AdminFormField>
            )}
            {!anonymous && (
              <AdminFormField label="Nombre o razón social" className="md:col-span-2">
                <AdminTextInput placeholder="" title="Nombre o razón social" maxLength={200} autoComplete="off" value={name} onChange={touch(setName)} />
              </AdminFormField>
            )}
            <AdminFormField label="Condición frente al IVA" className="md:col-span-2">
              <AdminSelect title="Condición frente al IVA" value={vatCondition} onChange={touch(setVatCondition)}>
                {Object.entries(CLASS_C_RECEIVER_VAT_CONDITIONS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </AdminSelect>
            </AdminFormField>
            <AdminFormField label="Email (opcional)" help="Para enviarle el comprobante." className="md:col-span-2">
              <AdminTextInput placeholder="" title="Email del receptor" type="email" maxLength={254} autoComplete="off" value={email} onChange={touch(setEmail)} />
            </AdminFormField>
          </div>
          {nearThreshold && (
            <AdminInfoBlock tone="warning">El importe alcanza el tope de identificación del consumidor final (RG 5866/2026): informá DNI, CUIL, CDI o CUIT.</AdminInfoBlock>
          )}
          {receiverError && Number.isFinite(localTotal) && (docNumber || anonymous || name) && (
            <p className="text-xs text-amber-200">{FISCAL_RECEIVER_ERROR_MESSAGES[receiverError]}</p>
          )}
          <label className="flex items-center gap-2 text-sm text-white/80">
            <input type="checkbox" checked={includeAddress} onChange={(event) => { setIncludeAddress(event.target.checked); setDirty(true) }} />
            Incluir domicilio del cliente
          </label>
          {includeAddress && (
            <div className="grid gap-3 md:grid-cols-6">
              <AdminFormField label="Calle" className="md:col-span-3"><AdminTextInput placeholder="" title="Calle" maxLength={160} value={street} onChange={touch(setStreet)} /></AdminFormField>
              <AdminFormField label="Número"><AdminTextInput placeholder="" title="Número" maxLength={20} value={streetNumber} onChange={touch(setStreetNumber)} /></AdminFormField>
              <AdminFormField label="Piso"><AdminTextInput placeholder="" title="Piso" maxLength={20} value={floor} onChange={touch(setFloor)} /></AdminFormField>
              <AdminFormField label="Dpto."><AdminTextInput placeholder="" title="Departamento" maxLength={20} value={apartment} onChange={touch(setApartment)} /></AdminFormField>
              <div>
                <AdminFormField label="Código postal"><AdminTextInput placeholder="" title="Código postal" maxLength={12} value={postalCode} onChange={touch((value: string) => { setPostalCode(value); postalAssist.typed(value) })} /></AdminFormField>
              </div>
              <div className="md:col-span-3">
                <span className="mb-2 block text-11px font-black uppercase tracking-widest text-white/48">Provincia</span>
                <ProvinceSelect compact value={province} onChange={touch((value: string) => { setProvince(value); postalAssist.reset() })} />
              </div>
              <AdminFormField label="Localidad" className="md:col-span-2"><AdminTextInput placeholder="" title="Localidad" maxLength={120} value={locality} onChange={touch((value: string) => { setLocality(value); postalAssist.reset() })} /></AdminFormField>
              <div className="md:col-span-6"><PostalCodeMessages tone="admin" state={postalAssist.state} current={{ province, locality }} onChoose={postalAssist.choose} /></div>
            </div>
          )}
        </section>

        <section aria-label="Venta" className="space-y-3">
          <h3 className="text-sm font-black uppercase tracking-widest text-white/60">Venta</h3>
          <div className="grid gap-3 md:grid-cols-4">
            <AdminFormField label="Fecha de la venta">
              <AdminTextInput placeholder="" title="Fecha de la venta" type="date" value={saleDate} max={argentinaTodayIso()} onChange={touch(setSaleDate)} />
            </AdminFormField>
            <AdminFormField label="Canal">
              <AdminSelect title="Canal" value={channel} onChange={(value) => { setChannel(value as ManualInvoiceChannel); setDirty(true) }}>
                {MANUAL_INVOICE_CHANNELS.map((value) => <option key={value} value={value}>{MANUAL_INVOICE_CHANNEL_LABELS[value]}</option>)}
              </AdminSelect>
            </AdminFormField>
            <AdminFormField label="Medio de pago">
              <AdminSelect title="Medio de pago" value={paymentMethod} onChange={(value) => { setPaymentMethod(value as ManualInvoicePaymentMethod); setDirty(true) }}>
                {MANUAL_INVOICE_PAYMENT_METHODS.map((value) => <option key={value} value={value}>{MANUAL_INVOICE_PAYMENT_LABELS[value]}</option>)}
              </AdminSelect>
            </AdminFormField>
            {channel === "other" && (
              <AdminFormField label="¿Qué canal?"><AdminTextInput placeholder="" title="Detalle del canal" maxLength={80} value={channelLabel} onChange={touch(setChannelLabel)} /></AdminFormField>
            )}
            {paymentMethod === "other" && (
              <AdminFormField label="¿Qué medio de pago?"><AdminTextInput placeholder="" title="Detalle del medio de pago" maxLength={80} value={paymentLabel} onChange={touch(setPaymentLabel)} /></AdminFormField>
            )}
          </div>
          <p className="text-xs text-white/50">El cobro no se inicia desde acá: registrá una venta ya cobrada o a cobrar por fuera de la tienda.</p>
        </section>

        {saleMode === "new_sale" ? (
          <section aria-label="Detalle" className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-black uppercase tracking-widest text-white/60">Detalle</h3>
              <label className="flex items-center gap-2 text-sm text-white/80">
                <input type="checkbox" checked={stockEffect} onChange={(event) => { setStockEffect(event.target.checked); setDirty(true) }} />
                Descontar productos del stock
              </label>
            </div>
            <div className="relative">
              <AdminTextInput title="Buscar producto" placeholder="Buscar producto por nombre o SKU" icon={<Search className="size-4" />} value={productSearch} onChange={setProductSearch} />
              {catalogError && <p className="mt-1 text-xs text-red-200">{catalogError}</p>}
              {productMatches.length > 0 && (
                <div role="listbox" aria-label="Productos" className="admin-ds-card mt-1 max-h-72 divide-y divide-white/8 overflow-y-auto">
                  {productMatches.map((product) => {
                    const variants = (product.producto_variantes ?? []).filter((variant) => variant.activo !== false)
                    return (
                      <div key={product.id} className="flex flex-wrap items-center gap-2 px-3 py-2 text-sm text-white/80">
                        <span className="min-w-0 flex-1 truncate">
                          <strong className="text-white">{product.nombre}</strong>
                          <span className="ml-2 text-xs text-white/50">{product.sku ?? "Sin SKU"} · {formatPrice(Number(product.precio) || 0)}{product.activo === false ? " · inactivo" : ""}</span>
                        </span>
                        {variants.length ? variants.map((variant) => (
                          <AdminSecondaryButton key={variant.id} size="sm" onClick={() => addProduct(product, variant.id)}>
                            {variant.nombre} <span className="text-white/50">({variant.stock ?? 0})</span>
                          </AdminSecondaryButton>
                        )) : (
                          <AdminSecondaryButton size="sm" onClick={() => addProduct(product, null)}>
                            <Plus className="size-3.5" />Agregar <span className="text-white/50">({product.stock ?? 0})</span>
                          </AdminSecondaryButton>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
            <div className="divide-y divide-white/8">
              {lines.map((line, index) => {
                const totals = lineTotals[index]
                return (
                  <div key={line.key} className="grid grid-cols-2 gap-2 py-2 md:grid-cols-[minmax(0,2.4fr)_.6fr_1fr_1fr_1fr_auto] md:items-end">
                    <div className="col-span-2 min-w-0 md:col-span-1">
                      {line.kind === "catalog" ? (
                        <p className="truncate text-sm text-white"><strong>{line.description}</strong>{line.variantName ? ` · ${line.variantName}` : ""}<span className="block text-xs text-white/50">Producto del catálogo{stockEffect ? " · descuenta stock" : ""}</span></p>
                      ) : (
                        <AdminFormField label="Concepto personalizado (no toca stock)">
                          <AdminTextInput placeholder="" title={`Descripción de la línea ${index + 1}`} maxLength={240} value={line.description} onChange={(value) => updateLine(line.key, { description: value })} />
                        </AdminFormField>
                      )}
                    </div>
                    <AdminFormField label="Cant."><AdminTextInput placeholder="" title={`Cantidad de la línea ${index + 1}`} inputMode="numeric" maxLength={6} value={line.quantity} onChange={(value) => updateLine(line.key, { quantity: value.replace(/\D/g, "") })} /></AdminFormField>
                    <AdminFormField label="Precio unit."><AdminTextInput placeholder="" title={`Precio unitario de la línea ${index + 1}`} inputMode="decimal" maxLength={14} value={line.unitPrice} onChange={(value) => updateLine(line.key, { unitPrice: value })} /></AdminFormField>
                    <AdminFormField label="Descuento $"><AdminTextInput placeholder="" title={`Descuento de la línea ${index + 1}`} inputMode="decimal" maxLength={14} value={line.discount} onChange={(value) => updateLine(line.key, { discount: value })} /></AdminFormField>
                    <div className="text-right text-sm">
                      <span className="block text-10px uppercase text-white/45">Subtotal</span>
                      <strong className={totals ? "text-white" : "text-red-200"}>{totals ? formatPrice(totals.totalCents / 100) : "Revisar"}</strong>
                    </div>
                    <AdminSecondaryButton size="sm" aria-label={`Quitar línea ${index + 1}`} onClick={() => { setLines((current) => current.filter((entry) => entry.key !== line.key)); setDirty(true) }}>
                      <Trash2 className="size-4" />
                    </AdminSecondaryButton>
                  </div>
                )
              })}
            </div>
            <AdminSecondaryButton size="sm" onClick={addCustom}><Plus className="size-4" />Agregar concepto personalizado</AdminSecondaryButton>
          </section>
        ) : (
          <section aria-label="Ventas registradas" className="space-y-3">
            <h3 className="text-sm font-black uppercase tracking-widest text-white/60">Ventas registradas sin factura</h3>
            <AdminTextInput title="Buscar venta" placeholder="VE-…, producto, cliente o SKU" icon={<Search className="size-4" />} value={salesSearch} onChange={setSalesSearch} />
            {salesError && <p className="text-xs text-red-200">{salesError}</p>}
            <div className="max-h-80 divide-y divide-white/8 overflow-y-auto">
              {(sales ?? []).map((sale) => (
                <label key={sale.id} className="flex cursor-pointer flex-wrap items-center gap-3 px-1 py-2 text-sm text-white/80">
                  <input
                    type="checkbox"
                    checked={selectedSales.includes(sale.id)}
                    onChange={() => { setSelectedSales((current) => current.includes(sale.id) ? current.filter((id) => id !== sale.id) : [...current, sale.id]); setDirty(true) }}
                  />
                  <strong className="text-white">VE-{sale.sale_number}</strong>
                  <span className="min-w-0 flex-1 truncate">{sale.quantity} × {sale.product_name}{sale.customer_name ? ` · ${sale.customer_name}` : ""}</span>
                  <span className="text-xs text-white/50">{sale.sale_date}</span>
                  <strong className="text-white">{formatPrice(Number(sale.gross_amount))}</strong>
                </label>
              ))}
              {sales && !sales.length && <p className="py-3 text-sm text-white/50">No hay ventas registradas pendientes de factura.</p>}
            </div>
            {selectedSales.length > selectedSaleRows.length && (
              <p className="text-xs text-white/50">Hay {selectedSales.length - selectedSaleRows.length} venta(s) elegida(s) fuera de la búsqueda actual.</p>
            )}
          </section>
        )}

        <AdminFormField label="Notas internas (opcional)">
          <AdminTextarea title="Notas internas" maxLength={1000} value={notes} onChange={touch(setNotes)} className="min-h-20" />
        </AdminFormField>

        {totalChanged && (
          <AdminInfoBlock tone="warning">
            El total calculado por el servidor ({formatPrice(Number(savedTotal))}) no coincide con el de la pantalla. Revisá el detalle y guardá de nuevo.
          </AdminInfoBlock>
        )}
        {error && <p role="alert" className="text-sm text-red-200">{error}</p>}
      </div>
    </AdminModal>

      {confirming && saved && (
        <AdminModal
          open
          compact
          title="Emitir Factura C"
          eyebrow={manualInvoiceCode(saved.invoice_code)}
          description="Se envía a ARCA y no se puede modificar: para corregirla habrá que emitir una nota de crédito."
          onClose={() => !emitting && setConfirming(false)}
          footer={
            <div className="flex justify-end gap-2">
              <AdminSecondaryButton disabled={emitting} onClick={() => setConfirming(false)}>Volver</AdminSecondaryButton>
              <AdminPrimaryButton disabled={emitting} onClick={() => void confirmAndEmit()}>
                {emitting && <LoaderCircle className="size-4 animate-spin" />}
                Confirmar y emitir
              </AdminPrimaryButton>
            </div>
          }
        >
          <ul className="space-y-1.5 text-sm text-white/80">
            <li>Total: <strong className="text-white">{formatPrice(Number(saved.total))}</strong></li>
            <li>Receptor: <strong className="text-white">{saved.receiver_name ?? "Consumidor final"}</strong>{Number(saved.receiver_doc_number) ? ` · ${receiverDocTypeLabel(saved.receiver_doc_type)} ${saved.receiver_doc_number}` : ""}</li>
            <li>
              {saved.sale_mode === "existing_sale"
                ? "Factura ventas ya registradas: no mueve stock."
                : saved.stock_effect === "consume"
                  ? "Registra la venta externa y descuenta los productos del stock (los conceptos personalizados no)."
                  : "Registra la venta externa sin descontar stock."}
            </li>
          </ul>
        </AdminModal>
      )}
    </>
  )
}
