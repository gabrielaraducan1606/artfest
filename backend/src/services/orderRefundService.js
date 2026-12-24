// src/services/orderRefundService.js
//
// Rambursarea unei comenzi plătite CU CARDUL: integrală (Admin, anularea clientului) și pe retur.
// Banii: orderFinance.js (blocare per comandă, operațiuni reluabile, sume citite din Stripe).
// Livrări, ledger, stoc, notificări: orderRefundEffects.js.

import { prisma as defaultPrisma } from "../db.js";
import { stripe as defaultStripe } from "../lib/stripe.js";
import { executeFullRefund, executeReturnRefund, LOCK_TX } from "./orderFinance.js";
import { alertAdmins, appendAdminNote, applyFullRefund, notifyOrderRefund } from "./orderRefundEffects.js";
import { loadReturnRefundPlan, paidForReturn, recordReturnRefunds } from "./refundLedger.js";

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

/**
 * Rambursare PARȚIALĂ pentru o comandă plătită cu cardul: doar produsele din retururile primite ale
 * unui colet, la prețul plătit. Transportul nu se rambursează aici. Câte o operațiune Stripe per
 * retur; partea recuperată de la vendor e proporțională cu transferul lui (ca la refundul integral,
 * taxa Stripe nu i se cere înapoi).
 *
 * Reluabil: operațiunile deja făcute se regăsesc în Stripe după metadata.returnRequestId (cheile de
 * idempotență Stripe expiră), iar ledger-ul are un singur REFUND per retur.
 */
export async function refundCardReturns({
  order,
  shipmentId,
  actor = "admin",
  prisma = defaultPrisma,
  stripe = defaultStripe,
}) {
  const refuse = (error, message) => ({ status: 409, body: { error, message } });

  // sumele se stabilesc înainte de a muta bani; aruncă PartialRefundError dacă nu sunt sigure
  const { shipment, sale, done, pending } = await loadReturnRefundPlan(prisma, { shipmentId });
  if (!pending.length) return refuse("already_corrected", "Nu există retururi primite și nerambursate pentru acest colet.");
  if (!order.stripeChargeId) return refuse("card_charge_missing", "Comanda nu are o plată Stripe confirmată care să poată fi rambursată.");
  if (!sale.stripeTransferId) return refuse("vendor_transfers_missing", "Nu am găsit transferul Stripe către vânzător. Rambursarea a fost oprită pentru verificare manuală.");

  const chargeId = String(order.stripeChargeId);
  const transferId = String(sale.stripeTransferId);

  const [charge, transfer, refundList, reversalList, transferSales] = await Promise.all([
    stripe.charges.retrieve(chargeId),
    stripe.transfers.retrieve(transferId),
    stripe.refunds.list({ charge: chargeId, limit: 100 }),
    stripe.transfers.listReversals(transferId, { limit: 100 }),
    prisma.vendorEarningEntry.findMany({ where: { orderId: order.id, type: "SALE", stripeTransferId: transferId } }),
  ]);

  const vendorGrossCents = transferSales.reduce((total, e) => total + Math.round(Number(e.meta?.gross || 0) * 100), 0);
  if (!(vendorGrossCents > 0)) return refuse("vendor_gross_unknown", "Suma încasată de vânzător pentru această comandă nu este cunoscută. Rambursarea parțială se face manual.");

  const ofReturn = (list, id) => (list?.data || []).find((x) => x.metadata?.returnRequestId === id && !["failed", "canceled"].includes(x.status));

  const before = [...done];
  const steps = pending.map((returnRequest) => {
    const amountCents = paidForReturn({ items: shipment.items, returnsBefore: before, returnRequest });
    before.push(returnRequest);
    return {
      returnRequestId: returnRequest.id,
      amountCents,
      reversalCents: Math.round((Number(transfer.amount || 0) * amountCents) / vendorGrossCents),
      refund: ofReturn(refundList, returnRequest.id),
      reversal: ofReturn(reversalList, returnRequest.id),
    };
  });

  const left = (total, used, list) => Number(total || 0) - Number(used || 0) - list.reduce((t, n) => t + n, 0);
  if (
    left(charge.amount, charge.amount_refunded, steps.filter((s) => !s.refund).map((s) => s.amountCents)) < 0 ||
    left(transfer.amount, transfer.amount_reversed, steps.filter((s) => !s.reversal).map((s) => s.reversalCents)) < 0
  ) {
    return refuse("refund_exceeds_payment", "Suma depășește ce a mai rămas de rambursat din plată. Verifică rambursările făcute direct în Stripe.");
  }

  // ca la refundul integral: întâi recuperarea de la vendor, apoi clientul; o operațiune blocată per retur
  for (const step of steps) {
    const metadata = { kind: "return_partial_refund", orderId: String(order.id), shipmentId: String(shipmentId), returnRequestId: step.returnRequestId };
    // rambursat deja (inclusiv de versiunea anterioară): rămâne doar corecția comisionului
    if (!step.amountCents) continue;
    if (step.refund && (step.reversal || !step.reversalCents)) {
      const operation = await prisma.orderRefund.findUnique({ where: { id: `return-${step.returnRequestId}` } });
      // o operațiune întreruptă după ce Stripe a executat-o trebuie închisă, altfel blochează comanda
      if (!operation || operation.status === "SUCCEEDED") continue;
    }
    const executed = await executeReturnRefund({
      prisma, stripe, orderId: String(order.id), charge, currency: order.currency, actorId: actor,
      returnRequestId: step.returnRequestId, transferId, vendorId: String(sale.vendorId || shipment.vendorId),
      amountCents: step.amountCents, reversalCents: step.reversalCents,
      recovered: step.reversal, refunded: step.refund, metadata,
    });
    if (!executed.ok) return { status: executed.status, body: { error: executed.error, message: executed.message } };
    Object.assign(step, { reversal: executed.reversal, refund: executed.refund, isNewRefund: executed.isNewRefund, pending: executed.op.status === "PENDING" });
  }

  const refundedCents = steps.reduce((total, s) => total + Number(s.refund?.amount ?? s.amountCents), 0);
  const currency = String(order.currency || "RON").toUpperCase();
  const result = {
    ok: true,
    type: "CARD_PARTIAL_REFUND",
    shipmentId,
    refundedAmount: refundedCents / 100,
    currency,
    returns: steps.map((s) => ({ returnRequestId: s.returnRequestId, refundId: s.refund?.id || null, reversalId: s.reversal?.id || null })),
  };

  try {
    await prisma.$transaction(async (tx) => {
      await recordReturnRefunds(tx, { shipmentId, onlyReturnIds: steps.map((s) => s.returnRequestId) });

      const notes = steps
        .filter((s) => s.isNewRefund)
        .map((s) => `[${new Date().toISOString()} | ${actor}] Refund parțial Stripe ${s.refund.id} (retur ${s.returnRequestId}) — ${(s.amountCents / 100).toFixed(2)} ${currency}`);
      if (notes.length) {
        const current = await tx.order.findUnique({ where: { id: order.id }, select: { adminNotes: true } });
        await tx.order.update({
          where: { id: order.id },
          data: { adminNotes: [normalizeText(current?.adminNotes), ...notes].filter(Boolean).join("\n") },
        });
      }
    }, LOCK_TX);
  } catch (error) {
    console.error("[refundCardReturns] Stripe OK, ledger neactualizat:", order.id, shipmentId, error);
    return {
      status: 200,
      body: { ...result, dbReversalNeedsAttention: true, message: "Clientul a fost rambursat, dar comisionul nu a fost încă corectat. Apasă din nou: rambursarea nu se repetă." },
    };
  }

  return {
    status: 200,
    body: {
      ...result,
      dbReversalNeedsAttention: false,
      message: steps.some((s) => s.pending)
        ? `Rambursarea de ${(refundedCents / 100).toFixed(2)} ${currency} este înregistrată la Stripe, dar încă în așteptare. Comisionul a fost corectat doar pentru produsele returnate.`
        : `Clientul a primit înapoi ${(refundedCents / 100).toFixed(2)} ${currency} pentru produsele returnate, iar comisionul a fost corectat doar pentru ele.`,
    },
  };
}
