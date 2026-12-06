"use client"

import { Building2, FileText, IdCard } from "lucide-react"

import { GeographicSelect } from "@/components/checkout/geographic-select"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  CLASS_C_RECEIVER_VAT_CONDITIONS,
  isValidCuit,
  type CheckoutBillingInput,
  type CheckoutBillingKind,
} from "@/lib/arca/fiscal-receiver"
import { cn } from "@/lib/utils"

/**
 * Datos de facturación del checkout. El comprobante es siempre Factura C
 * (emisor monotributista): esta sección sólo identifica al receptor. Se valida
 * de nuevo en el servidor (normalizeCheckoutBilling) y en la base.
 */
export interface CheckoutBillingState {
  kind: CheckoutBillingKind
  cuit: string
  name: string
  vatCondition: string
}

export const initialCheckoutBilling: CheckoutBillingState = {
  kind: "consumer_final",
  cuit: "",
  name: "",
  vatCondition: "",
}

export type CheckoutBillingField = "billingCuit" | "billingName" | "billingVatCondition"

export function isCheckoutBillingField(field: string | null): field is CheckoutBillingField {
  return field === "billingCuit" || field === "billingName" || field === "billingVatCondition"
}

const VAT_CONDITION_OPTIONS = Object.entries(CLASS_C_RECEIVER_VAT_CONDITIONS).map(([value, label]) => ({
  value,
  label,
}))

const BILLING_FIELD_MESSAGES: Record<CheckoutBillingField, string> = {
  billingCuit: "Ingresá un CUIT válido de 11 números.",
  billingName: "Ingresá el nombre o la razón social.",
  billingVatCondition: "Seleccioná la condición frente al IVA.",
}

export function getFirstInvalidBillingField(billing: CheckoutBillingState): CheckoutBillingField | null {
  if (billing.kind !== "cuit") return null
  if (!isValidCuit(billing.cuit)) return "billingCuit"
  const name = billing.name.trim()
  if (name.length < 2 || name.length > 200) return "billingName"
  if (CLASS_C_RECEIVER_VAT_CONDITIONS[Number(billing.vatCondition)] === undefined) return "billingVatCondition"
  return null
}

/** Lo que viaja en customer.billing. */
export function toCheckoutBillingPayload(billing: CheckoutBillingState): CheckoutBillingInput {
  if (billing.kind !== "cuit") return { kind: "consumer_final" }
  return {
    kind: "cuit",
    cuit: billing.cuit.replace(/\D/g, ""),
    name: billing.name.trim(),
    vatCondition: Number(billing.vatCondition),
  }
}

const KIND_OPTIONS: Array<{ kind: CheckoutBillingKind; label: string; description: string }> = [
  { kind: "consumer_final", label: "Consumidor final", description: "Con el nombre y DNI de arriba" },
  { kind: "cuit", label: "Factura con CUIT", description: "Para tu actividad o Ganancias" },
]

export function CheckoutBillingSection({
  value,
  onChange,
  invalidField,
  inputClassName,
  kickerClassName,
  dividerClassName,
}: {
  value: CheckoutBillingState
  onChange: (next: CheckoutBillingState) => void
  invalidField: CheckoutBillingField | null
  inputClassName: string
  kickerClassName: string
  dividerClassName: string
}) {
  const invalidClassName = "border-red-400/70 shadow-[0_0_0_2px_rgba(248,113,113,0.1)]"
  const fieldError = (field: CheckoutBillingField) =>
    invalidField === field ? (
      <p id={`${field}-error`} className="text-xs font-semibold text-red-300">
        {BILLING_FIELD_MESSAGES[field]}
      </p>
    ) : null

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-3">
        <p className={kickerClassName}>Datos de facturación</p>
        <span className={dividerClassName} />
      </div>

      <div role="radiogroup" aria-label="Tipo de factura" className="grid gap-2 sm:grid-cols-2">
        {KIND_OPTIONS.map((option) => {
          const selected = value.kind === option.kind
          return (
            <button
              key={option.kind}
              type="button"
              role="radio"
              aria-checked={selected}
              onClick={() => onChange({ ...value, kind: option.kind })}
              className={cn(
                "flex items-center gap-2.5 rounded-lg border px-3 py-2 text-left transition-colors",
                selected
                  ? "border-beyonix-blue-light/65 bg-beyonix-blue/20"
                  : "border-beyonix-blue-light/18 hover:border-beyonix-blue-light/35",
              )}
            >
              <span
                aria-hidden="true"
                className={cn(
                  "flex size-3.5 shrink-0 items-center justify-center rounded-full border",
                  selected ? "border-[#4f8cc9]" : "border-white/35",
                )}
              >
                {selected && <span className="size-1.5 rounded-full bg-[#4f8cc9]" />}
              </span>
              <span className="min-w-0">
                <span className="block font-heading text-sm font-semibold text-white">{option.label}</span>
                <span className="block text-11px text-white/50">{option.description}</span>
              </span>
            </button>
          )
        })}
      </div>

      {value.kind === "cuit" && (
        <div className="grid gap-x-3 gap-y-2.5 sm:grid-cols-2">
          <div className="space-y-0.5">
            <Label htmlFor="billingCuit" className="text-white/75">
              <IdCard aria-hidden="true" className="size-3.5 text-[#4f8cc9]/65" />
              CUIT *
            </Label>
            <Input
              id="billingCuit"
              name="billingCuit"
              type="tel"
              inputMode="numeric"
              autoComplete="off"
              placeholder="20-12345678-9"
              maxLength={13}
              className={cn(inputClassName, invalidField === "billingCuit" && invalidClassName)}
              value={value.cuit}
              onChange={(event) => onChange({ ...value, cuit: event.target.value.replace(/[^\d-]/g, "") })}
              aria-invalid={invalidField === "billingCuit"}
              aria-describedby={invalidField === "billingCuit" ? "billingCuit-error" : undefined}
            />
            {fieldError("billingCuit")}
          </div>
          <div className="space-y-0.5">
            <Label htmlFor="billingName" className="text-white/75">
              <Building2 aria-hidden="true" className="size-3.5 text-[#4f8cc9]/65" />
              Nombre o razón social *
            </Label>
            <Input
              id="billingName"
              name="billingName"
              autoComplete="organization"
              maxLength={200}
              className={cn(inputClassName, invalidField === "billingName" && invalidClassName)}
              value={value.name}
              onChange={(event) => onChange({ ...value, name: event.target.value })}
              aria-invalid={invalidField === "billingName"}
              aria-describedby={invalidField === "billingName" ? "billingName-error" : undefined}
            />
            {fieldError("billingName")}
          </div>
          <div className="space-y-0.5 sm:col-span-2">
            <Label htmlFor="billingVatCondition" className="text-white/75">
              <FileText aria-hidden="true" className="size-3.5 text-[#4f8cc9]/65" />
              Condición frente al IVA *
            </Label>
            <GeographicSelect
              id="billingVatCondition"
              value={value.vatCondition}
              options={VAT_CONDITION_OPTIONS}
              onChange={(vatCondition) => onChange({ ...value, vatCondition })}
              placeholder="Seleccioná la condición"
              ariaLabel="Seleccionar condición frente al IVA"
              searchable={false}
              invalid={invalidField === "billingVatCondition"}
              describedBy={invalidField === "billingVatCondition" ? "billingVatCondition-error" : undefined}
            />
            {fieldError("billingVatCondition")}
          </div>
          <p className="text-11px text-white/45 sm:col-span-2">
            BEYONIX emite Factura C (monotributo). El total de la compra no cambia.
          </p>
        </div>
      )}
    </div>
  )
}
