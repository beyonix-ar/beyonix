import type { Metadata } from "next"
import Link from "next/link"
import type { LucideIcon } from "lucide-react"
import {
  BadgeDollarSign,
  CheckCircle2,
  Clock3,
  Copyright,
  CreditCard,
  FileCheck2,
  FileText,
  Fingerprint,
  Instagram,
  Landmark,
  LockKeyhole,
  Mail,
  MessageCircleWarning,
  PackageCheck,
  ReceiptText,
  RefreshCcw,
  Scale,
  ShieldCheck,
  ShoppingBag,
  Truck,
  UserRoundCheck,
  Wrench,
} from "lucide-react"

import { BeyonixButton, BeyonixCard, BeyonixIconBox } from "@/components/beyonix-ui"
import {
  AAIP_PERSONAL_DATA_NOTICE,
  BEYONIX_CUSTOMER_SERVICE_AREA,
  BEYONIX_EMAIL,
  BEYONIX_INSTAGRAM_URL,
  BEYONIX_SUPPORT_HOURS_DETAIL,
  CONSUMER_COMPLAINTS_URL,
} from "@/lib/legal-contact"
import {
  getSiteSettings,
} from "@/lib/site-settings"
import { getShippingTermsCopy } from "@/lib/legal/shipping-terms"
import {
  PAYMENT_PROOF_ALLOWED_EXTENSIONS,
  PAYMENT_PROOF_MAX_SIZE,
} from "@/lib/payments/transfer"
import { TRANSPORT_CLAIM_WINDOW_HOURS } from "@/lib/order-claims"
import { DEFAULT_PRODUCT_WARRANTY_MONTHS } from "@/lib/orders/warranty"
import { CHECKOUT_RESERVATION_MINUTES } from "@/lib/cart/checkout-step-reservation"
import { TRANSFER_PAYMENT_EXPIRATION_HOURS } from "@/lib/orders/transfer-expiration"

export const metadata: Metadata = {
  title: "Términos y condiciones | BEYONIX",
  description:
    "Condiciones de compra, pagos, envíos, devoluciones, reclamos, garantías y privacidad de BEYONIX.",
}

export const dynamic = "force-dynamic"

const LAST_UPDATED = "14 de diciembre de 2026"
const PAYMENT_PROOF_MAX_MB = PAYMENT_PROOF_MAX_SIZE / 1024 / 1024

const LEGAL_SECTIONS = [
  { id: "alcance", label: "Alcance y aceptación" },
  { id: "identidad", label: "Identidad y contacto" },
  { id: "cuenta", label: "Cuenta y acceso" },
  { id: "productos", label: "Productos y stock" },
  { id: "precios", label: "Precios y beneficios" },
  { id: "pagos", label: "Pagos y validación" },
  { id: "pedidos", label: "Pedidos y facturación" },
  { id: "envios", label: "Envíos y entrega" },
  { id: "arrepentimiento", label: "Arrepentimiento" },
  { id: "reclamos", label: "Reclamos y soluciones" },
  { id: "garantia", label: "Garantía" },
  { id: "privacidad", label: "Privacidad y seguridad" },
  { id: "propiedad", label: "Propiedad intelectual" },
  { id: "vigencia", label: "Vigencia y normativa" },
]

function LegalSection({
  id,
  number,
  eyebrow,
  title,
  icon: Icon,
  children,
}: {
  id: string
  number: string
  eyebrow: string
  title: string
  icon: LucideIcon
  children: React.ReactNode
}) {
  return (
    <article
      id={id}
      className="beyonix-modal-shell scroll-mt-24 rounded-2xl border border-beyonix-blue-light/16 bg-[linear-gradient(145deg,rgba(8,17,27,0.94),rgba(5,8,12,0.98))] p-5 shadow-[inset_0_1px_0_rgba(255,255,255,0.035),0_24px_60px_rgba(0,0,0,0.22)] sm:p-6 lg:p-7"
    >
      <div className="flex items-start gap-3.5">
        <BeyonixIconBox size="lg" className="beyonix-legal-icon-tile mt-0.5">
          <Icon className="size-5" />
        </BeyonixIconBox>
        <div className="min-w-0">
          <p className="beyonix-terms-eyebrow text-10px font-semibold uppercase tracking-[0.18em] text-beyonix-cyan/80">
            {number} · {eyebrow}
          </p>
          <h2 className="beyonix-modal-title mt-1.5 text-xl font-bold tracking-tight text-white sm:text-2xl">
            {title}
          </h2>
        </div>
      </div>
      <div className="beyonix-modal-body mt-5 space-y-4 text-sm leading-7 text-white/68 sm:text-[15px]">
        {children}
      </div>
    </article>
  )
}

function LegalList({ children }: { children: React.ReactNode }) {
  return <ul className="grid gap-2.5">{children}</ul>
}

function LegalListItem({ children }: { children: React.ReactNode }) {
  return (
    <li className="flex items-start gap-2.5">
      <CheckCircle2 className="mt-1.5 size-3.5 shrink-0 text-beyonix-cyan" />
      <span>{children}</span>
    </li>
  )
}

function KeyFact({
  icon: Icon,
  label,
  value,
  detail,
}: {
  icon: LucideIcon
  label: string
  value: string
  detail: string
}) {
  return (
    <BeyonixCard variant="information" className="p-4">
      <div className="flex items-start gap-3">
        <BeyonixIconBox size="sm" className="beyonix-legal-icon-tile mt-0.5">
          <Icon className="size-4" />
        </BeyonixIconBox>
        <div>
          <p className="beyonix-modal-muted text-9px font-semibold uppercase tracking-[0.16em] text-white/42">
            {label}
          </p>
          <p className="beyonix-modal-title mt-1 text-base font-bold text-white">{value}</p>
          <p className="beyonix-modal-body mt-1 text-xs leading-5 text-white/50">{detail}</p>
        </div>
      </div>
    </BeyonixCard>
  )
}

export default async function TerminosPage() {
  const siteSettings = await getSiteSettings()
  // Misma configuración de Admin que usa la cotización real del envío.
  const shippingTerms = getShippingTermsCopy(siteSettings.shipping)
  const transferDiscountPercent = siteSettings.pricing.transferDiscountPercent

  return (
    <main className="min-h-screen bg-black text-white">
      <section className="relative overflow-hidden bg-beyonix-page border-b border-beyonix-blue-light/14">
        <div className="mx-auto max-w-7xl px-4 pb-12 pt-20 sm:px-6 sm:pb-14 lg:px-8 lg:pb-16 lg:pt-24">
          <div className="max-w-4xl">
            <div className="flex flex-wrap items-center gap-2">
              <span className="beyonix-history-badge inline-flex items-center gap-2 rounded-full border border-beyonix-blue-light/24 bg-beyonix-blue/18 px-3 py-1.5 text-11px font-semibold uppercase tracking-widest text-beyonix-cyan">
                Marco de compra BEYONIX
              </span>
              <span className="rounded-full border border-beyonix-blue-light/18 bg-beyonix-surface px-3 py-1 text-10px font-medium uppercase tracking-[0.14em] text-[var(--beyonix-text-muted)]">
                Actualizado el {LAST_UPDATED}
              </span>
            </div>

            <h1 className="mt-5 max-w-4xl text-4xl font-bold tracking-[-0.035em] text-[var(--beyonix-text-primary)] sm:text-5xl lg:text-6xl">
              Términos y condiciones
            </h1>
            <p className="mt-5 max-w-3xl text-base font-medium leading-7 text-beyonix-sky sm:text-lg sm:leading-8">
              Información clara sobre cómo funciona una compra en BEYONIX: precios, pagos,
              envíos, cancelaciones, devoluciones, reclamos, garantía, privacidad y derechos
              de las personas consumidoras.
            </p>

            <div className="mt-7 flex flex-col gap-2.5 sm:flex-row">
              <BeyonixButton asChild size="lg">
                <a href="#contenido">Consultar las condiciones</a>
              </BeyonixButton>
            </div>
          </div>

          <div className="mt-10 grid gap-3 sm:grid-cols-2 xl:grid-cols-6">
            <KeyFact
              icon={RefreshCcw}
              label="Arrepentimiento"
              value="10 días corridos"
              detail="Desde que recibe el producto o confirma la compra, lo que ocurra último."
            />
            <KeyFact
              icon={MessageCircleWarning}
              label="Daño de transporte"
              value={`${TRANSPORT_CLAIM_WINDOW_HOURS} horas`}
              detail="Canal prioritario con evidencia desde el pedido."
            />
            <KeyFact
              icon={ShieldCheck}
              label="Garantía legal"
              value={`${DEFAULT_PRODUCT_WARRANTY_MONTHS} meses`}
              detail="Para productos nuevos, contados desde la entrega."
            />
            <KeyFact
              icon={BadgeDollarSign}
              label="Transferencia"
              value={transferDiscountPercent > 0 ? `${transferDiscountPercent}% OFF` : "Sin descuento vigente"}
              detail={transferDiscountPercent > 0
                ? "Sobre productos; el envío se calcula por separado."
                : "Si se habilita un descuento, se informa antes de pagar."}
            />
            <KeyFact
              icon={Clock3}
              label="Reserva de stock"
              value={`${CHECKOUT_RESERVATION_MINUTES} minutos`}
              detail="Plazo para pagar con stock garantizado, desde el último paso de la compra."
            />
            <KeyFact
              icon={Truck}
              label="Envío bonificado"
              value={shippingTerms.keyFactValue}
              detail={shippingTerms.keyFactDetail}
            />
          </div>
        </div>
      </section>

      <section id="contenido" className="bg-beyonix-page mx-auto max-w-7xl px-4 py-10 sm:px-6 sm:py-12 lg:px-8 lg:py-16">
        <div className="grid items-start gap-7 lg:grid-cols-[17rem_minmax(0,1fr)] xl:gap-10">
          <aside className="lg:sticky lg:top-30">
            <BeyonixCard variant="information" className="overflow-hidden p-3">
              <div className="border-b border-white/7 px-3 pb-3 pt-2">
                <p className="text-10px font-semibold uppercase tracking-[0.18em] text-beyonix-cyan">
                  Índice del documento
                </p>
                <p className="mt-1 text-xs leading-5 text-white/46">
                  Navegá directamente al tema que necesitás.
                </p>
              </div>
              <nav aria-label="Índice de términos y condiciones" className="mt-2 grid gap-0.5">
                {LEGAL_SECTIONS.map((section, index) => (
                  <a
                    key={section.id}
                    href={`#${section.id}`}
                    className="beyonix-terms-index-link group flex items-center gap-3 rounded-lg px-3 py-2 text-xs font-semibold text-white/58 transition hover:bg-beyonix-blue/22 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-beyonix-blue-light/25"
                  >
                    <span className="beyonix-terms-index-number w-5 text-10px font-semibold text-beyonix-cyan/55 group-hover:text-beyonix-cyan">
                      {String(index + 1).padStart(2, "0")}
                    </span>
                    {section.label}
                  </a>
                ))}
              </nav>
            </BeyonixCard>

            <div className="beyonix-success-note mt-3 rounded-xl border border-emerald-300/16 bg-emerald-400/7 p-4">
              <div className="flex items-start gap-2.5">
                <Scale className="beyonix-success-note-icon mt-0.5 size-4 shrink-0 text-emerald-200" />
                <p className="beyonix-success-note-text text-xs font-medium leading-5 text-emerald-50/72">
                  Ninguna cláusula limita derechos reconocidos por normas de orden público o
                  de defensa del consumidor.
                </p>
              </div>
            </div>
          </aside>

          <div className="min-w-0 space-y-4">
            <LegalSection
              id="alcance"
              number="01"
              eyebrow="Documento contractual"
              title="Alcance y aceptación"
              icon={FileCheck2}
            >
              <p>
                Estos términos regulan el acceso al sitio, la creación de una cuenta y las
                compras realizadas en BEYONIX dentro de la República Argentina. Al
                confirmar una compra, la persona declara haber revisado la descripción del
                producto, el precio, el medio de pago, el tipo de envío y el resumen final.
              </p>
              <p>
                La oferta publicada obliga a BEYONIX mientras se encuentre vigente, con las
                limitaciones de stock, plazo o modalidad que se informen en ella (art. 7 de la Ley
                24.240). La operación queda sujeta a la validación del pago y de los datos
                suministrados. La confirmación del pedido se identifica mediante un código único
                visible en la cuenta y en las comunicaciones asociadas.
              </p>
              <p>
                Si alguna disposición fuera incompatible con una norma obligatoria, prevalecerá
                esa norma sin afectar la validez del resto del documento. Las condiciones
                particulares informadas en una publicación o promoción integran estos términos.
              </p>
            </LegalSection>

            <LegalSection
              id="identidad"
              number="02"
              eyebrow="Canales oficiales"
              title="Identidad comercial y contacto"
              icon={Fingerprint}
            >
              <p>
                BEYONIX es una tienda online de productos tecnológicos y accesorios, con base
                operativa en Rosario, Santa Fe. Los datos fiscales y de facturación propios de
                cada operación constan en el comprobante emitido cuando corresponde.
              </p>
              <div className="grid gap-3 sm:grid-cols-2">
                <a
                  href={`mailto:${BEYONIX_EMAIL}`}
                  className="beyonix-legal-neutral-box flex items-center gap-3 rounded-xl border border-beyonix-blue-light/16 bg-black/20 p-4 transition hover:border-beyonix-blue-light/42"
                >
                  <Mail className="size-5 text-beyonix-cyan" />
                  <span><strong className="block text-sm text-white">Email</strong><span className="text-xs text-white/52">{BEYONIX_EMAIL}</span></span>
                </a>
                <a
                  href={BEYONIX_INSTAGRAM_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="beyonix-legal-neutral-box flex items-center gap-3 rounded-xl border border-beyonix-blue-light/16 bg-black/20 p-4 transition hover:border-beyonix-blue-light/42"
                >
                  <Instagram className="size-5 text-beyonix-cyan" />
                  <span><strong className="block text-sm text-white">Instagram oficial</strong><span className="text-xs text-white/52">@beyonix.ar</span></span>
                </a>
              </div>
              <p>
                El área responsable de la atención de consultas y reclamos es{" "}
                {BEYONIX_CUSTOMER_SERVICE_AREA}, a través del email indicado. Los mensajes pueden enviarse en cualquier
                momento; la atención se realiza{` ${BEYONIX_SUPPORT_HOURS_DETAIL}`} Cuando exista un
                pedido, también se utilizará su conversación interna. BEYONIX nunca solicitará
                contraseñas ni datos completos de tarjetas por email, chat o redes sociales.
              </p>
            </LegalSection>

            <LegalSection
              id="cuenta"
              number="03"
              eyebrow="Uso responsable"
              title="Cuenta, acceso y permisos"
              icon={UserRoundCheck}
            >
              <LegalList>
                <LegalListItem>Los datos de registro, contacto, facturación y entrega deben ser reales, completos y estar actualizados.</LegalListItem>
                <LegalListItem>Las compras deben ser realizadas por personas con capacidad legal para contratar o con autorización de una persona adulta responsable.</LegalListItem>
                <LegalListItem>Cada persona es responsable de mantener la confidencialidad de su contraseña y de cerrar sesión en dispositivos compartidos.</LegalListItem>
                <LegalListItem>La cuenta permite consultar únicamente compras, comprobantes, mensajes, reclamos, beneficios y saldos asociados a su titular.</LegalListItem>
                <LegalListItem>Las funciones administrativas están restringidas a personal autorizado mediante permisos internos y trazabilidad de acciones.</LegalListItem>
                <LegalListItem>No está permitido intentar acceder a información ajena, alterar precios o stock, abusar de promociones, automatizar operaciones maliciosas ni interferir con la seguridad del sitio.</LegalListItem>
              </LegalList>
              <p>
                BEYONIX podrá limitar preventivamente una cuenta ante indicios objetivos de fraude,
                suplantación, uso abusivo o riesgo de seguridad, procurando informar el motivo y
                habilitar un canal de revisión. Esta facultad no afecta derechos derivados de
                compras correctamente confirmadas.
              </p>
            </LegalSection>

            <LegalSection
              id="productos"
              number="04"
              eyebrow="Catálogo"
              title="Productos, variantes y disponibilidad"
              icon={ShoppingBag}
            >
              <p>
                Las publicaciones describen nombre, imágenes, variante, color, características,
                precio y stock disponible. Las imágenes son ilustrativas: pueden existir diferencias
                mínimas de color por iluminación o pantalla, sin alterar las características
                esenciales informadas.
              </p>
              <LegalList>
                <LegalListItem>Los productos se comercializan como 100% nuevos y sin uso.</LegalListItem>
                <LegalListItem>La disponibilidad depende del producto y, cuando exista, de la variante seleccionada.</LegalListItem>
                <LegalListItem>Agregar un artículo al carrito no garantiza su reserva definitiva; el stock vuelve a verificarse al crear la orden.</LegalListItem>
                <LegalListItem>Si por una diferencia excepcional de stock un producto ya no estuviera disponible, BEYONIX lo informará al cliente y buscará cumplir la compra cuando sea posible. Si no lo es, podrá ofrecer una alternativa equivalente, que el cliente puede aceptar o no, o cancelar la compra con el reintegro íntegro de lo pagado.</LegalListItem>
              </LegalList>
              <p>
                Las reseñas y contenidos aportados por usuarios deben ser auténticos y respetuosos.
                Podrán moderarse contenidos ilícitos, ofensivos, falsos, publicitarios o ajenos al
                producto, sin alterar opiniones legítimas sobre la experiencia de compra.
              </p>
            </LegalSection>

            <LegalSection
              id="precios"
              number="05"
              eyebrow="Condiciones comerciales"
              title="Precios, promociones y beneficios"
              icon={BadgeDollarSign}
            >
              <p>
                Los importes se expresan en pesos argentinos (ARS). El precio aplicable es el que
                figura en el resumen final al confirmar la compra. Un cambio posterior del catálogo
                no modifica una operación ya confirmada.
              </p>
              <p>
                El precio publicado de contado puede ser distinto del total a pagar en cuotas. Cuando
                exista esa diferencia, el total aplicable se muestra antes de confirmar la compra, para
                que el cliente pueda revisarlo antes de pagar.
              </p>
              <LegalList>
                <LegalListItem>Las ofertas pueden estar limitadas por tiempo, stock, producto, categoría o alcance informado.</LegalListItem>
                <LegalListItem>Los cupones y el descuento por transferencia no son acumulables sobre el mismo importe, salvo que el cupón indique expresamente lo contrario.</LegalListItem>
                <LegalListItem>El saldo a favor funciona como medio de pago. Puede combinarse con cupones o transferencia cuando esté vigente y asociado a la cuenta.</LegalListItem>
                <LegalListItem>Si una compra combina saldo a favor con transferencia, el descuento por transferencia se calcula únicamente sobre el importe restante de productos efectivamente abonado por transferencia.</LegalListItem>
                <LegalListItem>El costo de envío nunca recibe el descuento por transferencia.</LegalListItem>
                <LegalListItem>Los beneficios asignados a una cuenta son personales, se validan al pagar y pueden tener condiciones o vencimiento visibles antes de utilizarlos.</LegalListItem>
                <LegalListItem>Los errores manifiestos de publicación serán revisados antes de confirmar la operación y nunca habilitan cobros distintos de los aceptados por el cliente.</LegalListItem>
              </LegalList>
              {shippingTerms.bonusNotice && (
                <div className="beyonix-terms-highlight rounded-xl border border-beyonix-blue-light/18 bg-beyonix-blue/10 p-4 text-white/72">
                  <strong className="text-white">Envío bonificado vigente.</strong>{" "}
                  {shippingTerms.bonusNotice}
                </div>
              )}
            </LegalSection>

            <LegalSection
              id="pagos"
              number="06"
              eyebrow="Operación segura"
              title="Métodos de pago y validación"
              icon={CreditCard}
            >
              <div className="grid gap-3 md:grid-cols-2">
                <div className="beyonix-legal-neutral-box rounded-xl border border-white/8 bg-black/22 p-4">
                  <div className="flex items-center gap-2.5"><CreditCard className="size-4 text-beyonix-cyan" /><strong className="text-white">Mercado Pago</strong></div>
                  <p className="mt-2 text-xs leading-6 text-white/58">El pago se procesa en Mercado Pago con los medios que esa plataforma tenga habilitados al momento de pagar (por ejemplo, tarjetas o dinero en cuenta). Mercado Pago y, cuando corresponda, la entidad emisora deciden la aprobación o el rechazo; BEYONIX no interviene en esa decisión ni almacena los datos completos de la tarjeta. Las promociones bancarias son las que Mercado Pago informe antes de confirmar.</p>
                </div>
                <div className="beyonix-legal-neutral-box rounded-xl border border-white/8 bg-black/22 p-4">
                  <div className="flex items-center gap-2.5"><Landmark className="size-4 text-beyonix-cyan" /><strong className="text-white">Transferencia bancaria</strong></div>
                  <p className="mt-2 text-xs leading-6 text-white/58">
                    {transferDiscountPercent > 0
                      ? `Aplica un ${transferDiscountPercent}% de descuento sobre el importe de productos que efectivamente se pague por transferencia.`
                      : "Cuando exista un descuento por transferencia, se informa antes de pagar y aplica sobre el importe de productos que efectivamente se pague por transferencia."}{" "}
                    El envío y otros conceptos se calculan por separado.
                  </p>
                </div>
              </div>
              <p>
                <strong className="font-bold text-white">Pago en cuotas.</strong> BEYONIX puede ofrecer
                pago en cuotas mediante Mercado Pago. La disponibilidad de cuotas está sujeta a las
                condiciones vigentes de Mercado Pago y del medio de pago seleccionado: la cantidad de
                cuotas puede depender del monto, la tarjeta, el emisor y las condiciones de Mercado Pago
                en ese momento. El precio financiado puede ser distinto del precio de contado. Antes de
                confirmar la compra se informan, cuando corresponde, la cantidad de cuotas, el importe
                de cada cuota, el total financiado y la información financiera aplicable.
              </p>
              <p>
                La disponibilidad final del plan se valida nuevamente al momento del pago, y las
                condiciones de financiación pueden cambiar entre la primera consulta y la confirmación.
                Si Mercado Pago informa un cambio relevante, BEYONIX le pide al cliente revisar las
                opciones y confirmar nuevamente. La operación no se crea con condiciones distintas de
                las aceptadas sin esa nueva confirmación.
              </p>
              <p>
                Al llegar al último paso de la compra, BEYONIX reserva el stock de los productos.{" "}
                <strong className="font-bold text-white">
                  El cliente dispone de {CHECKOUT_RESERVATION_MINUTES} minutos desde que se reserva el stock
                  para realizar el pago
                </strong>
                , con cualquier medio de pago. Elegir o cambiar el medio de pago no renueva ese plazo.
              </p>
              <p>
                Vencidos los {CHECKOUT_RESERVATION_MINUTES} minutos, la reserva se libera y el stock deja de
                estar garantizado. Si igualmente se recibe una transferencia, BEYONIX puede detectarla, pero
                la compra queda sujeta a la disponibilidad real de stock en ese momento: si ya no hay
                unidades disponibles, nuestro equipo revisa el pago, se comunica con el cliente y reintegra
                el importe recibido si no puede cumplirse la compra. Un pedido por transferencia sin pago
                acreditado ni comprobante cargado se cancela automáticamente a las{" "}
                {TRANSFER_PAYMENT_EXPIRATION_HOURS} horas de su creación; un pedido de Mercado Pago cuyo
                pago no se completa también se cancela automáticamente. Para enviar un comprobante se aceptan archivos{" "}
                {PAYMENT_PROOF_ALLOWED_EXTENSIONS.map((item) => item.toUpperCase()).join(", ")}
                {` de hasta ${PAYMENT_PROOF_MAX_MB} MB`}.
              </p>
              <p>
                <strong className="font-bold text-white">La carga del comprobante NO equivale a pago confirmado:</strong> BEYONIX verifica importe,
                destino y acreditación antes de aprobarlo. Si fuera rechazado, el estado del pedido
                indicará que debe reemplazarse. Los saldos a favor pueden cubrir total o parcialmente
                una compra cuando estén vigentes y asociados a la cuenta.
              </p>
              <p>
                La validación manual de comprobantes de transferencia se realiza{" "}
                <strong className="font-bold text-white">
                  {BEYONIX_SUPPORT_HOURS_DETAIL.toLocaleLowerCase("es-AR")}
                </strong>{" "}
                Los comprobantes pueden cargarse en cualquier momento y, si se envían fuera de ese horario,
                serán revisados durante la siguiente jornada de atención.
              </p>
              <div className="beyonix-terms-highlight rounded-xl border border-[#49A9E8]/30 bg-[#0D2D43]/45 p-4 text-sm leading-6 text-white/68">
                <strong className="text-white">Origen del saldo a favor.</strong>{" "}
                El cliente no puede cargar saldo por su cuenta ni por ningún medio de pago. El saldo a favor
                sólo se genera por reintegros, devoluciones, cancelaciones u otros créditos otorgados
                directamente por BEYONIX, y queda disponible para aplicarse en compras futuras. Es una
                opción: cuando corresponde devolver dinero, el saldo a favor reemplaza al reintegro sólo
                si el cliente lo acepta.
              </div>
            </LegalSection>

            <LegalSection
              id="pedidos"
              number="07"
              eyebrow="Ciclo de la compra"
              title="Confirmación, cancelación y facturación"
              icon={ReceiptText}
            >
              <LegalList>
                <LegalListItem>El pedido avanza una vez validado el pago o acreditado el saldo a favor aplicable.</LegalListItem>
                <LegalListItem>Antes del despacho, el cliente puede solicitar la cancelación desde el detalle de la compra, siempre que todavía no exista envío creado o movimiento logístico.</LegalListItem>
                <LegalListItem>Si el pago ya fue confirmado, la cancelación genera un reintegro. BEYONIX iniciará la gestión dentro de un máximo de 5 días hábiles desde que la cancelación queda confirmada.</LegalListItem>
                <LegalListItem>BEYONIX emite la factura electrónica de cada compra a consumidor final, disponible desde la cuenta una vez emitida. Si la operación se revierte, se emite la nota de crédito correspondiente.</LegalListItem>
              </LegalList>
              <p>
                El cliente debe proporcionar nombre, DNI, email y domicilio correctos para la
                facturación y el envío. BEYONIX podrá cancelar una orden por falta de pago,
                imposibilidad objetiva de validación o fraude comprobable, restituyendo íntegramente
                cualquier importe cobrado. Si un producto dejara de estar disponible después de la
                compra, se aplica lo indicado en la sección &quot;Productos, variantes y
                disponibilidad&quot;.
              </p>
              <p>
                En &quot;Mis compras&quot; un pedido figura como <strong>rechazado</strong> cuando el pago
                o la operación no pudieron ser aceptados, y como <strong>cancelado</strong> cuando el
                pedido dejó de continuar: por ejemplo, porque venció el plazo para pagar, se canceló el
                intento de pago o la compra se canceló después. Si antes de la cancelación se cobró
                dinero, BEYONIX realizará el reintegro que corresponda; si nunca hubo un cobro, no hay
                dinero que reintegrar.
              </p>
            </LegalSection>

            <LegalSection
              id="envios"
              number="08"
              eyebrow="Logística"
              title="Envíos, seguimiento y recepción"
              icon={Truck}
            >
              <p>
                BEYONIX realiza envíos dentro de la República Argentina mediante operadores
                logísticos. Ante inconvenientes operativos, falta de cobertura o necesidad
                logística, BEYONIX podrá utilizar otro operador de envío. En el checkout pueden
                ofrecerse entrega a domicilio o retiro en sucursal, según cobertura. El costo final
                se informa antes de confirmar el pago.
              </p>
              <LegalList>
                <LegalListItem>El despacho se prepara dentro de un plazo estimado de hasta 48 horas hábiles desde la acreditación del pago, salvo aviso particular o fuerza mayor.</LegalListItem>
                <LegalListItem>El tiempo de tránsito es estimado y depende del destino, la modalidad, la operación del transportista, fines de semana, feriados y eventos de fuerza mayor.</LegalListItem>
                <LegalListItem>Entregar el paquete al transportista no libera a BEYONIX de sus obligaciones frente al cliente: si el envío se pierde, se daña o no llega, BEYONIX gestiona la solución con el cliente.</LegalListItem>
                <LegalListItem>Cuando exista una bonificación de envío, sus condiciones vigentes se informan en esta página y el costo final se muestra antes de pagar.</LegalListItem>
                <LegalListItem>El seguimiento se informa en el detalle del pedido cuando existe número o enlace disponible.</LegalListItem>
                <LegalListItem>El cliente debe revisar destinatario, teléfono, código postal, localidad, provincia, calle, número y referencias antes de pagar.</LegalListItem>
                <LegalListItem>Una visita fallida, un retiro vencido o datos incorrectos pueden generar devolución al remitente y necesidad de coordinar un nuevo despacho.</LegalListItem>
                <LegalListItem>Si el inconveniente se debe a datos incorrectos o incompletos cargados por el cliente, el costo de un nuevo despacho derivado de ese error puede quedar a su cargo; BEYONIX lo informará antes de reenviar.</LegalListItem>
              </LegalList>
              <p>
                Al recibir, se recomienda revisar el embalaje y conservarlo mientras se verifica el
                contenido. Si llega abierto, golpeado, con un producto incorrecto o con unidades
                faltantes, el canal prioritario de transporte está disponible durante las primeras
                {` ${TRANSPORT_CLAIM_WINDOW_HOURS} horas`} desde la entrega. Este plazo operativo
                facilita la prueba frente al transportista y no reduce derechos legales irrenunciables.
              </p>
            </LegalSection>

            <LegalSection
              id="arrepentimiento"
              number="09"
              eyebrow="Compra a distancia"
              title="Derecho de arrepentimiento y devoluciones"
              icon={RefreshCcw}
            >
              <div className="beyonix-legal-neutral-box rounded-xl border border-white/8 bg-black/22 p-4">
                <p className="text-sm font-semibold leading-7 text-white/72">
                  En compras online, el derecho de arrepentimiento puede ejercerse dentro de los 10 días corridos desde la entrega o la celebración del contrato, lo que ocurra último (art. 34 de la Ley 24.240 y art. 1110 del Código Civil y Comercial). Si el plazo vence en un día inhábil, se prorroga al primer día hábil siguiente.
                </p>
              </div>

              <div>
                <h3 className="font-bold text-white">¿Cómo se ejerce?</h3>
                <p className="mt-2">
                  Permite revocar la aceptación de una compra online sin indicar motivo y sin penalidad.
                  Se solicita desde el link &quot;BOTÓN DE ARREPENTIMIENTO&quot;, visible en el pie
                  de las páginas de la tienda, sin iniciar sesión ni registrarse. El número de pedido
                  ayuda a ubicar la compra, pero no es indispensable: alcanza con datos que permitan
                  identificarla. Dentro de las 24 horas siguientes, BEYONIX informa por el mismo medio
                  el código de identificación con el que queda registrado el trámite.
                </p>
                <p className="mt-2">
                  BEYONIX genera la etiqueta de envío a su cargo e indica cómo embalar el
                  producto. La restitución se realiza mediante la entrega del producto por parte del
                  cliente en una sucursal habilitada del operador logístico, con sus accesorios y elementos recibidos.
                  BEYONIX no realiza retiros ni cambios de productos en domicilio. Los gastos de devolución
                  corren por cuenta de BEYONIX. Una vez restituido el producto, se reintegra lo pagado
                  por el medio de pago utilizado o, sólo si el cliente lo acepta expresamente, como saldo
                  a favor; si hubo factura, se emite la nota de crédito correspondiente.
                </p>
              </div>

              <div className="beyonix-legal-neutral-box rounded-xl border border-white/8 bg-black/22 p-4">
                <div className="flex items-start gap-3">
                  <MessageCircleWarning className="mt-0.5 size-4 shrink-0 text-white/44" />
                  <div>
                    <h3 className="font-bold text-white">
                      Excepciones y estado del producto
                    </h3>
                    <p className="mt-2 text-white/64">
                      Según la Disposición 954/2025, el botón no rige en los casos exceptuados por el
                      artículo 1116 del Código Civil y Comercial (por ejemplo, productos confeccionados
                      según las especificaciones del cliente), cuando el producto fue efectivamente
                      utilizado o consumido, cuando la compra tiene fines de reventa o integración en
                      procesos comerciales, ni en productos perecederos.
                    </p>
                    <p className="mt-2 text-white/64">
                      Revisar el producto para conocerlo, como se haría en un comercio, no constituye
                      uso efectivo. Debe devolverse completo, con sus accesorios y elementos recibidos.
                    </p>
                    <p className="mt-3 border-t border-white/8 pt-3 text-white/64">
                      Para coordinar la restitución, BEYONIX identifica la operación y el plazo; el estado del producto se constata al recibirlo.
                    </p>
                  </div>
                </div>
              </div>

              <div>
                <h3 className="font-bold text-white">Cambios por preferencia</h3>
                <p className="mt-2">
                  Los cambios voluntarios por color, modelo o preferencia personal son diferentes al
                  derecho de arrepentimiento y estarán sujetos al estado del producto, disponibilidad
                  de stock y políticas comerciales de BEYONIX. En estos casos, el costo de envío o
                  reenvío queda a cargo del cliente, salvo que BEYONIX indique lo contrario. El producto
                  se devuelve en una sucursal habilitada del operador logístico; no se realizan cambios ni retiros en domicilio.
                </p>
              </div>
            </LegalSection>

            <LegalSection
              id="reclamos"
              number="10"
              eyebrow="Atención posventa"
              title="Reclamos, evidencia y soluciones"
              icon={MessageCircleWarning}
            >
              <p>
                Antes de la entrega, el cliente puede enviar consultas desde el pedido. Después de
                la entrega, puede iniciar un reclamo seleccionando el producto afectado, el motivo y
                una descripción. Las fotos, videos o documentos ayudan a evaluar el caso y pueden
                agregarse mientras la conversación permanezca abierta.
              </p>
              <LegalList>
                <LegalListItem>Daño de transporte, paquete abierto o producto golpeado: aviso prioritario dentro de {TRANSPORT_CLAIM_WINDOW_HOURS} horas.</LegalListItem>
                <LegalListItem>Producto incorrecto, faltante o cantidad menor: identificar los artículos y conservar el embalaje recibido.</LegalListItem>
                <LegalListItem>Falla de funcionamiento: describir síntomas, momento de inicio y pruebas realizadas sin desarmar ni modificar el producto.</LegalListItem>
                <LegalListItem>La conversación y la evidencia permanecen disponibles como historial una vez finalizado el reclamo.</LegalListItem>
              </LegalList>
              <p>
                Según el caso y la normativa aplicable, la resolución puede consistir en reparación,
                cambio de producto, envío de una unidad faltante, reintegro total o parcial, saldo a
                favor, beneficio comercial u otra solución acordada. El saldo a favor o un beneficio
                comercial reemplazan a un reintegro de dinero sólo si el cliente lo acepta. Toda
                negativa debe responder a una evaluación fundada; el cliente conserva sus vías legales
                de reclamo, incluida la{" "}
                <a
                  href={CONSUMER_COMPLAINTS_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="font-semibold text-beyonix-sky underline-offset-4 hover:text-white hover:underline"
                >
                  Ventanilla Federal Única de Reclamos de Defensa del Consumidor
                </a>
                .
              </p>
              <p>
                Cuando corresponda un reintegro, BEYONIX iniciará la gestión dentro de un máximo de
                5 días hábiles. Si el producto debe volver, el plazo se cuenta desde su recepción y,
                cuando corresponda, la inspección necesaria para identificarlo y constatar su estado.
                Esa verificación es logística: no condiciona derechos que la ley reconoce al cliente.
                La acreditación final puede depender del medio de pago, la entidad bancaria, Mercado
                Pago o los ciclos de cierre aplicables.
              </p>
              <p>
                La modalidad de restitución de productos utilizada por BEYONIX es mediante entrega del
                producto por parte del cliente en una sucursal habilitada del operador logístico, utilizando la etiqueta o
                instrucciones provistas por BEYONIX cuando corresponda. BEYONIX informa por el chat cómo
                embalarlo. BEYONIX no realiza retiros ni cambios de productos en domicilio.
              </p>
              <p>
                Entregar el producto en la sucursal no implica que el cliente deba pagar el envío: el
                costo logístico de la devolución lo asume BEYONIX cuando corresponde legalmente o según
                la resolución del caso. Si se resuelve un reemplazo, la nueva unidad se envía al cliente
                por el circuito de envío habitual.
              </p>
            </LegalSection>

            <LegalSection
              id="garantia"
              number="11"
              eyebrow="Protección del producto"
              title="Garantía legal y fallas de origen"
              icon={Wrench}
            >
              <p>
                Todos los productos nuevos vendidos por BEYONIX cuentan con una garantía de
                {` ${DEFAULT_PRODUCT_WARRANTY_MONTHS} meses`} desde su entrega. Es la garantía legal;
                BEYONIX no ofrece una garantía extendida adicional.
              </p>
              <p>
                La garantía alcanza defectos o vicios que afecten la identidad entre lo ofrecido y lo
                entregado o su correcto funcionamiento. No cubre daños causados exclusivamente por
                golpes posteriores, líquidos, conexión eléctrica inadecuada, uso contrario a las
                instrucciones, desgaste normal, desarme, modificación o reparación no autorizada,
                siempre que tales circunstancias sean comprobables y guarden relación con la falla.
              </p>
              <LegalList>
                <LegalListItem>BEYONIX gestiona la garantía frente al cliente durante el plazo indicado.</LegalListItem>
                <LegalListItem>Cuando el producto deba trasladarse para cumplir la garantía legal, el transporte y los seguros correspondientes son a cargo de los responsables de la garantía: BEYONIX genera la etiqueta de envío y el cliente entrega el producto en una sucursal habilitada del operador logístico. No se realizan retiros a domicilio.</LegalListItem>
                <LegalListItem>El tiempo en que el producto esté fuera de uso por la reparación prolonga el plazo de garantía.</LegalListItem>
                <LegalListItem>Si la reparación no resulta satisfactoria, el cliente puede optar por las alternativas del artículo 17 de la Ley 24.240: sustitución por un producto de idénticas características, devolución con reintegro del importe pagado o una quita proporcional del precio.</LegalListItem>
              </LegalList>
            </LegalSection>

            <LegalSection
              id="privacidad"
              number="12"
              eyebrow="Datos personales"
              title="Privacidad, tratamiento y seguridad"
              icon={LockKeyhole}
            >
              <p>
                BEYONIX trata los datos necesarios para registrar cuentas, procesar compras, validar
                pagos, emitir comprobantes, entregar pedidos, brindar soporte, administrar garantías,
                prevenir fraude y cumplir obligaciones legales. Esto puede incluir nombre, email,
                teléfono, DNI, domicilio, historial de pedidos, comprobantes, conversaciones,
                evidencia de reclamos y datos bancarios aportados exclusivamente para reintegros.
              </p>
              <LegalList>
                <LegalListItem>Los pagos con tarjeta se procesan mediante Mercado Pago; BEYONIX no conserva los datos completos de la tarjeta.</LegalListItem>
                <LegalListItem>Para prevenir automatizaciones y abusos en funciones sensibles, como la recuperación de contraseña o el reenvío de la confirmación de email, BEYONIX puede generar una huella técnica irreversible del origen de la solicitud. Esta huella se utiliza únicamente para limitar abusos y no exhibe la dirección IP en texto legible.</LegalListItem>
                <LegalListItem>Los datos indispensables pueden comunicarse a proveedores de infraestructura, autenticación, almacenamiento, email, logística, pagos y facturación —incluidos operadores logísticos, Mercado Pago y ARCA— para cumplir la operación.</LegalListItem>
                <LegalListItem>El sitio utiliza cookies y almacenamiento local o de sesión para autenticación, carrito, seguridad, preferencias y funcionamiento; en producción utiliza analítica para medir el desempeño del sitio.</LegalListItem>
                <LegalListItem>La información se conserva durante los plazos operativos, contractuales, fiscales y legales aplicables, y se protege mediante controles de acceso y permisos por rol.</LegalListItem>
              </LegalList>
              <p>
                El titular puede solicitar acceso a sus datos y, cuando corresponda, su rectificación,
                actualización, confidencialidad o supresión escribiendo a {BEYONIX_EMAIL}. El acceso debe
                atenderse dentro de los 10 días corridos; la rectificación, actualización o supresión,
                dentro de los 5 días hábiles, salvo obligaciones legales de conservación.
              </p>
              <p className="text-xs leading-6 text-white/52">{AAIP_PERSONAL_DATA_NOTICE}</p>
              <Link href="/privacidad" className="inline-flex font-semibold text-beyonix-sky underline-offset-4 hover:text-white hover:underline">
                Consultar la Política de Privacidad completa
              </Link>
            </LegalSection>

            <LegalSection
              id="propiedad"
              number="13"
              eyebrow="Activos de la marca"
              title="Propiedad intelectual y uso del sitio"
              icon={Copyright}
            >
              <p>
                La marca BEYONIX, su identidad visual, logotipos, diseño de interfaz, textos,
                fotografías propias, piezas gráficas, catálogos y código se encuentran protegidos
                por las normas aplicables. Las marcas y materiales de terceros pertenecen a sus
                respectivos titulares y se utilizan con fines identificatorios o comerciales lícitos.
              </p>
              <p>
                No se autoriza copiar, revender, publicar, modificar, extraer de forma automatizada,
                suplantar ni explotar comercialmente estos contenidos sin permiso previo. El acceso
                al sitio no transfiere licencias ni derechos de propiedad intelectual.
              </p>
              <p>
                BEYONIX se reserva el derecho de proteger su marca, corregir errores, actualizar el
                catálogo y adoptar medidas razonables contra usos fraudulentos o técnicamente
                perjudiciales, sin afectar compras confirmadas ni derechos del consumidor.
              </p>
            </LegalSection>

            <LegalSection
              id="vigencia"
              number="14"
              eyebrow="Cierre legal"
              title="Vigencia, cambios y normativa aplicable"
              icon={Scale}
            >
              <p>
                Estos términos rigen desde la fecha de actualización indicada. Las modificaciones
                futuras se publicarán en esta página y se aplicarán a las operaciones posteriores a su
                publicación: no alteran retroactivamente las condiciones aceptadas en una compra
                anterior, salvo que resulten más favorables o sean exigidas por ley.
              </p>
              <p>
                Se aplica la legislación de la República Argentina, especialmente la Ley 24.240 de
                Defensa del Consumidor, el Código Civil y Comercial de la Nación, la Ley 25.326 de
                Protección de los Datos Personales y la normativa vigente sobre comercio electrónico.
                El consumidor puede recurrir a las autoridades y vías de resolución competentes sin
                renunciar a la jurisdicción que legalmente le corresponda.
              </p>
              <p>
                BEYONIX comercializa sus productos para consumidores finales. No se aceptan compras
                destinadas a reventa, integración en procesos comerciales de terceros o uso empresarial
                salvo autorización expresa.
              </p>
              <div className="grid gap-2.5 sm:grid-cols-3">
                <a href="https://www.argentina.gob.ar/normativa/nacional/638/actualizacion" target="_blank" rel="noopener noreferrer" className="beyonix-legal-neutral-box rounded-xl border border-white/8 bg-black/20 p-3 text-xs font-semibold leading-5 text-white/62 transition hover:border-beyonix-blue-light/38 hover:text-white"><FileText className="mb-2 size-4 text-beyonix-cyan" />Ley 24.240<br />Defensa del Consumidor</a>
                <a href="https://www.argentina.gob.ar/normativa/nacional/disposici%C3%B3n-954-2025-417152/texto" target="_blank" rel="noopener noreferrer" className="beyonix-legal-neutral-box rounded-xl border border-white/8 bg-black/20 p-3 text-xs font-semibold leading-5 text-white/62 transition hover:border-beyonix-blue-light/38 hover:text-white"><RefreshCcw className="mb-2 size-4 text-beyonix-cyan" />Disposición 954/2025<br />Arrepentimiento</a>
                <a href="https://www.argentina.gob.ar/normativa/nacional/64790/actualizacion" target="_blank" rel="noopener noreferrer" className="beyonix-legal-neutral-box rounded-xl border border-white/8 bg-black/20 p-3 text-xs font-semibold leading-5 text-white/62 transition hover:border-beyonix-blue-light/38 hover:text-white"><LockKeyhole className="mb-2 size-4 text-beyonix-cyan" />Ley 25.326<br />Datos personales</a>
              </div>
            </LegalSection>

            <section className="beyonix-legal-cta rounded-2xl border border-beyonix-blue-light/18 bg-beyonix-surface p-6 shadow-xl shadow-black/20 sm:p-7">
              <div className="flex flex-col gap-5 sm:flex-row sm:items-center sm:justify-between">
                <div className="max-w-2xl">
                  <p className="text-10px font-semibold uppercase tracking-[0.18em] text-beyonix-cyan">Ayuda y gestión</p>
                  <h2 className="mt-2 text-2xl font-bold text-white">¿Necesitás consultar una condición?</h2>
                  <p className="mt-2 text-sm leading-6 text-white/60">Escribinos indicando tu número de pedido y el email utilizado en la compra. Nunca incluyas contraseñas ni datos completos de tarjetas.</p>
                </div>
                <div className="flex shrink-0 flex-col gap-2 sm:items-end">
                  <BeyonixButton asChild>
                    <a href={`mailto:${BEYONIX_EMAIL}`}><Mail className="size-4" />Contactar a BEYONIX</a>
                  </BeyonixButton>
                  <BeyonixButton asChild variant="secondary">
                    <Link href="/devoluciones"><PackageCheck className="size-4" />Cambios y devoluciones</Link>
                  </BeyonixButton>
                </div>
              </div>
            </section>
          </div>
        </div>
      </section>
    </main>
  )
}
