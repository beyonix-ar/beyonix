"use client"

import { useState } from "react"
import { LoaderCircle } from "lucide-react"

import { supabase } from "@/lib/supabase/client"
import {
  CLASS_C_RECEIVER_VAT_CONDITIONS,
  CONSUMIDOR_FINAL_VAT_CONDITION,
  CONSUMER_FINAL_IDENTIFICATION_THRESHOLD,
  RECEIVER_DOC_TYPE,
  receiverDocTypeLabel,
} from "@/lib/arca/fiscal-receiver"
import {
  AdminFormField,
  AdminInfoBlock,
  AdminModal,
  AdminPrimaryButton,
  AdminSecondaryButton,
  AdminSelect,
  AdminTextInput,
} from "../../components/admin-controls"

export interface FiscalReceiverDraft {
  docType: number | null
  docNumber: number | null
  name: string | null
  vatCondition: number | null
}

const DOC_TYPES = [RECEIVER_DOC_TYPE.cuit, RECEIVER_DOC_TYPE.cuil, RECEIVER_DOC_TYPE.cdi, RECEIVER_DOC_TYPE.dni] as const

/**
 * Admin informa el receptor fiscal (comprador) de una venta antes de emitir
 * su Factura C. El servidor valida (dígito verificador, condición frente al
 * IVA, tope de identificación) y rechaza si ya se pidió número a ARCA.
 */
export function FiscalReceiverDialog({
  orderLabel,
  orderId,
  total,
  initial,
  onClose,
  onSaved,
}: {
  orderLabel: string
  orderId: number
  total: number
  initial: FiscalReceiverDraft | null
  onClose: () => void
  onSaved: () => void
}) {
  const [docType, setDocType] = useState(String(initial?.docType ?? RECEIVER_DOC_TYPE.cuit))
  const [docNumber, setDocNumber] = useState(initial?.docNumber ? String(initial.docNumber) : "")
  const [name, setName] = useState(initial?.name ?? "")
  const [vatCondition, setVatCondition] = useState(String(initial?.vatCondition ?? CONSUMIDOR_FINAL_VAT_CONDITION))
  const [reason, setReason] = useState("")
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")

  const requiresCuit = Number(vatCondition) !== CONSUMIDOR_FINAL_VAT_CONDITION
  const requiresIdentification = total >= CONSUMER_FINAL_IDENTIFICATION_THRESHOLD

  const save = async () => {
    if (saving) return
    setSaving(true)
    setError("")
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession()
      if (!session?.access_token) throw new Error("La sesión administrativa venció.")
      const response = await fetch(`/api/admin/orders/${orderId}/fiscal-receiver`, {
        method: "POST",
        signal: AbortSignal.timeout(20_000),
        headers: { Authorization: `Bearer ${session.access_token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ docType, docNumber, name, vatCondition, reason }),
      })
      const data = (await response.json().catch(() => ({}))) as { error?: string }
      if (!response.ok) throw new Error(data.error || "No se pudieron guardar los datos fiscales.")
      onSaved()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "No se pudieron guardar los datos fiscales.")
    } finally {
      setSaving(false)
    }
  }

  return (
    <AdminModal
      open
      title="Datos fiscales del receptor"
      eyebrow={orderLabel}
      description="Se usan para emitir la Factura C de esta venta y quedan fijos al pedir el comprobante a ARCA."
      onClose={onClose}
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          <AdminSecondaryButton onClick={onClose} disabled={saving}>Cancelar</AdminSecondaryButton>
          <AdminPrimaryButton onClick={() => void save()} disabled={saving}>
            {saving && <LoaderCircle className="size-4 animate-spin" />}
            Guardar datos fiscales
          </AdminPrimaryButton>
        </div>
      }
    >
      <div className="space-y-4">
        {requiresIdentification && (
          <AdminInfoBlock tone="warning">
            El importe alcanza el tope de identificación del consumidor final: informá DNI, CUIL, CDI o CUIT (RG 5866/2026).
          </AdminInfoBlock>
        )}
        <div className="grid gap-4 sm:grid-cols-2">
          <AdminFormField label="Tipo de documento">
            <AdminSelect title="Tipo de documento" value={docType} onChange={setDocType}>
              {DOC_TYPES.map((type) => (
                <option key={type} value={String(type)}>{receiverDocTypeLabel(type)}</option>
              ))}
            </AdminSelect>
          </AdminFormField>
          <AdminFormField label="Número" help={Number(docType) === RECEIVER_DOC_TYPE.dni ? "Sólo números." : "11 dígitos, con o sin guiones."}>
            <AdminTextInput
              title="Número de documento"
              name="bx_fiscal_doc_number"
              autoComplete="off"
              inputMode="numeric"
              maxLength={13}
              placeholder="20123456789"
              value={docNumber}
              onChange={setDocNumber}
            />
          </AdminFormField>
        </div>
        <AdminFormField label="Nombre o razón social">
          <AdminTextInput title="Nombre o razón social" placeholder="Como figura en ARCA" name="bx_fiscal_name" autoComplete="off" maxLength={200} value={name} onChange={setName} />
        </AdminFormField>
        <AdminFormField
          label="Condición frente al IVA"
          help={requiresCuit ? "Esta condición requiere identificar al receptor con CUIT." : undefined}
        >
          <AdminSelect title="Condición frente al IVA" value={vatCondition} onChange={setVatCondition}>
            {Object.entries(CLASS_C_RECEIVER_VAT_CONDITIONS).map(([value, label]) => (
              <option key={value} value={value}>{label}</option>
            ))}
          </AdminSelect>
        </AdminFormField>
        <AdminFormField label="Motivo o fuente de los datos" help="Por ejemplo: solicitado por el cliente por mensaje.">
          <AdminTextInput title="Motivo" placeholder="Fuente de los datos" name="bx_fiscal_reason" autoComplete="off" maxLength={500} value={reason} onChange={setReason} />
        </AdminFormField>
        {error && <p role="alert" className="text-sm text-red-200">{error}</p>}
      </div>
    </AdminModal>
  )
}
