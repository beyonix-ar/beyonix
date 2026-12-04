import type { createAdminClient } from "../supabase/admin.ts"

type AdminClient = Pick<ReturnType<typeof createAdminClient>, "rpc">

export type CustomerAccountDeletionResult =
  | { ok: true }
  | { ok: false; status: 403 | 404 | 409 | 500; error: string }

export const ACCOUNT_FINANCIAL_HOLD_MESSAGE =
  "No podemos eliminar tu cuenta porque tenés una operación de saldo pendiente de resolución. Escribinos para completarla y después vas a poder solicitar la baja."

export const ACCOUNT_CREDIT_BALANCE_MESSAGE =
  "No podemos eliminar tu cuenta porque todavía tenés saldo a favor. Usalo en una compra o escribinos para solicitar su devolución y después vas a poder pedir la baja."

/**
 * Baja de cuenta en una sola transacción (delete_customer_account): verifica
 * obligaciones financieras, desvincula pedidos y borra el usuario. Si la base
 * la rechaza, nada cambia (ni perfil, ni pedidos, ni incidencias).
 */
export async function deleteCustomerAccount(admin: AdminClient, userId: string): Promise<CustomerAccountDeletionResult> {
  const { data, error } = await admin.rpc("delete_customer_account", { p_user_id: userId })

  if (error) {
    // El trigger de auth.users rechaza una obligación registrada en carrera (sin distinguir el motivo).
    if (error.message?.includes("ACCOUNT_HAS_PENDING_FINANCIAL_OBLIGATIONS")) {
      return { ok: false, status: 409, error: ACCOUNT_FINANCIAL_HOLD_MESSAGE }
    }
    console.error("ACCOUNT_DELETE_ERROR", { code: error.code, message: error.message })
    return { ok: false, status: 500, error: "No se pudo eliminar la cuenta. Intentá nuevamente más tarde." }
  }

  switch (data) {
    case "deleted":
      return { ok: true }
    case "financial_operation":
      return { ok: false, status: 409, error: ACCOUNT_FINANCIAL_HOLD_MESSAGE }
    case "credit_balance":
      return { ok: false, status: 409, error: ACCOUNT_CREDIT_BALANCE_MESSAGE }
    case "internal_account":
      return { ok: false, status: 403, error: "Las cuentas internas deben gestionarse desde administración." }
    case "not_found":
      return { ok: false, status: 404, error: "La cuenta ya no existe." }
    default:
      console.error("ACCOUNT_DELETE_UNEXPECTED_RESULT", { result: data })
      return { ok: false, status: 500, error: "No se pudo eliminar la cuenta. Intentá nuevamente más tarde." }
  }
}
