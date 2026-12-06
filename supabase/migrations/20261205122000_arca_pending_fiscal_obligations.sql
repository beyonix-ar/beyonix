-- Obligaciones fiscales pendientes en Admin (hallazgo P2).
--
-- HUECO: /api/admin/facturacion filtraba estado <> 'cancelado' y excluía los
-- financial_status de cancelación/reintegro. Una venta cobrada y después
-- cancelada conserva su obligación de Factura C (20261014100000 y
-- 20261015180000: la cola y el worker la siguen procesando), pero desaparecía
-- del panel, del contador del menú y de la alerta: nadie la veía si la
-- emisión fallaba o quedaba bloqueada.
--
-- CORRECCIÓN: una única fuente para listado, contador y alertas. Una venta
-- figura mientras no tenga CAE y:
--   * esté en la cola (pending / processing / error), o
--   * tenga un número pedido a ARCA sin conciliar, o
--   * la obligación haya nacido (invoice_queued_at) y siga vigente
--     (order_requires_invoice), aunque el pedido esté cancelado o en reintegro,
--   * o sea una venta pagada anterior a la facturación automática, que el
--     panel ya mostraba (mismo criterio que antes, sin cambios).
-- El estado comercial se informa aparte (activa / cancelada / reintegro):
-- nunca decide si la obligación existe.

begin;

create or replace function public.admin_pending_fiscal_obligations()
returns table (
  id bigint,
  cliente_nombre text,
  cliente_email text,
  total numeric,
  paid_at timestamptz,
  created_at timestamptz,
  estado text,
  payment_status text,
  financial_status text,
  invoice_status text,
  invoice_error text,
  invoice_block_reason text,
  invoice_requested_number bigint,
  invoice_queued_at timestamptz,
  commercial_state text,
  is_test_order boolean,
  fiscal_receiver_doc_type smallint,
  fiscal_receiver_doc_number bigint,
  fiscal_receiver_name text,
  fiscal_receiver_vat_condition smallint
)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;

  return query
    select o.id, o.cliente_nombre::text, o.cliente_email::text, o.total::numeric, o.paid_at, o.created_at,
      o.estado::text, o.payment_status::text, o.financial_status::text,
      o.invoice_status::text, o.invoice_error::text, o.invoice_block_reason::text,
      o.invoice_requested_number, o.invoice_queued_at,
      case
        when coalesce(o.estado, '') = 'cancelado' or o.cancelled_at is not null then 'cancelada'
        when coalesce(o.financial_status, '') in ('cancellation_requested', 'refund_pending', 'refunded', 'cancelled')
          or coalesce(o.payment_status, '') in ('refunded', 'charged_back')
          or o.cancellation_requested_at is not null then 'reintegro'
        else 'activa'
      end,
      o.test_order_at is not null,
      -- Receptor que se va a facturar: corrección de Admin o lo pedido en el checkout.
      coalesce(r.doc_type, o.billing_doc_type), coalesce(r.doc_number, o.billing_doc_number),
      case when r.order_id is not null then r.name else o.billing_name end,
      coalesce(r.vat_condition, o.billing_vat_condition)
    from public.ordenes o
    left join public.order_fiscal_receivers r on r.order_id = o.id
    where o.invoice_cae is null
      and (
        o.invoice_status in ('pending', 'processing', 'error')
        or o.invoice_requested_number is not null
        or (o.invoice_queued_at is not null and public.order_requires_invoice(o))
        or (
          o.invoice_status is null
          and coalesce(o.payment_status, '') in ('confirmed', 'confirmado', 'approved')
          and coalesce(o.estado, '') <> 'cancelado'
          and coalesce(o.financial_status, '') not in ('cancelled', 'cancellation_requested', 'refund_pending', 'refunded')
        )
      )
    order by o.paid_at desc nulls last, o.created_at desc, o.id desc;
end;
$$;

revoke all on function public.admin_pending_fiscal_obligations() from public, anon, authenticated;
grant execute on function public.admin_pending_fiscal_obligations() to service_role;

commit;
