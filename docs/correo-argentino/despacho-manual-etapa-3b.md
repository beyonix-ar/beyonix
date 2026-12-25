# Correo Argentino: preparación del despacho manual (Etapa 3B)

Diseño. Nada de esto está activo ni escribe datos comerciales.

## Qué se reutiliza

| Necesidad | Ya existe |
|---|---|
| Precio cobrado, tarifa base, recargo, redondeo y bonificación | `ordenes.shipping_cost_charged`, `shipping_provider_quote_amount`, `shipping_markup_percent`, `shipping_markup_amount`, `shipping_rounding_amount`, `shipping_benefit_amount` |
| Cotización original y paquete estimado | `ordenes.shipping_estimate` (JSON) |
| Costo real | `ordenes.shipping_cost_real` |
| Número de seguimiento | `ordenes.tracking_number`, `tracking_url` |
| Bultos y preparación | `order_packages` |
| Circuito de MiCorreo: importar, conciliar resultados inciertos y registrar el seguimiento | `lib/correo-argentino/dispatch.ts`, `shipment-import.ts` |
| Historial | eventos del pedido y `audit_logs` |

## Flujo propuesto

1. **Al confirmar el pedido**, el servidor recalcula y congela en `shipping_estimate`: versión y nombre de la tarifa, zona, regla y su origen, medidas, pesos real, volumétrico y facturable, base y recargo. Un cambio posterior de la tarifa no modifica el pedido.
2. **Preparación:** se confirma el paquete real. Si cambia el peso facturable, se avisa; el precio al cliente no se toca.
3. **Carga en MiCorreo:** la hace una persona en la plataforma. BEYONIX muestra los datos para copiar.
4. **Registro:** número de seguimiento, costo real y, si corresponde, la etiqueta descargada. Formulario idempotente, con control de versión y auditoría.
5. **Despacho y entrega:** estados cargados a mano mientras no haya seguimiento automático.
6. **Calibración:** el costo real alimenta «Registrar cotización de MiCorreo» con la referencia del pedido. No cambia la tarifa por sí solo.

El paso 3 debe quedar detrás de una única función de creación de envíos: la API oficial la reemplaza sin tocar pedido, precio ni historial.

## Qué falta para vender

1. Autorización comercial específica de Correo Argentino: un cambio de código revisado (`checkoutStage`) y un interruptor propio, separado de las banderas actuales.
2. Tarifa firmada en el checkout a partir del tarifario propio, con vencimiento y recálculo en el servidor al crear el pedido. Hoy el checkout sólo sabe cotizar Correo por la API de MiCorreo.
3. Guardar la versión de la tarifa y la zona en el pedido.
4. Archivo privado de etiquetas, con permisos y borrado.
5. Una regla sobre entrega real por localidad: la zona no la garantiza. Mínimo: excluir destinos conocidos y un procedimiento para reembolsar o cambiar de transportista.
6. Política para diferencias de costo y para paquetes de más de 10 kg o varios bultos, que hoy no se cotizan.
7. Avisos al cliente y textos legales de plazos: no hay plazos verificados.
8. Más cotizaciones reales, sobre todo en provincias nunca cotizadas.
