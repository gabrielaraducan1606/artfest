// src/services/orderRefundEffects.js
//
// Ce se schimbă în Artfest după o rambursare INTEGRALĂ confirmată sau acceptată de Stripe: livrări,
// ledger (comision, influencer, referral), stoc, statusul comenzii și notificări. Fără apeluri Stripe.
// Totul e idempotent: se poate relua oricând, pe fiecare livrare separat.

import {
  ensureRefundLedgerEntry,
  ensureInfluencerRefundLedgerEntry,
  ensureVendorReferralRefundLedgerEntry,
} from "../routes/vendorOrdersRoutes.js";
import { AWB_PRE_HANDOVER_STATUSES } from "../couriers/awb/activeAwbGuard.js";
import { LOCK_TX, lockOrder } from "./orderFinance.js";
import { restoreStockFromItems } from "./stockRestore.js";

const CLOSED_STATUSES = ["REFUSED", "RETURNED"];
const isOutbound = (shipment) => String(shipment.direction || "OUTBOUND") !== "RETURN";

/** Livrările comenzii care nu sunt încă anulate / returnate. */
export const openShipments = (shipments = []) => shipments.filter((s) => isOutbound(s) && !CLOSED_STATUSES.includes(s.status));

/**
 * DELIVERED -> RETURNED, orice altceva -> REFUSED. Stocul se restaurează doar pentru coletele nepredate
 * curierului: marfa plecată revine în stoc prin fluxul de retur, după ce ajunge la vânzător.
 * O livrare eșuată nu le oprește pe celelalte; apare în rezultat cu ok: false și se reia.
 */
export async function applyFullRefund({ prisma, orderId }) {
  const order = await prisma.order.findUnique({ where: { id: orderId }, include: { shipments: { include: { items: true } } } });
  const shipments = (order?.shipments || []).filter(isOutbound);
  const sales = await prisma.vendorEarningEntry.findMany({ where: { orderId, type: "SALE" } });
  // SALE creat la plată de codul vechi: nu spune cărei livrări îi aparține
  const unassigned = (vendorId) => sales.some((e) => String(e.vendorId) === String(vendorId) && !e.shipmentId && e.stripeTransferId);

  const results = [];
  const statuses = [];

  for (const shipment of shipments) {
    const base = { shipmentId: String(shipment.id), vendorId: String(shipment.vendorId) };
    const ambiguous =
      unassigned(shipment.vendorId) &&
      shipments.filter((s) => s.vendorId === shipment.vendorId).length > 1 &&
      !sales.some((e) => e.shipmentId === shipment.id);

    try {
      const status = await prisma.$transaction(async (tx) => {
        await lockOrder(tx, orderId);
        const current = await tx.shipment.findUnique({ where: { id: shipment.id }, select: { status: true, cancelReason: true } });
        let next = current.status;

        if (!CLOSED_STATUSES.includes(current.status)) {
          next = current.status === "DELIVERED" ? "RETURNED" : "REFUSED";
          await tx.shipment.update({
            where: { id: shipment.id },
            data:
              next === "RETURNED"
                ? { status: next, returnedAt: new Date(), refusedAt: null }
                : {
                    status: next,
                    refusedAt: new Date(),
                    deliveredAt: null,
                    returnedAt: null,
                    cancelReason: current.cancelReason || "Rambursat de admin (card)",
                  },
          });
          if (AWB_PRE_HANDOVER_STATUSES.has(current.status) && shipment.items?.length) await restoreStockFromItems(tx, shipment.items);
        }

        if (!ambiguous) {
          await ensureRefundLedgerEntry({ vendorId: base.vendorId, shipmentId: base.shipmentId, db: tx, includePaymentTimeSale: true });
          await ensureInfluencerRefundLedgerEntry({ shipmentId: base.shipmentId, db: tx });
          await ensureVendorReferralRefundLedgerEntry({ shipmentId: base.shipmentId, db: tx });
        }
        return next;
      }, LOCK_TX);
      statuses.push(status);
      results.push(ambiguous ? { ...base, status, ok: false, error: "ambiguous_shipment_for_transfer_entry" } : { ...base, status, ok: true });
    } catch (error) {
      console.error("[order refund] livrarea nu a fost actualizată:", orderId, shipment.id, error);
      results.push({ ...base, ok: false, error: error?.message || "db_reversal_failed" });
    }
  }

  for (const entry of sales) {
    if (entry.stripeTransferId && !shipments.some((s) => String(s.vendorId) === String(entry.vendorId))) {
      results.push({ shipmentId: null, vendorId: String(entry.vendorId), ok: false, error: "no_shipment_for_transfer_entry" });
    }
  }

  // nimic livrat: comanda e anulată; o comandă livrată și rambursată rămâne „Returnată” prin livrări
  if (order && order.status !== "CANCELLED" && statuses.length === shipments.length && statuses.length && statuses.every((s) => s === "REFUSED")) {
    await prisma.order.update({ where: { id: orderId }, data: { status: "CANCELLED" } });
  }

  return results;
}

export async function appendAdminNote({ prisma, orderId, actor, text }) {
  const current = await prisma.order.findUnique({ where: { id: orderId }, select: { adminNotes: true } });
  const line = `[${new Date().toISOString()} | ${actor}] ${text}`;
  await prisma.order.update({
    where: { id: orderId },
    data: { adminNotes: [String(current?.adminNotes || "").trim(), line].filter(Boolean).join("\n") },
  });
}

const quietly = async (label, task) => {
  try {
    await task();
  } catch (error) {
    console.error(`[order refund] ${label}:`, error?.message || error);
  }
};

const lei = (cents, currency) => `${(Number(cents) / 100).toFixed(2)} ${String(currency || "RON").toUpperCase()}`;

/** Ce i se poate spune clientului despre o rambursare integrală: "pending" | "succeeded" | "failed" | null. */
const clientRefundState = (op) =>
  op?.status === "SUCCEEDED" ? "succeeded"
  : op?.status === "PENDING" ? "pending"
  : op?.status === "BLOCKED" && op.blockCode === "client_refund_failed" ? "failed"
  : null;

const CLIENT_NOTICES = {
  pending: (amount) => ["Rambursare în curs", `Am inițiat rambursarea sumei de ${amount}. Te anunțăm când este confirmată.`],
  succeeded: (amount) => ["Plată rambursată", `Rambursarea sumei de ${amount} a fost confirmată. Banii ajung pe cardul folosit la plată, în funcție de bancă.`],
  failed: (amount) => ["Rambursare nefinalizată", `Rambursarea sumei de ${amount} nu a putut fi finalizată. Echipa Artfest verifică situația și te contactează.`],
};

/**
 * Anunță clientul (email + cont) despre starea REALĂ a rambursării integrale și, o singură dată, vânzătorii.
 * Se apelează după fiecare eveniment: un mesaj pentru fiecare rambursare și stare. `late` = plată ajunsă
 * după anularea comenzii. Non-blocant: banii sunt deja mutați.
 */
export async function notifyOrderRefund({ prisma, op, refundId = null, late = false }) {
  const orderId = op.orderId;
  let order;
  await quietly("citirea comenzii pentru notificări", async () => {
    // cererea și webhookul pot anunța în paralel: contează starea de acum, nu cea citită la început
    op = await prisma.orderRefund.findUnique({ where: { id: op.id } });
    order = await prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true, orderNumber: true, userId: true, currency: true, customerName: true, customerEmail: true, shippingAddress: true, salesChannel: true,
        user: { select: { email: true } }, shipments: { select: { vendorId: true, direction: true } },
      },
    });
  });
  const state = clientRefundState(op);
  if (!order || !state) return;

  const { createUserNotification, createVendorNotification } = await import("./notifications.js");
  const number = order.orderNumber || order.id;
  const key = refundId || op.stripeRefundId || op.id;
  const meta = { kind: "order_refunded", orderId, state };

  await quietly("emailul clientului", async () => {
    // cont șters între timp: emailul anonimizat nu există, dar clientul trebuie anunțat la adresa de pe comandă
    const to = [order.user?.email, order.customerEmail, order.shippingAddress?.email].find((email) => email && !email.endsWith("@deleted.local"));
    // site propriu: identitatea magazinului (buyerBrand); marketplace / comenzi vechi: Artfest, neschimbat
    const brand = await (await import("./storefront/buyerBrand.js")).buyerBrand(order, { db: prisma });
    if (to) await (await import("../lib/mailer.js")).sendOrderRefundEmail({ to, order, state, late, amountCents: op.amountCents, refundKey: key, userId: order.userId || null, brand });
  });
  if (order.userId) {
    const [title, body] = CLIENT_NOTICES[state](lei(op.amountCents, order.currency));
    await quietly("notificarea clientului", () =>
      createUserNotification(order.userId, {
        dedupeKey: `order_refund:${key}:${state}`,
        type: "system",
        title: `${title} - comanda ${number}`,
        body,
        link: `/comenzile-mele?order=${encodeURIComponent(orderId)}`,
        meta,
      })
    );
  }
  if (late || state === "failed") return;
  for (const vendorId of new Set((order.shipments || []).filter(isOutbound).map((s) => s.vendorId))) {
    await quietly("notificarea vânzătorului", () =>
      createVendorNotification(vendorId, {
        dedupeKey: `order_refunded:${orderId}:${vendorId}`,
        type: "system",
        title: `Comanda ${number} se rambursează`,
        body: "Plata se returnează clientului. Nu expedia produsele; dacă au plecat deja, contactează echipa Artfest.",
        link: "/vendor/orders",
        meta: { kind: "order_refunded", orderId },
      })
    );
  }
}

/** Rambursarea clientului a eșuat în Stripe. Doar avertizare: nicio plată nu pornește automat. */
export const alertRefundFailed = ({ prisma, orderId, refundId, amountCents, currency, reason }) =>
  alertAdmins({
    prisma,
    orderId,
    key: `refund_failed:${refundId}`,
    title: "Rambursare eșuată",
    body: `Rambursarea de ${lei(amountCents, currency)} (${refundId}) a eșuat. Motiv: ${reason}. Clientul NU a primit banii. Nu pornește automat altă plată: deschide comanda și decide dacă reiei rambursarea sau returnezi banii pe altă cale.`,
  });

/** O problemă financiară apărută fără ca un admin să fie pe ecran (webhook). O notificare per admin și `key`. */
export async function alertAdmins({ prisma, orderId, key, body, title = "Plata necesită verificare" }) {
  await quietly("alerta pentru Admin", async () => {
    const { createUserNotification } = await import("./notifications.js");
    const order = await prisma.order.findUnique({ where: { id: orderId }, select: { orderNumber: true } });
    const number = order?.orderNumber || orderId;
    const admins = await prisma.user.findMany({ where: { role: "ADMIN", status: "ACTIVE" }, select: { id: true }, take: 50 });
    for (const admin of admins) {
      await createUserNotification(admin.id, {
        dedupeKey: `order_finance:${orderId}:${key}:${admin.id}`,
        type: "system",
        title: `${title} - comanda ${number}`,
        body,
        link: `/admin?tab=orders&q=${encodeURIComponent(number)}`,
        meta: { kind: "order_finance_issue", orderId, key },
      });
    }
  });
}
