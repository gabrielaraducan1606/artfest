// src/services/orderRefundService.js
//
// Rambursarea unei comenzi plătite CU CARDUL: integrală (Admin, anularea clientului) și pe retur.
// Banii: orderFinance.js (blocare per comandă, operațiuni reluabile, sume citite din Stripe).
// Livrări, ledger, stoc, notificări: orderRefundEffects.js.

import { prisma as defaultPrisma } from "../db.js";
import { stripe as defaultStripe } from "../lib/stripe.js";
import { executeFullRefund } from "./orderFinance.js";
import { alertAdmins, appendAdminNote, applyFullRefund, notifyOrderRefund } from "./orderRefundEffects.js";

const normalizeText = (value = "") =>
  String(value || "").trim();

/**
 * Rambursare INTEGRALĂ. Fără transferuri în Stripe (confirmat) clientul primește toată plata din soldul
 * Artfest; altfel se recuperează întâi sumele de la vânzători. Reapelarea reia doar ce n-a reușit.
 * Întoarce { status, body }; o operațiune oprită are body.error + body.message (motivul exact).
 */
export async function refundCardOrderFully({
  order,
  actor = "admin",
  metaKind = "admin_order_refund",
  source = "ADMIN",
  prisma = defaultPrisma,
  stripe = defaultStripe,
}) {
  if (!order.stripeChargeId) {
    return {
      status: 409,
      body: { error: "card_charge_missing", message: "Comanda nu are o plată Stripe confirmată care să poată fi rambursată." },
    };
  }

  const orderId = String(order.id);
  const result = await executeFullRefund({
    prisma,
    stripe,
    orderId,
    chargeId: String(order.stripeChargeId),
    currency: order.currency,
    source,
    actorId: actor,
    metadata: { kind: metaKind, orderId, orderNumber: String(order.orderNumber || "") },
  });

  if (!result.ok) {
    // la anularea clientului nu e niciun admin pe ecran
    if (source === "CUSTOMER") {
      const reason = result.error === "client_refund_failed" && result.op?.error ? ` Motiv: ${result.op.error}.` : "";
      await alertAdmins({
        prisma, orderId, key: `customer_cancel:${result.error}`, title: "Rambursare neefectuată",
        body: `Clientul a anulat comanda, dar rambursarea de ${Number(order.total || 0).toFixed(2)} ${order.currency || "RON"} nu s-a făcut. ${result.message}${reason}`,
      });
    }
    return {
      status: result.status,
      body: { error: result.error, message: result.message, operationStatus: result.op?.status || null, reversals: result.reversals || [] },
    };
  }

  const { refund, reversals, alreadyRefunded, pending } = result;
  const currency = String(order.currency || "RON").toUpperCase();
  const refundedAmount = result.refundedCents / 100;

  if (refund) {
    try {
      await appendAdminNote({ prisma, orderId, actor, text: `Refund Stripe ${refund.id} — ${refundedAmount.toFixed(2)} ${currency}${pending ? " (în așteptare la Stripe)" : ""}` });
    } catch (error) {
      console.error("[order refund] nota Admin nu a fost salvată:", orderId, error?.message || error);
    }
  }

  const dbReversals = await applyFullRefund({ prisma, orderId });
  const dbReversalNeedsAttention = dbReversals.some((r) => !r.ok);

  // rambursare din Dashboard închisă acum de Admin: clientul nu a fost încă anunțat
  if (refund || result.op.source === "STRIPE_DASHBOARD") await notifyOrderRefund({ prisma, op: result.op, refundId: refund?.id });

  const recovered = reversals.length ? " Sumele transferate vânzătorilor au fost recuperate." : " Nu existau transferuri către vânzători.";
  const message = dbReversalNeedsAttention
    ? "ATENȚIE: banii au fost rambursați, dar actualizarea financiară internă nu s-a finalizat pentru cel puțin o livrare. Apasă din nou: rambursarea nu se repetă."
    : pending
    ? `Rambursarea este înregistrată la Stripe, dar încă în așteptare (de obicei sold Artfest insuficient). Nu e nevoie să o repeți.${recovered}`
    : alreadyRefunded
    ? "Plata era deja rambursată integral clientului. Evidențele comenzii sunt actualizate."
    : `Plata a fost rambursată integral clientului.${recovered}`;

  return {
    status: 200,
    body: {
      ok: true,
      type: "CARD_FULL_REFUND",
      refundId: refund?.id ?? null,
      refundStatus: pending ? "pending" : "succeeded",
      alreadyRefundedByStripe: alreadyRefunded,
      refundedAmount,
      currency,
      reversals,
      dbReversals,
      // banii sunt în regulă; reapelarea reia doar evidențele interne
      dbReversalNeedsAttention,
      message,
    },
  };
}
