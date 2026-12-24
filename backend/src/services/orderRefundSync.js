// src/services/orderRefundSync.js
//
// Evenimentele Stripe despre rambursări (charge.refunded, refund.created / updated / failed). Starea se
// recitește din Stripe, deci ordinea și repetarea evenimentelor nu contează. NU mută bani: confirmă
// operațiunile noastre și înregistrează rambursările făcute direct din Stripe Dashboard.

import { findOrderCancelAwbBlock, AWB_PRE_HANDOVER_STATUSES } from "../couriers/awb/activeAwbGuard.js";
import { blockRefund, executeFullRefund, LOCK_TX, lockOrder, refundBlockMessage, ownRefund, refundFailureReason, refundOperationStatus, settleRefund } from "./orderFinance.js";
import { alertAdmins, alertRefundFailed, appendAdminNote, applyFullRefund, notifyOrderRefund, openShipments } from "./orderRefundEffects.js";
import { isLiveRefund, listChargeRefunds, refundableCents } from "./orderStripeState.js";
import { recordRefundFeeCosts, safely } from "./vendorCosts.js";

export const REFUND_EVENTS = new Set(["charge.refunded", "charge.refund.updated", "refund.created", "refund.updated", "refund.failed"]);

const CLIENT_ALREADY_PAID = ["vendor_recovery_needed", "manual_close_needed"];

/** Id-ul plății din obiectul evenimentului (charge sau refund). */
export const chargeIdOfRefundEvent = (object) =>
  object?.object === "charge" ? object.id : (typeof object?.charge === "string" ? object.charge : object?.charge?.id) || null;

async function findOrderOfCharge(prisma, charge) {
  const include = { shipments: true };
  const order = await prisma.order.findFirst({ where: { stripeChargeId: charge.id }, include });
  if (order) return order;
  // plată pe comandă anulată (nu devine PAID) sau rambursată înainte de procesarea plății
  const operation = await prisma.orderRefund.findFirst({ where: { stripeChargeId: charge.id } });
  const id = operation?.orderId || (charge.metadata?.kind === "order_payment" ? charge.metadata.orderId : null);
  return id ? prisma.order.findUnique({ where: { id }, include }) : null;
}

/** Ce spune Stripe acum despre o operațiune a noastră; null = nimic de schimbat. */
function nextStatus(op, charge, refunds) {
  const status = refundOperationStatus({ op, charge, refunds });
  if (!status || status === op.status) return null;
  if (op.status === "PENDING") return status;
  if (op.status === "SUCCEEDED") return status === "FAILED" ? status : null;
  // încercare în curs sau nereușită: un eșec citit aici poate fi al unei încercări mai vechi
  const open = op.status === "REFUNDING" || (op.status === "BLOCKED" && ["client_refund_failed", "refund_outcome_unknown"].includes(op.blockCode));
  return open && status !== "FAILED" ? status : null;
}

async function recordPartialRefund({ prisma, order, charge, refund }) {
  const created = await recordPartialRefundRow({ prisma, order, charge, refund });
  if (created) {
    const op = await prisma.orderRefund.findFirst({ where: { stripeRefundId: refund.id }, select: { id: true } });
    if (op) await safely("costul rambursării parțiale", () => recordRefundFeeCosts({ prisma, orderRefundId: op.id }));
  }
  return created;
}

async function recordPartialRefundRow({ prisma, order, charge, refund }) {
  return prisma.$transaction(async (tx) => {
    await lockOrder(tx, order.id);
    if (await tx.orderRefund.findFirst({ where: { stripeRefundId: refund.id } })) return false;
    await tx.orderRefund.create({
      data: {
        orderId: order.id,
        stripeChargeId: charge.id,
        stripeRefundId: refund.id,
        idempotencyKey: `stripe-dashboard-${refund.id}`,
        scope: "PARTIAL",
        source: "STRIPE_DASHBOARD",
        status: !refund.status || refund.status === "succeeded" ? "SUCCEEDED" : "PENDING",
        amountCents: Number(refund.amount),
        currency: String(charge.currency || order.currency || "RON").toUpperCase(),
        updatedAt: new Date(),
      },
    });
    return true;
  }, LOCK_TX);
}

/** Avansurile comenzilor ramburs nu au operațiune proprie: un eșec la bancă trebuie totuși văzut de Admin. */
async function alertFailedDepositRefunds({ prisma, stripe, charge, order }) {
  if (!order && charge.metadata?.kind !== "deposit_payment") return;
  for (const refund of (await listChargeRefunds(stripe, charge.id)).filter((r) => !isLiveRefund(r))) {
    const orderId = order?.id || refund.metadata?.orderId || charge.metadata.orderId;
    if (orderId) await alertRefundFailed({ prisma, orderId, refundId: refund.id, amountCents: refund.amount, currency: charge.currency, reason: refundFailureReason(refund) });
  }
}

export async function syncOrderRefunds({ prisma, stripe, chargeId }) {
  const charge = await stripe.charges.retrieve(chargeId);
  const order = await findOrderOfCharge(prisma, charge);
  if (!order || String(order.paymentMethod).toUpperCase() !== "CARD") {
    await alertFailedDepositRefunds({ prisma, stripe, charge, order });
    return { handled: false };
  }

  const orderId = order.id;
  const refunds = await listChargeRefunds(stripe, charge.id);
  const operations = await prisma.orderRefund.findMany({ where: { orderId, stripeChargeId: charge.id, status: { notIn: ["FAILED", "CANCELLED"] } } });

  for (const [i, op] of operations.entries()) {
    const own = ownRefund(op, refunds);
    const status = nextStatus(op, charge, refunds);
    if (status) operations[i] = await settleRefund(prisma, op, status, own);

    // mesajele se trimit o singură dată per rambursare și stare, deci se pot cere la fiecare eveniment:
    // dacă backendul a căzut între salvare și trimitere, evenimentul reluat le completează
    const failed = own && !isLiveRefund(own);
    if (failed) {
      await alertRefundFailed({ prisma, orderId, refundId: own.id, amountCents: own.amount, currency: op.currency, reason: refundFailureReason(own) });
    }
    if (op.scope === "FULL" && (op.source !== "STRIPE_DASHBOARD" || failed)) {
      await notifyOrderRefund({ prisma, op: operations[i], refundId: own?.id, late: op.source === "WEBHOOK" });
    }
  }

  // rambursări fără operațiune la noi: Dashboard sau versiunea anterioară a platformei
  const known = new Set(operations.map((op) => op.stripeRefundId));
  const external = refunds.filter((r) => isLiveRefund(r) && !known.has(r.id) && !r.metadata?.refundOperationId && !r.metadata?.returnRequestId);
  let recorded = false;

  if (external.length && refundableCents(charge, refunds) <= 0) {
    const done = operations.some(
      (op) => op.scope === "FULL" && (["PENDING", "SUCCEEDED"].includes(op.status) || (op.status === "BLOCKED" && CLIENT_ALREADY_PAID.includes(op.blockCode)))
    );
    if (!done) {
      const result = await executeFullRefund({ prisma, stripe, orderId, chargeId: charge.id, currency: order.currency, source: "STRIPE_DASHBOARD", mode: "sync" });
      // fără operațiune salvată: Stripe retrimite evenimentul și se reia
      if (!result.ok && !result.op) throw new Error(`refund_sync_failed:${result.error}`);
      if (!result.ok) await alertAdmins({ prisma, orderId, key: result.error, body: result.message });
      let op = result.op;
      // legată de rambursarea din Stripe, ca un eșec ulterior la bancă să fie recunoscut
      if (!op.stripeRefundId && (result.ok || CLIENT_ALREADY_PAID.includes(op.blockCode))) {
        op = await prisma.orderRefund.update({ where: { id: op.id }, data: { stripeRefundId: external[0].id, updatedAt: new Date() } });
      }
      operations.push(op);
      recorded = true;
    }
  } else {
    for (const refund of external) {
      if (!(await recordPartialRefund({ prisma, order, charge, refund }))) continue;
      const amount = `${(Number(refund.amount) / 100).toFixed(2)} ${String(charge.currency).toUpperCase()}`;
      await appendAdminNote({ prisma, orderId, actor: "Stripe", text: `Rambursare parțială din Stripe Dashboard ${refund.id}: ${amount}. Comanda, stocul și suma vânzătorului nu s-au modificat.` });
      await alertAdmins({
        prisma,
        orderId,
        key: `partial:${refund.id}`,
        body: `O rambursare parțială de ${amount} a fost făcută direct din Stripe. Comanda rămâne activă, iar suma transferată vânzătorului nu s-a recuperat automat.`,
      });
    }
  }

  let full = operations.find((op) => op.scope === "FULL" && ["PENDING", "SUCCEEDED"].includes(op.status));
  // plata primită pe o comandă deja anulată: orderPaymentGuards.js lasă livrările neatinse
  if (!full || full.source === "WEBHOOK") return { handled: true, operation: full || null };

  if (full.source === "STRIPE_DASHBOARD") {
    const fresh = await prisma.order.findUnique({ where: { id: orderId }, include: { shipments: true } });
    const open = openShipments(fresh.shipments);
    const shipped = open.some((s) => !AWB_PRE_HANDOVER_STATUSES.has(s.status));
    if (shipped || (open.length && (await findOrderCancelAwbBlock(prisma, fresh.shipments, { audience: "admin" })))) {
      full = await blockRefund(prisma, full, "manual_close_needed");
      await alertAdmins({ prisma, orderId, key: "manual_close_needed", body: refundBlockMessage("manual_close_needed") });
      return { handled: true, operation: full };
    }
  }

  const results = await applyFullRefund({ prisma, orderId });
  if (recorded) {
    await appendAdminNote({ prisma, orderId, actor: "Stripe", text: `Rambursare integrală făcută direct din Stripe Dashboard: ${(full.amountCents / 100).toFixed(2)} ${full.currency}.` });
  }
  if (results.some((r) => !r.ok && r.error !== "ambiguous_shipment_for_transfer_entry" && r.error !== "no_shipment_for_transfer_entry")) {
    throw new Error("refund_effects_incomplete");
  }
  // rambursările din Dashboard se anunță abia după ce comanda e închisă
  if (full.source === "STRIPE_DASHBOARD") await notifyOrderRefund({ prisma, op: full });
  return { handled: true, operation: full };
}
