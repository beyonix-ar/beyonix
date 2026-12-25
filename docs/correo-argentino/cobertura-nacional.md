# Correo Argentino: cotizador nacional propio (Etapa 3A)

Sólo para administración. Correo Argentino no se ofrece en la tienda y las banderas `BEYONIX_*` no lo habilitan: lo impide `checkoutStage: "test_only"` en `lib/shipping/carriers.ts`.

## Fuente de la zonificación

- «Cómo cotizar un envío en MiCorreo», Correo Argentino, enero de 2024: <https://www.correoargentino.com.ar/MiCorreo/public/files/como_cotizar_un_envio_en_mi_correo_version_ene_24.pdf>. SHA-256 `6eaf18f11c30721af49e550f0b75b872ee0693a8dd27b64650936e630c9edd24`.
- Página 6: matriz por provincia (columna de origen Santa Fe). Página 26: mapa del mismo origen.
- La tabla no nombra a CABA; el mapa la muestra en Zona 2 y las cotizaciones reales al 1193 lo confirman.
- No se encontró un documento oficial de zonas posterior. Es una referencia provisional.
- El documento no menciona el divisor 6000 ni un límite de peso. El divisor surge de las cotizaciones propias y sigue siendo una hipótesis.
- Los seis destinos cotizados en diciembre de 2026 (2000, 1193, 5000, 5500, 4400, 9410) coinciden con la matriz.

La matriz asigna una zona. **No informa si Correo entrega en una localidad.**

## Cómo se resuelve la zona

Con cobertura nacional (`document.coverage`), en este orden:

1. Exclusiones: si alguna coincide, no se cotiza.
2. Excepción por código postal (exacto y después el rango más angosto).
3. Excepción por localidad.
4. Mismo código postal que el origen: Zona 1.
5. Provincia.
6. Sin regla: no se cotiza. Nunca se usa Zona 4 por defecto.

Dos reglas distintas en el mismo nivel son un conflicto y no cotizan. Si el origen cambia, la matriz cargada deja de aplicarse (`ORIGIN_NOT_COVERED`) y la versión no se puede publicar.

El servidor comprueba siempre en el catálogo territorial que provincia, localidad y código postal coincidan, aunque el tarifario tenga una regla para ese código: una dirección incompatible no se cotiza. Si faltan datos para comprobarla, sólo se frena cuando la zona depende de la provincia o la localidad; con una regla propia del código postal se cotiza con un aviso. El catálogo es el de Andreani, usado sólo para identificar lugares: su cobertura de entrega no interviene. Si no responde, se cotiza con un aviso.

Las tarifas sin `coverage` resuelven la zona exactamente como antes.

## Exclusiones

Una exclusión sólo se levanta con una acción del administrador que la nombre. Las sugerencias de calibración, «Generar tarifario», «Ampliar cobertura» y «Restaurar» la conservan. Si un cambio la levanta (quitar o reemplazar la regla, elegir una zona para esa provincia o poner vigente una tarifa que no la tiene), el servidor responde 422 con la lista y no guarda nada hasta recibir `confirmedExclusions`. El criterio está en `lib/correo-argentino/simulator/exclusions.ts` y el cambio queda en el historial.

Pasar por «Sin tarifa vigente» no la levanta: al elegir la siguiente se compara contra la última que estuvo vigente, que sale de la auditoría de `correo_sim_settings` (`loadProtectedTariff`). Por eso esas filas de `audit_logs` no se borran: si falta alguna (hay menos que cambios de versión), el servidor no activa ninguna tarifa y registra `CORREO_SIM_HISTORY_INCOMPLETE`, en vez de suponer que nunca hubo una vigente.

## Dónde está cada cosa

| Tema | Archivo |
|---|---|
| Matriz, ampliación, respaldo de cada zona | `lib/correo-argentino/simulator/national-coverage.ts` |
| Resolución de zona | `lib/correo-argentino/simulator/zones.ts` |
| Vista previa, creación, activación, historial | `lib/correo-argentino/simulator/coverage-server.ts` |
| Coherencia de provincia, localidad y código postal | `lib/correo-argentino/simulator/destination-review.ts` |
| Costo real, cobro y bonificación | `lib/correo-argentino/simulator/cost-metrics.ts` |

Los importes no están en ninguno de esos archivos: salen siempre de la tarifa. No hay tablas ni migraciones nuevas; la base guarda el documento completo de cada versión y audita cada cambio.

## Volver atrás

La versión original sigue publicada: «Generar tarifario» la vuelve a activar. Si se vuelve a un código anterior a esta etapa, esa versión del programa ignora `coverage`: las reglas provinciales siguen dando las mismas zonas, pero se pierden la prioridad absoluta de las exclusiones y, al editar un borrador nacional, la marca de cobertura. Antes de volver atrás conviene reactivar la versión original.
