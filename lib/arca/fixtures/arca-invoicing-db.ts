import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { PGlite } from "@electric-sql/pglite"

import type { ArcaEnvironment } from "../environment.ts"
import type { AssociatedVoucherRef, AuthorizedVoucher, FecaeRequest, FecaeResult } from "../wsfe.ts"
import type { ArcaInvoiceGateway } from "../invoice-automation.ts"

// Soporte de tests de la facturación automática: PostgreSQL en memoria con la
// migración REAL (20260927100000) y un ARCA simulado con numeración real.

const root = process.cwd()
const read = (path: string) => readFileSync(join(root, path), "utf8").replace(/\r\n/g, "\n")

export const ENVIRONMENT_ISOLATION_MIGRATION = "supabase/migrations/20260927120000_arca_environment_isolation.sql"
export const AUTO_ACTIVATION_MIGRATION = "supabase/migrations/20261003120000_arca_auto_invoicing_activation.sql"

export const FISCAL_RECEIVER_MIGRATIONS = [
  "supabase/migrations/20261205120000_arca_invoice_fiscal_receiver.sql",
  "supabase/migrations/20261205121000_arca_credit_note_fiscal_receiver.sql",
  "supabase/migrations/20261205122000_arca_pending_fiscal_obligations.sql",
  "supabase/migrations/20261205123000_arca_voucher_email_deliveries.sql",
  "supabase/migrations/20261205124000_arca_invoice_conflict_resolution.sql",
] as const

/**
 * environmentIsolation=false deja la base como estaba ANTES de 20260927120000
 * (para probar el backfill aplicándola después con applyEnvironmentIsolation).
 * fiscalReceiver aplica el receptor fiscal, el panel de obligaciones y la cola
 * de correos (20261205*), como en producción después de esta corrección.
 */
export async function setupInvoicingDb({
  environmentIsolation = true,
  fiscalReceiver = environmentIsolation,
}: { environmentIsolation?: boolean; fiscalReceiver?: boolean } = {}) {
  const db = new PGlite()
  await db.exec(read("lib/arca/fixtures/arca-invoicing-schema.sql"))
  const reproducibility = read("supabase/migrations/20260918110000_inventory_refresh_reproducibility.sql")
  const consumes = reproducibility.match(
    /create or replace function public\.inventory_order_consumes_stock\([\s\S]*?\n\$function\$;/,
  )?.[0]
  assert.ok(consumes, "inventory_order_consumes_stock real")
  await db.exec(consumes)
  await db.exec(read("supabase/migrations/20260927100000_arca_automatic_invoicing.sql"))
  if (environmentIsolation) await applyEnvironmentIsolation(db)
  if (fiscalReceiver) await applyFiscalReceiver(db)
  await db.query("select set_config('request.jwt.claim.role','service_role',false)")
  return db
}

export async function applyEnvironmentIsolation(db: PGlite) {
  await db.exec(read(ENVIRONMENT_ISOLATION_MIGRATION))
}

export async function applyFiscalReceiver(db: PGlite) {
  for (const migration of FISCAL_RECEIVER_MIGRATIONS) await db.exec(read(migration))
}

export async function applyAutoActivation(db: PGlite) {
  await db.exec(read(AUTO_ACTIVATION_MIGRATION))
}

export const INVOICE_OBLIGATION_MIGRATION = "supabase/migrations/20261014100000_invoice_obligation_survives_cancellation.sql"

export async function applyInvoiceObligation(db: PGlite) {
  await db.exec(read(INVOICE_OBLIGATION_MIGRATION))
}

/**
 * Activa el automático como en producción: requiere una Factura C de
 * producción emitida a mano (número 1 del punto de venta) antes del control.
 */
export async function enableAutoInvoicing(db: PGlite, pointOfSale: number, actor = "00000000-0000-4000-8000-000000000001") {
  const manual = await insertOrder(db)
  await confirmOrder(db, manual)
  await db.query(`update ordenes set invoice_status='authorized', invoice_arca_environment='production',
    invoice_cae='CAE-MANUAL', invoice_point=$2, invoice_number=1 where id=$1`, [manual, pointOfSale])
  await db.query(`insert into order_audit_events (order_id, actor_type, action, metadata)
    values ($1,'system','arca_invoice_attempt_started','{"manual": true}'::jsonb)`, [manual])
  await db.query("select * from set_arca_auto_invoicing(true, $1)", [actor])
  // PGlite trunca now() al segundo (el cutoff usa clock_timestamp con ms): la
  // venta posterior se confirma al segundo siguiente, como en la base real.
  await new Promise((resolve) => setTimeout(resolve, 1_100))
  return manual
}

export type OrderSeed = {
  usuario_id?: string | null
  cliente_email?: string | null
  estado?: string
  payment_status?: string | null
  financial_status?: string | null
  payment_method_id?: string
  total?: number
}

export async function insertOrder(db: PGlite, seed: OrderSeed = {}) {
  const { rows } = await db.query<{ id: number }>(
    `insert into ordenes (estado, payment_status, financial_status, payment_method_id, total, usuario_id, cliente_email)
     values ($1, $2, $3, $4, $5, $6, $7) returning id`,
    [
      seed.estado ?? "pendiente",
      seed.payment_status ?? "pending",
      seed.financial_status ?? "pending_payment",
      seed.payment_method_id ?? "mercadopago",
      seed.total ?? 1000,
      seed.usuario_id ?? null,
      seed.cliente_email ?? null,
    ],
  )
  return Number(rows[0].id)
}

/** Confirmación tal como la dejan MP / transferencia / saldo a favor. */
export async function confirmOrder(db: PGlite, id: number, paymentStatus = "approved") {
  await db.query(
    "update ordenes set estado='pagado', payment_status=$2, financial_status='payment_confirmed' where id=$1",
    [id, paymentStatus],
  )
}

export async function loadOrder(db: PGlite, id: number) {
  return (await db.query<Record<string, unknown>>("select * from ordenes where id=$1", [id])).rows[0]
}

/** Cliente con la misma forma que supabase-js (.rpc) sobre PGlite. */
export function rpcClient(db: PGlite, hooks: { beforeRpc?: (name: string) => void } = {}) {
  const signatures: Record<string, string[]> = {
    claim_arca_invoice: ["p_order_id::bigint", "p_lease::interval", "p_manual::boolean"],
    record_arca_invoice_request: ["p_order_id::bigint", "p_point::integer", "p_type::integer", "p_number::bigint", "p_total::numeric", "p_date::text", "p_environment::text", "p_receiver_doc_type::integer", "p_receiver_doc_number::bigint", "p_receiver_name::text", "p_receiver_vat_condition::integer", "p_receiver_source::text"],
    arca_invoice_receiver_inputs: ["p_order_id::bigint"],
    block_arca_invoice_attempt: ["p_order_id::bigint", "p_reason::text", "p_error::text"],
    complete_arca_invoice: ["p_order_id::bigint", "p_point::integer", "p_type::integer", "p_number::bigint", "p_cae::text", "p_cae_due::date", "p_issued_at::timestamptz", "p_reconciled::boolean", "p_environment::text"],
    fail_arca_invoice_attempt: ["p_order_id::bigint", "p_error::text", "p_retry_after::interval", "p_release_request::boolean"],
    resolve_arca_invoice_conflict: ["p_order_id::bigint", "p_actor_id::uuid", "p_action::text", "p_reason::text", "p_expected_number::bigint", "p_evidence::jsonb"],
  }
  return {
    async rpc(name: string, args: Record<string, unknown>) {
      hooks.beforeRpc?.(name)
      const params = signatures[name]
      assert.ok(params, `rpc desconocida ${name}`)
      const values = params.map((param) => args[param.split("::")[0]] ?? null)
      const placeholders = params.map((param, index) => `$${index + 1}::${param.split("::")[1]}`)
      try {
        const { rows } = await db.query(`select * from ${name}(${placeholders.join(", ")})`, values)
        return { data: rows, error: null }
      } catch (error) {
        return { data: null, error: { message: error instanceof Error ? error.message : String(error) } }
      }
    },
  }
}

export class FakeArcaError extends Error {
  readonly definitive: boolean

  constructor(message: string, definitive: boolean) {
    super(message)
    this.definitive = definitive
  }
}

type NextBehavior = "ok" | "down" | "reject" | "lost_after_authorize"

type FakeVoucher = {
  total: number
  /** Receptor informado por ARCA; sembrado a mano sin receptor = 99/0/5 (lo que se enviaba antes). */
  docType?: number
  docNumber?: number
  vatCondition?: number
  cae: string
  caeDue: string
  date: string
  /** Como FECompConsultar: CbtesAsoc de la NC (vacío en una factura). */
  associated?: AssociatedVoucherRef[]
}

/** ARCA simulado: numeración secuencial real por punto de venta y tipo. */
export class FakeArca implements ArcaInvoiceGateway {
  vouchers = new Map<number, FakeVoucher>()
  requests = 0
  /** FECAESolicitar recibidos (para verificar el receptor enviado). */
  requested: FecaeRequest[] = []
  next: NextBehavior[] = []
  down = false
  /** Se ejecuta mientras ARCA "procesa" FECAESolicitar (para intercalar otra operación). */
  beforeRequest: (() => Promise<void>) | null = null
  readonly pointOfSale: number
  /** Cada instancia es UN ambiente ARCA con su propia numeración. */
  readonly environment: ArcaEnvironment

  constructor(pointOfSale = 3, environment: ArcaEnvironment = "homologation") {
    this.pointOfSale = pointOfSale
    this.environment = environment
  }

  private last() {
    return Math.max(0, ...this.vouchers.keys())
  }

  async lastAuthorized(): Promise<number> {
    if (this.down) throw new FakeArcaError("WSFEv1 rechazó FECompUltimoAutorizado: HTTP 503.", false)
    return this.last()
  }

  async consult(_point: number, voucherNumber: number, voucherType: number): Promise<AuthorizedVoucher | null> {
    if (this.down) throw new FakeArcaError("WSFEv1 rechazó FECompConsultar: HTTP 503.", false)
    const voucher = this.vouchers.get(voucherNumber)
    if (!voucher) return null
    return {
      pointOfSale: this.pointOfSale,
      voucherType,
      voucherNumber,
      voucherDate: voucher.date,
      total: voucher.total,
      cae: voucher.cae,
      caeDueDate: voucher.caeDue,
      result: "A",
      docType: voucher.docType ?? 99,
      docNumber: voucher.docNumber ?? 0,
      receiverVatCondition: voucher.vatCondition ?? 5,
      currency: "PES",
      currencyRate: 1,
      associatedVouchers: voucher.associated ?? [],
    }
  }

  async requestCae(request: FecaeRequest): Promise<FecaeResult> {
    this.requests += 1
    const interleaved = this.beforeRequest
    this.beforeRequest = null
    if (interleaved) await interleaved()
    const behavior = this.next.shift() ?? "ok"
    if (this.down || behavior === "down") {
      throw new FakeArcaError("WSFEv1 rechazó FECAESolicitar: HTTP 503.", false)
    }
    if (behavior === "reject") {
      throw new FakeArcaError("ARCA rechazó la solicitud de CAE. 10016: número incorrecto", true)
    }
    if (request.voucherNumber !== this.last() + 1) {
      throw new FakeArcaError(`ARCA rechazó la solicitud de CAE. 10016: se esperaba ${this.last() + 1}`, true)
    }
    const cae = `7${String(request.voucherNumber).padStart(13, "0")}`
    this.requested.push(request)
    this.vouchers.set(request.voucherNumber, {
      total: request.total,
      docType: request.receiver.docType,
      docNumber: request.receiver.docNumber,
      vatCondition: request.receiver.vatCondition,
      cae,
      caeDue: "20261010",
      date: request.voucherDate,
      associated: request.associatedVoucher
        ? [{
            voucherType: request.associatedVoucher.voucherType,
            pointOfSale: request.associatedVoucher.pointOfSale,
            voucherNumber: request.associatedVoucher.voucherNumber,
          }]
        : [],
    })
    if (behavior === "lost_after_authorize") {
      // ARCA autorizó, pero la respuesta nunca llegó al worker.
      throw new FakeArcaError("The operation was aborted due to timeout", false)
    }
    return {
      cae,
      caeDueDate: "20261010",
      voucherNumber: request.voucherNumber,
      voucherDate: request.voucherDate,
      result: "A",
      observations: [],
    }
  }

  isDefinitiveRejection(error: unknown) {
    return error instanceof FakeArcaError && error.definitive
  }

  describeError(error: unknown) {
    return error instanceof Error ? error.message : String(error)
  }
}
