/**
 * Por qué se rechazó una cotización antes de consultar la tarifa. Acompaña a
 * los VALIDATION_ERROR de Andreani y Correo Argentino para no confundir un
 * destino mal cargado o un producto sin medidas con falta de cobertura.
 */
export type QuoteFailureReason = "destination" | "cart" | "product_data" | "packaging"
