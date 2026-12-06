-- Resolución administrativa de conflictos de conciliación ARCA
-- (auditoría ARCA, hallazgo P2 "recuperación administrativa").
--
-- Una Factura C bloqueada con invoice_block_reason = 'reconciliation_conflict'
-- tiene un número pedido (invoice_requested_number) que ARCA tiene autorizado
-- con otros datos, o del que no informa lo suficiente. Hasta ahora sólo se
-- resolvía editando la base. resolve_arca_invoice_conflict es el único camino:
--
-- * La evidencia la obtiene el SERVIDOR consultando ARCA en el momento
--   (FECompUltimoAutorizado + FECompConsultar del número pedido); Admin no la
--   escribe. Esta función vuelve a validarla: la aplicación no puede adoptar ni
--   liberar con evidencia que no lo justifique.
-- * adopt: ARCA autorizó ESE número con los mismos datos duros (punto de venta,
--   tipo, número, fecha, moneda, cotización, importe) e informa EXPLÍCITAMENTE
--   el mismo receptor (DocTipo y DocNro; 99/0 explícito para el consumidor final
--   anónimo). Sin receptor informado no se adopta. Se guarda el CAE con
--   complete_arca_invoice (idéntico al camino normal).
-- * release: ARCA confirma que el número NO se autorizó (último autorizado
--   menor) o que lo ocupa OTRO comprobante (importe, fecha o receptor
--   distintos). Se libera la reserva y la venta vuelve a la cola para pedir un
--   número nuevo. Con un punto de venta exclusivo de BEYONIX el segundo caso no
--   debería ocurrir: si ocurre, hay que revisar quién más emite en ese punto.
-- * Cualquier otra situación (otro ambiente, ARCA sin datos, respuesta
--   inconsistente) conserva el bloqueo.
-- * Motivo obligatorio, sólo Admin/Super Admin, bloqueo de fila, comprobación
--   del número esperado (concurrencia) y evento de auditoría con la evidencia.

begin;

create or replace function public.resolve_arca_invoice_conflict(
  p_order_id bigint,
  p_actor_id uuid,
  p_action text,
  p_reason text,
  p_expected_number bigint,
  p_evidence jsonb
)
returns public.ordenes
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order public.ordenes%rowtype;
  v_role text;
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
  v_found boolean := coalesce((p_evidence ->> 'found')::boolean, false);
  v_last bigint := (p_evidence ->> 'lastAuthorized')::bigint;
  v_doc_type integer := (p_evidence ->> 'docType')::integer;
  v_doc_number bigint := (p_evidence ->> 'docNumber')::bigint;
  v_vat integer := (p_evidence ->> 'vatCondition')::integer;
  v_total numeric := (p_evidence ->> 'total')::numeric;
  v_rate numeric := (p_evidence ->> 'currencyRate')::numeric;
  v_expected_doc_type integer;
  v_expected_doc_number bigint;
  v_expected_vat integer;
  v_currency text := nullif(btrim(coalesce(p_evidence ->> 'currency', '')), '');
  v_hard_present boolean := false;
  v_hard_differs boolean := false;
  v_doc_differs boolean := false;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;
  select rol into v_role from public.profiles where id = p_actor_id;
  if coalesce(v_role, '') not in ('admin', 'super_admin') then
    raise exception 'INVOICE_CONFLICT_ACTOR_FORBIDDEN';
  end if;
  if p_action is null or p_action not in ('adopt', 'release') then
    raise exception 'INVOICE_CONFLICT_ACTION_INVALID';
  end if;
  if v_reason is null or length(v_reason) < 10 then
    raise exception 'INVOICE_CONFLICT_REASON_REQUIRED';
  end if;
  if p_evidence is null or jsonb_typeof(p_evidence) <> 'object' or v_last is null
     or jsonb_typeof(p_evidence -> 'found') is distinct from 'boolean' then
    raise exception 'INVOICE_CONFLICT_EVIDENCE_REQUIRED';
  end if;

  select * into v_order from public.ordenes where id = p_order_id for update;
  if not found then raise exception 'ORDER_NOT_FOUND'; end if;
  if v_order.invoice_cae is not null then raise exception 'INVOICE_ALREADY_AUTHORIZED'; end if;
  if v_order.invoice_status = 'processing' then raise exception 'INVOICE_PROCESSING_IN_PROGRESS'; end if;
  if v_order.invoice_block_reason is distinct from 'reconciliation_conflict'
     or v_order.invoice_requested_number is null then
    raise exception 'INVOICE_CONFLICT_NOT_FOUND';
  end if;
  -- Otro Admin (o el worker) ya cambió el pedido: no se actúa sobre otro número.
  if v_order.invoice_requested_number is distinct from p_expected_number then
    raise exception 'INVOICE_CONFLICT_STALE';
  end if;
  if (p_evidence ->> 'environment') is distinct from v_order.invoice_arca_environment then
    raise exception 'INVOICE_CONFLICT_EVIDENCE_INSUFFICIENT';
  end if;

  -- Receptor con el que se pidió el número (sin captura: 99/0/Consumidor Final).
  v_expected_doc_type := coalesce(v_order.invoice_receiver_doc_type, 99);
  v_expected_doc_number := coalesce(v_order.invoice_receiver_doc_number, 0);
  v_expected_vat := coalesce(v_order.invoice_receiver_vat_condition, 5);

  if v_found then
    -- Una respuesta de ARCA sobre otro comprobante no es evidencia de éste.
    if (p_evidence ->> 'point')::integer is distinct from v_order.invoice_requested_point
       or (p_evidence ->> 'type')::integer is distinct from coalesce(v_order.invoice_requested_type, 11)
       or (p_evidence ->> 'number')::bigint is distinct from v_order.invoice_requested_number
       or v_last < v_order.invoice_requested_number then
      raise exception 'INVOICE_CONFLICT_EVIDENCE_INSUFFICIENT';
    end if;
    -- NULL nunca supera una validación: cada resultado es TRUE o FALSE
    -- explícito. Un dato obligatorio ausente no es una diferencia (no libera)
    -- ni una coincidencia (no adopta).
    v_hard_present := (p_evidence ->> 'date') is not null and v_order.invoice_requested_date is not null
      and v_total is not null and v_order.invoice_requested_total is not null
      and v_currency is not null;
    v_hard_differs := coalesce((p_evidence ->> 'date') <> v_order.invoice_requested_date, false)
      or coalesce(round(v_total, 2) <> round(v_order.invoice_requested_total, 2), false)
      or coalesce(v_currency <> 'PES', false)
      or coalesce(v_rate <> 1, false);
    v_doc_differs := coalesce(v_doc_type <> v_expected_doc_type or v_doc_number <> v_expected_doc_number, false)
      and v_doc_type is not null and v_doc_number is not null;
  end if;

  if p_action = 'adopt' then
    -- El receptor debe venir EXPLÍCITO en la evidencia (también 99/0 para el
    -- consumidor final anónimo): un DocTipo/DocNro ausente nunca se toma como
    -- 99/0 y no alcanza para adoptar.
    -- Se adopta sólo si la condición completa es TRUE (NULL o FALSE = bloqueo).
    if (v_found and v_hard_present and not v_hard_differs and not v_doc_differs
            and v_doc_type is not null and v_doc_number is not null
            and coalesce(btrim(p_evidence ->> 'cae'), '') <> '' and (p_evidence ->> 'caeDue') is not null
            and (p_evidence ->> 'result') is not distinct from 'A'
            and (v_vat is null or v_vat = v_expected_vat)) is not true then
      raise exception 'INVOICE_CONFLICT_EVIDENCE_INSUFFICIENT';
    end if;
    perform public.complete_arca_invoice(
      p_order_id, v_order.invoice_requested_point, v_order.invoice_requested_type,
      v_order.invoice_requested_number, btrim(p_evidence ->> 'cae'), (p_evidence ->> 'caeDue')::date,
      -- Mismo criterio que el camino normal: mediodía de Argentina del día del comprobante.
      (to_char(to_date(p_evidence ->> 'date', 'YYYYMMDD'), 'YYYY-MM-DD') || 'T12:00:00-03:00')::timestamptz,
      true, v_order.invoice_arca_environment);
    update public.ordenes set invoice_block_reason = null where id = p_order_id returning * into v_order;
  else
    -- Sólo con evidencia de que el número no es de esta venta.
    if ((not v_found and v_last < v_order.invoice_requested_number)
        or (v_found and (v_hard_differs or v_doc_differs))) is not true then
      raise exception 'INVOICE_CONFLICT_EVIDENCE_INSUFFICIENT';
    end if;
    update public.ordenes
    set invoice_status = 'error',
        invoice_block_reason = null,
        invoice_error = 'Conflicto de conciliación resuelto por Admin: se pedirá un número nuevo.',
        invoice_next_attempt_at = clock_timestamp(),
        invoice_processing_started_at = null,
        invoice_requested_point = null,
        invoice_requested_type = null,
        invoice_requested_number = null,
        invoice_requested_total = null,
        invoice_requested_date = null,
        invoice_requested_at = null,
        invoice_arca_environment = case when invoice_number is null then null else invoice_arca_environment end
    where id = p_order_id
    returning * into v_order;
  end if;

  insert into public.order_audit_events (order_id, actor_type, actor_id, action, previous_status, new_status, metadata)
  values (p_order_id, 'admin', p_actor_id,
    case when p_action = 'adopt' then 'arca_invoice_conflict_adopted' else 'arca_invoice_conflict_released' end,
    'error', v_order.invoice_status,
    jsonb_build_object('requestedNumber', p_expected_number, 'reason', left(v_reason, 500), 'evidence', p_evidence));
  return v_order;
end;
$$;

revoke all on function public.resolve_arca_invoice_conflict(bigint, uuid, text, text, bigint, jsonb) from public, anon, authenticated;
grant execute on function public.resolve_arca_invoice_conflict(bigint, uuid, text, text, bigint, jsonb) to service_role;

commit;
