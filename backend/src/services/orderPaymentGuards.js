// src/services/orderPaymentGuards.js
//
// Plata CARD a unei comenzi care între timp a fost ANULATĂ.
//
// Scenariu: clientul deschide Stripe Checkout, comanda este anulată (client,
// admin sau vendor) înainte de finalizarea plății, apoi clientul plătește.
// Înainte, handleOrderPaymentIntentSucceeded marca comanda ca PAID (deși era
// CANCELLED), transfera banii vendorilor și crea SALE/comision.
//
// Regula: pe o comandă CANCELLED, sau care are măcar o livrare OUTBOUND
// REFUSED/RETURNED, plata NU se procesează (fără PAID, fără transfer, fără
// SALE); PaymentIntent-ul încasat se rambursează integral Clientului.
// Statusurile Order/Shipment rămân cele anulate.
//
// Regula de blocare stă în orderPaymentBlock.js, rambursarea în orderFinance.js.

import { prisma as defaultPrisma } from "../db.js";
import { stripe as defaultStripe } from "../lib/stripe.js";
import { executeFullRefund } from "./orderFinance.js";

export { getOrderPaymentBlockReason } from "./orderPaymentBlock.js";

async function appendOrderAdminNote({ prisma, orderId, text }) {
  try {
    const current = await prisma.order.findUnique({
      where: { id: orderId },
      select: { adminNotes: true },
    });

    const line = `[${new Date().toISOString()} | webhook] ${text}`;
    const old = String(current?.adminNotes || "").trim();

    await prisma.order.update({
      where: { id: orderId },
      data: { adminNotes: old ? `${old}\n${line}` : line },
    });
  } catch (error) {
    // Urma de audit nu trebuie să blocheze rambursarea deja făcută.
    console.error(
      "[order payment] adminNotes update failed:",
      orderId,
      error?.message || error
    );
  }
}

/*
 * Rambursează integral plata încasată pe o comandă anulată.
 *
 * Idempotent și reluabil (orderFinance.js): operațiunea e salvată înainte de apelul Stripe, iar suma
 * rămasă se citește din Stripe.
 *
 * Dacă în Stripe există deja transferuri către vendori (procesare parțială anterioară), NU facem un
 * refund simplu: aruncăm eroare -> evenimentul rămâne FAILED, iar Admin reia prin
 * POST /api/admin/orders/:id/refund (care recuperează întâi transferurile).
 */
export async function refundBlockedOrderPayment({
  order,
  paymentIntent,
  chargeId,
  reason,
  prisma = defaultPrisma,
  stripe = defaultStripe,
}) {
  const orderId = String(order.id);

  const result = await executeFullRefund({
    prisma,
    stripe,
    orderId,
    chargeId: String(chargeId),
    currency: order.currency,
    source: "WEBHOOK",
    mode: "platform_only",
    metadata: {
      kind: "order_payment_blocked_order",
      orderId,
      paymentIntentId: String(paymentIntent.id),
      reason: String(reason),
    },
  });

  if (!result.ok) {
    throw new Error(
      result.error === "vendor_recovery_needed"
        ? "order_payment_blocked_with_existing_transfers"
        : `order_blocked_refund_failed:${result.error}`
    );
  }
  if (!result.refund) {
    return { refunded: false, alreadyRefunded: true, amountCents: 0 };
  }

  const { refund, refundedCents: remaining } = result;

  await appendOrderAdminNote({
    prisma,
    orderId,
    text: `Plată CARD primită pe comandă/livrare anulată (${reason}) - ${result.pending ? "rambursare automată în așteptare" : "rambursată automat"}: ${(
      remaining / 100
    ).toFixed(2)} ${String(order.currency || "RON").toUpperCase()} (refund ${
      refund.id
    }, PaymentIntent ${paymentIntent.id}).`,
  });

  // modulul e importat de multe rute de comenzi: efectele se încarcă la nevoie
  const { notifyOrderRefund } = await import("./orderRefundEffects.js");
  await notifyOrderRefund({ prisma, op: result.op, refundId: refund.id, late: true });

  return {
    refunded: true,
    alreadyRefunded: false,
    refundId: refund.id,
    amountCents: remaining,
  };
}
