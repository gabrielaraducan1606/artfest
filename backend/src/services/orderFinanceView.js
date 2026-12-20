// src/services/orderFinanceView.js
//
// Datele financiare ale comenzilor CARD pentru Admin. DOAR citiri: nu mută bani și nu scrie nimic.
//   - loadOrderFinance: situația unei comenzi, cu sumele reale din Stripe;
//   - listOrderFinanceIssues: plățile neprelucrate complet, după datele din Neon.

import { findOrderCancelAwbBlock } from "../couriers/awb/activeAwbGuard.js";
import { isVendorStripeReady, VENDOR_STRIPE_STATUS_SELECT } from "../payments/vendorStripeStatus.js";
import {
  ACTIVE_REFUND_STATUSES, chargeErrorCode, inspectTransfers, isStale, OPEN_TRANSFER_STATUSES, refundBlockMessage, RUNNING_REFUND_STATUSES,
} from "./orderFinance.js";
import { REFUNDED_BEFORE } from "./orderPaymentBlock.js";
import { openShipments } from "./orderRefundEffects.js";
import { isLiveRefund, listChargeRefunds, refundableCents } from "./orderStripeState.js";

const sum = (rows, pick) => rows.reduce((total, row) => total + Number(pick(row) || 0), 0);

/** Facturi emise pentru o comandă rambursată sau anulată. Doar avertizare: storno se face manual. */
async function loadStorno(prisma, order, hasRefund) {
  if (!hasRefund && !(order.status === "CANCELLED" && order.paidAt)) return { required: false, invoices: [] };
  const rows = await prisma.invoice.findMany({
    where: { orderId: order.id, status: { notIn: ["CANCELLED", "DRAFT"] } },
    select: { id: true, series: true, number: true, totalGross: true },
  });
  const invoices = rows.filter((i) => Number(i.totalGross) > 0).map((i) => [i.series, i.number].filter(Boolean).join(" "));
  if (order.invoiceNumber && !invoices.some((i) => i.includes(order.invoiceNumber))) invoices.push(order.invoiceNumber);
  // o factură negativă = storno deja înregistrat
  return { required: invoices.length > 0 && !rows.some((i) => Number(i.totalGross) < 0), invoices };
}

/** Motivul + transferurile de verificat, ca Adminul să le poată găsi în Stripe. */
function ambiguousReason(inspected) {
  const ids = [...new Set(inspected.issues.map((issue) => issue.transferId).filter(Boolean))];
  const shown = ids.slice(0, 5).join(", ") + (ids.length > 5 ? ` și încă ${ids.length - 5}` : "");
  return refundBlockMessage("transfers_ambiguous") + (ids.length ? ` De verificat: ${shown}.` : "");
}

export async function loadOrderFinance({ prisma, stripe, orderId }) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { shipments: { include: { vendor: { select: { id: true, displayName: true, stripeAccountId: true } } } } },
  });
  if (!order || String(order.paymentMethod).toUpperCase() !== "CARD") return null;

  const operations = await prisma.orderRefund.findMany({ where: { orderId }, orderBy: { createdAt: "desc" } });
  const current = operations.find((op) => ACTIVE_REFUND_STATUSES.includes(op.status)) || operations[0] || null;
  const operation = current && {
    status: current.status,
    scope: current.scope,
    source: current.source,
    amountCents: current.amountCents,
    startedAt: current.createdAt,
    updatedAt: current.updatedAt,
    reason: ["BLOCKED", "FAILED"].includes(current.status)
      ? refundBlockMessage(current.blockCode) + (current.blockCode === "client_refund_failed" && current.error ? ` Motiv: ${current.error}.` : "")
      : null,
  };
  // plata pe o comandă anulată nu devine PAID, dar are operațiunea de rambursare
  const chargeId = order.stripeChargeId || current?.stripeChargeId;
  if (!chargeId) return { paid: false, operation, storno: await loadStorno(prisma, order, false) };

  let charge;
  let refunds;
  try {
    charge = await stripe.charges.retrieve(chargeId);
    refunds = await listChargeRefunds(stripe, chargeId);
  } catch (error) {
    console.error("[order finance] Stripe indisponibil:", orderId, error?.message || error);
    return {
      paid: true, available: false, operation, canRefund: false,
      blockReason: refundBlockMessage(chargeErrorCode(error)),
      storno: await loadStorno(prisma, order, operations.some((op) => !["FAILED", "CANCELLED"].includes(op.status))),
    };
  }

  const inspected = await inspectTransfers({ prisma, stripe, orderId, charge });
  const vendors = new Map(order.shipments.map((s) => [s.vendorId, s.vendor]));
  const nameOf = (t) =>
    (vendors.get(t.vendorId) || [...vendors.values()].find((v) => v?.stripeAccountId && v.stripeAccountId === t.destination))?.displayName || "Vânzător neidentificat";

  const remainingCents = refundableCents(charge, refunds);
  const open = openShipments(order.shipments);
  const openTransfers = await prisma.orderTransfer.findMany({ where: { orderId, status: { in: [...OPEN_TRANSFER_STATUSES] } } });
  const awbBlock = open.length ? await findOrderCancelAwbBlock(prisma, order.shipments, { audience: "admin" }) : null;
  const finished = remainingCents <= 0 && !open.length && ["PENDING", "SUCCEEDED"].includes(current?.status);

  const blockReason = finished
    ? null
    : charge.disputed ? refundBlockMessage("payment_disputed")
    : inspected.state === "unavailable" ? refundBlockMessage("transfers_unavailable")
    : inspected.state === "ambiguous" ? ambiguousReason(inspected)
    : openTransfers.some((t) => !isStale(t)) ? refundBlockMessage("transfer_in_progress")
    : RUNNING_REFUND_STATUSES.includes(current?.status) && !isStale(current) ? refundBlockMessage("refund_in_progress")
    : awbBlock?.message || null;

  const byStatus = (pick) => sum(refunds.filter(pick), (r) => r.amount);
  const transfersKnown = ["found", "none_confirmed"].includes(inspected.state);

  return {
    paid: true,
    available: true,
    currency: String(charge.currency).toUpperCase(),
    paidCents: Number(charge.amount_captured ?? charge.amount),
    refundedCents: byStatus((r) => r.status === "succeeded"),
    refundPendingCents: byStatus((r) => isLiveRefund(r) && r.status !== "succeeded"),
    refundFailedCents: byStatus((r) => !isLiveRefund(r)),
    remainingCents,
    // null = necunoscut; nu se afișează niciodată ca zero
    transferredCents: transfersKnown ? sum(inspected.transfers, (t) => t.amountCents) : null,
    recoveredCents: transfersKnown ? sum(inspected.transfers, (t) => t.reversedCents) : null,
    transfersState: inspected.state,
    transfers: inspected.transfers.map((t) => ({ id: t.id, vendor: nameOf(t), amountCents: t.amountCents, recoveredCents: t.reversedCents })),
    operation,
    finished,
    canRefund: !finished && !blockReason,
    blockReason,
    storno: await loadStorno(prisma, order, refunds.some(isLiveRefund)),
  };
}

/* =========================================================
   Plăți neprelucrate complet
========================================================= */

const ERROR_LABELS = [
  ["stripe_fee_not_available", "Stripe nu calculase încă taxa plății. Evenimentul se reia automat."],
  ["insufficient available funds", "Stripe a refuzat transferul: fonduri insuficiente în contul platformei."],
  ["vendor_stripe_not_active", "Vânzătorul nu avea contul Stripe Connect activ la procesarea plății."],
  ["historical_payment_needs_reconciliation", "Plată mai veche, nedistribuită: transferul nu se reia automat."],
  ["transfers_ambiguous", "Există transferuri Stripe care nu pot fi atribuite sigur comenzii."],
  ["transfers_unavailable", "Transferurile nu au putut fi verificate în Stripe."],
  ["order_payment_amount_mismatch", "Suma plătită nu corespunde cu totalul comenzii."],
  ["vendor_payout_exceeds_charge_net", "Sumele vânzătorilor depășesc plata încasată."],
  ["paid_order_cancelled_not_refunded", "O livrare a fost anulată după plată, iar plata nu este rambursată."],
  ["order_payment_blocked_with_existing_transfers", "Comanda este anulată, dar vânzătorii primiseră deja bani."],
];
const explain = (error) => ERROR_LABELS.find(([code]) => String(error).includes(code))?.[1] || `Eroare la procesare: ${String(error).slice(0, 200)}`;

/**
 * Comenzile plătite cu cardul pentru care datele noastre nu arată o procesare completă. Orientativ:
 * sumele reale se văd în comandă (loadOrderFinance). Nimic nu se reia automat de aici.
 */
export async function listOrderFinanceIssues({ prisma, limit = 1000 }) {
  const [orders, blocked, failedEvents] = await Promise.all([
    prisma.order.findMany({
      where: { paymentMethod: "CARD", stripeChargeId: { not: null } },
      orderBy: { paidAt: "desc" },
      take: limit + 1,
      select: {
        id: true, orderNumber: true, status: true, paidAt: true, total: true, currency: true, adminNotes: true,
        shipments: { select: { vendorId: true, direction: true, vendor: { select: { displayName: true, ...VENDOR_STRIPE_STATUS_SELECT } } } },
        vendorEarningEntries: { where: { stripeTransferId: { not: null } }, select: { vendorId: true } },
        orderTransfers: { select: { vendorId: true, status: true, error: true } },
        orderRefunds: { select: { scope: true, status: true } },
      },
    }),
    prisma.orderRefund.findMany({
      where: { OR: [{ status: "BLOCKED" }, { status: { in: [...RUNNING_REFUND_STATUSES] } }] },
      include: { order: { select: { id: true, orderNumber: true, paidAt: true, total: true, currency: true } } },
    }),
    prisma.stripeEvent.findMany({
      where: { type: "payment_intent.succeeded", error: { not: null } },
      orderBy: { receivedAt: "desc" },
      take: 500,
      select: { payload: true, error: true },
    }),
  ]);

  const errorByOrder = new Map();
  for (const event of failedEvents) {
    const id = event.payload?.metadata?.orderId;
    if (id && !errorByOrder.has(id)) errorByOrder.set(id, event.error);
  }

  const issues = new Map();
  const add = (order, kind, reason, vendors = []) =>
    issues.set(order.id, { orderId: order.id, orderNumber: order.orderNumber, paidAt: order.paidAt, total: Number(order.total), currency: order.currency, kind, reason, vendors });

  for (const order of orders.slice(0, limit)) {
    if (order.orderRefunds.some((r) => r.scope === "FULL" && ["PENDING", "SUCCEEDED"].includes(r.status))) continue;

    // rambursările făcute înainte de OrderRefund au rămas doar în notele Admin
    const refundedBefore = REFUNDED_BEFORE.test(order.adminNotes || "");
    if (order.status === "CANCELLED") {
      if (!refundedBefore) add(order, "CANCELLED_NOT_REFUNDED", "Comandă anulată după plată, fără rambursare înregistrată. Verifică suma în comandă.");
      continue;
    }
    if (refundedBefore) continue;

    const transferred = new Set([...order.vendorEarningEntries, ...order.orderTransfers.filter((t) => t.status === "CREATED")].map((e) => e.vendorId));
    const missing = new Map(
      order.shipments.filter((s) => String(s.direction || "OUTBOUND") !== "RETURN" && !transferred.has(s.vendorId)).map((s) => [s.vendorId, s.vendor])
    );
    if (!missing.size) continue;

    const error = errorByOrder.get(order.id) || order.orderTransfers.find((t) => missing.has(t.vendorId) && t.error)?.error;
    add(
      order,
      "TRANSFER_MISSING",
      error ? explain(error) : "Plata este încasată, dar transferul către vânzător nu este înregistrat.",
      [...missing].map(([, vendor]) => ({ name: vendor?.displayName || "Vânzător", stripeReady: isVendorStripeReady(vendor) }))
    );
  }

  for (const refund of blocked) {
    if (refund.status === "BLOCKED") add(refund.order, "REFUND_BLOCKED", refundBlockMessage(refund.blockCode));
    else if (isStale(refund)) add(refund.order, "REFUND_INTERRUPTED", "Rambursarea a fost întreruptă. Deschide comanda și reia rambursarea.");
  }

  return {
    issues: [...issues.values()].sort((a, b) => new Date(b.paidAt || 0) - new Date(a.paidAt || 0)),
    truncated: orders.length > limit,
  };
}
