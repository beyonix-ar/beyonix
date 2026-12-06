-- Cancelaciones automáticas que no dependen de ARCA (auditoría ARCA, hallazgo P2).
--
-- Hasta ahora el cron arca-invoices devolvía antes de procesar cancelaciones
-- cuando ARCA estaba apagado, mal configurado o el control automático
-- inactivo. Eso también frenaba cancelaciones cuya obligación fiscal YA está
-- cumplida. Tres grupos:
--
-- 1. Sin comprobante fiscal (cancelada antes de encolar la Factura C): nunca
--    pasa por este worker; la resuelve Admin (reintegro de Mercado Pago o
--    registro de transferencia), sin ARCA. Sin cambios.
-- 2. Con NC C automática YA autorizada (status authorized, creada por el
--    worker, operación cancelacion_antes_despacho): sólo falta finalizarla y
--    reintegrar. No llama a ARCA, así que se toma aunque ARCA o el control
--    estén apagados (p_arca_available = false o control inactivo).
-- 3. Necesita emitir la NC C (o la Factura C todavía falta): sigue exigiendo
--    ARCA disponible y el control activo con su corte. Mientras tanto queda
--    bloqueada y visible en Admin (flujo manual / "Emitir NC").
--
-- El resto de la elegibilidad (retenciones de despacho, lotes, preparación,
-- lease + SKIP LOCKED, backoff) es idéntico a 20261016120000: un único runner
-- por pedido, sin duplicar NC ni reintegros. Las protecciones de Mercado Pago
-- (begin_mercadopago_order_refund, compuerta de mantenimiento) no cambian.

begin;

set local lock_timeout = '5s';

drop function if exists public.claim_auto_cancellation(interval);

create or replace function public.claim_auto_cancellation(
  p_lease interval default interval '5 minutes',
  p_arca_available boolean default true
)
returns setof public.ordenes
language plpgsql
security definer
set search_path = public
as $$
declare v_order public.ordenes%rowtype;
begin
  if auth.role() is distinct from 'service_role' then raise exception 'FORBIDDEN'; end if;
  select * into v_order from public.ordenes o
  where o.estado = 'cancelado' and o.financial_status = 'refund_pending'
    and o.invoice_status = 'authorized' and o.invoice_cae is not null
    and o.invoice_queued_at is not null
    and (
      -- Grupo 3: puede emitir NC C, sólo con ARCA disponible y el control activo.
      (coalesce(p_arca_available, false) and exists (select 1 from public.arca_auto_invoicing_control c
        where c.id = true and c.enabled = true
          and greatest(o.invoice_queued_at, o.cancellation_requested_at, o.cancelled_at, o.refund_pending_at) > c.cutoff_at))
      -- Grupo 2: la NC C automática ya está autorizada; no hace falta ARCA.
      or exists (select 1 from public.order_credit_notes n
        where n.order_id = o.id and n.status = 'authorized' and n.created_by is null
          and n.operation_type = 'cancelacion_antes_despacho' and n.destination = 'external_refund')
    )
    and not exists (select 1 from public.order_cancellation_holds h where h.order_id = o.id)
    and not exists (select 1 from public.dispatch_batch_items i
      where i.order_id = o.id and i.removed_at is null)
    and not public.order_was_prepared_for_dispatch(o.id)
    and o.auto_cancellation_next_attempt_at <= clock_timestamp()
    and (o.auto_cancellation_claimed_until is null or o.auto_cancellation_claimed_until <= clock_timestamp())
  order by o.auto_cancellation_next_attempt_at, o.id
  limit 1 for update of o skip locked;
  if not found then return; end if;
  update public.ordenes set auto_cancellation_claimed_until = clock_timestamp() + p_lease,
    auto_cancellation_attempts = auto_cancellation_attempts + 1
  where id = v_order.id returning * into v_order;
  return next v_order;
end $$;

revoke all on function public.claim_auto_cancellation(interval, boolean) from public, anon, authenticated;
grant execute on function public.claim_auto_cancellation(interval, boolean) to service_role;

notify pgrst, 'reload schema';

commit;
