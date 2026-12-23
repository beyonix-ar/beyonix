/**
 * Banderas de la etapa 2A, apagadas por defecto. Son variables de servidor
 * (nunca NEXT_PUBLIC_): sólo "true" exacto las enciende.
 *
 * Dependencias: el selector y la barra necesitan la base multitransporte
 * (modalidades y calendario). Pedirlos sin ella no los enciende a medias: la
 * tienda sigue como siempre y Admin informa cuál quedó sin efecto. Así las
 * ocho combinaciones se reducen a cinco comportamientos: 000, 001, 010 y 011
 * equivalen a todo apagado.
 */
export interface StorefrontFlags {
  /** Modalidades por transportista y calendario de cadetería aplicados en la tienda. */
  multicarrier: boolean
  /** Nuevo selector de envío del checkout y su cotización centralizada. */
  checkoutSelector: boolean
  /** Barra de anuncios del Home. */
  announcementBar: boolean
}

const requestedFlags = (env: NodeJS.ProcessEnv): StorefrontFlags => ({
  multicarrier: env.BEYONIX_MULTICARRIER_ENABLED === "true",
  checkoutSelector: env.BEYONIX_CHECKOUT_SELECTOR_ENABLED === "true",
  announcementBar: env.BEYONIX_ANNOUNCEMENT_BAR_ENABLED === "true",
})

/** Banderas EFECTIVAS: las únicas que debe consultar la aplicación. */
export function getStorefrontFlags(env: NodeJS.ProcessEnv = process.env): StorefrontFlags {
  const { multicarrier, checkoutSelector, announcementBar } = requestedFlags(env)
  return { multicarrier, checkoutSelector: multicarrier && checkoutSelector, announcementBar: multicarrier && announcementBar }
}

/** Banderas pedidas que no tienen efecto por faltar la multitransporte (aviso de Admin). */
export function getBlockedStorefrontFlags(env: NodeJS.ProcessEnv = process.env): Array<"checkoutSelector" | "announcementBar"> {
  const requested = requestedFlags(env)
  if (requested.multicarrier) return []
  return (["checkoutSelector", "announcementBar"] as const).filter((flag) => requested[flag])
}
