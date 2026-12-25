# Panel único de logística (Etapa 3A.1)

Todo lo de los envíos se administra en **Admin → Logística → Transportistas** (`/admin/logistica/transportistas`).
Configuración sólo conserva un acceso directo.

## Dónde está cada cosa

| Quiero… | Lugar | Se guarda en |
|---|---|---|
| Vender o dejar de vender con Andreani | Transportistas → Andreani | `site_settings.andreani_commercial` |
| Pausar la creación de envíos con Andreani, sin tocar la venta | Transportistas → Andreani → Operaciones | `site_settings.andreani_operations` |
| Vender o dejar de vender con Envío BEYONIX, precio, cobertura, envío gratis | Transportistas → Envío BEYONIX → General | `site_settings.local_delivery` |
| Días, horarios, plazo, feriados, suspensiones | Transportistas → Envío BEYONIX → Días y horarios / Excepciones | `storefront_logistics_config.local_schedule` |
| Modalidades por transportista | Transportistas → cada transportista | `storefront_logistics_config.carriers` |
| Recargo logístico | Transportistas → Precios y promociones de envío | `site_settings.shipping_quote` |
| Bonificación nacional | Transportistas → Precios y promociones de envío | `site_settings.shipping` |
| Tarifario, zonas, embalajes, evidencias de Correo | Transportistas → Correo Argentino | `correo_sim_*` |
| Barra de anuncios | Barra de anuncios | `storefront_logistics_config.announcements` |
| Probar un envío | Simulador de envíos | No guarda nada |

## Qué rige en la tienda

- La venta, el precio, la cobertura, el recargo y la bonificación rigen al guardar, con cualquier combinación de banderas.
- Las modalidades y el calendario necesitan `BEYONIX_MULTICARRIER_ENABLED` y `BEYONIX_CHECKOUT_SELECTOR_ENABLED`;
  la barra, `BEYONIX_ANNOUNCEMENT_BAR_ENABLED`. Sin ellas se guardan y el panel avisa que están pendientes. Las banderas
  no se cambian desde el navegador.
- Correo Argentino es sólo simulación: el servidor rechaza cualquier intento de venderlo.
- El estado de cada tarjeta lo calcula el servidor (`lib/shipping/multicarrier/store-status.ts`).

## Guardados simultáneos

Cada bloque guarda sólo lo suyo e informa la versión que tenía a la vista. Si otra persona guardó antes, la respuesta es
409 y no se pisa nada (`lib/versioned-setting.ts`, `storefront_logistics_save`). Los interruptores de venta son
operaciones aparte que no tocan precio ni cobertura.

- La versión es obligatoria en los bloques de envíos (`shipping`, `shippingQuote`, `shippingCarriers`, `localDelivery`,
  `andreaniCommercial`). Sin ella la respuesta es 428 y no se guarda nada: es lo que recibe una página abierta antes de
  actualizar el sitio. Repetir el mismo guardado (misma persona, mismo valor) responde 200 sin volver a escribir.
- Las modalidades de Andreani y de Correo viven en un mismo documento, pero cada pedido declara su transportista
  (`carrier`) y manda sólo su parte: el servidor la une con lo guardado. En pantalla son dos borradores independientes.
- Las modalidades y el calendario se confirman siempre, también con las banderas apagadas.

## Localidades sin Andreani

El simulador comprueba la dirección con el catálogo postal y, si no responde o no la trae, con el listado oficial de
localidades (Georef). Responde por separado cinco preguntas: si la dirección es coherente, qué zona tarifaria le toca,
si esa tarifa está respaldada por una cotización, si hay entrega efectiva y si está a la venta. La primera es
«Compatible», «Incompatible», «Sin información suficiente» o «Catálogo temporalmente indisponible», y no depende de que el
tarifario tenga ese código postal. Una dirección incompatible no muestra precio.

## Enlaces anteriores

`lib/shipping/multicarrier/panel-places.ts` traduce `/admin/logistica/correo-argentino[?seccion=…]` y las secciones
`cadeteria` y `previa` al lugar nuevo.
